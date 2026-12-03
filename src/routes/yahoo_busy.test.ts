import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { ResourceBusyError } from '../errors.js';
import { YahooProviderError } from '../services/yahoo.js';
import * as httpFetcher from '../http_fetcher.js';
import * as scraper from '../scraper.js';
import * as searchWebFormats from '../search_web_formats.js';
import * as yahooSearchCache from '../yahoo_search_cache.js';
import { searchRoutes } from './search.js';

/**
 * Yahoo への問い合わせの順番・予算で断られたとき（ResourceBusyError。設計 6。穴 25）の REST: 429 と Retry-After（code: RESOURCE_BUSY）。
 * 以前は、ただの失敗（500。SEARCH_ERROR）になり、待って再試行してよいことが分からなかった。
 */

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const yahooBusy = () => new ResourceBusyError('Yahoo への問い合わせの、この利用者の予算（1 分に 60 回）を使い切りました。42 秒たってから、もう一度試してください', 'tenant_budget', 42, 'yahoo');
const app = () => new Hono().route('/', searchRoutes);
const post = (body: unknown = { query: 'テスト' }) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const ROUTES: Array<{ path: string; spy: () => { mockRejectedValue: (e: unknown) => unknown; mockRestore: () => void }; failure?: { status: number; code: string } }> = [
  { path: '/search/web', spy: () => spyOn(searchWebFormats, 'searchWebForRest') as never },
  { path: '/search', spy: () => spyOn(scraper, 'integratedSearch') as never },
  { path: '/search/deep', spy: () => spyOn(scraper, 'integratedSearch') as never },
  { path: '/search/image', spy: () => spyOn(yahooSearchCache, 'searchImageCached') as never },
  { path: '/search/video', spy: () => spyOn(yahooSearchCache, 'searchVideoCached') as never },
  { path: '/search/news', spy: () => spyOn(yahooSearchCache, 'searchNewsCached') as never },
  { path: '/search/chiebukuro', spy: () => spyOn(yahooSearchCache, 'searchChiebukuroCached') as never },
  { path: '/search/suggest', spy: () => spyOn(yahooSearchCache, 'suggestKeywordsCached') as never },
  // リアルタイム検索は、query があると、アンカー判定のために Web 検索（Yahoo の予算）を呼ぶ
  { path: '/search/realtime', spy: () => spyOn(yahooSearchCache, 'searchRealtimeCached') as never, failure: { status: 502, code: 'SEARCH_UPSTREAM_ERROR' } },
  { path: '/realtime', spy: () => spyOn(yahooSearchCache, 'searchRealtimeCached') as never, failure: { status: 502, code: 'SEARCH_UPSTREAM_ERROR' } },
];

describe('Yahoo の順番・予算で断られたら、429 と Retry-After（RESOURCE_BUSY）', () => {
  test.each(ROUTES)('POST $path', async ({ path, spy }) => {
    const mock = spy();
    spies.push(mock);
    mock.mockRejectedValue(yahooBusy());
    const res = await app().request(path, post());
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('42');
    expect(await res.json()).toMatchObject({ code: 'RESOURCE_BUSY', status: 429, retryable: true });
  });

  test.each(ROUTES)('混み合い以外の失敗は、これまでどおり（500 の SEARCH_ERROR。リアルタイムは 502 の SEARCH_UPSTREAM_ERROR）: POST $path', async ({ path, spy, failure }) => {
    const mock = spy();
    spies.push(mock);
    mock.mockRejectedValue(new Error('upstream exploded'));
    const res = await app().request(path, post());
    expect(res.status).toBe(failure?.status ?? 500);
    expect(res.headers.get('retry-after')).toBeNull();
    expect(await res.json()).toMatchObject({ code: failure?.code ?? 'SEARCH_ERROR' });
  });
});

// X のリアルタイム検索が Yahoo の 429 で 1 件も取れなかったとき: これまでどおり 502 の SEARCH_UPSTREAM_ERROR（取り直せる）に、Yahoo の Retry-After を付ける
test.each(['/search/realtime', '/realtime'])('POST %s: Yahoo の 429 は 502 と Retry-After', async (path) => {
  const mock = spyOn(yahooSearchCache, 'searchRealtimeCached');
  spies.push(mock);
  mock.mockRejectedValue(new YahooProviderError('Yahoo のリアルタイム検索が、Yahoo に制限されています（HTTP 429）', 429, 120_000));
  const res = await app().request(path, post());
  expect(res.status).toBe(502);
  expect(res.headers.get('retry-after')).toBe('120');
  expect(await res.json()).toMatchObject({ code: 'SEARCH_UPSTREAM_ERROR', retryable: true });
});

// 以前は、そのまま検索する経路（引用符・括弧・OR・orWords・url・page が 2 以上）の 429 が、ただの失敗になり、Retry-After の無い 502 だった
test.each([
  ['引用符', { query: '"ライブ 告知"' }],
  ['page 2', { query: 'ライブ 告知', page: 2 }],
  ['orWords', { query: 'ライブ', orWords: ['告知', '出演'] }],
] as const)('POST /search/realtime（そのまま検索する経路: %s）: Yahoo の 429 は 502 と Retry-After', async (_name, body) => {
  spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
    if (!String(url).startsWith('https://search.yahoo.co.jp/realtime/api/')) throw new Error(`unexpected url in test: ${url}`);
    return { response: new Response('{}', { status: 429, headers: { 'retry-after': '30' } }) };
  }) as never));
  const res = await app().request('/search/realtime', post({ ...body, noCache: true }));
  expect(res.status).toBe(502);
  expect(res.headers.get('retry-after')).toBe('30');
  expect(await res.json()).toMatchObject({ code: 'SEARCH_UPSTREAM_ERROR', retryable: true });
});
