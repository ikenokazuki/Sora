import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import ts from 'typescript';
import { project, REPO_ROOT } from './test_fixtures/ast_calls.js';

/**
 * 利用者の要求から届く、長く生きる Cookie の入れ物（静的な取得の池のセッションのジャー〔strict・standard〕、standard の共有の legacy のセッションのジャー、
 * wreq-js が無いときの代わりのセッションの Cookie、Cookie を出したホストの覚え）が、受けた応答の数によらず上限の中にあり、
 * 取得 1 回と閉じる 1 回の同期の手間が、受けた応答の数で伸びないことの検査（v5 の前の 8 回目の再監査。7 回目の B-1・6 回目の I-1 と同じ種類）。
 *
 * 1. 型検査器（test_fixtures/ast_calls.ts）で数える:
 *    - セッションの種類: UniversalHttpSession（か、その Promise）を返す関数が、別の型の値を返す場所の型（いまは wreq-js の Session と NativeFetchSession）。
 *      KINDS に、子プロセスでの動かし方（引数）を書く。
 *    - 入れ物: 長く生きる（最上位の変数・クラスの欄の）Map・Set のうち、値の型が UniversalHttpSession の欄を持つもの（セッションの池）の、値の型の欄のうち
 *      Map・Set・配列・UniversalHttpSession のものと、src で宣言したセッションの種類のクラスの Map・Set・配列の欄。
 *      CONTAINERS に、測る大きさ（httpSessionSizes の欄）と、その上限を書く。新しい種類・入れ物は、表に足すまで落ちる。どの行も、コードに当たらなければ落ちる。
 * 2. 種類ごとに子プロセス（test_fixtures/http_session_jar_child.ts）で、strict の利用者のセッションと standard の legacy のセッションに、
 *    1 つの応答に 90 行の Set-Cookie を、K 回の取得（K = 5・50。1 回は 5 段の転送）で受けさせる。取得のあいだの大きさが上限の中にあり、
 *    取得 1 回（3 回の最小）と閉じる 1 回の同期の時間が、K = 50 でも K = 5 の 3 倍（どちらも下限 FLOOR_MS で揃える）と予算の中にあることを確かめる。
 * 見ないもの: 上限を超えたセッションが、池から外したあと、その取得の残りの段（転送は 5 段まで）で受ける分。取得ごとの使い捨てのセッション
 * （strict の利用者を持たない取得。取得の終わりに閉じる）。型の注釈で UniversalHttpSession にした変数から入る種類（関数の返す値だけを見る）。
 * pool_in_use_guard.test.ts の INSTANCES は、割合の上限を持つクラスの new を数えるもので、セッションの種類（wreq-js の Session は new で作らない）は数えられない。
 */

/** セッションの種類（型の名前）→ 子プロセスの引数 */
const KINDS: Record<string, string[]> = {
  Session: [],
  NativeFetchSession: ['--no-wreq'],
};

/** この場面で、最初のホストの保存から戻す Cookie（子の lines の場面の 90 個。値は数字） */
const RESTORED = 90;
/** 保存の 1 行（standard の savedStateMaxBytes 256 KiB）に入る Cookie の数の上限（いちばん短い JSON `{"name":"a","value":""},` の 24 字で割る） */
const ROW_COOKIES_MAX = Math.floor((256 * 1024) / 24);
/** 入れ物（「池の変数.欄」か「クラス.欄」）→ 測る大きさ（httpSessionSizes の欄）と、その上限か、測らない理由 */
const CONTAINERS: Record<string, Record<string, number> | { reason: string }> = {
  // 受けた Set-Cookie は、1 つのセッションに 1,000 行・128K 字まで（http_fetcher.ts の SESSION_SET_COOKIE_LINES_MAX・SESSION_SET_COOKIE_CHARS_MAX）。ジャーは、それに戻した分を足したもの
  'httpSessionPool.session': { receivedLines: 1000, receivedChars: 128 * 1024, session: 1000 + RESTORED, 'session chars': 128 * 1024 + RESTORED * 8 },
  'httpSessionPool.restored': { restored: ROW_COOKIES_MAX },
  'httpSessionPool.restoredJar': { restoredJar: ROW_COOKIES_MAX },
  // Cookie を出したホストの覚え: 字数 64K 字・最初のホストのほか 16 ホストまで（COOKIE_SETTER_CHARS_MAX・COOKIE_SETTER_HOSTS_MAX。1 つの覚えは 4 字以上）
  'httpSessionPool.setters': { setterChars: 64 * 1024, setters: (64 * 1024) / 4 },
  'httpSessionPool.setterHosts': { setterHosts: 16 },
  'httpSessionCreating.created': { reason: '作成の途中の印（キーごとに 1 つ。池の上限の数に入る）。できたセッションは池に入り、httpSessionPool.session として測る' },
  // 代わりのセッションの Cookie は、そのセッションのジャー（NativeFetchSession の種類の子で、session として測る）
  'NativeFetchSession.cookies': { session: 1000 + RESTORED, 'session chars': 128 * 1024 + RESTORED * 8 },
};

/** 型検査器で数えた、セッションの種類（型の名前）と入れ物（「池の変数.欄」か「クラス.欄」） */
function enumerate(): { kinds: string[]; containers: string[] } {
  const { program, checker, files } = project();
  const fetcher = program.getSourceFile(`${REPO_ROOT}/src/http_fetcher.ts`)!;
  const iface = fetcher.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === 'UniversalHttpSession')!;
  const sessionSymbol = checker.getSymbolAtLocation(iface.name);
  const isSession = (t: ts.Type) => (checker.getAwaitedType(t) ?? t).getSymbol() === sessionSymbol;
  const isContainer = (t: ts.Type) => /^(Readonly)?(Map|Set)$/.test(t.getSymbol()?.getName() ?? '') || checker.isArrayType(t);
  const kinds = new Map<string, ts.Type>();
  const containers = new Set<string>();
  const longLived = (d: ts.Node) => ts.isPropertyDeclaration(d) || (ts.isVariableDeclaration(d) && ts.isVariableStatement(d.parent.parent) && ts.isSourceFile(d.parent.parent.parent));
  for (const file of files) {
    const walk = (node: ts.Node) => {
      // UniversalHttpSession を返す関数が返す、別の型の値
      const returned = ts.isReturnStatement(node) ? node.expression : ts.isArrowFunction(node) && !ts.isBlock(node.body) ? node.body : undefined;
      if (returned) {
        let fn: ts.Node | undefined = ts.isArrowFunction(node) ? node : node.parent;
        while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
        const signature = fn && checker.getSignatureFromDeclaration(fn as ts.SignatureDeclaration);
        const type = checker.getTypeAtLocation(returned);
        if (signature && isSession(checker.getReturnTypeOfSignature(signature)) && !isSession(type)) {
          const kind = checker.getAwaitedType(type) ?? type;
          kinds.set(checker.typeToString(kind), kind);
        }
      }
      // セッションの池（長く生きる Map・Set で、値が UniversalHttpSession の欄を持つ）の、値の型の入れ物の欄
      if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && longLived(node)) {
        const type = checker.getTypeAtLocation(node.name);
        const value = /^(Map|Set)$/.test(type.getSymbol()?.getName() ?? '') ? checker.getTypeArguments(type as ts.TypeReference).at(-1) : undefined;
        const fields = value ? checker.getPropertiesOfType(value) : [];
        if (fields.some((f) => isSession(checker.getTypeOfSymbolAtLocation(f, node)))) {
          for (const f of fields) {
            const t = checker.getTypeOfSymbolAtLocation(f, node);
            if (isContainer(t) || isSession(t)) containers.add(`${node.name.getText()}.${f.name}`);
          }
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(program.getSourceFile(`${REPO_ROOT}/${file}`)!);
  }
  // src で宣言したセッションの種類のクラスの、入れ物の欄
  for (const [name, type] of kinds) {
    const decl = type.getSymbol()?.declarations?.[0];
    if (!decl?.getSourceFile().fileName.startsWith(`${REPO_ROOT}/src/`)) continue;
    for (const f of checker.getPropertiesOfType(type)) if (isContainer(checker.getTypeOfSymbolAtLocation(f, decl))) containers.add(`${name}.${f.name}`);
  }
  return { kinds: [...kinds.keys()].sort(), containers: [...containers].sort() };
}

type ChildResult = Record<'strict' | 'standard', { sizes: Record<string, number>; fetchMs: number[]; closeMs: number[] }>;

async function runChild(args: string[]): Promise<ChildResult> {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SORA_ISOLATION|SORA_PROXY_|SORA_EGRESS_|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)/i.test(k)));
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'test_fixtures', 'http_session_jar_child.ts'), ...args], {
    env: { ...base, NODE_ENV: 'test', SORA_DB_PATH: ':memory:', SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  expect(line, `${out}\n${err}`).toBeDefined();
  return JSON.parse(line!.slice('RESULT '.length));
}

/** 同期の時間の予算（ミリ秒）と、伸びを比べるときの下限（タイマーのぶれ） */
const BUDGET_MS = 250;
const FLOOR_MS = 50;
/** 型検査器の組を作る試験（最初の 1 つが組を作る。ふだん 2〜4 秒、負荷の高いときに 10 倍ほど）の上限 */
const AST_TIMEOUT_MS = 120_000;

describe('長く生きる Cookie の入れ物の上限と、取得・閉じる手間', () => {
  test('セッションの種類と入れ物は、すべて KINDS・CONTAINERS にある。どの行も、コードに当たる', () => {
    expect(enumerate()).toEqual({ kinds: Object.keys(KINDS).sort(), containers: Object.keys(CONTAINERS).sort() });
  }, AST_TIMEOUT_MS);

  test('種類ごと・水準ごとに、K 回の応答のあとも大きさは上限の中。取得 1 回と閉じる 1 回の同期の時間は、K で伸びない', async () => {
    const problems: string[] = [];
    const runs = await Promise.all(Object.entries(KINDS).map(async ([kind, args]) => ({ kind, result: await runChild(args) })));
    for (const { kind, result } of runs) {
      for (const [level, { sizes, fetchMs, closeMs }] of Object.entries(result)) {
        for (const [container, caps] of Object.entries(CONTAINERS)) {
          if ('reason' in caps || (container.startsWith('NativeFetchSession.') && kind !== 'NativeFetchSession')) continue;
          for (const [stat, max] of Object.entries(caps)) {
            if (!(stat in sizes)) problems.push(`${kind} ${level}: ${container} の ${stat} を測れない（httpSessionSizes に無い）`);
            else if (sizes[stat] > max) problems.push(`${kind} ${level}: ${container} の ${stat} が ${sizes[stat]}（上限 ${max}）`);
          }
        }
        for (const [what, [small, big]] of [['取得', fetchMs], ['閉じる', closeMs]] as const) {
          if (big > BUDGET_MS) problems.push(`${kind} ${level}: K=50 の${what}で ${Math.round(big)} ms 止まった（予算 ${BUDGET_MS} ms）`);
          if (Math.max(big, FLOOR_MS) > 3 * Math.max(small, FLOOR_MS)) problems.push(`${kind} ${level}: ${what}の同期の時間が K=5 で ${Math.round(small)} ms、K=50 で ${Math.round(big)} ms（K で伸びる）`);
        }
      }
    }
    expect(problems).toEqual([]);
  }, 120_000);
});
