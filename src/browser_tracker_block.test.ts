import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Page } from 'puppeteer-core';
import { closeSharedBrowser, resolveChromiumPath, setupPageSecurity } from './browser_engine.js';
import { scrapeUrl } from './scraper.js';

// 広告・計測の遮断の一覧は、要求の宛先のホスト名（そのもの・その下のホスト）で比べ、ページそのもの（主のフレームの文書）は止めない。
// 以前は URL 全体の部分文字列で比べ、https://docs.sentry.io/ や、クエリ・パスに一覧の語を含む URL、.mp4 で終わる URL を、ブラウザで開けなかった
describe.skipIf(!resolveChromiumPath())('広告・計測の遮断の一覧', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  const seen: string[] = [];
  const body = `<main><h1>見出し</h1><p>${'本文です。'.repeat(60)}</p></main>`;

  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const url = new URL(req.url);
        seen.push(url.pathname + url.search);
        if (url.pathname === '/static/sentry.io.js') return new Response('document.title = "loaded"', { headers: { 'content-type': 'text/javascript' } });
        // 一覧のホストの副要求（外へは出ない。割り込みが先に止める）と、パスに一覧の語を含む手元の副要求
        const extra = '<script src="https://www.google-analytics.com/analytics.js"></script><script src="/static/sentry.io.js"></script>';
        return new Response(`<!doctype html><html><head><title>t</title>${extra}</head><body>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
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

  test('パス・クエリに一覧の語を含むページや .mp4 で終わるページも、ブラウザで開ける', async () => {
    for (const path of ['/docs/sentry.io/guide', '/?ref=doubleclick.net', '/clip.mp4']) {
      const result = await scrapeUrl({ tenantId: 'legacy', url: `${base}${path}`, mode: 'browser', noCache: true });
      expect(result.content, path).toContain('本文です');
    }
    // 手元の副要求は、パスに一覧の語があっても通す
    expect(seen).toContain('/static/sentry.io.js');
  }, 60_000);
});

describe('副要求は、ホスト名で比べる', () => {
  /** 要求を 1 つ流す偽のページ（主のフレームの文書か、副要求か）。中止の理由か、通したら 'continue' を返す */
  async function intercept(url: string, { main = false, resourceType = 'script' } = {}): Promise<string> {
    let handler: ((req: unknown) => Promise<void>) | undefined;
    const mainFrame = {};
    const page = { setRequestInterception: async () => {}, on: (_: string, fn: (req: unknown) => Promise<void>) => (handler = fn), mainFrame: () => mainFrame } as unknown as Page;
    const prev = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true'; // 宛先の名前は引かない
    try {
      await setupPageSecurity(page);
      let outcome = '';
      await handler?.({
        url: () => url,
        resourceType: () => (main ? 'document' : resourceType),
        isNavigationRequest: () => main,
        frame: () => (main ? mainFrame : {}),
        headers: () => ({}),
        continue: async () => void (outcome = 'continue'),
        abort: async (reason: string) => void (outcome = reason),
      });
      return outcome;
    } finally {
      if (prev === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prev;
    }
  }

  test('一覧のホストとその下のホストは止め、URL のほかの場所に語があるだけなら通す', async () => {
    expect(await intercept('https://www.google-analytics.com/collect')).toBe('blockedbyclient');
    expect(await intercept('https://o1.ingest.sentry.io/api/1/envelope/')).toBe('blockedbyclient');
    expect(await intercept('https://adservice.google.co.jp/ddm/fls')).toBe('blockedbyclient');
    expect(await intercept('https://cdn.example/lib.js?src=sentry.io')).toBe('continue');
    expect(await intercept('https://notsentry.io.example/a.js')).toBe('continue');
    expect(await intercept('https://cdn.example/a.mp4?x=1', { resourceType: 'other' })).toBe('blockedbyclient');
  });

  test('主のフレームの文書は、一覧のホストや .mp4 でも止めない（Sora の宛先の検査は通る）', async () => {
    expect(await intercept('https://docs.sentry.io/', { main: true })).toBe('continue');
    expect(await intercept('https://example.com/clip.mp4', { main: true })).toBe('continue');
  });
});
