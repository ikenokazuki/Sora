// src/static_saved_cookie_scheme.test.ts が子プロセスで走らせる（wreq-js の native は、起動時の SSL_CERT_FILE を読むので、テスト用の CA を親が渡す）。
// 保存した Cookie を、静的な取得が平文の http と https でどう送るかと、セッションを閉じたあとの保存の中身を出す
import { dbGetTenantCookies, dbSaveTenantCookies } from '../../db.js';
import { closeHttpSession } from '../../http_fetcher.js';
import { scrapeUrl } from '../../scraper.js';

const dir = new URL('.', import.meta.url).pathname;
const seen: Record<string, string> = {};
const body = `<!doctype html><html><body><main><p>${'本文です。'.repeat(20)}</p></main></body></html>`;
let plainPort = 0;
const respond = (req: Request) => {
  const path = new URL(req.url).pathname;
  seen[path] = req.headers.get('cookie') ?? '';
  if (path === '/to-http') return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${plainPort}/after-downgrade` } });
  return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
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
const sorted = (header: string | undefined) => (header ?? '').split('; ').filter(Boolean).sort();
console.log(`RESULT ${JSON.stringify({ http: sorted(seen['/plain-http']), https: sorted(seen['/tls']), downgraded: sorted(seen['/after-downgrade']), saved, errors })}`);
tls.stop(true);
plain.stop(true);
process.exit(0);
