import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { inflateSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { IsolatedWorld } from 'puppeteer-core/internal/cdp/IsolatedWorld.js';
import { clearCache, setToCache } from './cache.js';
import { closeSharedBrowser, getBrowser, isSharedBrowserConnected, recordBrowserUsage, renderedHtmlSettings, resolveChromiumPath, setupPageSecurity } from './browser_engine.js';
import { MAX_BROWSER_USES } from './browser_pool.js';
import { createMcpServer } from './mcp.js';
import { browserRoutes } from './routes/browser.js';
import { mediaRoutes } from './routes/media.js';
import * as scraper from './scraper.js';
import { clearThrottledHosts, throttledHostCount } from './http_fetcher.js';
import { closeBrowserSession, getActiveSessionCount } from './browser_session.js';
import { generateOpenApiDocument } from './openapi.js';
import { BrowserActionRequestSchema, BrowserActionStepSchema } from './types.js';
import { createProdMetaBrowser } from './services/social/transport.js';
import { scrapeUpsByBrowser } from './services/tracking/carriers/ups.js';
import { within } from './test_fixtures/browser_slots.js';
import { waitFor } from './test_fixtures/wait.js';

// browser_action・inspect_image の引数が、手元のサーバーで説明どおりに働くことを確かめる（外へは出ない）
const browserTest = resolveChromiumPath() ? test : test.skip;
const RED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40"><rect width="60" height="40" fill="#f00"/></svg>';
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** PNG（8 bit の RGB・RGBA）を読んで、赤い画素の数を返す */
function redPixels(base64: string): number {
  const png = Buffer.from(base64, 'base64');
  const [width, height, , colorType] = [png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25]];
  const bpp = colorType === 6 ? 4 : 3;
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    const prev = rows[y - 1] ?? Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const predictor = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      row[i] = (row[i] + predictor) & 0xff;
    }
    rows.push(row);
  }
  let count = 0;
  for (const row of rows) for (let x = 0; x < width; x++) if (row[x * bpp] > 200 && row[x * bpp + 1] < 60 && row[x * bpp + 2] < 60) count++;
  return count;
}

describe('browser_action・inspect_image（手元のサーバー）', () => {
  let server: ReturnType<typeof Bun.serve>;
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  const base = () => `http://127.0.0.1:${server.port}`;
  const restore: Array<() => void> = [];
  let svgHits = 0;
  let rootHits = 0;
  const submitted: string[] = [];

  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/red.svg') {
          svgHits++;
          return new Response(RED_SVG, { headers: { 'content-type': 'image/svg+xml' } });
        }
        if (path === '/clip') {
          return new Response('<!doctype html><html><body style="margin:0"><img id="pic" src="/red.svg" width="60" height="40"></body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        if (path === '/form') {
          return new Response(
            '<!doctype html><html><body><main><h1>ログイン</h1><p>ログインの画面です。</p><form method="get" action="/submit"><input type="hidden" name="csrf" value="TOKEN123"><input name="user" value="u"><button id="go" type="submit">送る</button></form><div id="menu" style="display:none">閉じたメニュー</div></main></body></html>',
            { headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        if (path === '/submit') {
          submitted.push(new URL(req.url).search);
          return new Response('<!doctype html><html><body><p>送りました</p></body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        // 1KB の HTML の JavaScript が、大きな文（20 万字）を作るページ
        if (path === '/grows') {
          return new Response("<!doctype html><html><head><title>大きい</title></head><body><main><h1>大きいページ</h1><p id='t'>x</p></main><script>document.getElementById('t').textContent = 'a'.repeat(200000);</script></body></html>", { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        // 荷物追跡の公式ページの形（配達済み）で、JavaScript が大きな文を作るページ
        if (path === '/grows-delivered') {
          return new Response("<!doctype html><html><head><title>Tracking</title></head><body><main><p>1Z999AA10123456784</p><p>Delivered</p><p>December 5, 2026 10:30 Delivered</p><p id='t'>x</p></main><script>document.getElementById('t').textContent = 'x'.repeat(200000);</script></body></html>", { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        // 同じ大きなページが、ページの世界の Blob の size と outerHTML を偽る（ページの世界で測ると、上限をすり抜けられる）
        if (path === '/grows-lying') {
          return new Response("<!doctype html><html><head><title>大きい</title></head><body><main><h1>大きいページ</h1><p id='t'>x</p></main><script>document.getElementById('t').textContent = 'a'.repeat(200000); Object.defineProperty(Blob.prototype, 'size', { get: () => 0 }); Object.defineProperty(Element.prototype, 'outerHTML', { get: () => '<html></html>' });</script></body></html>", { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        if (path === '/') rootHits++;
        if (path === '/page.png') return new Response(PNG_1X1, { headers: { 'content-type': 'image/png' } });
        if (path === '/mislabeled.png') return new Response(PNG_1X1, { headers: { 'content-type': 'application/octet-stream' } });
        return new Response('<!doctype html><html><body>画像ではなくページです</body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    });
  });
  afterAll(() => {
    server.stop(true);
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
  });
  afterEach(() => { while (restore.length) restore.pop()!(); });

  describe('ブラウザで描画した HTML の大きさの上限（静的な取得の本文と同じ。ここでは 64KB に下げる）', () => {
    const saved = renderedHtmlSettings.maxBytes;
    beforeEach(() => {
      renderedHtmlSettings.maxBytes = 64 * 1024;
    });
    afterEach(() => {
      renderedHtmlSettings.maxBytes = saved;
    });

    browserTest('上限を超える HTML は、本体へ送らずに断る（browser_action の html・本文、scrape の mode: "browser"）', async () => {
      const url = `${base()}/grows`;
      await expect(within(scraper.executeBrowserActions({ url, extract: { markdown: false, html: true } }), 30_000)).rejects.toThrow('描画したページの HTML');
      await expect(within(scraper.executeBrowserActions({ url }), 30_000)).rejects.toThrow('描画したページの HTML');
      await expect(within(scraper.scrapeUrl({ tenantId: 'legacy', url, mode: 'browser', noCache: true }), 30_000)).rejects.toThrow('描画したページの HTML');
      // ページが Blob の size・outerHTML を偽っても、測るのはページから切り離した世界なので、すり抜けない
      await expect(within(scraper.executeBrowserActions({ url: `${base()}/grows-lying`, extract: { markdown: false, html: true } }), 30_000)).rejects.toThrow('描画したページの HTML');
      // 上限の中のページは、これまでどおり
      const small = await scraper.executeBrowserActions({ url: `${base()}/form`, extract: { html: true } });
      expect(small.html).toContain('TOKEN123');
      expect(small.markdown).toContain('ログインの画面です。');
    }, 90_000);

    browserTest('SNS の本文のブラウザ描画と、荷物追跡の公式ページの描画も、上限を超える HTML は読まない（SNS は失敗、荷物追跡は「読めなかった」の扱い）', async () => {
      await expect(within(createProdMetaBrowser('name:cap').readPage(`${base()}/grows`, 15_000, new AbortController().signal), 30_000)).rejects.toThrow('描画したページの HTML');
      // 荷物追跡は、HTML を読めなかったときと同じく、結果なし（呼び出し側は案内に戻る）。上限を上げれば、同じページを配達済みと読む
      expect(await within(scrapeUpsByBrowser('1Z999AA10123456784', `${base()}/grows-delivered`, { tenantId: 'name:cap' }), 30_000)).toBeUndefined();
      renderedHtmlSettings.maxBytes = saved;
      expect(await within(scrapeUpsByBrowser('1Z999AA10123456784', `${base()}/grows-delivered`, { tenantId: 'name:cap' }), 30_000)).toMatchObject({ status: 'delivered' });
    }, 120_000);
  });

  browserTest('使った回数が上限の共有ブラウザは、セッションが開いている間は入れ替えず、セッションを閉じたら入れ替える（無操作の時間を待たない）', async () => {
    await closeSharedBrowser();
    const opened = await scraper.executeBrowserActions({ createSession: true, url: `${base()}/form`, extract: { markdown: false } });
    const sessionId = opened.sessionId as string;
    try {
      for (let i = 0; i < MAX_BROWSER_USES; i++) recordBrowserUsage();
      // 枠が空いても、セッションのコンテキストがあるので閉じない
      await scraper.executeBrowserActions({ url: `${base()}/form`, extract: { markdown: false } });
      await Bun.sleep(200);
      expect(isSharedBrowserConnected()).toBe(true);
    } finally {
      await scraper.executeBrowserActions({ sessionId, closeSession: true });
    }
    await waitFor(() => !isSharedBrowserConnected(), 5000);
  }, 60_000);

  browserTest('extract.clipSelector だけでも、要素の画像（img）は空白にならない', async () => {
    const clipOnly = await scraper.executeBrowserActions({ url: `${base()}/clip`, extract: { markdown: false, clipSelector: '#pic' } });
    expect(clipOnly.screenshot).toBeDefined();
    expect(redPixels(clipOnly.screenshot!)).toBeGreaterThan(2000);
    const withScreenshot = await scraper.executeBrowserActions({ url: `${base()}/clip`, extract: { markdown: false, screenshot: true, clipSelector: '#pic' } });
    expect(redPixels(withScreenshot.screenshot!)).toBe(redPixels(clipOnly.screenshot!));
  }, 60_000);

  browserTest('本文を取り出しても、セッションのページの見えない要素（hidden の input・閉じたメニュー）は消さない。html は生の HTML', async () => {
    submitted.length = 0;
    const opened = await scraper.executeBrowserActions({ createSession: true, url: `${base()}/form` });
    const sessionId = opened.sessionId as string;
    try {
      // 本文（markdown）からは、見えない要素を外す（写しで外す）
      expect(opened.markdown).toContain('ログインの画面です。');
      expect(opened.markdown).not.toContain('閉じたメニュー');
      const raw = await scraper.executeBrowserActions({ sessionId, extract: { markdown: false, html: true } });
      expect(raw.html).toContain('TOKEN123');
      expect(raw.html).toContain('閉じたメニュー');
      // 前の呼び出しの本文の取り出しで、hidden の input が消えていない（送信に入る）
      await scraper.executeBrowserActions({ sessionId, actions: [{ type: 'click', selector: '#go' }, { type: 'wait', ms: 500 }], extract: { markdown: false } });
      expect(submitted).toEqual(['?csrf=TOKEN123&user=u']);
    } finally {
      await closeBrowserSession(sessionId);
    }
  }, 60_000);

  browserTest('clipSelector に合う要素が無く、画像を撮れなかったら、warnings で知らせる（scrape と同じ）', async () => {
    const missed = await scraper.executeBrowserActions({ url: `${base()}/clip`, extract: { markdown: false, clipSelector: '#nope' } });
    expect(missed.screenshot).toBeUndefined();
    expect(missed.warnings?.join('\n')).toContain('画像を取れませんでした');
    const taken = await scraper.executeBrowserActions({ url: `${base()}/clip`, extract: { markdown: false, clipSelector: '#pic' } });
    expect(taken.screenshot).toBeDefined();
    expect(taken.warnings).toBeUndefined();
  }, 60_000);

  browserTest('screenshot: true と clipSelector を一緒に頼み、合う要素が無ければ、ページ全体を撮って、そのことを warnings で知らせる', async () => {
    const missed = await scraper.executeBrowserActions({ url: `${base()}/clip`, extract: { markdown: false, screenshot: true, clipSelector: '#nope' } });
    expect(missed.screenshot).toBeDefined();
    expect(missed.warnings?.join('\n')).toContain('clipSelector に合う要素が無かった');
    const matched = await scraper.executeBrowserActions({ url: `${base()}/clip`, extract: { markdown: false, screenshot: true, clipSelector: '#pic' } });
    expect(matched.screenshot).toBeDefined();
    expect(matched.warnings).toBeUndefined();
  }, 60_000);

  browserTest('最初の URL を開くときは、同じホストへの間隔（scrape と同じ）を空ける', async () => {
    clearThrottledHosts();
    await scraper.executeBrowserActions({ url: `${base()}/form`, extract: { markdown: false } });
    expect(throttledHostCount()).toBe(1);
  }, 60_000);

  browserTest('navigate のアクションも、同じホストへの間隔を空ける', async () => {
    clearThrottledHosts();
    // 別の名前（localhost）の同じサーバーへ移る。間隔の覚えは、ホスト名ごと
    const result = await scraper.executeBrowserActions({ url: `${base()}/form`, actions: [{ type: 'navigate', url: `http://localhost:${server.port}/form` }], extract: { markdown: false } });
    expect(result.success).toBe(true);
    expect(throttledHostCount()).toBe(2);
  }, 60_000);

  browserTest('url が今のページと正規化の違い（末尾の /）だけなら、読み直さない（ページの状態を保つ）', async () => {
    rootHits = 0;
    const opened = await scraper.executeBrowserActions({ createSession: true, url: base(), extract: { markdown: false } });
    const sessionId = opened.sessionId as string;
    try {
      expect(opened.url).toBe(`${base()}/`);
      await scraper.executeBrowserActions({ sessionId, url: base(), extract: { markdown: false } });
      await scraper.executeBrowserActions({ sessionId, url: `${base()}/`, extract: { markdown: false } });
      expect(rootHits).toBe(1);
    } finally {
      await closeBrowserSession(sessionId);
    }
  }, 60_000);

  browserTest('スクリーンショットの指定なしで作ったセッションも、あとの呼び出しで画像が要るときは画像を読み込んで撮る', async () => {
    svgHits = 0;
    const opened = await scraper.executeBrowserActions({ createSession: true, url: `${base()}/clip`, extract: { markdown: false } });
    const sessionId = opened.sessionId as string;
    try {
      // 画像の指定が無い間は、画像を読まない（帯域を使わない）
      await scraper.executeBrowserActions({ sessionId, extract: { markdown: true } });
      expect(svgHits).toBe(0);
      // 開いたままのページを、あとの呼び出しで撮る（clipSelector）
      const clip = await scraper.executeBrowserActions({ sessionId, extract: { markdown: false, clipSelector: '#pic' } });
      expect(clip.screenshot).toBeDefined();
      expect(redPixels(clip.screenshot!)).toBeGreaterThan(2000);
    } finally {
      await closeBrowserSession(sessionId);
    }
  }, 60_000);

  browserTest('スクリーンショットの指定なしで作ったセッションは、あとの呼び出しの screenshot:true だけでも画像を読み込んで撮る', async () => {
    const opened = await scraper.executeBrowserActions({ createSession: true, url: `${base()}/clip`, extract: { markdown: false } });
    const sessionId = opened.sessionId as string;
    try {
      const shot = await scraper.executeBrowserActions({ sessionId, extract: { markdown: false, screenshot: true, screenshotFullPage: false } });
      expect(shot.screenshot).toBeDefined();
      expect(redPixels(shot.screenshot!)).toBeGreaterThan(2000);
    } finally {
      await closeBrowserSession(sessionId);
    }
  }, 60_000);

  browserTest('画像が要る呼び出しが途中で失敗しても、次の呼び出しで開いたままのページの画像を読み直して撮る', async () => {
    const opened = await scraper.executeBrowserActions({ createSession: true, url: `${base()}/clip`, extract: { markdown: false } });
    const sessionId = opened.sessionId as string;
    const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    try {
      // 手元のサーバーへの移動を拒んで、読み直しの前に呼び出しを失敗させる
      process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'false';
      await expect(scraper.executeBrowserActions({ sessionId, url: `${base()}/article`, extract: { markdown: false, clipSelector: '#pic' } })).rejects.toThrow();
      process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
      const clip = await scraper.executeBrowserActions({ sessionId, extract: { markdown: false, clipSelector: '#pic' } });
      expect(redPixels(clip.screenshot!)).toBeGreaterThan(2000);
    } finally {
      process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
      await closeBrowserSession(sessionId);
    }
  }, 60_000);

  browserTest('開いたままのページの画像の読み直しが失敗したら、次の呼び出しでもう一度読み直して撮る', async () => {
    const opened = await scraper.executeBrowserActions({ createSession: true, url: `${base()}/clip`, extract: { markdown: false } });
    const sessionId = opened.sessionId as string;
    // 読み直し（読み込めていない img を探すページ内の処理。ページから切り離した世界で動く）を 1 回だけ失敗させる
    let failed = 0;
    const evaluate = IsolatedWorld.prototype.evaluate;
    const spy = spyOn(IsolatedWorld.prototype, 'evaluate').mockImplementation(function (this: IsolatedWorld, fn: unknown, ...args: unknown[]) {
      if (failed === 0 && String(fn).includes('naturalWidth')) {
        failed++;
        return Promise.reject(new Error('evaluate failed'));
      }
      return (evaluate as (...a: unknown[]) => Promise<unknown>).call(this, fn, ...args);
    } as never);
    restore.push(() => spy.mockRestore());
    try {
      const first = await scraper.executeBrowserActions({ sessionId, extract: { markdown: false, clipSelector: '#pic' } });
      expect(failed).toBe(1);
      expect(redPixels(first.screenshot!)).toBe(0);
      const second = await scraper.executeBrowserActions({ sessionId, extract: { markdown: false, clipSelector: '#pic' } });
      expect(redPixels(second.screenshot!)).toBeGreaterThan(2000);
    } finally {
      await closeBrowserSession(sessionId);
    }
  }, 60_000);

  browserTest('setupPageSecurity の blockMedia は関数でも渡せ、要求のたびに呼ばれる', async () => {
    const { browser } = await getBrowser();
    const context = await browser.createBrowserContext();
    try {
      const page = await context.newPage();
      let block = true;
      await setupPageSecurity(page, () => block);
      svgHits = 0;
      await page.goto(`${base()}/clip`, { waitUntil: 'load' });
      expect(svgHits).toBe(0);
      block = false;
      await page.goto(`${base()}/clip?again`, { waitUntil: 'load' });
      expect(svgHits).toBe(1);
    } finally {
      await context.close();
    }
  }, 60_000);

  browserTest('スクリーンショットの指定なしで作ったセッションは、あとの呼び出しで別のページへ移っても、画像が要るなら画像を読み込む', async () => {
    const opened = await scraper.executeBrowserActions({ createSession: true, url: `${base()}/article`, extract: { markdown: false } });
    const sessionId = opened.sessionId as string;
    try {
      const shot = await scraper.executeBrowserActions({ sessionId, url: `${base()}/clip`, extract: { markdown: false, clipSelector: '#pic' } });
      expect(redPixels(shot.screenshot!)).toBeGreaterThan(2000);
    } finally {
      await closeBrowserSession(sessionId);
    }
  }, 60_000);

  browserTest('closeSession は、url・actions・extract を済ませてから閉じる（sessionId あり・なし）', async () => {
    const opened = await scraper.executeBrowserActions({ createSession: true, url: `${base()}/clip`, extract: { markdown: false } });
    const res = await scraper.executeBrowserActions({ sessionId: opened.sessionId, closeSession: true, url: `${base()}/article`, actions: [{ type: 'wait', ms: 10 }] });
    expect(res.sessionClosed).toBe(true);
    expect(res.url).toBe(`${base()}/article`);
    expect(res.markdown).toContain('画像ではなくページです');
    expect(res.actionOutputs).toEqual([{ step: 1, type: 'wait', result: 'ok' }]);
    expect(getActiveSessionCount()).toBe(0);
    const oneShot = await scraper.executeBrowserActions({ url: `${base()}/article`, closeSession: true, actions: [{ type: 'wait', ms: 10 }] });
    expect(oneShot.markdown).toContain('画像ではなくページです');
    // 閉じるだけの呼び出しは、今までどおり閉じるだけ
    const again = await scraper.executeBrowserActions({ createSession: true, url: `${base()}/article`, extract: { markdown: false } });
    const closeOnly = await scraper.executeBrowserActions({ sessionId: again.sessionId, closeSession: true });
    expect([closeOnly.sessionClosed, closeOnly.markdown]).toEqual([true, undefined]);
  }, 60_000);

  browserTest('evaluate の戻り値を actionOutputs の result で返す（JSON にした値。extract.maxChars を超えたら切り詰めた JSON の文字列）', async () => {
    const prev = process.env.SORA_BROWSER_ALLOW_EVALUATE;
    process.env.SORA_BROWSER_ALLOW_EVALUATE = 'true';
    try {
      const res = await scraper.executeBrowserActions({
        url: `${base()}/article`,
        actions: [{ type: 'evaluate', script: '1 + 2' }, { type: 'evaluate', script: '({ a: [1, "x"] })' }, { type: 'evaluate', script: 'void 0' }, { type: 'evaluate', script: '"y".repeat(500)' }],
        extract: { markdown: false, maxChars: 100 },
      });
      expect(res.actionOutputs.map((o: any) => o.result)).toEqual([3, { a: [1, 'x'] }, 'ok', JSON.stringify('y'.repeat(500)).slice(0, 100)]);
    } finally {
      if (prev === undefined) delete process.env.SORA_BROWSER_ALLOW_EVALUATE;
      else process.env.SORA_BROWSER_ALLOW_EVALUATE = prev;
    }
  }, 60_000);

  browserTest('アクションが失敗したら success は false で、error に最初に失敗したステップを書く', async () => {
    const ok = await scraper.executeBrowserActions({ url: `${base()}/article`, actions: [{ type: 'wait', ms: 10 }], extract: { markdown: false } });
    expect([ok.success, ok.error]).toEqual([true, undefined]);
    const bad = await scraper.executeBrowserActions({ url: `${base()}/article`, actions: [{ type: 'wait', ms: 10 }, { type: 'press' }], extract: { markdown: false } });
    expect(bad.success).toBe(false);
    expect(bad.error).toBe('step 2 (press): Press action requires key');
    expect(bad.actionOutputs[1].error).toBe('Press action requires key');
  }, 60_000);

  test('MCP の browser_action は、url も sessionId も無ければ REST と同じく入力の誤り（ブラウザを使わない）', async () => {
    const spy = spyOn(scraper, 'executeBrowserActions');
    restore.push(() => spy.mockRestore());
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = createMcpServer({ deferTools: false });
    const client = new Client({ name: 'browser-params', version: '1.0.0' });
    await mcp.connect(st);
    await client.connect(ct);
    try {
      const res: any = await client.callTool({ name: 'browser_action', arguments: { actions: [{ type: 'wait', ms: 10 }] } });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('url か sessionId');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await mcp.close();
    }
    const rest = await browserRoutes.request('/browser/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actions: [] }) });
    expect(rest.status).toBe(400);
  });

  test('REST の本文の ownerToken はスキーマにも OpenAPI にも無く、持ち主の確認には Authorization ヘッダーの値だけを使う', async () => {
    expect((BrowserActionRequestSchema.shape as any).ownerToken).toBeUndefined();
    const doc: any = generateOpenApiDocument();
    for (const path of ['/browser/action', '/action']) {
      const schema = doc.paths[path].post.requestBody.content['application/json'].schema;
      expect(Object.keys(schema.properties)).not.toContain('ownerToken');
      expect(schema.properties.timeout.minimum).toBe(1);
    }
    const spy = spyOn(scraper, 'executeBrowserActions').mockResolvedValue({ success: true, url: 'http://127.0.0.1/' } as any);
    restore.push(() => spy.mockRestore());
    const res = await browserRoutes.request('/browser/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer header-token' },
      body: JSON.stringify({ sessionId: 'sess_x', ownerToken: 'body-token', actions: [] }),
    });
    expect(res.status).toBe(200);
    expect(spy.mock.calls[0][0].ownerToken).toBe('header-token');
  });

  test('MCP の browser_action には、本文の ownerToken が今のまま残る', async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = createMcpServer({ deferTools: false });
    const client = new Client({ name: 'browser-params', version: '1.0.0' });
    await mcp.connect(st);
    await client.connect(ct);
    try {
      const { tools } = await client.listTools();
      const props = (tools.find((t) => t.name === 'browser_action')!.inputSchema as any).properties;
      expect(props.ownerToken).toBeDefined();
      expect(props.timeout.description).toContain('navigate');
      expect(props.timeout.minimum).toBe(1); // 0 は入力の誤り（assertBrowserActionInputs）。上限は水準で変わるので宣言しない
    } finally {
      await client.close();
      await mcp.close();
    }
  });

  test('timeout・actions の evaluate・delay・screenshot の説明が、実際の働きと合っている', () => {
    const request = (BrowserActionRequestSchema.shape as any);
    expect(request.timeout.description).toContain('navigate');
    const step = BrowserActionStepSchema.shape as any;
    expect(step.type.description).toContain('SORA_BROWSER_ALLOW_EVALUATE=true');
    for (const action of ['click', 'fill', 'type']) expect(step.delay.description).toContain(action);
    expect(step.type.description).toContain('extract.screenshot');
  });

  test('inspect_image は、画像でない応答（HTML）をエラーにする', async () => {
    await expect(scraper.inspectImage({ url: `${base()}/article` })).rejects.toThrow(/画像ではありません.*text\/html/);
  });

  test('inspect_image は、画像でない応答を成功として保存していた古いキャッシュ（v1 のキー）を読まない', async () => {
    const url = `${base()}/article`;
    setToCache(`img_inspect:${url}`, { success: true, url, mimeType: 'image/jpeg', sizeBytes: 1, base64: 'AA==', imageContent: { type: 'image', data: 'AA==', mimeType: 'image/jpeg' } }, 60_000);
    try {
      await expect(scraper.inspectImage({ url })).rejects.toThrow(/画像ではありません/);
    } finally {
      clearCache();
    }
  });

  test('inspect_image は、画像でない応答を REST では MEDIA_ERROR、MCP では isError で返す', async () => {
    const url = `${base()}/article`;
    const res = await mediaRoutes.request('/media/inspect-image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    expect(res.status).toBe(500);
    const body: any = await res.json();
    expect(body.code).toBe('MEDIA_ERROR');
    expect(body.error).toMatch(/画像ではありません.*text\/html/);

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = createMcpServer({ deferTools: false });
    const client = new Client({ name: 'inspect-image-error', version: '1.0.0' });
    await mcp.connect(st);
    await client.connect(ct);
    try {
      const out: any = await client.callTool({ name: 'inspect_image', arguments: { url } });
      expect(out.isError).toBe(true);
      expect(out.content[0].type).toBe('text');
      expect(out.content[0].text).toMatch(/画像ではありません.*text\/html/);
    } finally {
      await client.close();
      await mcp.close();
    }
  });

  test('inspect_image は、画像の応答は今までどおり返し、Content-Type が不明でも中身が画像なら返す', async () => {
    const png = await scraper.inspectImage({ url: `${base()}/page.png` });
    expect(png.mimeType).toBe('image/png');
    const mislabeled = await scraper.inspectImage({ url: `${base()}/mislabeled.png` });
    expect(mislabeled.mimeType).toBe('image/png');
  });
});
