import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { browserSemaphore } from './browser_engine.js';
import { clearCache } from './cache.js';
import { ResourceBusyError } from './errors.js';
import * as httpFetcher from './http_fetcher.js';
import { app } from './index.js';
import { egressBusyError } from './net/egress.js';
import { currentCaller, runAsCaller } from './security/caller.js';
import { SimpleSemaphore } from './security/fair_queue.js';
import { createSocialPostsProvider } from './services/country_intel/providers/social_posts.js';
import { getHtsLine, resetHtsDataForTest } from './services/hts_data.js';
import { ensureHtsModel, setHtsModelForTest } from './services/hts_model.js';
import { createSocialService } from './services/social/index.js';
import { createProdMetaHttp, createProdWeiboHttp } from './services/social/transport.js';
import { installExternalApiFixtures } from './test_fixtures/external_apis.js';
import { within } from './test_fixtures/browser_slots.js';

/**
 * v5 の前の 5 回目の再監査の、混み合いの握りつぶしの各所（型の総当たりは busy_sweep.test.ts）。上流だけを作り物にして、本物の経路を通す。
 */

const hrefOf = (input: unknown) => (typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);

describe('国の情報の SNS（social_posts）は、Weibo・Meta の取得の混み合いを覚え、結果を共有のキャッシュに入れない', () => {
  const NOW = Date.now();
  const created = new Date(NOW - 3600_000).toUTCString();
  const mblog = (id: string) => ({ id, bid: `B${id}`, text: `post ${id}`, created_at: created, user: { screen_name: 'a' }, comments_count: Number(id), isLongText: true });
  const searchPage = (posts: unknown[]) => ({ ok: 1, data: { cards: posts.map((m) => ({ card_type: 9, mblog: m })) } });
  /** 静的な取得の作り物（Weibo の JSON・Meta のページ）。busy が当たる URL は、外への接続の上限で断る */
  let busy: RegExp = /^$/;
  let searchPages: unknown[] = [];
  let spy: ReturnType<typeof spyOn> | undefined;
  beforeEach(() => {
    spy = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
      if (busy.test(url)) throw egressBusyError();
      if (url.includes('/api/container/getIndex')) return { finalUrl: url, response: Response.json(searchPages.shift() ?? searchPage([])) };
      if (url.includes('/statuses/show')) return { finalUrl: url, response: Response.json({ ok: 1, data: mblog('7') }) };
      if (url.includes('/statuses/extend')) return { finalUrl: url, response: Response.json({ ok: 1, data: { longTextContent: 'long' } }) };
      if (url.includes('/comments/hotflow')) return { finalUrl: url, response: Response.json({ ok: 1, data: { data: [] } }) };
      return { finalUrl: url, response: new Response('<html><head><title>t</title></head><body></body></html>', { headers: { 'content-type': 'text/html' } }) };
    }) as never);
  });
  afterEach(() => {
    spy?.mockRestore();
    busy = /^$/;
  });

  const service = () => createSocialService({
    weiboHttp: createProdWeiboHttp(),
    metaHttp: createProdMetaHttp(),
    sessionOpener: { openWeiboSession: async () => [{ name: 'SUB', value: 's', domain: 'm.weibo.cn' }] },
    webSearch: { search: async () => [{ url: 'https://www.threads.com/@a/post/ABC', title: 't' }] },
  } as never);
  const run = (platform: string) => createSocialPostsProvider({ service: service() } as never).run({
    region: { id: 'country:CN', countryCode: 'CN', name: 'China' },
    request: { region: 'CN', includeSocial: true, social: { platforms: [platform], queries: [{ platform, query: 'q' }] } },
  } as never, AbortSignal.timeout(20_000));

  test.each([
    ['投稿の詳細（statuses/show）', /\/statuses\/show/],
    ['長文（statuses/extend）', /\/statuses\/extend/],
    ['コメント（comments/hotflow）', /\/comments\/hotflow/],
  ])('Weibo の検索は通り、%s が混み合いで断られた', async (_, at) => {
    searchPages = [searchPage([mblog('7'), mblog('8')])];
    busy = at;
    const out = (await run('weibo')) as { status: string; errorCode?: string; cacheable?: boolean };
    expect(out).toMatchObject({ errorCode: 'PROVIDER_BUSY', cacheable: false });
  });

  test('Weibo の検索の 2 ページ目が混み合いで断られた（1 ページ目は投稿あり）', async () => {
    searchPages = [searchPage(Array.from({ length: 5 }, (_, i) => mblog(String(100 + i))))];
    busy = /\/api\/container\/getIndex.*page=2/;
    const out = (await run('weibo')) as { errorCode?: string; cacheable?: boolean };
    expect(out).toMatchObject({ errorCode: 'PROVIDER_BUSY', cacheable: false });
  });

  test.each([
    ['ページの静的な取得', /threads\.com\/@a/],
    ['oEmbed', /graph\.threads\.com|oembed/],
  ])('Threads の %s が混み合いで断られた', async (_, at) => {
    busy = at;
    const out = (await run('threads')) as { errorCode?: string; cacheable?: boolean };
    expect(out).toMatchObject({ errorCode: 'PROVIDER_BUSY', cacheable: false });
  });
});

describe('関税分類モデル・関税率表の用意の混み合い', () => {
  let restore: (() => void) | undefined;
  /** 始める前の fetch（installExternalApiFixtures の戻しは、自分の包みが残っているときしか戻さないので、上に重ねた包みごと、ここで無条件に戻す） */
  let originalFetch: typeof fetch | undefined;
  /** この利用者の、busyHosts への取得を、外への接続の上限で断る（'*' は全員） */
  let busyFor: string | undefined;
  let busyHosts = /^(github\.com|hts\.usitc\.gov)$/;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    restore = installExternalApiFixtures();
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const host = new URL(hrefOf(input)).host;
      if (busyHosts.test(host) && (busyFor === '*' || busyFor === currentCaller())) {
        await Bun.sleep(20); // ほかの利用者が、まとめた取得に加わるのを待つ
        throw egressBusyError();
      }
      if (host === 'github.com') return new Response('not found', { status: 404 }); // 外へは出さない
      return inner(input as never, init);
    }) as typeof fetch;
    setHtsModelForTest(undefined);
    resetHtsDataForTest();
    clearCache();
  });
  afterEach(() => {
    restore?.();
    if (originalFetch) globalThis.fetch = originalFetch;
    busyFor = undefined;
    busyHosts = /^(github\.com|hts\.usitc\.gov)$/;
    setHtsModelForTest(undefined);
    resetHtsDataForTest();
  });

  test('htsCode を渡した総合判定（/trade/compliance）も、モデルの取得の混み合いは 429（推測の無い 200 にしない）', async () => {
    busyFor = '*';
    busyHosts = /^github\.com$/; // 関税率表（USITC）は取れる
    const res = await app.request('/trade/compliance', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug', material: 'ceramic', htsCode: '9503000073' }),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(((await res.json()) as { code: string }).code).toBe('RESOURCE_BUSY');
  });

  test('関税率表: 先に始めた利用者の取得が、その利用者の混み合いで断られても、加わった別の利用者には断りを渡さない', async () => {
    busyFor = 'tenant-a';
    const a = runAsCaller('tenant-a', () => getHtsLine('9503000073'));
    const b = runAsCaller('tenant-b', () => getHtsLine('9503000073'));
    expect(await within(a.then(() => undefined, (e: unknown) => e))).toBeInstanceOf(ResourceBusyError);
    expect((await within(b))?.code).toBe('9503.00.00.73');
  });

  test('関税分類モデル: 先に始めた利用者の取得の混み合いを、加わった別の利用者に渡さない（別の利用者は、自分で取り直す）', async () => {
    busyFor = 'tenant-a';
    const a = runAsCaller('tenant-a', () => ensureHtsModel(['us']));
    const b = runAsCaller('tenant-b', () => ensureHtsModel(['us']));
    expect(await within(a.then(() => undefined, (e: unknown) => e))).toBeInstanceOf(ResourceBusyError);
    // 作り物の上流は一式を返さない（404）ので、取り直しは取得の失敗になる（混み合いではない）
    const error = await within(b.then(() => undefined, (e: unknown) => e));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ResourceBusyError);
  });
});

describe('search_deep の結果のページの補い（予備の候補・追加取得）が混み合いで断られたら、degraded の web で知らせる', () => {
  const page = (body: string) => new Response(`<html><head><title>t</title></head><body><p>${body}</p></body></html>`, { headers: { 'content-type': 'text/html' } });
  const card = (href: string) => `<a href="${href}" class="sw-Card__titleInner"><h3><span>${href}</span></h3></a><p class="sw-Card__summary">概要</p>`;
  const realAcquire = SimpleSemaphore.prototype.acquire;
  /** r1 の取得の結果（'fail' は混み合いでない失敗） */
  let first: 'ok' | 'fail' = 'ok';
  const spies: Array<{ mockRestore(): void }> = [];
  beforeEach(() => {
    clearCache();
    spies.push(
      spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
        const u = new URL(url);
        if (u.pathname.startsWith('/realtime/api/')) return { finalUrl: url, response: Response.json({ timeline: { head: { totalResultsAvailable: 0 }, entry: [] } }) };
        if (u.hostname === 'search.yahoo.co.jp') return { finalUrl: url, response: page(card('https://example.com/r1') + card('https://example.com/r2')) };
        if (u.pathname === '/r2') throw egressBusyError(); // 予備の候補・追加取得は、混み合いで断られる
        if (first === 'fail') throw new Error('connection reset');
        return { finalUrl: url, response: page('ふつうの本文です。'.repeat(20)) };
      }) as never),
      // ブラウザは起動しない（自動の切り替えも、ここでは失敗にする）。持ち主の型で差し替える（実例に持たせると、戻したあとも残り、ほかの試験の差し替えを隠す）
      spyOn(SimpleSemaphore.prototype, 'acquire').mockImplementation(function (this: SimpleSemaphore, ...args: Parameters<SimpleSemaphore['acquire']>) {
        return this === browserSemaphore ? Promise.reject(new Error('no browser in this test')) : realAcquire.apply(this, args);
      }),
    );
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    first = 'ok';
  });
  const deep = async (body: Record<string, unknown>) => {
    const res = await app.request('/search/deep', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '補いの試験', limit: 1, ...body }) });
    expect(res.status).toBe(200);
    return (await res.json()) as { degraded?: string[] };
  };

  test('補充（1 件目が失敗し、予備の候補が断られた）', async () => {
    first = 'fail';
    expect((await deep({ noCache: true })).degraded).toContain('web');
    // 断られた結果は、キャッシュに入れない（同じ要求を、混み合いの無い 2 回目は取り直す）
    expect((await deep({})).degraded).toContain('web');
  });

  test('追加取得（adaptiveScrape で、根拠が足りず、予備の候補が断られた）', async () => {
    // 1 件目の本文に「無い語」を含む検索語にして、根拠を足りなくする
    expect((await deep({ query: '補い 無い語', noCache: true, adaptiveScrape: true, scrapeBudget: 2 })).degraded).toContain('web');
  });
});
