import { expect, test } from 'bun:test';
import { join } from 'node:path';

// 静的な取得のセッションの池は、保存した Cookie をジャーに戻す。ジャーには secure などの属性を戻せないので、
// 平文の http の要求には、secure の Cookie（属性の無い前の行は __Secure-・__Host- の名前）を戻さない（http と https のセッションを分ける）。
// https では、これまでどおり全部を送る（ボット確認を通った Cookie の使い回し）。https の 証明書は、テスト用の CA（test_fixtures/tls）。
// wreq-js を読めないときの代わりのセッション（標準の fetch）でも、同じに動く
const fixtures = join(import.meta.dir, 'test_fixtures', 'tls');

async function runChild(args: string[]) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SSL_CERT_|NODE_EXTRA_CA_CERTS|SORA_FETCH_TRUST_STORE|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)/i.test(k)));
  const proc = Bun.spawn([process.execPath, join(fixtures, 'saved_cookie_scheme_child.ts'), ...args], {
    env: {
      ...base, NODE_ENV: 'test', SORA_DB_PATH: ':memory:', SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true',
      SSL_CERT_FILE: join(fixtures, 'ca.pem'), // wreq-js
      NODE_EXTRA_CA_CERTS: join(fixtures, 'ca.pem'), // 標準の fetch（代わりのセッション）
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  expect(line, out).toBeDefined();
  return JSON.parse(line!.slice('RESULT '.length));
}

for (const [label, args] of [['wreq-js', []], ['wreq-js が無いときの代わりのセッション', ['--no-wreq']]] as const) {
  test(`${label}: 保存した secure の Cookie は、平文の http（https からの転送のあとも）では送らず、https では送る。保存からは落とさない。付け直した属性を保存する`, async () => {
    const result = await runChild([...args]);
    expect(result.errors).toEqual([]);
    expect(result.http).toEqual(['plain=3']);
    expect(result.https).toEqual(['__Secure-old=2', 'plain=3', 'sec=1']);
    expect(result.downgraded).toEqual(['plain=3']);
    expect(result.saved).toEqual(['__Secure-old:false', 'plain:false', 'sec:true']);
    // 同じ値で Secure と長い期限を付け直した Cookie と、https で受けた新しい secure の Cookie は、その属性で保存する
    expect(result.refreshed).toEqual(['fresh:true:long', 're:true:long']);
    // 資格情報つきの取得の、https で受けた secure の Cookie は、平文の http への転送で送らない
    expect(result.credDowngraded).toEqual([]);
  }, 60_000);
}
