/**
 * 試験が、あとのファイルに状態を残さないことを、試験のファイルの構文（TypeScript の構文木）から数えて確かめる（v5 の前の 6 回目の再監査。7 回目で、時計・大域のオブジェクト・製品の状態を変える関数と、finally の前の準備を足した。
 * 8 回目で、製品のオブジェクトの欄と、名前を式で決める環境変数の名前を足した）。
 * bun test は全部のファイルを 1 つのプロセスで動かす。戻さなかった偽の fetch・spyOn の差し替え・set*ForTest の差し替え・環境変数は、
 * あとのファイルの試験に効く（偽の 200 で通る・モデルを取りに行かずに答える など。spyOn は、ファイルをまたいでも戻らない）。
 *
 * 数えるもの（src の全部の *.test.ts。別名の import・名前空間・x['f']・.call/.apply/.bind・as の注記・const g = globalThis も同じものとして数える）:
 *   - set*ForTest(…) の呼び出し（値として渡すのも）
 *   - globalThis・global の欄への書き込み（=・delete・Object.assign・Object.defineProperty）
 *   - spyOn(…)
 *   - process.env・Bun.env への書き込み（=・delete・Object.assign・process.env の置き換え）。名前を式で決める書き込み（process.env[k]・
 *     Object.assign(process.env, o)）は、その名前の全部（回す一覧・欄の名前まで、型検査器でたどる。src/test_fixtures/ast_calls.ts の possibleStrings。
 *     名前の一覧は、そのファイルの中で決まること。import の先はたどらない）。たどれなければ鍵は '?'（どの戻しにも合わない）
 *   - 製品のモジュールから import したオブジェクトの欄への書き込み（=・delete・Object.assign・Object.defineProperty。renderedHtmlSettings.maxBytes = …・
 *     launchProbe.currentUid = … など。鍵は 'ファイル 名前.欄'。名前空間の import・await import の分割代入も）
 *   - 大域のオブジェクト（このファイルで宣言していない名前で、globalThis にあるもの）の欄への書き込み（Date.now = …・console.warn = … など。鍵は 'Date.now'）
 *   - bun:test の setSystemTime(…)（引数なしは戻し）
 *   - 製品のモジュールの、状態を変える export の関数の呼び出し（tripYahooBreaker()・setQuotaEnabled(false) など）。
 *     関数の本体（中の関数は除く）がモジュールの最上位の let・var に書き、値を返さないもの（値を返す初期化・覚えは数えない）。
 *     書く値が、その let・var の最初の値と同じ字になる呼び出し（resetYahooBreaker()・setQuotaEnabled(true)）は戻し
 * 戻しとして認める場所（どれも、試験が落ちても動く。試験の本文の最後で戻すのは、落ちたときに動かないので認めない）:
 *   - afterEach・afterAll の関数の中（その describe の中の場所だけを戻す）。そこから呼ぶ、このファイルの関数の中も
 *   - 後始末の配列・変数に入れた関数の中（X.push(() => …)・X = …）。X を使う afterEach・afterAll があること
 *   - try の finally の中。戻すのは、その try の中と、同じ文の並びで try より前の文の場所のうち、その文と try の間の文に準備の段（呼び出し・
 *     new・await・throw など。関数の定義と、await の無い、ほかの差し替えの文は除く）が無いものだけ（間の準備が投げると、finally は動かない）。
 *     そこから呼ぶ、このファイルの関数の中も
 * 戻しの形: set*ForTest は同じ口を引数なし・undefined・null で呼ぶ（既定に戻す。戻しの場所の外なら、場所に数えない）か、同じモジュールの reset*ForTest を呼ぶ。globalThis は同じ欄に書く
 *   （delete globalThis.fetch のように、元からある欄を消すのは戻しに数えない）。環境変数は同じ名前に書くか消す（名前を式で決める戻しは、たどった名前だけ。
 *   process.env の全部の名前を回す戻し〔Object.keys(process.env)・{ ...process.env } の写し〕は全部の名前で、たどれない名前の書き込みも戻す。
 *   たどれない名前の戻しは、どの名前も戻さず、それ自体を落とす）。製品のオブジェクトの欄は、同じ欄か、それを含む欄に書く
 *   （Object.assign(X, saved) のように literal でない値を入れるのは X の全部の欄）。spyOn は、mock.restore() か、受けた変数（またはそれを積んだ配列・入れた変数）を使う
 *   戻しの関数の中の mockRestore()。受けたものをたどれない spyOn は mock.restore() だけ。
 * 値を返す関数（spyOn を返す工場・戻す関数を返す関数〔return () => { 戻す }・return { restore: () => { 戻す } }〕）は、その関数の呼び出しの所に
 *   場所を移し、呼び出しの結果を受けたものを戻しの場所で使うことを求める（名前か欄の名前で 3 段までたどる）。
 * 数えないもの: 試験の部品（src/test_fixtures）の中の書き込み（戻す関数を返す形。呼び出しの結果を戻すかは、ここでは見ない。部品の restore() が
 *   製品のオブジェクトを戻しても、試験のファイルが書いた欄の戻しには数えない）と、部品のオブジェクトの欄、製品のコードの
 *   モジュールの覚え（トークン・キャッシュ）を試験が呼んだ関数が埋めるもの、試験が起こした Chromium・子のプロセス。
 *   製品のオブジェクトを別名の変数に入れてから書く形（const s = settings; s.x = …）・既定の import のオブジェクトは、今の試験に無いので数えない。
 *   次の形は、今の試験に無いので数えない（7 回目の再監査で、先の形として記録）: 大域のクラスの X.prototype.m = …・||=・??=・分割代入した process.env・
 *   Reflect.set・mock.module・src の外の試験のファイル。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { project, type Project } from './test_fixtures/ast_calls.js';

const ROOT = join(import.meta.dir, '..');

/**
 * 戻さない場所の許可（ファイルと、その場所の字の一部。ちょうど 1 か所に合うこと）。
 * 「積んだあと主担当が外す」は、今回のほかの枝が直している既知の違反（この枝だけでも通すため）。枝を積むと合わなくなって落ちるので、外す。
 */
const ALLOWED: Array<{ file: string; anchor: string; why: string }> = [
  { file: 'src/busy_sweep.test.ts', anchor: 'Error.stackTraceLimit = 200', why: '次の文（new Error().stack。投げない）のすぐあとで、同じ関数の中で元に戻す' },
  { file: 'src/busy_sweep.test.ts', anchor: 'Error.stackTraceLimit = limit', why: '上の 200 を元に戻す文' },
];

type Kind = 'setter' | 'global' | 'spy' | 'env' | 'field' | 'handle';
interface Event {
  kind: Kind;
  key: string;
  node: ts.Node;
  module?: string;
  /** spyOn・戻す関数を返す関数の結果を受けたもの（変数・欄の字か 'array:X'） */
  holder?: string;
  /** その場所で戻さないとき、代わりに、その場所を含む関数の呼び出しの所で、どれも戻せばよい */
  via?: Event[];
}
/** 戻しの効く範囲: afterEach・afterAll の describe の関数かファイル。finally なら、その try の文 */
interface Ctx {
  scope: ts.Node;
  viaFinally: boolean;
}
type Restore = Event & Ctx & { body: ts.Node };

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
function strip(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
  return e;
}
const textOf = (n: ts.Node) => n.getText().replace(/\s+/g, ' ');
const within = (outer: ts.Node, inner: ts.Node) => inner.getStart() >= outer.getStart() && inner.end <= outer.end;
const enclosingFunction = (n: ts.Node): ts.Node | undefined => {
  for (let p = n.parent; p; p = p.parent) if (isFunctionLike(p)) return p;
  return undefined;
};
const nameRe = (name: string) => new RegExp(`(^|[^\\w$.])${name.replace(/[.$[\]()*+?]/g, '\\$&')}(?![\\w$])`);
/** 関数の名前（宣言・変数・欄の名前） */
const nameOfFunction = (fn: ts.Node): string | undefined => {
  const p = fn.parent;
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  if (p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p)) && p.initializer === fn && ts.isIdentifier(p.name)) return p.name.text;
  return undefined;
};
/** 呼び出しの結果が式の中で続く間（.x・(…)・as・!・await・a ?? b の a）、上へたどる */
const climb = (node: ts.Node, alternatives = false): ts.Node => {
  let e = node;
  while (
    e.parent &&
    (ts.isPropertyAccessExpression(e.parent) ||
      (ts.isCallExpression(e.parent) && e.parent.expression === e) ||
      ts.isParenthesizedExpression(e.parent) ||
      ts.isAsExpression(e.parent) ||
      ts.isNonNullExpression(e.parent) ||
      ts.isAwaitExpression(e.parent) ||
      (alternatives && ts.isBinaryExpression(e.parent) && e.parent.left === e && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.parent.operatorToken.kind)))
  )
    e = e.parent;
  return e;
};

/** 製品のモジュールの、状態を変える export の関数（名前 → 書く最上位の let・var と、書く値の字か引数の位置・その let・var の最初の値の字） */
interface StateWrite {
  binding: string;
  value: string | number;
  init: string;
}
const settersOf = new Map<string, Map<string, StateWrite[]>>();
function stateSetters(file: string): Map<string, StateWrite[]> {
  const cached = settersOf.get(file);
  if (cached) return cached;
  const found = new Map<string, StateWrite[]>();
  settersOf.set(file, found);
  let text = '';
  try {
    text = readFileSync(join(ROOT, file), 'utf8');
  } catch {
    return found;
  }
  if (!/^(export )?(let|var) /m.test(text)) return found;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const init = new Map<string, string>();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st) || st.declarationList.flags & ts.NodeFlags.Const) continue;
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) init.set(d.name.text, d.initializer ? textOf(d.initializer) : 'undefined');
  }
  for (const st of sf.statements) {
    if (!ts.canHaveModifiers(st) || !ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const d = ts.isVariableStatement(st) ? st.declarationList.declarations[0] : undefined;
    const fn = ts.isFunctionDeclaration(st) ? st : d?.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) ? d.initializer : undefined;
    const name = ts.isFunctionDeclaration(st) ? st.name?.text : d && ts.isIdentifier(d.name) ? d.name.text : undefined;
    if (!fn?.body || !name) continue;
    const writes: StateWrite[] = [];
    let returnsValue = false;
    const walk = (n: ts.Node) => {
      if (isFunctionLike(n)) return;
      if (ts.isReturnStatement(n) && n.expression) returnsValue = true;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && init.has(n.left.text)) {
        const r = strip(n.right);
        const param = ts.isIdentifier(r) ? fn.parameters.findIndex((q) => ts.isIdentifier(q.name) && q.name.text === r.text) : -1;
        writes.push({ binding: n.left.text, value: param >= 0 ? param : textOf(n.right), init: init.get(n.left.text)! });
      }
      ts.forEachChild(n, walk);
    };
    ts.forEachChild(fn.body, walk);
    if (!returnsValue && writes.length > 0) found.set(name, writes);
  }
  return found;
}

/** 名前（欄の名前・環境変数の名前）を解けない書き込み・戻しの鍵 */
const UNRESOLVED = '?';

/** p は、名前を式で決める書き込みの名前を、型検査器でたどるためのプログラム（sf はその中のファイル。無ければ、その名前は解けない） */
function analyze(file: string, sf: ts.SourceFile, p?: Project): { sites: Event[]; restores: Restore[]; unresolved: Event[]; flows: Map<string, string[]> } {
  /** ローカルの名前 → 元の名前とモジュール（import の別名・名前空間・分割代入・const g = f） */
  const alias = new Map<string, { name: string; module?: string; namespace?: boolean }>();
  /** このファイルの関数（名前 → 関数） */
  const localFns = new Map<string, ts.FunctionLikeDeclaration>();
  /** 受けたものの行き先（X.push(V)・W = V・W = V.x の V → X・W） */
  const flows = new Map<string, string[]>();
  const flow = (from: ts.Expression, to: string) => {
    let e = strip(from);
    while (ts.isPropertyAccessExpression(e)) e = strip(e.expression);
    if (ts.isIdentifier(e) && e.text !== to) flows.set(e.text, [...(flows.get(e.text) ?? []), to]);
  };
  const namespaceOf = (e: ts.Expression): string | undefined => {
    e = strip(e);
    return ts.isIdentifier(e) && alias.get(e.text)?.namespace ? alias.get(e.text)!.module : undefined;
  };
  const resolveName = (e: ts.Expression): { name: string; module?: string } | undefined => {
    e = strip(e);
    if (ts.isIdentifier(e)) return alias.get(e.text) ?? { name: e.text };
    if (ts.isPropertyAccessExpression(e)) return { name: e.name.text, module: namespaceOf(e.expression) };
    if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) return { name: e.argumentExpression.text, module: namespaceOf(e.expression) };
    return undefined;
  };
  /** 呼び出しの先（f.call/.apply/.bind も f） */
  const calleeOf = (call: ts.CallExpression) => {
    const c = strip(call.expression);
    if (ts.isPropertyAccessExpression(c) && ['call', 'apply', 'bind'].includes(c.name.text)) {
      const inner = resolveName(c.expression);
      if (inner && /ForTest$|^spyOn$/.test(inner.name)) return inner;
    }
    return resolveName(c);
  };
  /** 大域のもの（globalThis・global と、process.env・Bun.env） */
  const rootOf = (e: ts.Expression): 'global' | 'env' | undefined => {
    e = strip(e);
    if (ts.isIdentifier(e)) {
      const name = alias.get(e.text)?.name ?? e.text;
      return name === 'globalThis' || name === 'global' ? 'global' : name === 'process.env' ? 'env' : undefined;
    }
    if (ts.isPropertyAccessExpression(e) && e.name.text === 'env') {
      const base = strip(e.expression);
      if (ts.isIdentifier(base) && ['process', 'Bun'].includes(alias.get(base.text)?.name ?? base.text)) return 'env';
    }
    return undefined;
  };
  /** このファイルで宣言した名前（大域のオブジェクトと同じ名前の変数・引数を、大域のものと数えない） */
  const declared = new Set<string>();
  /**
   * 名前を式で決める書き込み（process.env[k]・Object.assign(process.env, o)）の名前。p の型検査器で、回す一覧・欄の名前までたどる
   * （ast_calls の possibleStrings）。process.env そのものの名前の一覧（Object.keys(process.env)・{ ...process.env }）は '*'（全部の名前）。解けなければ '?'
   */
  const envNames = (e: ts.Expression, as: 'value' | 'key'): string[] => {
    const x = strip(e);
    if (as === 'value' && ts.isStringLiteralLike(x)) return [x.text];
    if (!p && as === 'key' && ts.isObjectLiteralExpression(x)) return x.properties.map((q) => (q.name && (ts.isIdentifier(q.name) || ts.isStringLiteralLike(q.name)) ? q.name.text : UNRESOLVED));
    return p?.possibleStrings(e, { as, open: (o) => rootOf(o) === 'env' }) ?? [UNRESOLVED];
  };
  /** 製品のモジュールから import したオブジェクトの欄（鍵は 'ファイル 名前.欄.欄'。欄の名前が式なら '?'）。製品の import に根が無ければ undefined */
  const productField = (e: ts.Expression): string | undefined => {
    const path: string[] = [];
    let x = strip(e);
    while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) {
      path.unshift(ts.isPropertyAccessExpression(x) ? x.name.text : ts.isStringLiteralLike(x.argumentExpression) ? x.argumentExpression.text : UNRESOLVED);
      x = strip(x.expression);
    }
    const a = ts.isIdentifier(x) ? alias.get(x.text) : undefined;
    const mod = productModule(a?.module);
    if (!a || !mod) return undefined;
    if (a.namespace) {
      const name = path.shift();
      if (name === undefined) return undefined;
      path.unshift(name);
    } else path.unshift(a.name);
    return path.includes(UNRESOLVED) ? UNRESOLVED : `${mod} ${path.join('.')}`;
  };
  /** 書き込みの先: globalThis.X・process.env.X・process.env[k]（k の名前の全部）・process.env そのもの（'*'）・大域のオブジェクトの欄 G.X（鍵は 'G.X'）・製品の import の欄 */
  const targetsOf = (lhs: ts.Expression): Array<{ kind: Kind; key: string }> => {
    lhs = strip(lhs);
    if (rootOf(lhs) === 'env') return [{ kind: 'env', key: '*' }];
    if (ts.isPropertyAccessExpression(lhs) || ts.isElementAccessExpression(lhs)) {
      const root = rootOf(lhs.expression);
      if (root === 'env' && ts.isElementAccessExpression(lhs)) return envNames(lhs.argumentExpression, 'value').map((key) => ({ kind: 'env', key }));
      const key = ts.isPropertyAccessExpression(lhs) ? lhs.name.text : ts.isStringLiteralLike(lhs.argumentExpression) ? lhs.argumentExpression.text : UNRESOLVED;
      if (root) return [{ kind: root, key }];
      const base = strip(lhs.expression);
      if (ts.isIdentifier(base) && !declared.has(base.text) && base.text in globalThis) return [{ kind: 'global', key: `${base.text}.${key}` }];
      const field = productField(lhs);
      if (field) return [{ kind: 'field', key: field }];
    }
    return [];
  };
  /** 元からある大域の欄（消すのは戻しに数えない） */
  const native = (key: string): boolean => {
    const [base, prop] = key.split('.') as [string, string | undefined];
    if (prop === undefined) return key in globalThis;
    const owner = (globalThis as Record<string, unknown>)[base];
    return (typeof owner === 'object' || typeof owner === 'function') && owner !== null && prop in owner;
  };
  /** import の指定から、製品のモジュールのファイル（試験・試験の部品は undefined） */
  const productModule = (spec: string | undefined): string | undefined => {
    if (!spec?.startsWith('.')) return undefined;
    const path = join(dirname(file), spec).replace(/\.js$/, '.ts');
    return path.startsWith('src/') && path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.startsWith('src/test_fixtures/') && path !== 'src/test_preload.ts' ? path : undefined;
  };

  // 1. 名前の表（import・分割代入・別名・関数・受けたものの行き先）と、関数・try・呼び出しの一覧
  const functions: ts.FunctionLikeDeclaration[] = [];
  const tries: ts.TryStatement[] = [];
  const calls: ts.CallExpression[] = [];
  const collect = (n: ts.Node) => {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isImportSpecifier(n) || ts.isNamespaceImport(n) || ts.isImportClause(n)) && n.name && ts.isIdentifier(n.name)) declared.add(n.name.text);
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.importClause) {
      const module = n.moduleSpecifier.text;
      const b = n.importClause.namedBindings;
      if (b && ts.isNamespaceImport(b)) alias.set(b.name.text, { name: b.name.text, module, namespace: true });
      if (b && ts.isNamedImports(b)) for (const s of b.elements) alias.set(s.name.text, { name: (s.propertyName ?? s.name).text, module });
    }
    if (ts.isVariableDeclaration(n) && n.initializer) {
      const init = strip(n.initializer);
      const awaited = ts.isAwaitExpression(init) ? strip(init.expression) : init;
      const arg = ts.isCallExpression(awaited) ? awaited.arguments[0] : undefined;
      const dynamicModule =
        ts.isCallExpression(awaited) && (awaited.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(awaited.expression) && awaited.expression.text === 'require')) && arg && ts.isStringLiteralLike(arg) ? arg.text : undefined;
      if (ts.isIdentifier(n.name)) {
        if (dynamicModule) alias.set(n.name.text, { name: n.name.text, module: dynamicModule, namespace: true });
        else if (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) {
          const r = rootOf(init) === 'env' ? { name: 'process.env' } : resolveName(init);
          if (r && /ForTest$|^spyOn$|^globalThis$|^global$|^process\.env$/.test(r.name)) alias.set(n.name.text, r);
          flow(init, n.name.text);
        }
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) localFns.set(n.name.text, init);
      } else if (ts.isObjectBindingPattern(n.name)) {
        const module = dynamicModule ?? namespaceOf(awaited);
        for (const el of n.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          alias.set(el.name.text, { name: el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text, module });
        }
      }
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && !ts.isObjectLiteralExpression(n.left)) flow(n.right, textOf(strip(n.left)));
    if (ts.isFunctionDeclaration(n) && n.name) localFns.set(n.name.text, n);
    if (isFunctionLike(n)) functions.push(n);
    if (ts.isTryStatement(n) && n.finallyBlock) tries.push(n);
    if (ts.isCallExpression(n)) {
      calls.push(n);
      const c = strip(n.expression);
      if (ts.isPropertyAccessExpression(c) && ['push', 'unshift', 'add'].includes(c.name.text)) for (const a of n.arguments) flow(a, textOf(strip(c.expression)));
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);

  // 2. 戻しの関数（afterEach・afterAll・後始末の配列や変数に入れる関数・そこと finally から呼ぶこのファイルの関数）と、その範囲
  const ctxOfFn = new Map<ts.Node, Ctx[]>();
  const addCtx = (fn: ts.Node, ctx: Ctx) => {
    const list = ctxOfFn.get(fn) ?? [];
    if (list.some((c) => c.scope === ctx.scope && c.viaFinally === ctx.viaFinally)) return false;
    ctxOfFn.set(fn, [...list, ctx]);
    return true;
  };
  const describeScope = (n: ts.Node): ts.Node => {
    for (let p = n.parent; p; p = p.parent) if (isFunctionLike(p) && ts.isCallExpression(p.parent) && resolveName(p.parent.expression)?.name === 'describe') return p;
    return sf;
  };
  const hooks: Array<{ fn: ts.Node; scope: ts.Node; text: string }> = [];
  for (const n of calls) {
    if (!['afterEach', 'afterAll'].includes(resolveName(n.expression)?.name ?? '')) continue;
    const arg = n.arguments[0] && strip(n.arguments[0]);
    const fn = arg && (isFunctionLike(arg) ? arg : ts.isIdentifier(arg) ? localFns.get(arg.text) : undefined);
    if (fn) hooks.push({ fn, scope: describeScope(n), text: fn.getText() });
  }
  for (const h of hooks) addCtx(h.fn, { scope: h.scope, viaFinally: false });
  for (const fn of functions) {
    let st: ts.Node | undefined = fn.parent;
    while (st && !ts.isExpressionStatement(st) && !ts.isVariableStatement(st) && !isFunctionLike(st)) st = st.parent;
    if (!st || isFunctionLike(st)) continue;
    let target: string | undefined;
    if (ts.isVariableStatement(st)) {
      const d = st.declarationList.declarations[0];
      target = d && ts.isIdentifier(d.name) ? d.name.text : undefined;
    } else {
      const e = strip(st.expression);
      if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken) target = textOf(strip(e.left));
      else if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ['push', 'unshift', 'add', 'set'].includes(e.expression.name.text)) target = textOf(strip(e.expression.expression));
    }
    if (!target || localFns.get(target) === fn) continue;
    const re = nameRe(target);
    for (const h of hooks) if (h.fn !== fn && re.test(h.text)) addCtx(fn, { scope: h.scope, viaFinally: false });
  }
  const callees = new Map<ts.Node, ts.Node[]>();
  const localCallsIn = (n: ts.Node): ts.Node[] => {
    if (!callees.has(n)) {
      const found: ts.Node[] = [];
      for (const c of calls) {
        const e = strip(c.expression);
        if (within(n, c) && ts.isIdentifier(e) && localFns.has(e.text)) found.push(localFns.get(e.text)!);
      }
      callees.set(n, found);
    }
    return callees.get(n)!;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of tries) for (const fn of localCallsIn(t.finallyBlock!)) changed = addCtx(fn, { scope: t, viaFinally: true }) || changed;
    for (const [fn, ctxs] of [...ctxOfFn]) for (const callee of localCallsIn(fn)) for (const ctx of ctxs) changed = addCtx(callee, ctx) || changed;
  }

  // 3. 値を返す関数: その値（式）を返す関数（アロー関数の本体・return）
  const returnedFrom = (node: ts.Node): ts.Node | undefined => {
    const e = climb(node);
    if (e.parent && ts.isArrowFunction(e.parent) && e.parent.body === e) return e.parent;
    if (e.parent && ts.isReturnStatement(e.parent)) return enclosingFunction(e.parent);
    return undefined;
  };
  /** 戻す関数を返す関数（return () => { 戻す }・return { restore: () => { 戻す } }）の、返す関数 → 持ち主 */
  const closureOwner = new Map<ts.Node, ts.Node>();
  for (const fn of functions) {
    const add = (value: ts.Expression) => {
      const v = strip(value);
      if (isFunctionLike(v)) closureOwner.set(v, fn);
      else if (ts.isObjectLiteralExpression(v)) {
        for (const p of v.properties) {
          if (ts.isMethodDeclaration(p)) closureOwner.set(p, fn);
          else if (ts.isPropertyAssignment(p) && isFunctionLike(strip(p.initializer))) closureOwner.set(strip(p.initializer), fn);
        }
      }
    };
    if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) add(fn.body);
    const visitReturns = (n: ts.Node) => {
      if (ts.isReturnStatement(n) && n.expression) add(n.expression);
      if (!isFunctionLike(n)) ts.forEachChild(n, visitReturns);
    };
    if (fn.body && ts.isBlock(fn.body)) ts.forEachChild(fn.body, visitReturns);
  }
  const owners = new Set(closureOwner.values());

  /** その場所の戻しの範囲と、戻す関数を返す関数の中か（返す関数の中なら pendingOf、外なら helper） */
  const placeOf = (n: ts.Node): { ctxs: Ctx[]; pendingOf?: ts.Node; helper?: ts.Node } => {
    const ctxs: Ctx[] = [];
    let pendingOf: ts.Node | undefined;
    let helper: ts.Node | undefined;
    for (let p: ts.Node = n; p.parent; p = p.parent) {
      if (ts.isTryStatement(p.parent) && p.parent.finallyBlock === p) ctxs.push({ scope: p.parent, viaFinally: true });
      if (isFunctionLike(p)) {
        ctxs.push(...(ctxOfFn.get(p) ?? []));
        if (!pendingOf && !helper) {
          if (closureOwner.has(p)) pendingOf = closureOwner.get(p);
          else if (owners.has(p)) helper = p;
        }
      }
    }
    return { ctxs, pendingOf, helper };
  };
  /** 呼び出しの結果を受けたもの（変数・欄の字、配列に積むなら 'array:X'）。たどれなければ undefined */
  const holderOf = (call: ts.Node): string | undefined => {
    const e = climb(call, true);
    const p = e.parent;
    if (!p) return undefined;
    // xs.map((x) => spyOn(…)) の結果を受けたもの
    if (ts.isArrowFunction(p) && p.body === e && ts.isCallExpression(p.parent) && p.parent.arguments.includes(p) && ts.isPropertyAccessExpression(p.parent.expression) && ['map', 'flatMap'].includes(p.parent.expression.name.text)) return holderOf(p.parent);
    // { web: spyOn(…) } と [spyOn(…)]（.map(…) で包んでも）を受けたもの
    if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.parent)) return holderOf(p.parent)?.replace(/^(?!array:)/, 'array:');
    if (ts.isArrayLiteralExpression(p)) {
      const top = climb(p, true);
      if (top !== p) return holderOf(p)?.replace(/^(?!array:)/, 'array:');
      const q = p.parent;
      if (q && ts.isVariableDeclaration(q) && ts.isIdentifier(q.name)) return `array:${q.name.text}`;
      if (q && ts.isBinaryExpression(q) && q.right === p) return `array:${textOf(strip(q.left))}`;
      return undefined;
    }
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === e) return textOf(strip(p.left));
    if (ts.isCallExpression(p) && p.arguments.includes(e as ts.Expression)) {
      const c = strip(p.expression);
      if (ts.isPropertyAccessExpression(c) && ['push', 'unshift', 'add'].includes(c.name.text)) return `array:${textOf(strip(c.expression))}`;
    }
    return undefined;
  };
  /**
   * 値を返す関数の中か、名前のある関数（試験の本体・フックは名前が無い）の中の場所に、その関数の呼び出し（名前か欄の名前）の所を、代わり（via）として付ける（3 段まで）
   */
  const relocate = (event: Event, from: ts.Node = event.node, depth = 0): Event => {
    const named = enclosingFunction(from);
    const fn = isFunctionLike(from) && from === event.node ? from : (returnedFrom(from) ?? (named && nameOfFunction(named) ? named : undefined));
    const name = fn && nameOfFunction(fn);
    if (!fn || !name || depth >= 3) return event;
    const at = calls.filter((c) => !within(fn, c) && resolveName(c.expression)?.name === name);
    if (at.length === 0) return event;
    return { ...event, via: at.map((c) => relocate({ ...event, node: c, holder: holderOf(c), via: undefined }, c, depth + 1)) };
  };

  // 4. 書き込み・戻し
  const sites: Event[] = [];
  const restores: Restore[] = [];
  /** 名前を解けない戻し（どの名前も戻したことにしない。それ自体を報告する） */
  const unresolved: Event[] = [];
  const pending = new Map<ts.Node, Event[]>();
  const delegated = new Map<ts.Node, Event[]>();
  /** 書き込み（戻しの場所なら戻し、返す関数の中なら持ち主の戻し、持ち主の中なら持ち主の呼び出しに任せる、ほかは場所）。restoreOnly は場所にならない。siteOnly は戻しにならない */
  const record = (event: Event, restoreOnly = false, siteOnly = false) => {
    const { ctxs, pendingOf, helper } = placeOf(event.node);
    if (event.key === UNRESOLVED && (ctxs.length > 0 || pendingOf || restoreOnly) && !siteOnly) unresolved.push(event);
    else if (ctxs.length > 0 && !siteOnly) {
      // 戻しの関数の文（後始末の配列に積む文 for (const s of Object.values(spies)) cleanups.push(() => s.mockRestore()) は、文の全体）
      let body: ts.Node = enclosingFunction(event.node) ?? sf;
      while (body.parent && !ts.isBlock(body.parent) && !ts.isSourceFile(body.parent) && !ts.isCaseClause(body.parent)) body = body.parent;
      for (const ctx of ctxs) restores.push({ ...event, ...ctx, body: ctx.viaFinally ? (ctx.scope as ts.TryStatement).finallyBlock! : body });
    } else if (pendingOf) pending.set(pendingOf, [...(pending.get(pendingOf) ?? []), event]);
    else if (restoreOnly) return;
    else if (helper) delegated.set(helper, [...(delegated.get(helper) ?? []), event]);
    else sites.push(relocate(event));
  };
  const visit = (n: ts.Node) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      for (const t of targetsOf(n.left)) record({ ...t, node: n });
    } else if (ts.isDeleteExpression(n)) {
      for (const t of targetsOf(n.expression)) record({ ...t, node: n }, false, t.kind === 'global' && native(t.key));
    } else if (ts.isCallExpression(n)) {
      const callee = calleeOf(n);
      const name = callee?.name;
      const c = strip(n.expression);
      // 戻す関数の呼び出し（restore()・undo()・x.restore()）は、戻しの場所でだけ数える
      record({ kind: 'handle', key: textOf(c), node: n }, true);
      if ((name === 'assign' || name === 'defineProperty') && n.arguments[0]) {
        const root = rootOf(n.arguments[0]);
        const literal = (e: ts.Expression | undefined) => (e && ts.isStringLiteralLike(strip(e)) ? (strip(e) as ts.StringLiteralLike).text : UNRESOLVED);
        if (root) {
          const keys =
            root === 'env' ? (name === 'assign' ? n.arguments.slice(1).flatMap((a) => envNames(a, 'key')) : envNames(n.arguments[1] ?? n.arguments[0], 'value'))
            : name === 'assign' ? n.arguments.slice(1).flatMap((a) => { const o = strip(a); return ts.isObjectLiteralExpression(o) ? o.properties.map((q) => (q.name && (ts.isIdentifier(q.name) || ts.isStringLiteralLike(q.name)) ? q.name.text : UNRESOLVED)) : [UNRESOLVED]; })
            : [literal(n.arguments[1])];
          for (const key of keys) record({ kind: root, key, node: n });
        }
        // 製品の import のオブジェクト: Object.assign(X, { a }) は X.a、literal でない値は X の全部の欄（戻しなら、全部を戻す）
        const field = root ? undefined : productField(n.arguments[0]);
        if (field) {
          const fields = name === 'assign'
            ? n.arguments.slice(1).flatMap((a) => { const o = strip(a); return ts.isObjectLiteralExpression(o) ? o.properties.map((q) => (q.name && (ts.isIdentifier(q.name) || ts.isStringLiteralLike(q.name)) ? `${field}.${q.name.text}` : UNRESOLVED)) : [field]; })
            : [literal(n.arguments[1]) === UNRESOLVED ? UNRESOLVED : `${field}.${literal(n.arguments[1])}`];
          for (const key of fields) record({ kind: 'field', key: field === UNRESOLVED ? UNRESOLVED : key, node: n });
        }
      } else if (name && /^set\w+ForTest$/.test(name)) {
        // 引数なし・undefined・null は、既定に戻す（戻し）
        const args = ts.isPropertyAccessExpression(c) && c.name.text === 'call' ? n.arguments.slice(1) : n.arguments;
        const reset = args.length === 0 || (args.length === 1 && /^(undefined|null)$/.test(textOf(strip(args[0]!))));
        record({ kind: 'setter', key: name, module: callee.module, node: n }, reset);
      }
      else if (name && /^reset\w+ForTest$/.test(name)) record({ kind: 'setter', key: '*reset', module: callee.module, node: n }, true);
      else if (name === 'setSystemTime' && callee?.module === 'bun:test') record({ kind: 'setter', key: 'setSystemTime', node: n }, n.arguments.length === 0);
      else if (name === 'spyOn') record({ kind: 'spy', key: 'spy', holder: holderOf(n), node: n });
      else if (name === 'mockRestore' && ts.isPropertyAccessExpression(c)) record({ kind: 'spy', key: textOf(strip(c.expression)), node: n }, true);
      else if (name === 'restore' && textOf(c).replace(/\s/g, '') === 'mock.restore') record({ kind: 'spy', key: '*', node: n }, true);
      const mod = name && !/ForTest$/.test(name) ? productModule(callee?.module) : undefined;
      for (const w of (mod && stateSetters(mod).get(name!)) || []) {
        const args = ts.isPropertyAccessExpression(c) && c.name.text === 'call' ? n.arguments.slice(1) : n.arguments;
        const value = typeof w.value === 'number' ? (args[w.value] ? textOf(strip(args[w.value]!)) : 'undefined') : w.value;
        record({ kind: 'setter', key: `${mod} ${w.binding}`, node: n }, value === w.init);
      }
    } else if (ts.isIdentifier(n) && /^set\w+ForTest$/.test(alias.get(n.text)?.name ?? '') && !ts.isImportSpecifier(n.parent) && !(ts.isCallExpression(n.parent) && n.parent.expression === n)) {
      // 値として渡す set*ForTest（呼ぶ所は、ここでは見えない）
      const p = n.parent;
      if (!(ts.isPropertyAccessExpression(p) && ['call', 'apply', 'bind'].includes(p.name.text)) && !ts.isVariableDeclaration(p)) record({ kind: 'setter', key: alias.get(n.text)!.name, module: alias.get(n.text)!.module, node: n });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  // 戻す関数を返す関数: 返す関数が戻すものは、その関数の呼び出しの結果を戻しの場所で使うこと（handle）を求める。戻さないものは、そのまま場所
  for (const [helper, writes] of delegated) {
    const undo = pending.get(helper) ?? [];
    const kept = writes.filter((w) => !undo.some((u) => sameThing(u, w)));
    sites.push(...kept.map((w) => relocate(w)));
    if (kept.length < writes.length) sites.push(relocate({ kind: 'handle', key: nameOfFunction(helper) ?? '?', node: helper }));
  }
  return { sites, restores, unresolved, flows };
}

/** u（戻し）と w（書き込み）が同じものか（範囲は見ない） */
function sameThing(u: Event, w: Event): boolean {
  if (u.kind !== w.kind) return false;
  if (w.kind === 'setter') return u.key === w.key || (u.key === '*reset' && u.module !== undefined && u.module === w.module);
  if (w.kind === 'spy') return true;
  // 製品のオブジェクトの欄は、同じ欄か、それを含む欄（Object.assign(X, saved) は X の全部）を戻す
  if (w.kind === 'field') return u.key === w.key || w.key.startsWith(`${u.key}.`);
  // '*' は process.env の全部の名前を回す戻し（解けない名前の書き込みも戻す）。'?'（解けない戻し）は戻しに入らない
  return u.key === w.key || u.key === '*';
}

/** 戻しの無い場所 */
function unrestored(file: string, sf: ts.SourceFile, p?: Project): Array<{ file: string; site: string; line: number; kind: Kind; key: string }> {
  const { sites, restores, unresolved, flows } = analyze(file, sf, p);
  /**
   * finally が戻すのは、その try の中（catch も）と、同じ文の並びで try より前の文の場所のうち、その文と try の間の文に準備の段
   * （呼び出し・new・await・throw・yield・タグ付きテンプレート。中の関数の定義と、await の無い、ほかの差し替えの文は除く）が無いものだけ
   * （準備が投げると、finally は動かない）
   */
  const covers = (r: Restore, s: Event) => {
    if (r.viaFinally) {
      const t = r.scope as ts.TryStatement;
      const at = s.node;
      if (at.getStart() >= t.tryBlock.getStart() && at.end <= t.finallyBlock!.getStart()) return true;
      const list = (t.parent as Partial<ts.Block>).statements;
      const i = list ? list.indexOf(t) : -1;
      const from = list ? list.findIndex((st) => within(st, at)) : -1;
      if (from < 0 || from >= i) return false;
      let throws = false;
      let waits = false;
      const scan = (n: ts.Node) => {
        if (isFunctionLike(n) || ts.isClassLike(n)) return;
        if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isAwaitExpression(n) || ts.isThrowStatement(n) || ts.isYieldExpression(n) || ts.isTaggedTemplateExpression(n)) throws = true;
        if (ts.isAwaitExpression(n)) waits = true;
        ts.forEachChild(n, scan);
      };
      for (const st of list!.slice(from + 1, i)) {
        throws = waits = false;
        scan(st);
        // ほかの差し替え（この検査が数える書き込み）だけの文は、準備に数えない（差し替えが投げるのは書き方の誤りで、毎回その場で落ちる）
        if (throws && (waits || !sites.some((w) => within(st, w.node)))) return false;
      }
      return true;
    }
    return within(r.scope, s.node);
  };
  /** 受けたもの（と、その行き先）を、戻しの関数（finally なら、その finally）が使う */
  const bodyText = new Map<ts.Node, string>();
  const usedBy = (r: Restore, holder: string | undefined, depth = 0): boolean => {
    if (holder === undefined || depth > 3) return false;
    const name = holder.replace(/^array:/, '');
    if (!bodyText.has(r.body)) bodyText.set(r.body, r.body.getText());
    return nameRe(name).test(bodyText.get(r.body)!) || (flows.get(name) ?? []).some((next) => usedBy(r, next, depth + 1));
  };
  const matches = (r: Restore, s: Event): boolean => {
    if (s.kind === 'spy') return r.kind === 'spy' && (r.key === '*' || usedBy(r, s.holder));
    if (s.kind === 'handle') return r.kind === 'handle' && usedBy(r, s.holder);
    return sameThing(r, s);
  };
  const restored = (s: Event): boolean => restores.some((r) => matches(r, s) && covers(r, s)) || (s.via !== undefined && s.via.length > 0 && s.via.every(restored));
  return [...sites.filter((s) => !restored(s)), ...unresolved]
    .map((s) => ({ file, site: textOf(s.node), line: s.node.getSourceFile().getLineAndCharacterOfPosition(s.node.getStart()).line + 1, kind: s.kind, key: s.key }));
}

describe('試験が、あとのファイルに状態（偽の fetch・spyOn・set*ForTest・環境変数・時計・製品の状態）を残さない', () => {
  const files = [...new Bun.Glob('src/**/*.test.ts').scanSync({ cwd: ROOT })].sort();

  test('どの差し替えも、afterEach・afterAll・finally で戻す（許可の表は、ちょうど 1 か所に合う）', () => {
    expect(files.length).toBeGreaterThan(200);
    const parse = (file: string) => ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const first = files.map((file) => unrestored(file, parse(file)));
    // 環境変数の残りのあるファイル（名前を式で決める書き込み・戻しは、ここでは '?'）は、名前を型検査器でたどって数え直す。
    // そのファイルたちを 1 つのプログラムにする（import の先は読まない。名前の一覧は、そのファイルの中で決まること）
    const again = files.filter((_, i) => first[i]!.some((f) => f.kind === 'env'));
    const p = project(again, { noResolve: true });
    const found = files.flatMap((file, i) => (again.includes(file) ? unrestored(file, p.program.getSourceFile(join(ROOT, file))!, p) : first[i]!));
    const allowed = (f: (typeof found)[number]) => ALLOWED.some((a) => a.file === f.file && f.site.includes(a.anchor));
    expect(found.filter((f) => !allowed(f)).map((f) => `${f.file}:${f.line} ${f.kind} ${f.key}: ${f.site.slice(0, 100)}`)).toEqual([]);
    expect(ALLOWED.filter((a) => found.filter((f) => f.file === a.file && f.site.includes(a.anchor)).length !== 1).map((a) => `${a.file}: ${a.anchor}`)).toEqual([]);
  });

  test('数え方の見本: 戻さない形は落ち、戻す形は通る', () => {
    const leaks = (body: string) =>
      unrestored('src/x.test.ts', ts.createSourceFile('src/x.test.ts', `import { afterAll, afterEach, beforeEach, describe, mock, setSystemTime, spyOn, test } from 'bun:test';\nimport * as hts from './services/hts_model.js';\nimport { setHtsModelForTest as setModel, resetHtsDataForTest } from './services/hts_model.js';\nimport * as yahoo from './services/yahoo.js';\nimport { setQuotaEnabled } from './security/quota.js';\n${body}`, ts.ScriptTarget.Latest, true)).map((f) => `${f.kind} ${f.key}`);
    // 戻さない
    expect(leaks(`test('a', () => { globalThis.fetch = (async () => new Response('x')) as never; });`)).toEqual(['global fetch']);
    expect(leaks(`const g = globalThis; test('a', () => { (g as any)['fetch'] = 1; });`)).toEqual(['global fetch']);
    expect(leaks(`beforeEach(() => { hts['setHtsModelForTest'](() => 1 as never); });`)).toEqual(['setter setHtsModelForTest']);
    expect(leaks(`test('a', () => { setModel(undefined); });`)).toEqual([]);
    expect(leaks(`test('a', () => { setModel.call(null, () => 1 as never); });`)).toEqual(['setter setHtsModelForTest']);
    expect(leaks(`test('a', () => { spyOn(hts, 'x').mockResolvedValue(1); });`)).toEqual(['spy spy']);
    expect(leaks(`test('a', () => { process.env['SORA_X'] = '1'; delete process.env.SORA_Y; });`)).toEqual(['env SORA_X', 'env SORA_Y']);
    expect(leaks(`test('a', () => { Object.assign(process.env, { SORA_X: '1' }); });`)).toEqual(['env SORA_X']);
    // afterEach の describe の外は戻らない。試験の最後の戻しは、落ちたときに動かない。ほかの spy の戻しは、この spy を戻さない
    expect(leaks(`describe('d', () => { afterEach(() => { delete process.env.SORA_X; }); }); test('a', () => { process.env.SORA_X = '1'; });`)).toEqual(['env SORA_X']);
    expect(leaks(`test('a', () => { const s = spyOn(hts, 'x'); s.mockRestore(); });`)).toEqual(['spy spy']);
    expect(leaks(`let a: any; afterEach(() => a.mockRestore()); test('a', () => { a = spyOn(hts, 'x'); const b = spyOn(hts, 'y'); });`)).toEqual(['spy spy']);
    // 大域のオブジェクトの欄・時計・製品の状態を変える関数（7 回目の再監査）。元からある欄を消すのは戻しにならない
    expect(leaks(`test('a', () => { Date.now = () => 1; });`)).toEqual(['global Date.now']);
    expect(leaks(`test('a', () => { setSystemTime(new Date('2030-01-01')); });`)).toEqual(['setter setSystemTime']);
    expect(leaks(`afterEach(() => { delete (globalThis as any).fetch; }); test('a', () => { globalThis.fetch = (async () => new Response('x')) as never; });`)).toEqual(['global fetch', 'global fetch']);
    expect(leaks(`test('a', () => { yahoo.tripYahooBreaker(); setQuotaEnabled(false); });`)).toEqual(['setter src/services/yahoo.ts yahooBreakerTrippedAt', 'setter src/security/quota.ts enabled']);
    // finally の前に準備（呼び出し・await）があると、それが投げたとき finally は動かない
    expect(leaks(`test('a', async () => { process.env.SORA_X = '1'; await Promise.resolve(); try { } finally { delete process.env.SORA_X; } });`)).toEqual(['env SORA_X']);
    expect(leaks(`test('a', () => { globalThis.fetch = 1 as never; const s = Bun.serve({ port: 0, fetch: () => new Response('') }); try { } finally { s.stop(); globalThis.fetch = real; } });`)).toEqual(['global fetch']);
    // 戻す関数を返しても、呼び出した側が戻さなければ落ちる
    expect(leaks(`function withEnv() { process.env.SORA_X = '1'; return () => { delete process.env.SORA_X; }; } test('a', () => { const undo = withEnv(); });`)).toEqual(['handle withEnv']);
    // 戻す
    expect(leaks(`const real = globalThis.fetch; afterEach(() => { globalThis.fetch = real; }); test('a', () => { globalThis.fetch = (async () => new Response('x')) as never; });`)).toEqual([]);
    expect(leaks(`afterAll(() => resetHtsDataForTest()); beforeEach(() => { hts.setHtsModelForTest(() => 1 as never); });`)).toEqual([]);
    expect(leaks(`const spies: Array<{ mockRestore(): void }> = []; afterEach(() => { for (const s of spies.splice(0)) s.mockRestore(); }); test('a', () => { spies.push(spyOn(hts, 'x')); });`)).toEqual([]);
    expect(leaks(`const cleanups: Array<() => void> = []; afterEach(() => { while (cleanups.length) cleanups.pop()!(); }); test('a', () => { const s = spyOn(hts, 'x'); cleanups.push(() => s.mockRestore()); });`)).toEqual([]);
    expect(leaks(`afterAll(() => mock.restore()); test('a', () => { spyOn(hts, 'x'); });`)).toEqual([]);
    expect(leaks(`function restoreEnv() { delete process.env.SORA_X; } afterEach(restoreEnv); test('a', () => { process.env.SORA_X = '1'; });`)).toEqual([]);
    expect(leaks(`test('a', async () => { process.env.SORA_X = '1'; try { await 0; } finally { delete process.env.SORA_X; } });`)).toEqual([]);
    expect(leaks(`test('a', async () => { await Promise.resolve(); const n = 1; try { process.env.SORA_X = String(n); await 0; } finally { delete process.env.SORA_X; } });`)).toEqual([]);
    expect(leaks(`test('a', () => { const s = spyOn(hts, 'x'); const t = spyOn(hts, 'y').mockReturnValue(1 as never); try { } finally { s.mockRestore(); t.mockRestore(); } });`)).toEqual([]);
    expect(leaks(`test('a', () => { const real = Date.now; Date.now = () => 1; try { } finally { Date.now = real; } });`)).toEqual([]);
    expect(leaks(`afterEach(() => setSystemTime()); test('a', () => { setSystemTime(new Date('2030-01-01')); });`)).toEqual([]);
    expect(leaks(`afterEach(() => yahoo.resetYahooBreaker()); test('a', () => { yahoo.tripYahooBreaker(); try { setQuotaEnabled(false); } finally { setQuotaEnabled(true); } });`)).toEqual([]);
    expect(leaks(`const stub = () => spyOn(hts, 'x'); test('a', () => { const s = stub(); try { } finally { s.mockRestore(); } });`)).toEqual([]);
    expect(leaks(`function withEnv() { process.env.SORA_X = '1'; return () => { delete process.env.SORA_X; }; } test('a', () => { const undo = withEnv(); try { } finally { undo(); } });`)).toEqual([]);
    expect(leaks(`const setup = () => withEnv(); function withEnv() { process.env.SORA_X = '1'; return () => { delete process.env.SORA_X; }; } test('a', () => { const restore = setup?.() ?? (() => {}); try { } finally { restore(); } });`)).toEqual([]);
    expect(leaks(`function fake() { const real = globalThis.fetch; globalThis.fetch = 1 as never; return { restore: () => { globalThis.fetch = real; } }; } let restore: (() => void) | undefined; afterEach(() => restore?.()); test('a', () => { const f = fake(); restore = f.restore; });`)).toEqual([]);
    // 製品のモジュールから import したオブジェクトの欄（8 回目の再監査）。同じ欄か、Object.assign でオブジェクトの全部を戻す。試験の部品の欄は数えない
    const probe = `import { limits, probe } from './browser/x.js';\nimport { fixture } from './test_fixtures/y.js';\n`;
    expect(leaks(`${probe}beforeEach(() => { limits.maxBytes = 1; Object.assign(probe, { uid: () => 0 }); delete probe.reap; Object.defineProperty(probe, 'cap', { value: 1 }); hts.state.n = 1; fixture.asked = []; });`)).toEqual(['field src/browser/x.ts limits.maxBytes', 'field src/browser/x.ts probe.uid', 'field src/browser/x.ts probe.reap', 'field src/browser/x.ts probe.cap', 'field src/services/hts_model.ts state.n']);
    expect(leaks(`${probe}const prev = limits.maxBytes; afterEach(() => { limits.other = 2; }); test('a', () => { limits.maxBytes = 1; });`)).toEqual(['field src/browser/x.ts limits.maxBytes']);
    expect(leaks(`${probe}const prev = limits.maxBytes; const saved = { ...probe }; afterEach(() => { limits.maxBytes = prev; Object.assign(probe, saved); }); test('a', () => { limits.maxBytes = 1; probe.uid = () => 0; Object.assign(probe, { reap: 1 }); });`)).toEqual([]);
    expect(leaks(`${probe}test('a', () => { const prev = limits.maxBytes; limits.maxBytes = 1; try { } finally { limits.maxBytes = prev; } });`)).toEqual([]);
  });

  test('名前を式で決める環境変数の戻しは、回す一覧の名前だけを戻し、解けない一覧は落ちる（見本のファイル）', () => {
    const file = 'src/test_fixtures/state_leak_env_loops.ts';
    const p = project([file], { noResolve: true });
    const sf = p.program.getSourceFile(join(ROOT, file))!;
    const expected = sf.text.split('\n').flatMap((line, i) => [...line.matchAll(/漏れ: (.+)$/g)].map((m) => `${i + 1} ${m[1]}`));
    expect(expected.length).toBe(3);
    expect(unrestored(file, sf, p).map((f) => `${f.line} ${f.kind} ${f.key}`)).toEqual(expected);
    // 型検査器が無いと、名前を式で決める書き込みは解けない（'?'）
    expect(unrestored(file, ts.createSourceFile(file, sf.text, ts.ScriptTarget.Latest, true)).some((f) => f.key === '?')).toBe(true);
  });
});
