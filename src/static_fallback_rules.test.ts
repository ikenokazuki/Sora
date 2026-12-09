import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import ts from 'typescript';
import { project } from './test_fixtures/ast_calls.js';

/**
 * wreq-js を読めないときの代わりのセッション（標準の fetch）が、本体（wreq-js）の決まりに従うことの検査（v5 の前の 4 回目・5 回目の再監査と同じ種類）。
 *
 * 1. 型検査器（test_fixtures/ast_calls.ts）で、静的な取得のセッションに渡す設定（wreq-js の `createSession(…)` の欄）と、要求ごとの設定
 *    （UniversalHttpSession の `fetch(url, …)` の欄）と、代わりのセッションが Bun の `fetch(url, …)` に渡す欄（http_fetcher.ts の中の大域の fetch）を
 *    全部数える。欄は、オブジェクトの欄・`...(条件 ? { 欄 } : {})` の中の欄・変数を広げた `...x` と変数で渡した引数（その型の欄。型が any なら `...x` の字）。
 *    欄ごとに、下の OPTIONS に、両方のセッションで動かす場面か、守る必要の無い理由を書く。新しい欄は、OPTIONS に足すまで落ちる。
 * 2. 場面は、同じ取得（fetchWithSafeRedirects）を、wreq-js ありと無しの子プロセスで 1 回ずつ動かし、決まりのとおりかを確かめる
 *    （運用者のプロキシを通る・直接つながない・名前を解決できなければつながない・運用者の選んだ root 以外で検証しない・
 *    root を選ばなくても、信頼されない証明書は通さない）。
 * Cookie の属性は src/saved_cookie_roundtrip.test.ts が、両方のセッションで確かめる。
 */

const fixtures = join(import.meta.dir, 'test_fixtures');

type Case = 'proxy' | 'proxy-list' | 'proxy-unresolvable-name' | 'proxy-socks5' | 'dns-fail-closed' | 'trust-store-untrusted' | 'trust-store-trusted' | 'untrusted-default';
/** 「呼び出し 欄」→ 場面か、守る必要の無い理由 */
const OPTIONS: Record<string, Case[] | { reason: string }> = {
  'createSession browser': { reason: 'TLS・HTTP/2 の名乗り（指紋）だけ。標準の fetch は持たず、安全の決まりではない' },
  'createSession os': { reason: '同上（名乗る OS）' },
  'createSession emulation': { reason: '同上（ヘッダーの順序と既定の Accept-Language。代わりのセッションは Accept-Language を自分で足す）' },
  'createSession trustStore': ['trust-store-untrusted', 'trust-store-trusted', 'untrusted-default'],
  'createSession proxy': ['proxy', 'proxy-list', 'proxy-unresolvable-name', 'proxy-socks5', 'dns-fail-closed'],
  'session.fetch method': { reason: '標準の fetch に、そのまま渡す（NativeFetchSession.fetch の ...init）' },
  'session.fetch headers': { reason: '同上（Cookie と既定の User-Agent・Accept-Language だけを足す）' },
  'session.fetch redirect': { reason: '同上（manual。転送は fetchWithSafeRedirects がたどる）' },
  'session.fetch signal': { reason: '同上（時間切れ・中止）' },
  'session.fetch ...init': { reason: '池のセッションの包み（acquireHttpSession）が、取得の側の欄（上の 4 行）を、そのまま渡す' },
  // 代わりのセッション（NativeFetchSession）が Bun の fetch に渡す欄。TLS の検証を変える欄（tls など）は、ここに無いので落ちる
  'fetch ...init': { reason: 'session.fetch の欄（上の行）を、そのまま渡す' },
  'fetch headers': { reason: '取得の側の headers に、Cookie と既定の User-Agent・Accept-Language を足したもの' },
  'fetch proxy': ['proxy', 'proxy-list', 'proxy-unresolvable-name', 'proxy-socks5', 'dns-fail-closed'],
};

/** 静的な取得のセッションに渡す設定の欄（「呼び出し 欄」） */
function optionKeys(): string[] {
  const p = project();
  const { checker } = p;
  const keys: string[] = [];
  /** 渡す値の欄。オブジェクトの欄、`...(条件 ? { 欄 } : {})` の中の欄、変数（広げたものも）はその型の欄（型が any なら字） */
  const fields = (label: string, e: ts.Expression | undefined, spread: string) => {
    if (!e) return;
    if (ts.isParenthesizedExpression(e)) return fields(label, e.expression, spread);
    if (ts.isConditionalExpression(e)) {
      fields(label, e.whenTrue, spread);
      fields(label, e.whenFalse, spread);
      return;
    }
    if (ts.isObjectLiteralExpression(e)) {
      for (const prop of e.properties) {
        if (ts.isSpreadAssignment(prop)) fields(label, prop.expression, '...');
        else if (prop.name) keys.push(`${label} ${prop.name.getText()}`);
      }
      return;
    }
    const type = checker.getTypeAtLocation(e);
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return void keys.push(`${label} ${spread}${e.getText()}`);
    for (const prop of checker.getPropertiesOfType(type)) keys.push(`${label} ${prop.name}`);
  };
  const args = (node: ts.Node) => (ts.isCallExpression(node) ? node.arguments : undefined);
  // wreq-js のセッションを作る（mod.createSession）
  for (const s of p.methodCalls(['createSession'])) if (s.kind !== 'value') fields('createSession', args(s.node)?.[0], '...');
  // 静的な取得のセッションへの要求（UniversalHttpSession の fetch）
  for (const s of p.methodCalls(['fetch'])) {
    if (/UniversalHttpSession|NativeFetchSession/.test(s.receiverType) && s.kind !== 'value') fields('session.fetch', args(s.node)?.[1], '...');
  }
  // 代わりのセッションが使う Bun の fetch（http_fetcher.ts の中の大域の fetch。値として渡す・別名もここで落ちる）
  for (const s of p.references({ global: 'fetch' })) {
    if (s.file !== 'src/http_fetcher.ts') continue;
    if (s.kind === 'call') fields('fetch', args(s.node)?.[1], '...');
    else keys.push(`fetch (${s.kind}) ${s.text}`);
  }
  return [...new Set(keys)];
}

describe('代わりのセッションが守る設定の一覧', () => {
  test('静的な取得のセッションに渡す設定の欄は、すべて OPTIONS にある（場面か理由）。OPTIONS のどの行も、コードの欄に当たる', () => {
    const keys = optionKeys();
    expect(keys.filter((k) => !(k in OPTIONS))).toEqual([]);
    expect(Object.keys(OPTIONS).filter((k) => !keys.includes(k))).toEqual([]);
  });
});

/** 場面ごとの、両方のセッションで同じ決まり（jar ごとに違うときは wreq・native） */
type Expect = { outcome: RegExp; proxy?: number; target?: number };
const EXPECT: Record<Case, Expect | { wreq: Expect; native: Expect }> = {
  // 運用者のプロキシ（SORA_PROXY_URL・SORA_PROXY_LIST）を通る。宛先には直接つながない
  proxy: { outcome: /^ok 200 via proxy$/, proxy: 1, target: 0 },
  'proxy-list': { outcome: /^ok 200 via proxy$/, proxy: 1, target: 0 },
  // プロキシを通すときは、名前の解決はプロキシがする（手元で解決できなくても、プロキシに頼む）
  'proxy-unresolvable-name': { outcome: /^ok 200 via proxy$/, proxy: 1, target: 0 },
  // 標準の fetch が使えない方式（SOCKS5）のプロキシでも、直接つながない（wreq-js はプロキシにつなぐ。ここでは偽の受け口が切る）
  'proxy-socks5': { wreq: { outcome: /^error/, proxy: 1, target: 0 }, native: { outcome: /^error: .*SOCKS/, proxy: 0, target: 0 } },
  // プロキシを通さないときは、手元で解決できない名前には、つながない
  'dns-fail-closed': { outcome: /^error/, proxy: 0, target: 0 },
  // 運用者が選んだ root（SORA_FETCH_TRUST_STORE=defaultPaths の SSL_CERT_FILE）が信頼しない証明書は、ほかの root（Bun の NODE_EXTRA_CA_CERTS）で通さない
  'trust-store-untrusted': { outcome: /^error/, target: 0 },
  // 標準の fetch は、選んだ root で検証できないので、https を断る（文で理由を言う）
  'trust-store-trusted': { wreq: { outcome: /^ok 200 from target$/, target: 1 }, native: { outcome: /^error: .*SORA_FETCH_TRUST_STORE/, target: 0 } },
  // root を選ばない（既定）とき、どの root も信頼しない証明書（テスト用の CA）は、どちらのセッションでも通さない（検証をやめない）
  'untrusted-default': { outcome: /^error/, target: 0 },
};

const CASE_ENV: Partial<Record<Case, Record<string, string>>> = {
  'trust-store-untrusted': { SORA_FETCH_TRUST_STORE: 'defaultPaths', SSL_CERT_FILE: join(fixtures, 'tls', 'emsign_ecc_root_ca_g3.pem'), NODE_EXTRA_CA_CERTS: join(fixtures, 'tls', 'ca.pem') },
  'trust-store-trusted': { SORA_FETCH_TRUST_STORE: 'defaultPaths', SSL_CERT_FILE: join(fixtures, 'tls', 'ca.pem'), NODE_EXTRA_CA_CERTS: join(fixtures, 'tls', 'ca.pem') },
};

async function runCase(kase: Case, jar: 'wreq' | 'native'): Promise<{ outcome: string; proxy: number; target: number }> {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SSL_CERT_|NODE_EXTRA_CA_CERTS|SORA_FETCH_TRUST_STORE|SORA_PROXY_|SORA_EGRESS_|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)/i.test(k)));
  const proc = Bun.spawn([process.execPath, join(fixtures, 'static_rules_child.ts'), kase, ...(jar === 'native' ? ['--no-wreq'] : [])], {
    env: { ...base, NODE_ENV: 'test', SORA_DB_PATH: ':memory:', SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true', ...CASE_ENV[kase] },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  expect(line, `${out}\n${err}`).toBeDefined();
  return JSON.parse(line!.slice('RESULT '.length));
}

describe('静的な取得の決まりを、wreq-js ありと、無いときの代わりのセッションで 1 回ずつ', () => {
  test('どちらのセッションでも、場面ごとの決まりのとおり', async () => {
    const cases = [...new Set(Object.values(OPTIONS).flatMap((v) => (Array.isArray(v) ? v : [])))];
    expect([...cases].sort() as string[]).toEqual(Object.keys(EXPECT).sort());
    const runs = await Promise.all(cases.flatMap((kase) => (['wreq', 'native'] as const).map(async (jar) => ({ kase, jar, result: await runCase(kase, jar) }))));
    const wrong: string[] = [];
    for (const { kase, jar, result } of runs) {
      const rule = EXPECT[kase];
      const want = 'wreq' in rule ? rule[jar] : rule;
      const ok = want.outcome.test(result.outcome) && (want.proxy === undefined || want.proxy === result.proxy) && (want.target === undefined || want.target === result.target);
      if (!ok) wrong.push(`${kase} (${jar}): ${JSON.stringify(result)}`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);
});
