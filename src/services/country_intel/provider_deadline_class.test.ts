import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { PROVIDER_UPSTREAMS } from '../../test_fixtures/country_intel_upstreams.js';
import { resetProviderHttpState } from './provider_http.js';
import type { CountryIntelProvider, ProviderResult } from './provider_registry.js';
import { createSocialPostsProvider } from './providers/social_posts.js';
import { researchCountryContext } from './report.js';
import { defaultCountryIntelProviderIds } from './runtime.js';

/**
 * 種類の検査「締め切りで、集めた項目を捨てる」（再監査 3〜6 回目）。既定の提供元を全部（runtime.ts の一覧から）、偽の上流で回す。
 * 最初の取得は答え、あとの取得は中止されるまで答えない（hang）か、頭だけ返して本文の途中で止まる（body。中止しても止まったまま。
 * 提供元は、本文も自分の締め切りの signal で読む）。どの提供元も、次のどちらか:
 * - SINGLE_REQUEST: 普段の実行で上流に 1 回しか尋ねない（試験が、本当に 1 回かを確かめる。query・topics・social のある依頼でも）
 * - CHAIN: 最初の答えには項目が無く（一覧・Cookie）、次の 1 回が項目を持つ（最初だけ答えて、あとが失敗すると 0 件であることを確かめる）
 * - それ以外: 時間の上限より前に切り上げ、集めた項目を partial で返し、欠けに時間切れを書き、共有のキャッシュに入れない
 * 新しい提供元は、PROVIDER_UPSTREAMS（src/test_fixtures/country_intel_upstreams.ts）に偽の上流を足すまで落ちる
 */

/** 普段の実行で上流に 1 回だけ尋ねる提供元（失敗したときの退避先は、最初の答えに項目があれば尋ねない） */
const SINGLE_REQUEST: Record<string, string> = {
  gdacs: 'API の 1 回。RSS は API が失敗したときだけの退避先',
  usgs: '1 日分の GeoJSON の 1 回',
  eonet: '開いている事象の一覧の 1 回',
  wiki_current: 'その日の Current events の頁の 1 回',
  baidu_hot: 'API の 1 回。ページと TopHub の写しは、前の段で取れなかったときだけ',
  weibo_hot: '熱搜の 1 回。NewsNow の写しは、直接の取得が失敗したときだけ',
  zhihu_hot: '熱榜の 1 回',
  toutiao_hot: '熱榜の 1 回',
  wallstreet_live: '快訊の一覧の 1 回',
  thepaper_hot: '熱門の一覧の 1 回',
  bluesky: '検索の 1 回',
  yahoo_realtime: 'リアルタイム検索の 1 回',
};

/** 最初の答えに項目が無く、続く 1 回で項目を取る提供元（最初の答えだけでは、捨てる項目が無い） */
const CHAIN: Record<string, string> = {
  gdelt_export: '最初は書き出しの一覧（lastupdate.txt）だけ。項目は次の ZIP にある',
  so360_search: '最初は Cookie を配る 302 だけ。項目は Cookie を付けた次のページにある',
};

const TIMEOUT_MS = 800;
const CUT = '実行の時間内に';

type Mode = 'healthy' | 'hang' | 'body' | 'fail';

/** 取得が中止されるまで答えない */
const hang = (init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
/** 頭（200）は返し、本文は途中で止まる（閉じない。取得の中止でも止まったまま） */
const stalledBody = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[{"items": [{"title": ')); } }), { headers: { 'content-type': 'application/json' } });

/** SINGLE_REQUEST の提供元に、部品の依頼に足して回す欄（検索語・話題・SNS の指定で、尋ねる数が増えないか） */
const REQUEST_VARIANTS: Array<Record<string, unknown>> = [
  { query: 'earthquake' },
  { topics: ['politics', 'economy', 'disasters', 'media_activity', 'social_observations'] },
  { includeSocial: true, social: { platforms: ['weibo', 'threads', 'instagram', 'facebook'], queries: [{ platform: 'weibo', query: '地震' }, { platform: 'threads', query: 'earthquake' }], lookbackHours: 72 } },
  { query: 'earthquake', topics: ['economy'], includeSocial: true, social: { lookbackHours: 168 } },
];

/** 1 つの提供元を、報告の実行口（researchCountryContext）で回す。最初の取得は、提供元の実行（run）ごとに数え直す（やり直し・2 回目の検索も同じ形） */
async function runProvider(id: string, mode: Mode, override?: (url: string) => Response | undefined, extra: Record<string, unknown> = {}) {
  const fixture = { ...PROVIDER_UPSTREAMS[id], request: { ...PROVIDER_UPSTREAMS[id].request, ...extra } };
  let requests = 0;
  let first = true;
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    requests++;
    const answer = override?.(url);
    if (answer) return answer;
    if (mode === 'healthy' || first) {
      first = false;
      return fixture.healthy(url, init);
    }
    return mode === 'fail' ? new Response('unavailable', { status: 503 }) : mode === 'body' ? stalledBody() : hang(init);
  };
  return runReport(id, fixture.create(fetch), fixture, () => { first = true; }).then((result) => ({ ...result, requests }));
}

/** 提供元を報告の実行口で回し、その実行の記録と、共有のキャッシュに入れた結果を返す */
async function runReport(id: string, base: CountryIntelProvider, fixture: { request: Record<string, unknown>; sources?: unknown[]; systemTime?: string }, onRun = () => {}) {
  const provider: CountryIntelProvider = {
    ...base,
    timeoutMs: TIMEOUT_MS,
    run: (input, signal) => {
      onRun();
      return base.run(input, signal);
    },
  };
  const sets: ProviderResult[] = [];
  const cache = { get: () => undefined, set: (_key: string, value: ProviderResult) => { sets.push(value); } };
  if (fixture.systemTime) setSystemTime(new Date(fixture.systemTime));
  try {
    const report = await researchCountryContext(fixture.request as never, {
      providers: [provider], cache, timeoutMs: TIMEOUT_MS, tenantId: 'legacy', ...(fixture.sources ? { sources: fixture.sources as never } : {}),
    });
    return { run: report.providerCoverage.find((r) => r.provider === id), sets };
  } finally {
    setSystemTime();
  }
}

beforeEach(() => resetProviderHttpState());
afterEach(() => resetProviderHttpState());

describe('締め切りで集めた項目を捨てない（既定の提供元の全部）', () => {
  test('既定の提供元の全部に偽の上流があり、表は既定の提供元だけを挙げる', () => {
    const ids = [...defaultCountryIntelProviderIds] as string[];
    expect(ids.filter((id) => !PROVIDER_UPSTREAMS[id])).toEqual([]);
    expect(Object.keys(PROVIDER_UPSTREAMS).filter((id) => !ids.includes(id))).toEqual([]);
    expect([...Object.keys(SINGLE_REQUEST), ...Object.keys(CHAIN)].filter((id) => !ids.includes(id))).toEqual([]);
    expect(Object.keys(SINGLE_REQUEST).filter((id) => id in CHAIN)).toEqual([]);
  });

  for (const id of defaultCountryIntelProviderIds) {
    test(id, async () => {
      const healthy = await runProvider(id, 'healthy');
      expect({ status: healthy.run?.status, itemCount: (healthy.run?.itemCount ?? 0) > 0 }).toEqual({ status: 'success', itemCount: true });
      if (SINGLE_REQUEST[id]) {
        const counts = [healthy.requests];
        for (const extra of REQUEST_VARIANTS) counts.push((await runProvider(id, 'healthy', undefined, extra)).requests);
        expect({ id, requests: counts }).toEqual({ id, requests: counts.map(() => 1) });
        return;
      }
      // 1 回だけ尋ねる提供元は SINGLE_REQUEST に理由を書いて挙げる（ここで落ちたら、表に足す）
      expect({ id, multiRequest: healthy.requests > 1 }).toEqual({ id, multiRequest: true });
      if (CHAIN[id]) {
        const chained = await runProvider(id, 'fail');
        expect({ id, itemCount: chained.run?.itemCount }).toEqual({ id, itemCount: 0 });
        return;
      }
      for (const mode of ['hang', 'body'] as const) {
        const cut = await runProvider(id, mode);
        expect({
          id,
          mode,
          status: cut.run?.status,
          collected: (cut.run?.itemCount ?? 0) > 0,
          cutoffGap: Boolean(cut.run?.gaps?.some((gap) => gap.reason.includes(CUT))),
          cachedPartial: cut.sets.filter((value) => value.status === 'partial').length,
        }).toEqual({ id, mode, status: 'partial', collected: true, cutoffGap: true, cachedPartial: 0 });
      }
    });
  }
});

describe('同じ種類の欠けた結果（再監査 5 回目の個別の指摘）', () => {
  test('World Bank: 1 つの指標の失敗で欠けた結果は、欠けた指標を gaps に書き、共有のキャッシュに入れない', async () => {
    const result = await runProvider('worldbank', 'healthy', (url) => (url.includes('/FP.CPI.TOTL.ZG') ? new Response('unavailable', { status: 503 }) : undefined));
    expect(result.run).toMatchObject({ status: 'partial', itemCount: 5 });
    expect(result.run?.gaps?.map((gap) => gap.reason).join(' ')).toContain('FP.CPI.TOTL.ZG');
    expect(result.sets).toEqual([]);
  });

  test('Google News: 200 の HTML（同意画面など）は、ニュースの 0 件にせず、その検索語の失敗にする', async () => {
    let n = 0;
    const result = await runProvider('google_news', 'healthy', () => (++n === 1 ? new Response('<html><body>consent</body></html>', { headers: { 'content-type': 'text/html' } }) : undefined));
    expect(result.run?.status).toBe('partial');
    expect(result.run?.gaps?.map((gap) => gap.reason).join(' ')).toContain('fetch_failed');
  });

  test('social_posts: 回路が開いている間の断り（paused after rate limiting）だけで何も取れなければ rate_limited', async () => {
    const service = {
      search: async (q: { platform: string; query: string }) => ({
        status: 'unavailable', platform: q.platform, query: q.query, searchMode: 'web_index', items: [], matchedInWindow: 0, unknownTime: 0, excluded: 0,
        failures: ['discovery: Yahoo web search is paused after rate limiting'], warnings: [],
      }),
      enrichWeiboTop: async (items: unknown[]) => items,
      fetch: async () => { throw new Error('unused'); },
    };
    const result = await runReport('social_posts', createSocialPostsProvider({ service: service as never }), { request: { region: 'Japan', includeSocial: true, social: { platforms: ['threads'] } } });
    expect(result.run?.status).toBe('rate_limited');
  });
});
