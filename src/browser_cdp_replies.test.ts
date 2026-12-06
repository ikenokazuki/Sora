import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { CdpCDPSession } from 'puppeteer-core/internal/cdp/CdpSession.js';
import * as stealth from './browser_stealth.js';
import { CDP_REPLY_TOO_LARGE, cdpEventSettings } from './browser_cdp_transport.js';
import { closeSharedBrowser, resolveChromiumPath } from './browser_engine.js';
import { browserRoutes } from './routes/browser.js';
import { scrapeUrl } from './scraper.js';
import { within } from './test_fixtures/wait.js';

// ページの JavaScript は、関数を作り替えて、大きな値を返す・投げることができ、その値は CDP の返事で本体に届く。
// Sora がページで動かす処理（スクロール・DOM の静まりの待ち・shadow DOM の写し・画像の読み直し）は、ページから切り離した世界で動かし、作り替えた関数を呼ばない
const N = 1_000_000;
const TRAP = `<script>
  const big = 'x'.repeat(${N});
  const trap = (name) => function () { document.getElementById('mark').textContent += 'MAINWORLD:' + name + ' '; throw big; };
  window.scrollBy = trap('scrollBy');
  window.scrollTo = trap('scrollTo');
  window.getComputedStyle = trap('getComputedStyle');
  Document.prototype.querySelectorAll = trap('querySelectorAll');
  Element.prototype.querySelectorAll = trap('querySelectorAll');
</script>`;

describe.skipIf(!resolveChromiumPath())('ページが作り替えた関数を、Sora の処理が呼ばない', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  const prevMax = cdpEventSettings.maxBytes;
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let messages: ReturnType<typeof spyOn<typeof CdpCDPSession.prototype, 'onMessage'>>;
  let turnstile: ReturnType<typeof spyOn<typeof stealth, 'bypassCloudflareTurnstile'>>;
  const largest = () => Math.max(0, ...messages.mock.calls.map(([message]) => JSON.stringify(message).length));

  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response(`<!doctype html><html><head><title>t</title>${TRAP}</head><body><main><h1>見出し</h1><p>${'本文です。'.repeat(100)}</p><p id="mark"></p></main></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    server.stop(true);
    await closeSharedBrowser();
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
  });
  beforeEach(() => {
    cdpEventSettings.maxBytes = 64 * 1024;
    messages = spyOn(CdpCDPSession.prototype, 'onMessage');
    turnstile = spyOn(stealth, 'bypassCloudflareTurnstile').mockResolvedValue(false); // Cloudflare の確認の枠を 5 秒待たない
  });
  afterEach(() => {
    messages.mockRestore();
    turnstile.mockRestore();
    cdpEventSettings.maxBytes = prevMax;
  });

  test('scrape（mode: "browser"）', async () => {
    const result = await within(30_000, scrapeUrl({ tenantId: 'name:page-world', url: `${base}/scrape`, mode: 'browser', noCache: true }));
    expect(result.content).toContain('本文です');
    expect(result.content).not.toContain('MAINWORLD');
    expect(largest()).toBeLessThan(N);
  }, 40_000);

  test('browser_action（REST。scroll のアクション・全体のスクリーンショットの前のスクロール）', async () => {
    const res = await browserRoutes.request('/browser/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: `${base}/action`, actions: [{ type: 'scroll' }] }) });
    const body = (await res.json()) as { success?: boolean; markdown?: string };
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.markdown).toContain('本文です');
    expect(body.markdown).not.toContain('MAINWORLD');
    expect(largest()).toBeLessThan(N);
  }, 40_000);
});

// CDP の返事にも上限（試験では 64KB）を当てる。上限を超えた返事は、本体で読まずに捨て、その命令を失敗にする（puppeteer の中の呼び出しも同じ）。
// 大きさを先に確かめた返事（描画した HTML・スクリーンショット）は、その上限まで読む。パイプ（既定）とポートの両方の接続で
for (const mode of ['pipe', 'port'] as const) {
  describe.skipIf(!resolveChromiumPath())(`CDP の返事の上限（${mode}）`, () => {
    const saved = { allow: process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK, evaluate: process.env.SORA_BROWSER_ALLOW_EVALUATE, pipe: process.env.SORA_BROWSER_PIPE };
    const prevMax = cdpEventSettings.maxBytes;
    let server: ReturnType<typeof Bun.serve>;
    let base = '';
    let messages: ReturnType<typeof spyOn<typeof CdpCDPSession.prototype, 'onMessage'>>;
    let turnstile: ReturnType<typeof spyOn<typeof stealth, 'bypassCloudflareTurnstile'>>;
    const largest = () => Math.max(0, ...messages.mock.calls.map(([message]) => JSON.stringify(message).length));
    const restore = (key: string, value: string | undefined) => (value === undefined ? delete process.env[key] : (process.env[key] = value));

    beforeAll(async () => {
      process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
      process.env.SORA_BROWSER_ALLOW_EVALUATE = 'true';
      process.env.SORA_BROWSER_PIPE = mode === 'pipe' ? 'true' : 'false';
      await closeSharedBrowser(); // この接続の形で起動し直す
      // 本文の大きなページ（HTML は上限の 64KB を超える）と、乱数で塗った 400×400 の canvas（PNG で約 640KB）
      server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () =>
          new Response(
            `<!doctype html><html><head><title>t</title></head><body><main><h1>見出し</h1><p>${'本文です。'.repeat(5_000)}</p></main><canvas id="c" width="400" height="400"></canvas><script>
              const c = document.getElementById('c'), x = c.getContext('2d'), img = x.createImageData(400, 400);
              for (let i = 0; i < img.data.length; i++) img.data[i] = (i % 4 === 3) ? 255 : (Math.random() * 256) | 0;
              x.putImageData(img, 0, 0);
            </script></body></html>`,
            { headers: { 'content-type': 'text/html; charset=utf-8' } },
          ),
      });
      base = `http://127.0.0.1:${server.port}`;
    });
    afterAll(async () => {
      server.stop(true);
      await closeSharedBrowser();
      restore('SORA_FETCH_ALLOW_PRIVATE_NETWORK', saved.allow);
      restore('SORA_BROWSER_ALLOW_EVALUATE', saved.evaluate);
      restore('SORA_BROWSER_PIPE', saved.pipe);
    });
    beforeEach(() => {
      cdpEventSettings.maxBytes = 64 * 1024;
      messages = spyOn(CdpCDPSession.prototype, 'onMessage');
      turnstile = spyOn(stealth, 'bypassCloudflareTurnstile').mockResolvedValue(false);
    });
    afterEach(() => {
      messages.mockRestore();
      turnstile.mockRestore();
      cdpEventSettings.maxBytes = prevMax;
    });

    test('ページで動かした処理が大きな値を投げたら、その返事を読まずに、そのステップを失敗にする（続くステップは動く）', async () => {
      const actions = [
        { type: 'evaluate', script: `throw 'x'.repeat(${N})` },
        { type: 'evaluate', script: '1 + 1' },
      ];
      const res = await within(30_000, Promise.resolve(browserRoutes.request('/browser/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: `${base}/`, actions, extract: { markdown: false } }) })));
      const body = (await res.json()) as { success?: boolean; error?: string; actionOutputs?: Array<{ result?: unknown }> };
      expect(res.status).toBe(200);
      expect(body.success).toBe(false);
      expect(body.error).toContain(CDP_REPLY_TOO_LARGE);
      expect(body.actionOutputs?.[1]?.result).toBe(2);
      expect(largest()).toBeLessThan(N);
    }, 40_000);

    test('大きさを先に確かめた返事（描画した HTML・スクリーンショット）は、上限を超えても読む', async () => {
      const result = await within(30_000, scrapeUrl({ tenantId: `name:cdp-replies-${mode}`, url: `${base}/large`, mode: 'browser', noCache: true, formats: ['rawHtml', 'screenshot'] }));
      expect(Buffer.byteLength(result.rawHtml ?? '')).toBeGreaterThan(64 * 1024);
      expect(result.screenshot?.length ?? 0).toBeGreaterThan(64 * 1024);
    }, 40_000);
  });
}
