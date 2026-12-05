import { expect, test } from 'bun:test';
import { join } from 'node:path';

// 静的な取得のセッションの池は、保存した Cookie をジャーに戻す。ジャー（wreq-js）は secure などの属性を持てないので、
// 平文の http の要求には、secure の Cookie（属性の無い前の行は __Secure-・__Host- の名前）を戻さない（http と https のセッションを分ける）。
// https では、これまでどおり全部を送る（ボット確認を通った Cookie の使い回し）。https の 証明書は、テスト用の CA（test_fixtures/tls）
test('保存した secure の Cookie は、平文の http（https からの転送のあとも）では送らず、https では送る。保存からは落とさない', async () => {
  const fixtures = join(import.meta.dir, 'test_fixtures', 'tls');
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SSL_CERT_|SORA_FETCH_TRUST_STORE|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)/i.test(k)));
  const proc = Bun.spawn([process.execPath, join(fixtures, 'saved_cookie_scheme_child.ts')], {
    env: { ...base, NODE_ENV: 'test', SORA_DB_PATH: ':memory:', SSL_CERT_FILE: join(fixtures, 'ca.pem'), SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  expect(line, out).toBeDefined();
  const result = JSON.parse(line!.slice('RESULT '.length));
  expect(result.errors).toEqual([]);
  expect(result.http).toEqual(['plain=3']);
  expect(result.https).toEqual(['__Secure-old=2', 'plain=3', 'sec=1']);
  expect(result.downgraded).toEqual(['plain=3']);
  expect(result.saved).toEqual(['__Secure-old:false', 'plain:false', 'sec:true']);
}, 60_000);
