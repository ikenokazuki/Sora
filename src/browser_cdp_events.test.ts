import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { CdpCDPSession } from 'puppeteer-core/internal/cdp/CdpSession.js';
import { cdpEventSettings } from './browser_cdp_transport.js';
import { closeSharedBrowser, resolveChromiumPath } from './browser_engine.js';
import { scrapeUrl } from './scraper.js';
import { failureOf, within } from './test_fixtures/wait.js';

// ページの JavaScript が大きさを決める値（POST の本文・要求のヘッダー・WebSocket の文・Worker の console）は、CDP の通知で本体に届く。
// 上限（試験では 64KB）を超えた通知は、本体で読まずに捨てる。捨てた通知が要求の割り込みなら、その要求は失敗にする（通さず、止まったままにもしない）
const N = 1_000_000;
const body = `<main><h1>見出し</h1><p>${'本文です。'.repeat(100)}</p><p id="r">pending</p></main>`;
/** 要求の結果をページに書く（失敗なら failed） */
const report = (call: string) => `${call}.then((r) => r.text(), () => 'failed').then((t) => { document.getElementById('r').textContent = 'RESULT:' + t; });`;
const longName = `f${'x'.repeat(100_000)}`;
const scripts: Record<string, string> = {
  '/post-body': report(`fetch('/sink', { method: 'POST', body: 'p'.repeat(${N}) })`),
  '/req-header': report(`fetch('/sink', { headers: { 'x-big': 'h'.repeat(${N}) } })`),
  // 要求そのものは小さいが、Network.requestWillBeSent の呼び出し元（関数の名前）だけが大きい。割り込み（Fetch.requestPaused）は上限の内
  '/initiator': `function ${longName}() { ${report(`fetch('/sink')`)} } ${longName}();`,
  '/websocket': `const ws = new WebSocket('ws://' + location.host + '/ws'); ws.onopen = () => ws.send('s'.repeat(${N}));`,
  '/worker-console': `new Worker('/w.js');`,
};

describe.skipIf(!resolveChromiumPath())('CDP の大きすぎる通知', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  const prevMax = cdpEventSettings.maxBytes;
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let sinkHits = 0;
  let messages: ReturnType<typeof spyOn<typeof CdpCDPSession.prototype, 'onMessage'>>;
  const largestMessage = () => Math.max(0, ...messages.mock.calls.map(([message]) => JSON.stringify(message).length));
  const scrape = (path: string, extra: { headers?: Record<string, string> } = {}) =>
    scrapeUrl({ tenantId: `name:cdp-events${path.replace(/\//g, '-')}`, url: `${base}${path}`, mode: 'browser', noCache: true, ...extra });

  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      websocket: { message() {} },
      fetch: async (req, srv) => {
        const path = new URL(req.url).pathname;
        if (path === '/ws') return srv.upgrade(req, { data: undefined }) ? undefined : new Response('no', { status: 400 });
        if (path === '/sink') {
          sinkHits++;
          await req.arrayBuffer().catch(() => {});
          return new Response('ok');
        }
        if (path === '/w.js') return new Response(`console.log('w'.repeat(${N}));`, { headers: { 'content-type': 'text/javascript' } });
        return new Response(`<!doctype html><html><head><title>t</title></head><body>${body}<script>${scripts[path] ?? ''}</script></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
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
    cdpEventSettings.maxBytes = 64 * 1024;
    sinkHits = 0;
    messages = spyOn(CdpCDPSession.prototype, 'onMessage');
  });
  afterEach(() => {
    messages.mockRestore();
    cdpEventSettings.maxBytes = prevMax;
  });

  for (const path of ['/post-body', '/req-header', '/initiator']) {
    test(`${path}: 通知を読まず、その要求は送らずに失敗にする（ページの読み込みは止まらない）`, async () => {
      const result = await within(30_000, scrape(path));
      expect(result.content).toContain('本文です');
      expect(result.content).toContain('RESULT:failed');
      expect(sinkHits).toBe(0);
      expect(largestMessage()).toBeLessThan(N);
    }, 40_000);
  }

  for (const path of ['/websocket', '/worker-console']) {
    test(`${path}: 通知を読まない`, async () => {
      const result = await within(30_000, scrape(path));
      expect(result.content).toContain('本文です');
      expect(largestMessage()).toBeLessThan(N);
    }, 40_000);
  }

  test('ページそのものの要求の通知が大きすぎるときは、止まらずに失敗する', async () => {
    const error = await within(30_000, failureOf(scrape('/', { headers: { 'x-big': 'h'.repeat(200_000) } })));
    expect(error?.message).toContain('ERR_BLOCKED_BY_CLIENT');
    expect(largestMessage()).toBeLessThan(200_000);
  }, 40_000);

  test('上限の内の通知は、これまでどおり（要求は通る）', async () => {
    cdpEventSettings.maxBytes = prevMax;
    const result = await within(30_000, scrape('/initiator'));
    expect(result.content).toContain('RESULT:ok');
    expect(sinkHits).toBe(1);
  }, 40_000);
});
