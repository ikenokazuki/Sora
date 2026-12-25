import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { ResourceBusyError } from '../../errors.js';
import * as httpFetcher from '../../http_fetcher.js';
import { clearYahooSearchCache } from '../../retrieval/yahoo_cache.js';
import { runAsCaller } from '../../security/caller.js';
import * as yahoo from '../yahoo.js';
import { ProviderHttpError, ProviderNetworkError, type ProviderCache } from './provider_registry.js';
import { createYahooWebSearchAdapter, defaultCountryIntelProviderIds, researchCountryWithDefaults } from './runtime.js';
import { createOfficialWebProvider } from './providers/official_web.js';
import { within } from '../../test_fixtures/browser_slots.js';

/**
 * 国の情報の Web 検索（Yahoo）の順番・予算の断り（ResourceBusyError。設計 6。穴 25）は、握って空の結果にしない。
 * 空の「成功」の結果が、tenant を含まないキーで 1 時間キャッシュされ、予算に余裕のある別の利用者にも、0 件が返るため。
 * 断りは、提供元の失敗として投げる（キャッシュに入らない）。Web 検索が制限中（throttled）・どの経路も答えなかった（failed）ときも、失敗にする。
 */

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});
const busy = () => new ResourceBusyError('Yahoo への問い合わせの、この利用者の予算を使い切りました', 'tenant_budget', 30, 'yahoo');
const run = () => createYahooWebSearchAdapter()('東京 公式', 5, new AbortController().signal);

describe('createYahooWebSearchAdapter', () => {
  test('Web 検索の断りは、握らず、そのまま投げる', async () => {
    const error = busy();
    spies.push(spyOn(yahoo, 'searchYahooWeb').mockRejectedValue(error));
    await expect(run()).rejects.toBe(error);
  });

  // 以前は、0 件のとき、Web 検索の回路（canRequest）も混み具合の記録も通らない直取得を、もう 1 回出していた（報告 1 回で最大 12 回）
  test('Web 検索が 0 件なら、Yahoo へもう 1 回は出さず、空の結果', async () => {
    spies.push(spyOn(yahoo, 'searchYahooWeb').mockResolvedValue({ items: [] }));
    const direct = spyOn(yahoo, 'fetchYahooWebDirect').mockResolvedValue([]);
    spies.push(direct);
    expect(await run()).toEqual([]);
    expect(direct).not.toHaveBeenCalled();
  });

  test('混み合い以外の Web 検索の失敗も、空の結果にせず、投げる', async () => {
    const error = new Error('boom');
    spies.push(spyOn(yahoo, 'searchYahooWeb').mockRejectedValue(error));
    await expect(run()).rejects.toBe(error);
  });

  test('制限中（throttled）の空の結果は 429、どの経路も答えなかった（failed）空の結果は通信の失敗にする', async () => {
    spies.push(spyOn(yahoo, 'searchYahooWeb').mockResolvedValueOnce({ items: [], throttled: true }).mockResolvedValueOnce({ items: [], failed: true }));
    const throttled = await run().then(() => undefined, (e: unknown) => e);
    expect(throttled).toBeInstanceOf(ProviderHttpError);
    expect((throttled as ProviderHttpError).status).toBe(429);
    expect(await run().then(() => undefined, (e: unknown) => e)).toBeInstanceOf(ProviderNetworkError);
  });

  test('結果があれば、そのまま返す', async () => {
    spies.push(spyOn(yahoo, 'searchYahooWeb').mockResolvedValue({ items: [{ url: 'https://example.org/a', title: 'a', snippet: 's' }] }));
    expect(await run()).toEqual([{ url: 'https://example.org/a', title: 'a', snippet: 's' }]);
  });
});

// 以前は、制限中・失敗の Web 検索の空の結果を、0 件の成功として共有のキャッシュに 1 時間入れ、回路が開いていても直取得をもう 1 回出していた
describe('official_web（既定の実行口）: 制限中・失敗の Web 検索', () => {
  const realFetch = globalThis.fetch;
  const savedWebSearch = process.env.SORA_INTEL_WEB_SEARCH;
  let fetched = 0;
  let sets: string[] = [];
  const cache: ProviderCache = { get: () => undefined, set: (key) => { sets.push(key); } };
  const fakeYahoo = (status: number) => {
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async () => { fetched++; return { response: new Response('x', { status }) }; }) as never));
  };
  beforeEach(() => {
    process.env.SORA_INTEL_WEB_SEARCH = 'on';
    yahoo.resetYahooBreaker();
    yahoo.resetYahooCallGate();
    yahoo.resetYahooWebPressure();
    clearYahooSearchCache();
    yahoo.tripYahooBreaker(); // 同梱バイナリは起動しない
    fetched = 0;
    sets = [];
    globalThis.fetch = (async () => { throw new Error('no network in tests'); }) as unknown as typeof fetch;
  });
  afterEach(() => {
    setSystemTime();
    globalThis.fetch = realFetch;
    if (savedWebSearch === undefined) delete process.env.SORA_INTEL_WEB_SEARCH;
    else process.env.SORA_INTEL_WEB_SEARCH = savedWebSearch;
    yahoo.resetYahooBreaker();
    yahoo.resetYahooWebPressure();
  });
  const report = () => researchCountryWithDefaults(
    { region: 'Japan' },
    { cache },
    { disabledProviders: defaultCountryIntelProviderIds.filter((id) => id !== 'official_web'), scrapeArticle: async () => ({}) },
  );
  const officialRun = (r: Awaited<ReturnType<typeof report>>) => r.providerCoverage.find((p) => p.provider === 'official_web');

  // 以前は、Web 検索が制限中に返した古い結果（stale）を、ふつうの結果として共有のキャッシュに 1 時間入れていた（古い結果が 1 時間ずつ延びた）
  test('Web 検索が古い結果（stale・throttled）を返したら、報告には使うが、partial にして、キャッシュに入れない', async () => {
    const serp = '<a href="https://www.kantei.go.jp/jp/a" class="sw-Card__titleInner"><h3><span>首相官邸の発表</span></h3></a><p class="sw-Card__summary">日本 政府 発表</p>';
    let status = 200;
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async () => { fetched++; return { response: new Response(status === 200 ? serp : 'x', { status }) }; }) as never));
    const first = await report();
    expect(officialRun(first)?.status).toBe('success');
    expect(sets.filter((key) => key.includes('official_web')).length).toBeGreaterThan(0);
    sets = [];
    status = 429;
    setSystemTime(new Date(Date.now() + 6 * 60_000)); // Web 検索の新しい結果の 5 分を過ぎ、古い結果の 30 分の内
    const second = await report();
    expect(officialRun(second)).toMatchObject({ status: 'partial', errorCode: 'PROVIDER_PARTIAL' });
    expect(officialRun(second)?.itemCount).toBeGreaterThan(0);
    expect(sets.filter((key) => key.includes('official_web'))).toEqual([]);
  });

  // 以前は、依頼の noCache が Web 検索に届かず、2 回目は Yahoo の結果の覚え（5 分）から返していた（8 回目の再監査 C F1）
  test('noCache: true の 2 回目も、Yahoo の結果の覚えを読まず、Yahoo に聞き直す', async () => {
    const serp = '<a href="https://www.kantei.go.jp/jp/a" class="sw-Card__titleInner"><h3><span>首相官邸の発表</span></h3></a><p class="sw-Card__summary">日本 政府 発表</p>';
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async () => { fetched++; return { response: new Response(serp) }; }) as never));
    const fresh = () => researchCountryWithDefaults({ region: 'Japan', noCache: true }, { cache },
      { disabledProviders: defaultCountryIntelProviderIds.filter((id) => id !== 'official_web'), scrapeArticle: async () => ({}) });
    expect(officialRun(await fresh())?.status).toBe('success');
    const first = fetched;
    fetched = 0;
    yahoo.resetYahooCallGate();
    expect(officialRun(await fresh())?.status).toBe('success');
    expect(first).toBeGreaterThan(0);
    expect(fetched).toBe(first);
  });

  // 以前は、あとの 1 つの検索語が制限・失敗すると、それまでの検索語で集めた項目を全部捨て、提供元ごと失敗にしていた
  // （失敗のときは、提供元ごとやり直して、成功した検索語も取り直した）
  for (const [label, status] of [['制限中（429）', 429], ['失敗（503）', 503]] as const) {
    test(`2 段目の 2 つ目の検索語が${label}でも、集めた項目を返し、partial にして、キャッシュに入れない。提供元ごとのやり直しもしない`, async () => {
      const sent: string[] = [];
      spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
        fetched++;
        const p = new URL(url).searchParams.get('p') ?? '';
        sent.push(p);
        if (sent.filter((q) => q.startsWith('site:')).length >= 2) return { response: new Response('x', { status }) };
        return { response: new Response(`<a href="https://www.kantei.go.jp/jp/${sent.length}" class="sw-Card__titleInner"><h3><span>首相官邸の発表 ${sent.length}</span></h3></a><p class="sw-Card__summary">日本 政府 発表</p>`) };
      }) as never));
      const r = await report();
      const run = officialRun(r);
      expect(run).toMatchObject({ status: 'partial', itemCount: 2 });
      expect(run?.gaps?.some((gap) => gap.area === 'official')).toBe(true);
      expect(sets.filter((key) => key.includes('official_web') && key.includes('site:'))).toEqual([]);
      expect(fetched).toBe(3); // 1 段目の 1 回と、2 段目の 2 回。失敗した検索語のあとは出さず、提供元ごとのやり直しもしない
    });
  }

  // 以前は、あとの検索語の 1 つが遅いと、実行の時間の上限で提供元ごと切れ、答えた検索語の項目まで捨てていた（PROVIDER_TIMEOUT、欠けなし）
  test('2 段目の 2 つ目の検索語が実行の時間を超えても、集めた項目を返し、partial にして、キャッシュに入れない', async () => {
    const sent: string[] = [];
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
      const p = new URL(url).searchParams.get('p') ?? '';
      sent.push(p);
      if (p.startsWith('site:') && sent.filter((q) => q.startsWith('site:')).length >= 2) await Bun.sleep(2500);
      return { response: new Response(`<a href="https://www.kantei.go.jp/jp/${sent.length}" class="sw-Card__titleInner"><h3><span>首相官邸の発表 ${sent.length}</span></h3></a><p class="sw-Card__summary">日本 政府 発表</p>`) };
    }) as never));
    const r = await researchCountryWithDefaults(
      { region: 'Japan' },
      { cache, timeoutMs: 1500 },
      { disabledProviders: defaultCountryIntelProviderIds.filter((id) => id !== 'official_web'), scrapeArticle: async () => ({}) },
    );
    const run = officialRun(r);
    expect(run).toMatchObject({ status: 'partial', errorCode: 'PROVIDER_PARTIAL', itemCount: 2 });
    expect(run?.gaps?.some((gap) => gap.area === 'official')).toBe(true);
    expect(sets.filter((key) => key.includes('official_web') && key.includes('site:'))).toEqual([]);
    expect(sent.filter((q) => q.startsWith('site:')).length).toBe(2); // 切り上げたあとの検索語は出さない
  });

  test('最初の検索語が実行の時間の 8 割を超えたら、時間切れ（やり直さない失敗）にする', async () => {
    const provider = createOfficialWebProvider({ searchWeb: () => new Promise(() => {}) });
    const queries = [{ pass: 2 as const, providerId: 'official_web', query: 'q1', topics: [], maxItems: 10 }];
    const error = await within(provider.run({ request: { region: 'Japan' }, region: { name: '日本' }, queries, timeoutMs: 200 } as never, new AbortController().signal).then(() => undefined, (e: unknown) => e), 3000);
    expect((error as Error).name).toBe('TimeoutError');
  });

  test('あとの検索語が順番・予算で断られたら、集めた項目があっても、提供元ごと断る（PROVIDER_BUSY）', async () => {
    const provider = createOfficialWebProvider({
      searchWeb: async (query) => {
        if (query.includes('q2')) throw new ResourceBusyError('Yahoo への問い合わせの、この利用者の予算を使い切りました', 'tenant_budget', 30, 'yahoo');
        return [{ url: 'https://www.kantei.go.jp/jp/1', title: 'a', snippet: 's' }];
      },
      verifiedDomains: ['kantei.go.jp'],
    });
    const queries = ['q1', 'q2'].map((query) => ({ pass: 2 as const, providerId: 'official_web', query, topics: [], maxItems: 10 }));
    const error = await provider.run({ request: { region: 'Japan' }, region: { name: '日本' }, queries } as never, new AbortController().signal).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(ResourceBusyError);
  });

  test('Web 検索が全部失敗したら、official_web は失敗で、キャッシュに入らない', async () => {
    fakeYahoo(503);
    const r = await report();
    expect(officialRun(r)?.status).toBe('unavailable');
    expect(sets.filter((key) => key.includes('official_web'))).toEqual([]);
    expect(fetched).toBe(4); // 2 つの段（2 段目は、公式のサイトの site: 検索）で、最初の語の 1 回と、通信の失敗の再試行の 1 回ずつ。追加の直取得は無い
  });

  test('回路が開いているときは、Yahoo へ出さず、official_web は rate_limited で、キャッシュに入らない', async () => {
    fakeYahoo(429);
    for (let i = 0; i < 3; i++) yahoo.yahooWebPressure.onRateLimit();
    const r = await report();
    expect(officialRun(r)?.status).toBe('rate_limited');
    expect(sets.filter((key) => key.includes('official_web'))).toEqual([]);
    expect(fetched).toBe(0);
  });
});

// 以前は、国の情報の X のリアルタイム検索（yahoo_realtime）が、利用者ごとの Yahoo の予算を通らなかった（docs/reference.md 4.6 は、X のリアルタイム検索も予算を使うと書いていた）
describe('yahoo_realtime（既定の実行口）: 利用者ごとの Yahoo の予算', () => {
  const savedIsolation = process.env.SORA_ISOLATION;
  beforeEach(() => {
    process.env.SORA_ISOLATION = 'strict';
    yahoo.resetYahooCallGate();
  });
  afterEach(() => {
    if (savedIsolation === undefined) delete process.env.SORA_ISOLATION;
    else process.env.SORA_ISOLATION = savedIsolation;
    yahoo.resetYahooCallGate();
  });

  test('予算を使い切った利用者は、Yahoo へ出さず、その提供元だけ rate_limited（PROVIDER_BUSY）。再試行もしない', async () => {
    let fetched = 0;
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async () => { fetched++; return { response: Response.json({ timeline: { entry: [] } }) }; }) as never));
    for (let i = 0; i < 60; i++) runAsCaller('name:A', () => yahoo.yahooGate.spend()); // strict は 1 分に 60 回
    const r = await runAsCaller('name:A', () => researchCountryWithDefaults(
      { region: 'Japan', includeSocial: true },
      { cache: null },
      { disabledProviders: defaultCountryIntelProviderIds.filter((id) => id !== 'yahoo_realtime') },
    ));
    const run = r.providerCoverage.find((p) => p.provider === 'yahoo_realtime');
    expect(run).toMatchObject({ status: 'rate_limited', errorCode: 'PROVIDER_BUSY' });
    expect(fetched).toBe(0);
  });
});
