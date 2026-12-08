import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as yahoo from './services/yahoo.js';
import * as scraper from './scraper.js';
import * as youtube from './services/youtube.js';
import { integratedSearch } from './scraper.js';
import { ResourceBusyError } from './errors.js';
import { CACHE_TTL_DEFAULT, CACHE_TTL_EMPTY } from './cache.js';
import * as tenantCache from './security/tenant_cache.js';
import * as httpFetcher from './http_fetcher.js';
import { clearYahooSearchCache } from './retrieval/yahoo_cache.js';
import { searchWebForRest } from './search_web_formats.js';

// search_deep（integratedSearch）のキャッシュ。以前はキーに maxChars が無く、maxChars: 300 で呼んだ直後に
// maxChars: 30000 で呼んでも、300 文字の結果が `cached: true` で返っていた（逆なら、節約のために小さくした値が無視される）。

const paragraph = (i: number) =>
  `<p>Widget specification paragraph ${i}: the blue widget weighs 120 grams and costs 1,980 yen including tax.</p>`;

let server: ReturnType<typeof Bun.serve>;
let prevAllowLocal: string | undefined;
let webSpy: ReturnType<typeof spyOn> | undefined;

beforeAll(() => {
  prevAllowLocal = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      return new Response(
        `<html><head><title>Widget</title></head><body><main><h1>Blue Widget</h1>${Array.from({ length: 80 }, (_, i) => paragraph(i)).join('')}</main></body></html>`,
        { headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    },
  });
});

afterEach(() => {
  webSpy?.mockRestore();
  webSpy = undefined;
});

afterAll(() => {
  mock.restore(); // 試験の中で戻す spyOn も、試験が落ちたときに、あとのファイルに残さない
  server.stop(true);
  if (prevAllowLocal === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllowLocal;
});

function stubWebSearch(path: string) {
  const url = `http://127.0.0.1:${server.port}/${path}`;
  webSpy = spyOn(yahoo, 'searchYahooWeb').mockResolvedValue({
    items: [{ title: 'Blue Widget', url, snippet: 'Blue widget page' }],
    count: 1,
  } as never);
  return webSpy;
}

const search = (query: string, extra: Record<string, unknown> = {}) =>
  integratedSearch({ tenantId: 'legacy', query, limit: 1, includeRealtime: false, scrapeContent: true, ...extra }) as Promise<any>;

test('maxChars が違う要求は別の結果として取得する（小さい指定の結果を、大きい指定に返さない）', async () => {
  const spy = stubWebSearch('maxchars-small-first');
  const query = 'integrated cache maxChars small first';

  const small = await search(query, { maxChars: 300 });
  const big = await search(query, { maxChars: 30000 });

  expect(small.results[0].markdown.length).toBeLessThanOrEqual(300);
  expect(big.results[0].markdown.length).toBeGreaterThan(1000);
  expect(big.cached).toBeFalsy();
  expect(spy).toHaveBeenCalledTimes(2);
});

test('大きい指定のあとに小さい指定で呼んでも、大きい結果を返さない', async () => {
  const spy = stubWebSearch('maxchars-big-first');
  const query = 'integrated cache maxChars big first';

  const big = await search(query, { maxChars: 30000 });
  const small = await search(query, { maxChars: 300 });

  expect(big.results[0].markdown.length).toBeGreaterThan(1000);
  expect(small.results[0].markdown.length).toBeLessThanOrEqual(300);
  expect(small.cached).toBeFalsy();
  expect(spy).toHaveBeenCalledTimes(2);
});

test('verbose の有無は別のキャッシュとして扱う（診断つきの応答を通常の要求に返さない）', async () => {
  const spy = stubWebSearch('verbose-split');
  const query = 'integrated cache verbose split';

  const compact = await search(query, { maxChars: 2000 });
  const verbose = await search(query, { maxChars: 2000, verbose: true });
  const compactAgain = await search(query, { maxChars: 2000 });

  expect(compact.searchDiagnostics).toBeUndefined();
  expect(verbose.searchDiagnostics).toBeDefined();
  expect(verbose.cached).toBe(false);
  expect(compactAgain.cached).toBe(true);
  expect(compactAgain.searchDiagnostics).toBeUndefined();
  expect(spy).toHaveBeenCalledTimes(2);
});

test('同じ指定の繰り返しはキャッシュから返る', async () => {
  const spy = stubWebSearch('maxchars-repeat');
  const query = 'integrated cache repeat';

  const first = await search(query, { maxChars: 2000 });
  const second = await search(query, { maxChars: 2000 });

  expect(first.cached).toBe(false);
  expect(second.cached).toBe(true);
  expect(second.results[0].markdown).toBe(first.results[0].markdown);
  expect(spy).toHaveBeenCalledTimes(1);
});

test('noCache: true は本文の取得（scrapeUrl）にも届く（上位・補充・追加取得・動画の 4 か所）', async () => {
  const web = spyOn(yahoo, 'searchYahooWeb').mockResolvedValue({
    items: [1, 2, 3, 4].map((i) => ({ title: `nocache page ${i}`, url: `https://nocache-${i}.example/`, snippet: 'snippet' })),
    count: 4,
  } as never);
  const video = spyOn(yahoo, 'searchYahooVideo').mockResolvedValue({ items: [{ title: 'v', url: 'https://www.youtube.com/watch?v=abcdefghijk' }] } as never);
  // 上位（1）と最初の予備（2）の取得を失敗させ、予備の 3 で補充し、追加取得で残りの予備（4）まで進める
  const scrape = spyOn(scraper, 'scrapeUrl').mockImplementation((async (o: any) => {
    if (/nocache-[12]\./.test(o.url)) throw new Error('down');
    return { url: o.url, title: 't', content: 'Widget specification: the blue widget weighs 120 grams. '.repeat(5), isTruncated: false, contentType: 'text/html', source: 'web' };
  }) as never);
  try {
    await integratedSearch({ tenantId: 'legacy', query: 'integrated nocache page fetch', limit: 1, includeRealtime: false, adaptiveScrape: true, scrapeBudget: 3, videos: 1, noCache: true });
    const urls = scrape.mock.calls.map(([o]) => o.url);
    expect(urls.filter((u) => u.includes('youtube.com'))).toHaveLength(1);
    expect(urls.filter((u) => u.includes('nocache-')).sort()).toEqual([1, 2, 3, 4].map((i) => `https://nocache-${i}.example/`));
    expect(scrape.mock.calls.map(([o]) => o.noCache)).toEqual(urls.map(() => true));
  } finally {
    web.mockRestore();
    video.mockRestore();
    scrape.mockRestore();
  }
});

test('結果のページの読み取りが、順番・予算で断られた応答は、キャッシュに入れない（断られた利用者の欠けた結果が、別の利用者に返らない。設計 6。穴 26）', async () => {
  stubWebSearch('busy-not-cached');
  const query = 'integrated cache busy not cached';
  const scrapeSpy = spyOn(scraper, 'scrapeUrl').mockRejectedValue(new ResourceBusyError('PDF の解析の順番を待つ要求が、この利用者の上限（8 件）に達しています', 'tenant_queue_full', 5, 'pdf'));
  const first = await search(query, { tenantId: 'name:A' });
  scrapeSpy.mockRestore();
  expect(JSON.stringify(first.results[0])).toContain('PDF の解析の順番');
  const second = await search(query, { tenantId: 'name:B' });
  expect(second.cached).toBeFalsy();
  expect(second.results[0].scrapeError).toBeUndefined();
  expect(second.results[0].markdown).toContain('Widget specification');
});

test('verbose（診断つきの応答）も、断られた応答は、キャッシュに入れない', async () => {
  stubWebSearch('busy-not-cached-verbose');
  const query = 'integrated cache busy not cached verbose';
  const scrapeSpy = spyOn(scraper, 'scrapeUrl').mockRejectedValue(new ResourceBusyError('PDF の解析の順番を待つ要求が、この利用者の上限（20 件）に達しています', 'tenant_queue_full', 5, 'pdf'));
  await search(query, { tenantId: 'name:A', verbose: true });
  scrapeSpy.mockRestore();
  const second = await search(query, { tenantId: 'name:B', verbose: true });
  expect(second.cached).toBeFalsy();
  expect(second.results[0].scrapeError).toBeUndefined();
});

test('動画の検索（Yahoo）が順番・予算で断られた応答は、キャッシュに入れない（動画なしの結果が、別の利用者に返らない）', async () => {
  stubWebSearch('video-search-busy');
  const query = 'integrated cache video search busy';
  const video = spyOn(yahoo, 'searchYahooVideo').mockRejectedValueOnce(new ResourceBusyError('Yahoo への問い合わせの、この利用者の予算を使い切りました', 'tenant_budget', 9, 'yahoo'));
  const first = await search(query, { tenantId: 'name:A', videos: 2 });
  video.mockResolvedValue({ items: [] } as never);
  const second = await search(query, { tenantId: 'name:B', videos: 2 });
  const calls = video.mock.calls.length;
  video.mockRestore();
  expect(first.results.length).toBeGreaterThan(0); // 断られた利用者にも、動画なしの結果は返る
  expect(second.cached).toBeFalsy();
  expect(calls).toBe(2); // 別の利用者は、動画を取り直した
});

test('動画のページの読み取りが、順番・予算で断られた応答も、キャッシュに入れない', async () => {
  stubWebSearch('video-page-busy');
  const query = 'integrated cache video page busy';
  const video = spyOn(yahoo, 'searchYahooVideo').mockResolvedValue({ items: [{ title: 'v', url: 'https://www.youtube.com/watch?v=abcdefghijk' }] } as never);
  const real = scraper.scrapeUrl;
  const scrape = spyOn(scraper, 'scrapeUrl').mockImplementation((async (options: Parameters<typeof real>[0]) => {
    if (options.url.includes('youtube.com')) throw new ResourceBusyError('ブラウザの枠が混み合っています', 'queue_full', 6);
    return real(options);
  }) as never);
  // 別の利用者の読み取りは、本物の scrape で読むが、動画のページは作り物にする（以前は本物の YouTube に取りに行っていた）
  const ytPage = spyOn(youtube, 'getYoutubePage').mockResolvedValue({ title: 'v', content: '# v\n\n## 字幕\n\n### 0m00s\n\nテストの字幕です', contentStatus: 'body' });
  try {
    await search(query, { tenantId: 'name:A', videos: 1 });
    scrape.mockImplementation(real as never);
    const second = await search(query, { tenantId: 'name:B', videos: 1 });
    expect(second.cached).toBeFalsy();
  } finally {
    video.mockRestore();
    scrape.mockRestore();
    ytPage.mockRestore();
  }
});

// 以前は、X の検索・公式 X アカウントの探索の順番・予算の断りを握りつぶし（X なし・公式なしの欠けた結果）、共有のキャッシュに入れていた
test('X の検索が順番・予算で断られた応答は、キャッシュに入れない', async () => {
  stubWebSearch('realtime-busy');
  const query = 'integrated cache realtime busy';
  const rt = spyOn(yahoo, 'searchYahooRealtime').mockRejectedValueOnce(new ResourceBusyError('Yahoo への問い合わせの、この利用者の予算を使い切りました', 'tenant_budget', 9, 'yahoo'));
  rt.mockResolvedValue({ items: [], count: 0 } as never);
  try {
    const first = await search(query, { tenantId: 'name:A', includeRealtime: true });
    expect(first.results.length).toBeGreaterThan(0);
    const second = await search(query, { tenantId: 'name:B', includeRealtime: true });
    expect(second.cached).toBeFalsy();
  } finally {
    rt.mockRestore();
  }
});

test('公式 X アカウントの探索が順番・予算で断られても、検索は返り、その応答はキャッシュに入れない', async () => {
  const url = `http://127.0.0.1:${server.port}/official-busy`;
  webSpy = spyOn(yahoo, 'searchYahooWeb').mockResolvedValue({
    items: [{ title: 'Blue Widget', url, snippet: 'Blue widget page' }, { title: 'Blue Widget (@bluewidget) / X', url: 'https://x.com/bluewidget', snippet: 'x' }],
    count: 2,
  } as never);
  const query = 'integrated cache official busy';
  const rt = spyOn(yahoo, 'searchYahooRealtime').mockResolvedValue({ items: [], count: 0, anchorTerm: 'Blue Widget' } as never);
  const official = spyOn(yahoo, 'findOfficialXHandle').mockRejectedValueOnce(new ResourceBusyError('Yahoo への問い合わせの、この利用者の予算を使い切りました', 'tenant_budget', 9, 'yahoo'));
  official.mockResolvedValue(undefined);
  try {
    const first = await search(query, { tenantId: 'name:A', includeRealtime: true });
    expect(first.results.length).toBeGreaterThan(0);
    const second = await search(query, { tenantId: 'name:B', includeRealtime: true });
    expect(second.cached).toBeFalsy();
  } finally {
    rt.mockRestore();
    official.mockRestore();
  }
});

// 以前は、X の検索の失敗（realtime: { count: 0 }。誤りの印なし）・古い Web の結果・読めなかった動画を含む応答を、共有のキャッシュに 30 分入れていた
describe('欠けた結果（X の失敗・古い Web・読めなかった動画）は、degraded で知らせ、短くだけキャッシュする', () => {
  const ttlOf = (spy: ReturnType<typeof spyOn>, query: string) =>
    (spy.mock.calls as unknown[][]).find((c) => String(c[1]).startsWith(`search:integrated:v14:${query}:`))?.[3];

  test('X の検索の失敗', async () => {
    stubWebSearch('degraded-realtime');
    const query = 'integrated degraded realtime';
    const rt = spyOn(yahoo, 'searchYahooRealtime').mockRejectedValue(new Error('Yahoo realtime provider failed: q: Yahoo realtime HTTP 503'));
    const set = spyOn(tenantCache, 'setToTenantCache');
    try {
      const first = await search(query, { includeRealtime: true });
      expect(first.degraded).toEqual(['realtime']);
      expect(first.realtime.count).toBe(0);
      expect(ttlOf(set, query)).toBe(CACHE_TTL_EMPTY);
    } finally {
      rt.mockRestore();
      set.mockRestore();
    }
  });

  test('X の検索の一部の失敗（partial）', async () => {
    stubWebSearch('degraded-realtime-partial');
    const query = 'integrated degraded realtime partial';
    const rt = spyOn(yahoo, 'searchYahooRealtime').mockResolvedValue({ items: [{ id: '1', text: 'post', url: 'https://x.com/a/status/1' }], count: 1, partial: true, providerErrors: [{ query: 'q', message: 'Yahoo realtime HTTP 503' }] } as never);
    const set = spyOn(tenantCache, 'setToTenantCache');
    try {
      const first = await search(query, { includeRealtime: true });
      expect(first.degraded).toEqual(['realtime']);
      expect(ttlOf(set, query)).toBe(CACHE_TTL_EMPTY);
    } finally {
      rt.mockRestore();
      set.mockRestore();
    }
  });

  test('古い Web の結果（stale・throttled）', async () => {
    const url = `http://127.0.0.1:${server.port}/degraded-web`;
    webSpy = spyOn(yahoo, 'searchYahooWeb').mockResolvedValue({ items: [{ title: 'Blue Widget', url, snippet: 'Blue widget page' }], count: 1, stale: true, throttled: true, stopReason: 'provider_rate_limited' } as never);
    const query = 'integrated degraded web';
    const set = spyOn(tenantCache, 'setToTenantCache');
    try {
      const first = await search(query);
      expect(first.degraded).toEqual(['web']);
      expect(ttlOf(set, query)).toBe(CACHE_TTL_EMPTY);
    } finally {
      set.mockRestore();
    }
  });

  test('動画の検索の失敗と、読めなかった動画', async () => {
    stubWebSearch('degraded-videos');
    const query = 'integrated degraded videos';
    const video = spyOn(yahoo, 'searchYahooVideo').mockRejectedValue(new Error('Yahoo video search failed: 503'));
    const set = spyOn(tenantCache, 'setToTenantCache');
    try {
      const first = await search(query, { videos: 1 });
      expect(first.degraded).toEqual(['videos']);
      expect(ttlOf(set, query)).toBe(CACHE_TTL_EMPTY);
      video.mockResolvedValue({ items: [{ title: 'v', url: 'https://www.youtube.com/watch?v=abcdefghijk' }] } as never);
      const real = scraper.scrapeUrl;
      const scrape = spyOn(scraper, 'scrapeUrl').mockImplementation((async (options: Parameters<typeof real>[0]) => {
        if (options.url.includes('youtube.com')) throw new Error('YouTube request failed');
        return real(options);
      }) as never);
      try {
        const again = await search(query, { videos: 1, noCache: true });
        expect(again.degraded).toEqual(['videos']);
      } finally {
        scrape.mockRestore();
      }
    } finally {
      video.mockRestore();
      set.mockRestore();
    }
  });

  // 以前は、公式アカウントの X の検索が 429 で止まっても（throttled の結果を返し、投げない）、印が付かず 30 分キャッシュしていた
  test('公式アカウントの X の検索が Yahoo に制限された（429）', async () => {
    clearYahooSearchCache();
    const query = 'integrated degraded official throttled';
    const page = `http://127.0.0.1:${server.port}/degraded-official`;
    const serp = `<a href="${page}" class="sw-Card__titleInner"><h3><span>Blue Widget</span></h3></a><p class="sw-Card__summary">Blue widget page</p>`;
    const realFetch = httpFetcher.fetchWithSafeRedirects;
    const officialQueries: string[] = [];
    // 上流（Yahoo の Web 検索・リアルタイム検索）だけを作り物にする。結果のページは 127.0.0.1 の本物を読む
    const upstream = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string, ...rest: unknown[]) => {
      const u = new URL(url);
      if (u.hostname === '127.0.0.1') return (realFetch as (...a: unknown[]) => unknown)(url, ...rest);
      if (u.hostname !== 'search.yahoo.co.jp') throw new Error(`unexpected host in test: ${u.hostname}`);
      if (!u.pathname.startsWith('/realtime/api/')) return { response: new Response(serp) };
      if (u.searchParams.get('p')?.includes('id:bluewidget')) {
        officialQueries.push(u.searchParams.get('p') ?? '');
        return { response: new Response('{}', { status: 429, headers: { 'retry-after': '30' } }) };
      }
      return { response: Response.json({ timeline: { entry: [] } }) };
    }) as never);
    const set = spyOn(tenantCache, 'setToTenantCache');
    try {
      const first = await search(query, { includeRealtime: true, officialAccountId: 'bluewidget' });
      expect(officialQueries.length).toBeGreaterThan(0);
      expect(first.degraded).toEqual(['realtime']);
      expect(ttlOf(set, query)).toBe(CACHE_TTL_EMPTY);
    } finally {
      upstream.mockRestore();
      set.mockRestore();
    }
  });

  test('欠けていない結果は、degraded を付けず、これまでどおり 30 分', async () => {
    stubWebSearch('not-degraded');
    const query = 'integrated not degraded';
    const set = spyOn(tenantCache, 'setToTenantCache');
    try {
      const first = await search(query);
      expect(first.degraded).toBeUndefined();
      expect(ttlOf(set, query)).toBe(CACHE_TTL_DEFAULT);
    } finally {
      set.mockRestore();
    }
  });
});

// 以前は、scrape は X の投稿の代わりのページ（FxTwitter の失敗で、アカウントの最近の投稿・概要だけ。警告つき）を 1 分にしていたが、
// そのページを含む search_deep・search_web（formats）の応答は、警告を見ずに 30 分キャッシュしていた（FxTwitter が戻っても全員に返った）
describe('X の投稿の代わりのページ（警告つき）を含む応答は、search_deep も search_web（formats）も短くだけキャッシュする', () => {
  const statusUrl = 'https://x.com/someone/status/1234567890777';
  let upstream: ReturnType<typeof spyOn> | undefined;
  beforeEach(() => {
    yahoo.resetYahooBreaker();
    yahoo.resetYahooCallGate();
    yahoo.resetYahooWebPressure();
    clearYahooSearchCache();
    yahoo.tripYahooBreaker(); // 同梱バイナリは起動しない
    // 上流（Yahoo の Web 検索・リアルタイム検索、FxTwitter）だけを作り物にする
    upstream = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
      const u = new URL(url);
      if (u.hostname === 'api.fxtwitter.com') return { response: new Response('unavailable', { status: 503 }) };
      if (u.hostname === 'search.yahoo.co.jp' && u.pathname.startsWith('/realtime/')) {
        return { response: Response.json({ timeline: { entry: [{ id: '999', screenName: 'someone', name: 'Someone', displayText: 'an older unrelated post', createdAt: 1_700_000_000 }] } }) };
      }
      if (u.hostname === 'search.yahoo.co.jp') {
        return { response: new Response(`<a href="${statusUrl}" class="sw-Card__titleInner"><h3><span>someone on X: requested post</span></h3></a><p class="sw-Card__summary">requested post snippet</p>`) };
      }
      throw new Error(`unexpected host in test: ${u.hostname}`);
    }) as never);
  });
  afterEach(() => {
    upstream?.mockRestore();
    yahoo.resetYahooBreaker();
    yahoo.resetYahooWebPressure();
  });

  test('search_deep', async () => {
    const query = 'integrated x fallback page';
    const set = spyOn(tenantCache, 'setToTenantCache');
    try {
      const r = await search(query);
      expect(r.results[0].warnings?.some((w: string) => w.includes('FxTwitter'))).toBe(true);
      const ttl = (set.mock.calls as unknown[][]).find((c) => String(c[1]).startsWith(`search:integrated:v14:${query}:`))?.[3];
      expect(ttl).toBe(CACHE_TTL_EMPTY);
    } finally {
      set.mockRestore();
    }
  });

  test('search_web（REST、formats: markdown）', async () => {
    const set = spyOn(tenantCache, 'setToTenantCache');
    try {
      const r = await searchWebForRest({ query: 'web x fallback page', formats: ['markdown'], limit: 1 } as never, 'legacy');
      expect(r.data.items[0].warnings?.some((w: string) => w.includes('FxTwitter'))).toBe(true);
      const ttl = (set.mock.calls as unknown[][]).find((c) => String(c[1]).startsWith('search:web:'))?.[3];
      expect(ttl).toBe(CACHE_TTL_EMPTY);
    } finally {
      set.mockRestore();
    }
  });
});
