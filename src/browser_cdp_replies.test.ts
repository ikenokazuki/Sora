import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { CdpCDPSession } from 'puppeteer-core/internal/cdp/CdpSession.js';
import * as stealth from './browser_stealth.js';
import { cdpEventSettings } from './browser_cdp_transport.js';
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
