import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { closeSharedBrowser, resolveChromiumPath } from './browser_engine.js';
import { dbGetTenantCookies, dbSaveTenantCookies, type PersistedCookie } from './db.js';
import { scrapeUrl } from './scraper.js';

// ブラウザは、開いたページの Cookie を保存し、次に開くときに戻す。戻すのに要る属性（secure・path・sameSite）を保存し、
// Chromium が受け付けない形の Cookie（属性の無い前の行、接頭辞の決まりに合わない呼び出し側の Cookie）は、受け付ける形にして戻す。
// 1 つが受け付けられなくても、ほかの Cookie は戻す（これまでは、1 回の setCookie で全部まとめて失敗し、黙って全部落ちていた）
const text = `<main><h1>見出し</h1><p>${'本文です。'.repeat(40)}</p></main>`;
const page = (script = '') => new Response(`<!doctype html><html><head><title>t</title></head><body>${text}<script>${script}</script></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });

describe.skipIf(!resolveChromiumPath())('保存した Cookie と呼び出し側の Cookie をブラウザに戻す', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  const seen: Array<{ path: string; cookie: string }> = [];
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  const cookieAt = (path: string) => seen.findLast((s) => s.path === path)?.cookie ?? '';
  const open = (tenantId: string, path: string, cookies?: Parameters<typeof scrapeUrl>[0]['cookies']) => scrapeUrl({ tenantId, url: `${base}${path}`, mode: 'browser', noCache: true, cookies });

  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        seen.push({ path, cookie: req.headers.get('cookie') ?? '' });
        if (path === '/set-prefixed') return page("document.cookie = '__Host-sess=1; Secure; Path=/'; document.cookie = 'plain=1; Path=/';");
        if (path.startsWith('/echo')) return page();
        return new Response('', { status: 404 });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    server.stop(true);
    await closeSharedBrowser();
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
  });

  test('__Host- の Cookie を置くサイトでも、保存した Cookie を全部戻す。secure・path を保存する', async () => {
    const tenant = 'name:saved-cookies-prefixed';
    await open(tenant, '/set-prefixed');
    const saved = dbGetTenantCookies(tenant, '127.0.0.1') ?? [];
    expect(saved.find((c) => c.name === '__Host-sess')).toMatchObject({ secure: true, path: '/' });
    await open(tenant, '/echo-prefixed');
    expect(cookieAt('/echo-prefixed')).toContain('plain=1');
    expect(cookieAt('/echo-prefixed')).toContain('__Host-sess=1');
  }, 60_000);

  test('属性の無い前の行・静的な取得が保存した行（sameSite が小文字）も戻す', async () => {
    const tenant = 'name:saved-cookies-old-rows';
    const rows: PersistedCookie[] = [
      { name: '__Host-old', value: '1', domain: '127.0.0.1' },
      { name: '__Secure-old', value: '2', domain: '127.0.0.1' },
      { name: 'plain', value: '3', domain: '127.0.0.1' },
      { name: 'lax', value: '4', domain: '127.0.0.1', path: '/', secure: false, httpOnly: false, sameSite: 'lax' },
    ];
    dbSaveTenantCookies(tenant, '127.0.0.1', rows);
    await open(tenant, '/echo-old');
    for (const pair of ['__Host-old=1', '__Secure-old=2', 'plain=3', 'lax=4']) expect(cookieAt('/echo-old')).toContain(pair);
  }, 60_000);

  test('受け付けられない Cookie が 1 つあっても、ほかの保存した Cookie は戻す', async () => {
    const tenant = 'name:saved-cookies-invalid';
    dbSaveTenantCookies(tenant, '127.0.0.1', [{ name: 'ok', value: '1', domain: '127.0.0.1' }, { name: 'bad', value: '2', domain: '127.0.0.1', path: 'no-slash' }]);
    const result = await open(tenant, '/echo-invalid');
    expect(result.content).toContain('本文です');
    expect(cookieAt('/echo-invalid')).toContain('ok=1');
  }, 60_000);

  test('呼び出し側の sameSite: "None"（secure なし）と、path が / でない __Host- の Cookie も、静的な取得と同じく送る', async () => {
    await open('name:caller-cookies', '/echo-samesite', [{ name: 'sid', value: 'v', sameSite: 'None' }]);
    expect(cookieAt('/echo-samesite')).toContain('sid=v');
    const result = await open('name:caller-cookies', '/echo-host-path', [{ name: '__Host-sid', value: 'v', path: '/x' }]);
    expect(result.content).toContain('本文です');
    expect(cookieAt('/echo-host-path')).toContain('__Host-sid=v');
  }, 60_000);
});
