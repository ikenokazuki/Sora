import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { closeSharedBrowser, resolveChromiumPath } from './browser_engine.js';
import { getActiveSessionCount } from './browser_session.js';
import * as cache from './cache.js';
import { createMcpServer } from './mcp.js';
import { browserRoutes } from './routes/browser.js';
import { scrapeRoutes } from './routes/scrape.js';
import { scrapeUrl } from './scraper.js';
import { failureOf, within } from './test_fixtures/wait.js';

// ブラウザの移動が通信の段階で失敗したら（つながらない・Sora の守りが断った）、Chrome の誤りの画面を本文として返さず、
// mode: "fast" と同じく失敗にする。誤りの画面は、共有のキャッシュにも入れない
afterAll(closeSharedBrowser);

describe.skipIf(!resolveChromiumPath())('ブラウザの移動の失敗', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  let setToCache: ReturnType<typeof spyOn<typeof cache, 'setToCache'>>;
  beforeEach(() => {
    setToCache = spyOn(cache, 'setToCache');
  });
  afterEach(() => {
    setToCache.mockRestore();
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
  });

  test('つながらないポートは、mode: "browser" でも失敗し、キャッシュに入れない', async () => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') });
    const port = closed.port;
    closed.stop(true);
    const url = `http://127.0.0.1:${port}/article`;
    const error = await within(30_000, failureOf(scrapeUrl({ tenantId: 'legacy', url, mode: 'browser' })));
    expect(error?.message).toContain('ERR_CONNECTION_REFUSED');
    expect(setToCache.mock.calls.filter(([key]) => String(key).includes('/article'))).toEqual([]);
  }, 40_000);

  test('Sora の守りが断ったホストは、mode: "fast" と同じ 403 SSRF_BLOCKED（REST）', async () => {
    delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    const internal = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(`<!doctype html><p>${'internal page. '.repeat(20)}</p>`, { headers: { 'content-type': 'text/html' } }) });
    try {
      for (const mode of ['fast', 'browser']) {
        const res = await scrapeRoutes.request('/scrape', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: `http://127.0.0.1:${internal.port}/`, mode }) });
        const body = (await res.json()) as { code?: string };
        expect(res.status, mode).toBe(403);
        expect(body.code, mode).toBe('SSRF_BLOCKED');
      }
    } finally {
      internal.stop(true);
    }
  }, 40_000);
});

// goto のあとの移動（JavaScript の location・meta refresh）が通信の段階で失敗したときも、Chrome の誤りの画面を本文にしない
describe.skipIf(!resolveChromiumPath())('ページを開いたあとの移動の失敗', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let setToCache: ReturnType<typeof spyOn<typeof cache, 'setToCache'>>;
  const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  beforeEach(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') });
    const gone = `http://127.0.0.1:${closed.port}/gone`;
    closed.stop(true);
    const page = (head: string, extra = '') => new Response(`<!doctype html><html><head><title>t</title>${head}</head><body><p>${'本文です。'.repeat(60)}</p>${extra}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/js-redirect') return page('', `<script>location.replace('${gone}')</script>`);
        if (path === '/meta-refresh') return page(`<meta http-equiv="refresh" content="0;url=${gone}">`);
        return page('');
      },
    });
    base = `http://127.0.0.1:${server.port}`;
    setToCache = spyOn(cache, 'setToCache');
  });
  afterEach(() => {
    setToCache.mockRestore();
    server.stop(true);
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
  });

  test('scrape（mode: "browser"）は失敗にし、キャッシュに入れない', async () => {
    for (const path of ['/js-redirect', '/meta-refresh']) {
      const error = await within(30_000, failureOf(scrapeUrl({ tenantId: 'legacy', url: `${base}${path}`, mode: 'browser' })));
      expect(error?.message, path).toContain('ERR_CONNECTION_REFUSED');
      expect(setToCache.mock.calls.filter(([key]) => String(key).includes(path))).toEqual([]);
    }
  }, 60_000);

  test('browser_action（REST）も、誤りの画面を本文にせず失敗にする。失敗した呼び出しが作ったセッションは残さない', async () => {
    const sessions = getActiveSessionCount();
    const bodies = [{ url: `${base}/js-redirect` }, { url: `${base}/meta-refresh`, createSession: true }, { url: `${base}/js-redirect`, sessionId: 'sess_navfail', createSession: true }];
    for (const body of bodies) {
      const res = await browserRoutes.request('/browser/action', post(body));
      const json = (await res.json()) as { code?: string; error?: string; sessionId?: string };
      expect(res.status, body.url).toBe(500);
      expect(json.code).toBe('BROWSER_ERROR');
      expect(json.error).toContain('ERR_CONNECTION_REFUSED');
      // 失敗の応答は sessionId を返さない。作ったセッションを残すと、閉じられないまま 5 分、利用者の枠を使う
      expect([json.sessionId, getActiveSessionCount()]).toEqual([undefined, sessions]);
    }
  }, 60_000);
});

// Sora の守りが断った宛先（名前を引けない宛先など）を、browser_action も /scrape と同じく 403 SSRF_BLOCKED にする（MCP は同じ文）
describe.skipIf(!resolveChromiumPath())('browser_action で Sora が断った宛先', () => {
  const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'SORA_FETCH_ALLOW_PRIVATE_NETWORK'];
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = Object.fromEntries(proxyKeys.map((key) => [key, process.env[key]]));
    // 名前をブラウザが手元で引く形（プロキシなし）。この試験は外へ出られない場所で動かす
    for (const key of proxyKeys) delete process.env[key];
  });
  afterEach(() => {
    for (const key of proxyKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  const url = 'http://sora-nonexistent.invalid/';
  const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  test('REST の /browser/action は、/scrape と同じ 403 SSRF_BLOCKED（retryable: false）', async () => {
    const scrape = await scrapeRoutes.request('/scrape', post({ url, mode: 'browser' }));
    const scrapeBody = (await scrape.json()) as { code?: string; error?: string };
    const res = await browserRoutes.request('/browser/action', post({ url, extract: { markdown: false } }));
    const body = (await res.json()) as { code?: string; retryable?: boolean; error?: string };
    expect(res.status).toBe(403);
    expect(body).toMatchObject({ code: 'SSRF_BLOCKED', retryable: false, error: scrapeBody.error });
  }, 60_000);

  test('MCP の browser_action も、scrape と同じ文', async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = createMcpServer({ deferTools: false });
    const client = new Client({ name: 'browser-navigation-errors', version: '1.0.0' });
    await mcp.connect(st);
    await client.connect(ct);
    try {
      const out: any = await client.callTool({ name: 'browser_action', arguments: { url, extract: { markdown: false } } });
      expect(out.isError).toBe(true);
      expect(out.content[0].text).toContain('名前を解決できないため、宛先の IP を確かめられず、遮断されました: sora-nonexistent.invalid');
    } finally {
      await client.close();
      await mcp.close();
    }
  }, 60_000);
});
