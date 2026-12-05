// src/static_saved_cookie_scheme.test.ts が子プロセスで走らせる（wreq-js の native は、起動時の SSL_CERT_FILE を読むので、テスト用の CA を親が渡す）。
// 保存した Cookie を、静的な取得が平文の http と https でどう送るかと、セッションを閉じたあとの保存の中身を出す。
// 引数 --no-wreq では、wreq-js を読めなくして、標準の fetch の代わりのセッション（NativeFetchSession）で同じことをする
if (process.argv.includes('--no-wreq')) {
  Bun.plugin({ name: 'no-wreq', setup: (build) => { build.onLoad({ filter: /node_modules\/wreq-js\// }, () => { throw new Error('wreq-js は使えない（テスト）'); }); } });
}
const { dbGetTenantCookies, dbSaveTenantCookies } = await import('../../db.js');
const { closeHttpSession } = await import('../../http_fetcher.js');
const { scrapeUrl } = await import('../../scraper.js');

const dir = new URL('.', import.meta.url).pathname;
const seen: Record<string, string> = {};
const body = `<!doctype html><html><body><main><p>${'本文です。'.repeat(20)}</p></main></body></html>`;
let plainPort = 0;
const respond = (req: Request) => {
  const path = new URL(req.url).pathname;
  seen[path] = req.headers.get('cookie') ?? '';
  if (path === '/to-http') return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${plainPort}/after-downgrade` } });
  if (path === '/cred-to-http') {
    return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${plainPort}/after-cred`, 'set-cookie': 'sid=SECRET; Secure; Path=/' } });
  }
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
  if (path === '/resecure') {
    // 戻した Cookie と同じ値で、属性（Secure・期限）を付け直す。新しい secure の Cookie も出す
    headers.append('set-cookie', 're=1; Secure; Max-Age=86400; Path=/');
    headers.append('set-cookie', 'fresh=9; Secure; Max-Age=86400; Path=/');
  }
  return new Response(body, { headers });
};
const tls = Bun.serve({ port: 0, hostname: '127.0.0.1', tls: { cert: Bun.file(`${dir}leaf.pem`), key: Bun.file(`${dir}leaf.key`) }, fetch: respond });
const plain = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: respond });
plainPort = Number(plain.port);

const tenant = 'name:saved-cookie-scheme';
dbSaveTenantCookies(tenant, '127.0.0.1', [
  { name: 'sec', value: '1', domain: '127.0.0.1', path: '/', secure: true, httpOnly: false },
  { name: '__Secure-old', value: '2', domain: '127.0.0.1' }, // 属性を保存していなかった前の行
  { name: 'plain', value: '3', domain: '127.0.0.1' },
]);
const errors: string[] = [];
for (const url of [`http://127.0.0.1:${plain.port}/plain-http`, `https://127.0.0.1:${tls.port}/tls`, `https://127.0.0.1:${tls.port}/to-http`]) {
  await scrapeUrl({ tenantId: tenant, url, mode: 'fast', noCache: true }).catch((error: Error) => errors.push(error.message));
}
await closeHttpSession('127.0.0.1', tenant);
const saved = (dbGetTenantCookies(tenant, '127.0.0.1') ?? []).map((c) => `${c.name}:${c.secure === true}`).sort();

// サーバーが付け直した属性は、閉じるときに保存する（保存していた古い属性に戻さない）
const refreshTenant = 'name:saved-cookie-refresh';
dbSaveTenantCookies(refreshTenant, '127.0.0.1', [{ name: 're', value: '1', domain: '127.0.0.1', path: '/', secure: false, httpOnly: false, expiresAtMs: Date.now() + 60_000 }]);
await scrapeUrl({ tenantId: refreshTenant, url: `https://127.0.0.1:${tls.port}/resecure`, mode: 'fast', noCache: true }).catch((error: Error) => errors.push(error.message));
await closeHttpSession('127.0.0.1', refreshTenant);
const lifetime = (ms?: number) => (ms === undefined ? 'session' : ms - Date.now() > 3_600_000 ? 'long' : 'short');
const refreshed = (dbGetTenantCookies(refreshTenant, '127.0.0.1') ?? []).map((c) => `${c.name}:${c.secure === true}:${lifetime(c.expiresAtMs)}`).sort();

// 資格情報つきの取得（http と https で同じセッション）で、https で受けた secure の Cookie を、平文の http への転送で送らない
await scrapeUrl({ tenantId: 'name:cred-downgrade', url: `https://127.0.0.1:${tls.port}/cred-to-http`, mode: 'fast', noCache: true, headers: { Authorization: 'Bearer test' } })
  .catch((error: Error) => errors.push(error.message));

const sorted = (header: string | undefined) => (header ?? '').split('; ').filter(Boolean).sort();
console.log(`RESULT ${JSON.stringify({
  http: sorted(seen['/plain-http']), https: sorted(seen['/tls']), downgraded: sorted(seen['/after-downgrade']), saved, refreshed,
  credDowngraded: seen['/after-cred'] === undefined ? null : sorted(seen['/after-cred']), errors,
})}`);
tls.stop(true);
plain.stop(true);
process.exit(0);
