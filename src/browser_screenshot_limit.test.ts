import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { CdpCDPSession } from 'puppeteer-core/internal/cdp/CdpSession.js';
import { closeSharedBrowser, renderedHtmlSettings, resolveChromiumPath } from './browser_engine.js';
import { browserRoutes } from './routes/browser.js';
import { scrapeUrl } from './scraper.js';
import { failureOf, within } from './test_fixtures/wait.js';

// スクリーンショット（base64）も、描画した HTML と同じ上限（試験では 64KB）まで。超えたら切り詰めずに、取得の失敗にする
describe.skipIf(!resolveChromiumPath())('スクリーンショットの大きさの上限', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  const prevMax = renderedHtmlSettings.maxBytes;
  let server: ReturnType<typeof Bun.serve>;
  let url = '';

  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    // 乱数で塗った 400×400 の canvas（圧縮の効かない画素。PNG で約 480KB）
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () =>
        new Response(
          `<!doctype html><html><head><title>t</title></head><body><main><p>${'本文です。'.repeat(60)}</p></main><canvas id="c" width="400" height="400"></canvas><script>
            const c = document.getElementById('c'), x = c.getContext('2d'), img = x.createImageData(400, 400);
            for (let i = 0; i < img.data.length; i++) img.data[i] = (i % 4 === 3) ? 255 : (Math.random() * 256) | 0;
            x.putImageData(img, 0, 0);
          </script></body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        ),
    });
    url = `http://127.0.0.1:${server.port}/`;
  });
  afterAll(async () => {
    server.stop(true);
    await closeSharedBrowser();
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
  });
  beforeEach(() => {
    renderedHtmlSettings.maxBytes = 64 * 1024;
  });
  afterEach(() => {
    renderedHtmlSettings.maxBytes = prevMax;
  });

  test('scrape（formats に screenshot）は、上限を超えた画像を返さず失敗にする', async () => {
    const error = await within(30_000, failureOf(scrapeUrl({ tenantId: 'name:shot-limit', url, mode: 'browser', noCache: true, formats: ['markdown', 'screenshot'] })));
    expect(error?.message).toContain('スクリーンショット');
  }, 40_000);

  test('browser_action（REST）の extract.screenshot も同じ', async () => {
    const res = await browserRoutes.request('/browser/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, extract: { markdown: false, screenshot: true } }) });
    const body = (await res.json()) as { error?: string; screenshot?: string };
    expect(res.status).toBe(500);
    expect(body.error).toContain('スクリーンショット');
  }, 40_000);

  test('上限の内なら、これまでどおり返す', async () => {
    renderedHtmlSettings.maxBytes = prevMax;
    const result = await within(30_000, scrapeUrl({ tenantId: 'name:shot-limit-ok', url, mode: 'browser', noCache: true, formats: ['markdown', 'screenshot'] }));
    expect(result.screenshot?.length ?? 0).toBeGreaterThan(64 * 1024);
  }, 40_000);
});

// 撮る前に、撮る範囲（全体・要素）の画素の数を、ページから切り離した世界で測り、予算（上限のバイト数と同じ数。試験では 65,536 画素）を超えたら撮らない。
// 撮ってから断ると、画像の全体を本体に読んでしまう。要素の箱は、ページが作り替えた getBoundingClientRect でなく、本物で測る
describe.skipIf(!resolveChromiumPath())('スクリーンショットの範囲の画素の予算', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  const prevMax = renderedHtmlSettings.maxBytes;
  let server: ReturnType<typeof Bun.serve>;
  let url = '';
  let sent: ReturnType<typeof spyOn<typeof CdpCDPSession.prototype, 'send'>>;
  const captures = () => sent.mock.calls.filter(([method]) => method === 'Page.captureScreenshot').length;

  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () =>
        new Response(
          `<!doctype html><html><head><title>t</title><script>Element.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 10, bottom: 10, width: 10, height: 10 });</script></head>
          <body><main><p>${'本文です。'.repeat(60)}</p></main><div id="big" style="width:400px;height:400px;background:#888"></div><div id="small" style="width:100px;height:100px;background:#c00"></div></body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        ),
    });
    url = `http://127.0.0.1:${server.port}/`;
  });
  afterAll(async () => {
    server.stop(true);
    await closeSharedBrowser();
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
  });
  beforeEach(() => {
    renderedHtmlSettings.maxBytes = 64 * 1024;
    sent = spyOn(CdpCDPSession.prototype, 'send');
  });
  afterEach(() => {
    sent.mockRestore();
    renderedHtmlSettings.maxBytes = prevMax;
  });

  test('scrape の全体・clipSelector の要素が予算を超えたら、撮らずに失敗にする', async () => {
    for (const clipSelector of [undefined, '#big']) {
      const error = await within(30_000, failureOf(scrapeUrl({ tenantId: 'name:shot-area', url, mode: 'browser', noCache: true, formats: ['markdown', 'screenshot'], clipSelector })));
      expect(error?.message, clipSelector).toContain('画素の予算');
    }
    expect(captures()).toBe(0);
  }, 60_000);

  test('scrape の clipSelector は、formats に screenshot が無ければ使わない（予算を超える要素でも、本文を返し、撮らない）', async () => {
    const result = await within(30_000, scrapeUrl({ tenantId: 'name:shot-clip-only', url, mode: 'browser', noCache: true, formats: ['markdown'], clipSelector: '#big' }));
    expect([result.contentStatus, result.content.includes('本文です'), result.screenshot]).toEqual(['body', true, undefined]);
    expect(captures()).toBe(0);
  }, 40_000);

  test('browser_action（REST）の clipSelector の要素は、予算の内なら撮る', async () => {
    const res = await browserRoutes.request('/browser/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, extract: { markdown: false, clipSelector: '#small' } }) });
    const body = (await res.json()) as { screenshot?: string };
    expect(res.status).toBe(200);
    const png = Buffer.from(body.screenshot ?? '', 'base64');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([100, 100]);
    expect(captures()).toBe(1);
  }, 40_000);
});
