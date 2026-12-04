import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { closeSharedBrowser, resolveChromiumPath } from './browser_engine.js';
import * as cache from './cache.js';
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
