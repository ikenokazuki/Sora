import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  isYahooRateLimitText,
  yahooResultHasData,
  isYahooRateLimitedError,
  isYahooBreakerOpen,
  tripYahooBreaker,
  resetYahooBreaker,
  resetYahooCallGate,
  resetYahooWebPressure,
  yahooWebPressure,
  YahooProviderError,
  parseRetryAfterMs,
  searchYahooWeb,
  searchYahooRealtime,
} from './yahoo.js';
import { searchRealtimeCached } from '../yahoo_search_cache.js';
const SAVED_ENV: Record<string, string | undefined> = {
  SORA_YAHOO_MCP_PATH: process.env.SORA_YAHOO_MCP_PATH,
  SORA_YAHOO_MIN_INTERVAL_MS: process.env.SORA_YAHOO_MIN_INTERVAL_MS,
  SORA_YAHOO_BREAKER_COOLDOWN_MS: process.env.SORA_YAHOO_BREAKER_COOLDOWN_MS,
};
afterEach(() => {
  for (const k of Object.keys(SAVED_ENV)) {
    const v = SAVED_ENV[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetYahooBreaker();
  resetYahooCallGate();
});
beforeEach(() => {
  resetYahooBreaker();
  resetYahooCallGate();
  resetYahooWebPressure();
  delete process.env.SORA_YAHOO_BREAKER_COOLDOWN_MS;
  process.env.SORA_YAHOO_MIN_INTERVAL_MS = '0';
});
describe('yahoo throttle discipline (hermetic)', () => {
  test('detects rate-limit text', () => {
    expect(isYahooRateLimitText('HTTP 429 Too Many Requests')).toBe(true);
    expect(isYahooRateLimitText('rate limit exceeded')).toBe(true);
    expect(isYahooRateLimitText('request throttled by upstream')).toBe(true);
    expect(isYahooRateLimitText('[]')).toBe(false);
    expect(isYahooRateLimitText('')).toBe(false);
    expect(isYahooRateLimitText('HTTP 429 Too Many Requests')).toBe(true);
    expect(isYahooRateLimitText('error 429')).toBe(true);
    expect(isYahooRateLimitText('価格は1,429円です')).toBe(false);
    expect(isYahooRateLimitText('住所は東京都港区1-4-29です')).toBe(false);
    expect(isYahooRateLimitText('cursorWf66Dt429gJBJhVN3r')).toBe(false);
    expect(isYahooRateLimitText('status code 429')).toBe(true);
  });
  // 以前は環境変数が未設定だと初期の間隔が 0 だった。provider_pressure の既定値が、この単一のインスタンスまで届くことを固定する
  test('web pressure singleton starts at 400 ms after a reset', () => {
    resetYahooWebPressure();
    expect(yahooWebPressure.snapshot().spacingMs).toBe(400);
  });
  test('data payloads win over incidental matches', () => {
    expect(yahooResultHasData(JSON.stringify({ items: [{ title: 'a' }] }))).toBe(true);
    expect(yahooResultHasData(JSON.stringify([{ id: '1' }]))).toBe(true);
    expect(yahooResultHasData(JSON.stringify({ items: [] }))).toBe(false);
    expect(yahooResultHasData('not json')).toBe(false);
  });
  test('recognizes rate-limited errors', () => {
    const e: any = new Error('limited');
    e.code = 'YAHOO_RATE_LIMITED';
    expect(isYahooRateLimitedError(e)).toBe(true);
    expect(isYahooRateLimitedError(new Error('other'))).toBe(false);
    expect(isYahooRateLimitedError(null)).toBe(false);
  });
  test('breaker opens on trip and closes after cooldown', () => {
    expect(isYahooBreakerOpen()).toBe(false);
    tripYahooBreaker();
    expect(isYahooBreakerOpen()).toBe(true);
    process.env.SORA_YAHOO_BREAKER_COOLDOWN_MS = '0';
    expect(isYahooBreakerOpen()).toBe(false);
  });
  // ブレーカーは同梱バイナリだけを止める。直取得の失敗のあと、バイナリは呼ばない（以前は、直取得も止めて throttled の空にしていた）
  test('open breaker skips the bundled binary after a failed direct fetch', async () => {
    tripYahooBreaker();
    let direct = 0;
    let mcp = 0;
    const res = await searchYahooWeb({ query: 'throttle probe', disableFallback: true }, {
      fetchYahooWebDirect: async () => { direct++; throw new Error('ECONNRESET'); },
      callYahooMcp: async () => { mcp++; return { content: [{ type: 'text', text: '{"items":[]}' }] }; },
    } as any);
    expect([direct, mcp]).toEqual([1, 0]);
    expect(res.items).toEqual([]);
    expect(res.throttled).toBeUndefined();
  });
  test('realtime waves abort with throttled stop on injected 429', async () => {
    const rateErr: any = new Error('Yahoo provider rate limited');
    rateErr.code = 'YAHOO_RATE_LIMITED';
    const res = await searchYahooRealtime({
      query: 'throttle probe realtime',
      detailEnrichment: false,
      _callMcp: async () => { throw rateErr; },
    } as any);
    expect(res.stopReason).toBe('throttled');
    expect((res as any).throttled).toBe(true);
  });
  test('parseRetryAfterMs reads seconds and HTTP dates', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('2')).toBe(2000);
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs('garbage')).toBeUndefined();
    const future = new Date(Date.now() + 5000).toUTCString();
    const ms = parseRetryAfterMs(future)!;
    expect(ms).toBeGreaterThan(4000);
    expect(ms).toBeLessThanOrEqual(5000);
  });
  test('structured direct 429 carries Retry-After into the controller cooldown', async () => {
    const rateErr: any = new Error('Yahoo provider rate limited');
    rateErr.code = 'YAHOO_RATE_LIMITED';
    const res = await searchYahooWeb(
      { query: 'throttle probe structured', disableFallback: true },
      {
        callYahooMcp: async () => { throw rateErr; },
        fetchYahooWebDirect: async () => { throw new YahooProviderError('Yahoo direct fetch failed: 429', 429, 60000); },
      } as any,
    );
    expect(res.items).toEqual([]);
    expect(res.throttled).toBe(true);
    expect(yahooWebPressure.canRequest()).toBe(false);
  });
  test('partial wave failure keeps sibling results and stops further waves', async () => {
    const rateErr: any = new Error('Yahoo provider rate limited');
    rateErr.code = 'YAHOO_RATE_LIMITED';
    let calls = 0;
    const item = { id: '7', author_handle: 'kimisora_JPN', author_name: 'test', text: 'SPARK 出演のお知らせ', url: 'https://x.com/kimisora_JPN/status/7', created_at: 1758000000 };
    const res = await searchYahooRealtime({
      query: 'SPARK 出演 辞退 id:kimisora_JPN',
      detailEnrichment: false,
      _callMcp: async () => {
        calls += 1;
        if (calls === 1) throw rateErr;
        return { content: [{ text: JSON.stringify({ items: [item] }) }] };
      },
    } as any);
    expect(res.stopReason).toBe('throttled');
    expect((res as any).throttled).toBe(true);
    expect(res.items.length).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(2);
  });
});

// 同梱バイナリの 429 は、バイナリの経路だけを止める（以前は、共有のブレーカーが開いて、直取得で動く Web 検索も全員ぶん throttled の空になった）
describe('Web 検索: ブレーカーは同梱バイナリの経路だけを止める', () => {
  const item = (i: number) => ({ url: `https://example${i}.test/page`, title: `title ${i}`, snippet: `snippet ${i}` });
  const rateLimitedMcp = async () => ({ isError: true, content: [{ type: 'text', text: 'Error: HTTP 429 Too Many Requests' }] });

  test('追加の検索（rescue）も、主の検索と同じ経路（差し込みの直取得 → 代替のバイナリ）を通る', async () => {
    const directQueries: string[] = [];
    let mcpCalls = 0;
    const res = await searchYahooWeb({ query: '君と見るそら ライブ 日程 2026年12月', noCache: true }, {
      fetchYahooWebDirect: async (q: string) => { directQueries.push(q); return directQueries.length === 1 ? [item(1)] : [item(2), item(3)]; },
      callYahooMcp: async () => { mcpCalls++; throw new Error('the binary must not be used while the direct fetch answers'); },
    } as any);
    expect(directQueries).toEqual(['君と見るそら ライブ 日程 2026年12月', '君と見るそら']);
    expect(mcpCalls).toBe(0);
    expect(res.adaptiveUnion).toBe(true);
    expect(res.count).toBe(3);
  });

  test('ブレーカーが開いていても、直取得の Web 検索は続く（バイナリは呼ばない）', async () => {
    tripYahooBreaker();
    let direct = 0;
    let mcp = 0;
    const res = await searchYahooWeb({ query: 'まったく別の検索語', disableFallback: true, noCache: true }, {
      fetchYahooWebDirect: async () => { direct++; return Array.from({ length: 10 }, (_, i) => item(i)); },
      callYahooMcp: async () => { mcp++; return { content: [{ type: 'text', text: '{"items":[]}' }] }; },
    } as any);
    expect(direct).toBe(1);
    expect(mcp).toBe(0);
    expect(res.throttled).toBeUndefined();
    expect(res.count).toBe(10);
  });

  test('ブレーカーが開いている間は、直取得が 0 件でも、代替のバイナリを呼ばない', async () => {
    tripYahooBreaker();
    let mcp = 0;
    const res = await searchYahooWeb({ query: '0 件の語', disableFallback: true, noCache: true }, {
      fetchYahooWebDirect: async () => [],
      callYahooMcp: async () => { mcp++; return { content: [{ type: 'text', text: '{"items":[]}' }] }; },
    } as any);
    expect(mcp).toBe(0);
    expect(res.count).toBe(0);
    expect(res.throttled).toBeUndefined();
  });

  test('バイナリの 429 は、直取得の混み具合（全員の直取得の門）に数えない', async () => {
    for (let i = 0; i < 4; i++) {
      await searchYahooWeb({ query: `バイナリ 429 ${i}`, disableFallback: true, noCache: true }, {
        fetchYahooWebDirect: async () => { throw new Error('ECONNRESET'); },
        callYahooMcp: rateLimitedMcp,
      } as any);
    }
    expect(yahooWebPressure.snapshot().recentRateLimits).toBe(0);
    expect(yahooWebPressure.canRequest()).toBe(true);
  });

  test('直取得の 429 は、これまでどおり混み具合に数え、代替も 0 件なら throttled で止める', async () => {
    let direct = 0;
    const res = await searchYahooWeb({ query: '君と見るそら 明日 12月25日 ライブ 渋谷', noCache: true }, {
      fetchYahooWebDirect: async () => { direct++; throw new YahooProviderError('Yahoo direct fetch failed: 429', 429); },
      callYahooMcp: async () => ({ content: [{ type: 'text', text: '{"items":[]}' }] }),
    } as any);
    expect(direct).toBe(1);
    expect(res.throttled).toBe(true);
    expect(yahooWebPressure.snapshot().recentRateLimits).toBe(1);
  });
});

// 以前は、混み具合の問い合わせの数（high 1・medium 2・low 3）が追加の検索だけを絞り、失敗が続く語では候補ごとに上流を 2 回ずつ呼んだ
describe('Web 検索: 候補の数を、混み具合の問い合わせの数で絞る', () => {
  const query = '君と見るそら 明日 12月25日 ライブ 渋谷'; // 候補は 5 つ
  const failing = () => {
    const counts = { direct: 0, mcp: 0 };
    return {
      counts,
      deps: {
        fetchYahooWebDirect: async () => { counts.direct++; throw new YahooProviderError('Yahoo direct fetch failed: 503', 503); },
        callYahooMcp: async () => { counts.mcp++; throw new Error('Yahoo MCP tool "yahoo_web_search" timed out after 15000ms'); },
      } as any,
    };
  };

  test('混み具合が high（直前の 429 が 2 回）なら、候補は 1 つだけ', async () => {
    yahooWebPressure.onRateLimit();
    yahooWebPressure.onRateLimit();
    const { counts, deps } = failing();
    await searchYahooWeb({ query, noCache: true }, deps);
    expect(counts).toEqual({ direct: 1, mcp: 1 });
  });

  // 以前は、混み具合が成功でしか下がらず、静かになっても high（候補 1 つ）のままだった
  test('high のあと 429 の無い時間が続けば、成功が無くても、候補は 3 つまでに戻る', async () => {
    const tenMinutesAgo = Date.now() - 10 * 60_000;
    yahooWebPressure.onRateLimit(undefined, tenMinutesAgo);
    yahooWebPressure.onRateLimit(undefined, tenMinutesAgo);
    const { counts, deps } = failing();
    await searchYahooWeb({ query, noCache: true }, deps);
    expect(counts).toEqual({ direct: 3, mcp: 3 });
  });

  test('混み具合が low なら、候補は 3 つまで', async () => {
    const { counts, deps } = failing();
    await searchYahooWeb({ query, noCache: true }, deps);
    expect(counts).toEqual({ direct: 3, mcp: 3 });
  });
});

// 以前は、X のリアルタイム検索の 429 が、ただの誤りで、429 で止める処理が効かず、1 回の要求で 5 回の検索と語ごとの総件数・Web 検索まで呼んだ
describe('X のリアルタイム検索の 429', () => {
  const rateLimited = () => Object.assign(new Error('Yahoo realtime HTTP 429'), { code: 'YAHOO_RATE_LIMITED', status: 429, retryAfterMs: 120_000 });

  test('最初の波で止め、語ごとの総件数・Web 検索を呼ばず、Retry-After を残す', async () => {
    let providerCalls = 0;
    let termCalls = 0;
    let webTitleCalls = 0;
    const res: any = await searchYahooRealtime({
      query: '君と見るそら ライブ 会場 物販',
      detailEnrichment: false,
      _callMcp: (async () => { providerCalls++; throw rateLimited(); }) as never,
      _termTotals: (async (terms: string[]) => { termCalls += terms.length; return {}; }) as never,
      anchorHints: { webTitles: async () => { webTitleCalls++; return []; }, officialPosts: async () => [] },
    });
    expect(res.stopReason).toBe('throttled');
    expect(res.throttled).toBe(true);
    expect(res.retryAfterMs).toBe(120_000);
    expect(providerCalls).toBeLessThanOrEqual(2);
    expect([termCalls, webTitleCalls]).toEqual([0, 0]);
  });

  // 以前は、3 つ目の波（wave 3）の 429 を数えず、throttled の印も Retry-After も付かなかった
  test('3 つ目の波の 429 も、throttled で止め、Retry-After を残す', async () => {
    const queries: string[] = [];
    const res: any = await searchYahooRealtime({
      query: 'りんご みかん ぶどう',
      detailEnrichment: false,
      // 1 つ目の波（1 語）と 2 つ目の波（2 語）は、りんごだけの投稿を返し、網羅できない。3 つ目の波は 429
      _callMcp: (async (_tool: string, args: { query: string }) => {
        queries.push(args.query);
        if (queries.length > 3) throw rateLimited();
        return { content: [{ type: 'text', text: JSON.stringify([{ id: String(queries.length), text: 'りんご が好き', author_handle: 'a', created_at: 1 }]) }] };
      }) as never,
    });
    expect(queries.length).toBeGreaterThan(3);
    expect(res.executedWaves).toBe(3);
    expect(res.stopReason).toBe('throttled');
    expect(res.throttled).toBe(true);
    expect(res.retryAfterMs).toBe(120_000);
  });

  test('search_realtime（REST・MCP）は、429 で 1 件も取れなければ、空の成功にせず、Retry-After つきの失敗にする', async () => {
    const error: any = await searchRealtimeCached({
      query: 'id:kimisora_JPN',
      noCache: true,
      detailEnrichment: false,
      _callMcp: (async () => { throw rateLimited(); }) as never,
    } as never).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(YahooProviderError);
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(120_000);
  });
});
