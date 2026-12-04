import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { CdpCDPSession } from 'puppeteer-core/internal/cdp/CdpSession.js';
import { closeSharedBrowser, renderedHtmlSettings, resolveChromiumPath } from './browser_engine.js';
import { handleBrowserSessionAction } from './browser_session.js';
import { dbGetTenantStorage, dbSaveTenantStorage } from './db.js';
import { scrapeUrl } from './scraper.js';

// ページが決める値（題名・localStorage・HTML の長さ・クリックの枠）は、ページの JavaScript から切り離した世界で読み、大きさを確かめてから本体へ送る。
// ページの世界で読むと、ページが getter などを作り替えて、上限の無い文字列を CDP で本体に送らせられる（描画した HTML の上限を、迂回する）
const N = 200_000; // ページが返す値の大きさ。描画した HTML の上限（試験では 64KB）より大きい
const body = `<main><h1>見出し</h1><p>${'本文です。'.repeat(100)}</p><button id="go">Go</button></main>`;
const html = (s: string) => new Response(`<!doctype html><html><head><title>t</title></head><body>${body}${s}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });

describe.skipIf(!resolveChromiumPath())('ページが決める値を、上限なしに本体へ送らない', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  const prevMax = renderedHtmlSettings.maxBytes;
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let messages: ReturnType<typeof spyOn<typeof CdpCDPSession.prototype, 'onMessage'>>;
  /** 本体が CDP で受けた、いちばん大きな通知・返事（JSON の文字数） */
  const largestMessage = () => Math.max(0, ...messages.mock.calls.map(([message]) => JSON.stringify(message).length));

  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/hang') return new Promise<Response>(() => {});
        if (path === '/ls') return html(`<script>Object.defineProperty(window, 'localStorage', { get() { return { k: 'a'.repeat(${N}) }; } });</script>`);
        if (path === '/ls-big') return html(`<script>localStorage.setItem('big', 'e'.repeat(300000));</script>`);
        // 枠の中の文書と 3 つの要求が終わらないので、load も networkidle2 も来ず、移動（networkidle2）は時間切れになる。DOM は読み込めているので、本文を読む
        if (path === '/len') return html(`<iframe src="/hang?0"></iframe><script>for (const n of [1, 2, 3]) fetch('/hang?' + n);Object.defineProperty(Element.prototype, 'outerHTML', { get() { return { length: 'b'.repeat(${N}) }; } });</script>`);
        if (path === '/rect') return html(`<script>Element.prototype.getBoundingClientRect = function () { return { x: 'c'.repeat(${N}), y: 0, width: 0, height: 0 }; };</script>`);
        if (path === '/title') return html(`<script>document.title = 'd'.repeat(${N});</script>`);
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
  beforeEach(() => {
    renderedHtmlSettings.maxBytes = 64 * 1024;
    messages = spyOn(CdpCDPSession.prototype, 'onMessage');
  });
  afterEach(() => {
    messages.mockRestore();
    renderedHtmlSettings.maxBytes = prevMax;
  });

  test('localStorage を作り替えたページの値は、読まない・保存しない', async () => {
    const tenant = 'name:page-values-ls';
    const result = await scrapeUrl({ tenantId: tenant, url: `${base}/ls`, mode: 'browser', noCache: true });
    expect(result.content).toContain('本文です');
    expect(largestMessage()).toBeLessThan(N);
    expect(dbGetTenantStorage(tenant, base)?.k).toBeUndefined();
  }, 60_000);

  test('保存の上限（256KB）を超える localStorage は、本体へ送らず、前の保存も消す', async () => {
    const tenant = 'name:page-values-ls-big';
    dbSaveTenantStorage(tenant, base, { old: '1' });
    await scrapeUrl({ tenantId: tenant, url: `${base}/ls-big`, mode: 'browser', noCache: true });
    expect(largestMessage()).toBeLessThan(N);
    expect(dbGetTenantStorage(tenant, base)).toBeUndefined();
  }, 60_000);

  test('移動が時間切れでも DOM を読めていれば本文を読む。HTML の長さは、ページの作り替えた outerHTML で測らない', async () => {
    const result = await scrapeUrl({ tenantId: 'name:page-values-len', url: `${base}/len`, mode: 'browser', noCache: true, timeoutMs: 3000 });
    expect(result.content).toContain('本文です');
    expect(largestMessage()).toBeLessThan(N);
  }, 60_000);

  test('browser_action のクリックの枠は、作り替えた getBoundingClientRect で測らない', async () => {
    const result = await handleBrowserSessionAction({ url: `${base}/rect`, tenantId: 'name:page-values-rect', actions: [{ type: 'click', text: 'Go' }, { type: 'click', selector: '#go' }], extract: { markdown: false } });
    expect(result.actionLogs.map((log) => log.success)).toEqual([true, true]);
    expect(largestMessage()).toBeLessThan(N);
  }, 60_000);

  test('browser_action の題名も、描画した HTML の上限までしか読まない', async () => {
    const result = await handleBrowserSessionAction({ url: `${base}/title`, tenantId: 'name:page-values-title', extract: { markdown: false } });
    expect(result.title).toBe('');
    expect(largestMessage()).toBeLessThan(N);
  }, 60_000);
});
