import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { CdpCDPSession } from 'puppeteer-core/internal/cdp/CdpSession.js';
import * as stealth from './browser_stealth.js';
import type { Page } from 'puppeteer-core';
import { PassThrough } from 'node:stream';
import { BoundedPipeTransport, CDP_REPLY_TOO_LARGE, cdpBufferStats, cdpEventSettings, largeReplies } from './browser_cdp_transport.js';
import { closeSharedBrowser, getBrowser, pageText, pruneInvisibleElements, renderedHtml, renderedHtmlSettings, resolveChromiumPath } from './browser_engine.js';
import { browserRoutes } from './routes/browser.js';
import { BodyTooLargeError } from './net/safe_transport.js';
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
        fetch: (req) => {
          const { pathname } = new URL(req.url);
          const page = (body: string) => new Response(`<!doctype html><html><head><title>t</title></head><body><main>${body}</main></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
          // UTF-8 では上限（試験では 256KB）の内でも、CDP が送る形（JSON の文字列。1 字 6 バイト）では超えるページ
          if (pathname === '/cjk') return page(`<p>${'本'.repeat(50_000)}</p>`);
          return new Response(
            `<!doctype html><html><head><title>t</title></head><body><main><h1>見出し</h1><p>${'本文です。'.repeat(5_000)}</p></main><canvas id="c" width="400" height="400"></canvas><script>
              const c = document.getElementById('c'), x = c.getContext('2d'), img = x.createImageData(400, 400);
              for (let i = 0; i < img.data.length; i++) img.data[i] = (i % 4 === 3) ? 255 : (Math.random() * 256) | 0;
              x.putImageData(img, 0, 0);
            </script></body></html>`,
            { headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        },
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
    const prevHtmlMax = renderedHtmlSettings.maxBytes;
    const prevHighWater = cdpBufferStats.highWater;
    beforeEach(() => {
      cdpEventSettings.maxBytes = 64 * 1024;
      cdpBufferStats.highWater = 0;
      messages = spyOn(CdpCDPSession.prototype, 'onMessage');
      turnstile = spyOn(stealth, 'bypassCloudflareTurnstile').mockResolvedValue(false);
    });
    afterEach(() => {
      messages.mockRestore();
      turnstile.mockRestore();
      cdpEventSettings.maxBytes = prevMax;
      renderedHtmlSettings.maxBytes = prevHtmlMax;
      cdpBufferStats.highWater = prevHighWater;
    });
    /** パイプが上限を超える返事を溜めなかった（溜めるのは、上限と、届いた 1 回分の塊まで。ポートの接続は、丸ごと受けるので数えない） */
    const buffered = (limit: number) => (mode === 'pipe' ? cdpBufferStats.highWater : 0) <= limit + 64 * 1024;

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
      expect(buffered(64 * 1024)).toBe(true);
    }, 40_000);

    test('ページで動かした関数の大きな返事（Runtime.callFunctionOn）も読まない（広げるのは、大きさを測る関数の返事だけ）', async () => {
      const context = await (await getBrowser()).browser.createBrowserContext();
      try {
        const page = await context.newPage();
        const error = await within(10_000, page.evaluate((n: number) => 'x'.repeat(n), N)).catch((e: Error) => e);
        expect(String(error)).toContain(CDP_REPLY_TOO_LARGE);
      } finally {
        await context.close();
      }
      expect(largest()).toBeLessThan(N);
      expect(buffered(64 * 1024)).toBe(true);
    }, 40_000);

    test('大きさを先に確かめた返事（描画した HTML・スクリーンショット）は、上限を超えても読む', async () => {
      const result = await within(30_000, scrapeUrl({ tenantId: `name:cdp-replies-${mode}`, url: `${base}/large`, mode: 'browser', noCache: true, formats: ['rawHtml', 'screenshot'] }));
      expect(Buffer.byteLength(result.rawHtml ?? '')).toBeGreaterThan(64 * 1024);
      expect(result.screenshot?.length ?? 0).toBeGreaterThan(64 * 1024);
    }, 40_000);

    test.if(mode === 'pipe')('描画した HTML の大きさは、CDP が送る形（JSON の文字列）で数え、上限と包みの分までしか読まない', async () => {
      renderedHtmlSettings.maxBytes = 256 * 1024;
      // 入口（scrape）から: UTF-8 では上限の内（150KB）でも、JSON の文字列では超える（300KB）
      const cjk = await within(30_000, scrapeUrl({ tenantId: 'name:cdp-measured', url: `${base}/cjk`, mode: 'browser', noCache: true, formats: ['rawHtml'] })).catch((e: Error) => e);
      expect(cjk).toBeInstanceOf(BodyTooLargeError);
      // 制御文字（1 字 6 バイト）と、ASCII だけのページ（200KB。超えない）
      const context = await (await getBrowser()).browser.createBrowserContext();
      try {
        const page = await context.newPage();
        await page.setContent(`<p>${'\u0001'.repeat(50_000)}</p>`);
        expect(await renderedHtml(page).catch((e: Error) => e)).toBeInstanceOf(BodyTooLargeError);
        await page.setContent(`<p>${'a'.repeat(200_000)}</p>`);
        expect((await renderedHtml(page)).length).toBeGreaterThan(200_000);
      } finally {
        await context.close();
      }
      expect(buffered(256 * 1024 + 64 * 1024)).toBe(true);
    }, 40_000);

    test.if(mode === 'pipe')('大きさを測る 3 つの関数は、CDP が実際に送る大きさをちょうどに数える（改行・タブ・" と \\ は 2 バイト、DEL は 1、ほかの制御文字と ASCII でない字は 6）', async () => {
      // CDP の JSON の文字列の大きさ（Chrome の書き方。UTF-16 の 1 単位ずつ）。下で、実際の返事の大きさと比べて確かめる
      const cdpBytes = (text: string) => {
        let n = 2;
        for (let i = 0; i < text.length; i++) {
          const c = text.charCodeAt(i);
          n += c === 0x22 || c === 0x5c || [8, 9, 10, 12, 13].includes(c) ? 2 : c >= 0x20 && c <= 0x7f ? 1 : 6;
        }
        return n;
      };
      const text = '改行\nタブ\t復帰\r後退\b改頁\f"引用"\\逆\x01制御\x1f\x7f😀 ascii '.repeat(400);
      const context = await (await getBrowser()).browser.createBrowserContext();
      try {
        const page = await context.newPage();
        await page.setContent('<!doctype html><html><head><title>t</title></head><body><pre id="p"></pre></body></html>');
        await page.evaluate((t: string) => {
          document.getElementById('p')!.textContent = t;
          document.title = t;
        }, text);
        const reads: Array<[string, () => Promise<string | undefined>]> = [
          ['renderedHtml', () => renderedHtml(page)],
          ['pruneInvisibleElements', () => pruneInvisibleElements(page)],
          ['pageText:title', () => pageText(page, 'title')],
          ['pageText:bodyText', () => pageText(page, 'bodyText')],
        ];
        for (const [name, read] of reads) {
          renderedHtmlSettings.maxBytes = 1024 * 1024;
          cdpBufferStats.highWater = 0;
          const value = (await read()) ?? '';
          const exact = cdpBytes(value);
          // 実際の返事は、値の文字列と包み（id・型の名前・sessionId など、200 バイトほど）
          expect([name, cdpBufferStats.highWater - exact > 0 && cdpBufferStats.highWater - exact < 512]).toEqual([name, true]);
          expect([name, value.length > 10_000]).toEqual([name, true]);
          renderedHtmlSettings.maxBytes = exact;
          expect([name, await read()]).toEqual([name, value]);
          renderedHtmlSettings.maxBytes = exact - 1;
          expect([name, await read().catch((e: Error) => e)]).toEqual([name, expect.any(BodyTooLargeError)]);
        }
      } finally {
        await context.close();
      }
    }, 40_000);
  });
}

test('返事の上限を広げる命令（largeReplies）は、スクリーンショットと、大きさを測る 3 つの関数だけ。広げる上限は、上限と包みの分まで', async () => {
  // 3 つの関数は、最初に呼んだときに登録する。CDP に送らない偽のページで呼ぶ
  const realm = { evaluate: async () => ({ bytes: 1, html: '' }) };
  const fake = { isClosed: () => false, mainFrame: () => ({ isolatedRealm: () => realm }) } as unknown as Page;
  await Promise.all([pageText(fake, 'title'), renderedHtml(fake), pruneInvisibleElements(fake)]);
  const keys = [...largeReplies.keys()];
  // 命令の名前だけの広い先頭（Runtime.callFunctionOn のすべてなど）は、ページが作り替えた関数の返事まで広げる
  expect(keys.map((key) => (key.startsWith('{"method":"Runtime.callFunctionOn","params":{"functionDeclaration":"') && key.length > 300 ? 'measured' : key)).sort()).toEqual(['measured', 'measured', 'measured', '{"method":"Page.captureScreenshot"'].sort());
  expect(new Set(keys).size).toBe(4);
  expect([...largeReplies.values()].map((limit) => limit())).toEqual(keys.map(() => renderedHtmlSettings.maxBytes + 64 * 1024));
});

test('上限を広げた命令の返事だけを広げる。別のページ（sessionId）の同じ id の返事は、ふつうの上限で、溜めずに捨てる', async () => {
  const prev = { max: cdpEventSettings.maxBytes, highWater: cdpBufferStats.highWater };
  const toChromium = new PassThrough();
  const fromChromium = new PassThrough();
  const transport = new BoundedPipeTransport(toChromium, fromChromium);
  const sent: string[] = [];
  const got: string[] = [];
  toChromium.on('data', (chunk: Buffer) => sent.push(...chunk.toString().split('\0').filter(Boolean)));
  transport.onmessage = (message) => got.push(message);
  try {
    cdpEventSettings.maxBytes = 64 * 1024;
    cdpBufferStats.highWater = 0;
    // ページ A の id 5 は、上限を広げる命令（スクリーンショット）。Chromium へは、ブラウザ全体で 1 つの id に付け直して送る
    transport.send('{"method":"Page.captureScreenshot","params":{},"id":5,"sessionId":"A"}');
    await Bun.sleep(0);
    const id = Number(/"id":(\d+)/.exec(sent[0] ?? '')?.[1]);
    const big = 'x'.repeat(100 * 1024);
    // ページ B の id 5 の大きな返事（広げていない）: 溜めずに捨て、B の命令を失敗にする
    fromChromium.write(`{"id":5,"result":{"data":"${big}"},"sessionId":"B"}\0`);
    await Bun.sleep(0);
    expect(cdpBufferStats.highWater).toBeLessThanOrEqual(64 * 1024);
    // ページ A の返事（Chromium へ送った id）: 上限まで読み、puppeteer の id で渡す
    fromChromium.write(`{"id":${id},"result":{"data":"${big}"},"sessionId":"A"}\0`);
    await Bun.sleep(0);
    expect(got.map((m) => JSON.parse(m) as { id: number; sessionId: string; error?: { message: string }; result?: { data: string } }).map((m) => [m.id, m.sessionId, m.error?.message ?? m.result?.data.length])).toEqual([
      [5, 'B', CDP_REPLY_TOO_LARGE],
      [5, 'A', big.length],
    ]);
  } finally {
    transport.close();
    cdpEventSettings.maxBytes = prev.max;
    cdpBufferStats.highWater = prev.highWater;
  }
});
