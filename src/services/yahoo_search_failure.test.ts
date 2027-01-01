import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as yahooModule from './yahoo.js';
import { searchYahooWeb, resetYahooWebPressure, resetYahooBreaker, resetYahooCallGate, yahooWebSearchFlightKey } from './yahoo.js';
import { setYahooSearchCache, clearYahooSearchCache, getYahooFreshCache } from '../retrieval/yahoo_cache.js';

beforeEach(() => {
  clearYahooSearchCache();
  resetYahooWebPressure();
  resetYahooBreaker();
  resetYahooCallGate();
  process.env.SORA_YAHOO_MIN_INTERVAL_MS = '0';
});

// ファイルの終わりに戻す（あとのファイルに残さない）
const SAVED_MIN_INTERVAL = process.env.SORA_YAHOO_MIN_INTERVAL_MS;
afterAll(() => {
  if (SAVED_MIN_INTERVAL === undefined) delete process.env.SORA_YAHOO_MIN_INTERVAL_MS;
  else process.env.SORA_YAHOO_MIN_INTERVAL_MS = SAVED_MIN_INTERVAL;
});

const err429 = {
  content: [{ text: 'Error: HTTP 429 Too Many Requests for url (https://search.yahoo.co.jp/search?p=x)', type: 'text' }],
  isError: true,
};
const directDown = async () => { throw new Error('direct down'); };
const directEmpty: any = async () => [];

describe('web search distinguishes upstream failure from empty results', () => {
  test('429 on all routes is reported, not silently collapsed', async () => {
    const r = await searchYahooWeb(
      { query: 'x', disableFallback: true },
      { callYahooMcp: async () => err429, fetchYahooWebDirect: directDown } as any,
    );
    expect(r.items).toEqual([]);
    expect(r.count).toBe(0);
    expect(r.providerErrors.length).toBeGreaterThan(0);
    expect(r.providerErrors.map((e: any) => e.message).join('\n')).toContain('429');
  });
  test('genuine empty response carries no provider errors', async () => {
    const r = await searchYahooWeb(
      { query: 'x', disableFallback: true },
      { callYahooMcp: async () => ({ content: [{ text: JSON.stringify({ items: [] }) }], isError: false }), fetchYahooWebDirect: directEmpty } as any,
    );
    expect(r.items).toEqual([]);
    expect(r.providerErrors).toEqual([]);
  });
  // 以前は、全部の経路が失敗した空の結果と、本当の 0 件を、呼び出し側（歌詞など）が見分けられなかった
  test('every route failing is marked failed; a genuine empty answer is not', async () => {
    const down = await searchYahooWeb({ query: 'x', disableFallback: true, noCache: true }, { fetchYahooWebDirect: directDown, callYahooMcp: async () => { throw new Error('Yahoo MCP tool "yahoo_web_search" timed out after 15000ms'); } } as any);
    expect(down.items).toEqual([]);
    expect(down.failed).toBe(true);
    const empty = await searchYahooWeb({ query: 'y', disableFallback: true, noCache: true }, { fetchYahooWebDirect: directEmpty, callYahooMcp: async () => { throw new Error('spawn ENOENT'); } } as any);
    expect(empty.items).toEqual([]);
    expect(empty.failed).toBeUndefined(); // 直取得は 0 件と答えた
    const viaBinary = await searchYahooWeb({ query: 'z', disableFallback: true, noCache: true }, { fetchYahooWebDirect: directDown, callYahooMcp: async () => ({ content: [{ text: JSON.stringify({ items: [] }) }] }) } as any);
    expect(viaBinary.failed).toBeUndefined(); // 代替のバイナリが 0 件と答えた
  });
  // 以前は、主の検索語が失敗して緩めた検索語が答えた結果を、完全な答えとして 5 分（REST・search_deep は 30 分）残していた（6 回目の再監査 C F-A）
  test('a relaxed candidate that answered after an earlier candidate failed is partial and kept fresh only 1 minute', async () => {
    const query = 'テスト 12月8日';
    const failFirst = { callYahooMcp: async () => { throw new Error('spawn ENOENT'); }, fetchYahooWebDirect: async (q: string) => {
      if (q === query) throw new Error('Yahoo direct fetch failed: 503');
      return [{ url: 'https://e/relaxed', title: 'R', snippet: 's' }];
    } } as any;
    const r = await searchYahooWeb({ query }, failFirst);
    expect(r.items.length).toBeGreaterThan(0);
    expect(r.isFallback).toBe(true);
    expect(r.partial).toBe(true);
    const key = yahooWebSearchFlightKey({ query });
    const realNow = Date.now();
    expect(getYahooFreshCache(key, realNow + 30_000)).not.toBeNull();
    expect(getYahooFreshCache(key, realNow + 61_000)).toBeNull();
    // 主の検索語が本当に 0 件と答えたときの緩めた検索（もともとの「0 件時の緩和」）は、欠けた答えではない
    clearYahooSearchCache();
    const genuine = await searchYahooWeb({ query }, { ...failFirst, fetchYahooWebDirect: async (q: string) => (q === query ? [] : [{ url: 'https://e/relaxed', title: 'R', snippet: 's' }]) } as any);
    expect(genuine.isFallback).toBe(true);
    expect(genuine.partial).toBeUndefined();
  });
  test('direct fetch is the primary route and skips the binary', async () => {
    let mcpCalls = 0;
    const r = await searchYahooWeb(
      { query: 'x', disableFallback: true },
      {
        callYahooMcp: async () => { mcpCalls++; return err429; },
        fetchYahooWebDirect: async () => [{ url: 'https://e/d', title: 'D', snippet: 's' }],
      } as any,
    );
    expect(mcpCalls).toBe(0);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].directFetch).toBe(true);
    expect(r.providerErrors ?? []).toEqual([]);
  });
  test('binary is the alternate route when direct fails', async () => {
    const r = await searchYahooWeb(
      { query: 'x', disableFallback: true },
      {
        callYahooMcp: async () => ({ content: [{ text: JSON.stringify({ items: [{ title: 'ok', url: 'https://e/ok' }] }) }], isError: false }),
        fetchYahooWebDirect: directDown,
      } as any,
    );
    expect(r.items.length).toBeGreaterThan(0);
    expect(r.providerErrors.map((e: any) => e.message).join('\n')).toContain('direct down');
  });
  test('rate-limit stops fan-out instead of waiting then retrying', async () => {
    let calls = 0;
    const r = await searchYahooWeb(
      { query: 'ｘ' },
      {
        callYahooMcp: async () => {
          calls++;
          return err429;
        },
        fetchYahooWebDirect: directEmpty,
      } as any,
    );
    expect(calls).toBe(1);
    expect(r.items).toEqual([]);
    expect(r.throttled).toBe(true);
    expect(r.stopReason).toBe('provider_rate_limited');
    expect(r.providerErrors).toHaveLength(1);
  });

  test('fresh cache hit skips the provider', async () => {
    const key = yahooWebSearchFlightKey({ query: 'x', disableFallback: true });
    setYahooSearchCache(key, { items: [{ title: 'cached', url: 'https://e/cached' }], count: 1 });
    const r = await searchYahooWeb(
      { query: 'x', disableFallback: true },
      {
        callYahooMcp: async () => { throw new Error('must not be called'); },
        fetchYahooWebDirect: async () => { throw new Error('must not be called'); },
      } as any,
    );
    expect(r.items).toHaveLength(1);
    expect(r.cached).toBe(true);
  });
  test('throttled search falls back to stale cache', async () => {
    const key = yahooWebSearchFlightKey({ query: 'x', disableFallback: true });
    setYahooSearchCache(key, { items: [{ title: 'stale', url: 'https://e/stale' }], count: 1 }, 0, 60000, Date.now() - 100);
    const r = await searchYahooWeb(
      { query: 'x', disableFallback: true },
      { callYahooMcp: async () => err429, fetchYahooWebDirect: directDown } as any,
    );
    expect(r.items).toHaveLength(1);
    expect(r.items[0].title).toBe('stale');
    expect(r.stale).toBe(true);
    expect(r.throttled).toBe(true);
  });
  // 以前は、古い結果の予備（429 以外の失敗）を、新しい結果として保存し直し、失敗が続く間、古い結果が期限切れにならなかった
  test('a stale fallback after a non-429 failure is not saved again as fresh', async () => {
    const opts = { query: 'stale restore check', disableFallback: true };
    const key = yahooWebSearchFlightKey(opts);
    setYahooSearchCache(key, { items: [{ title: 'stale', url: 'https://e/stale' }], count: 1 }, 5 * 60_000, 30 * 60_000, Date.now() - 10 * 60_000);
    let calls = 0;
    const fail = { fetchYahooWebDirect: async () => { calls++; throw new Error('ECONNRESET'); }, callYahooMcp: async () => { calls++; throw new Error('spawn ENOENT'); } } as any;
    const r1 = await searchYahooWeb(opts, fail);
    expect(r1.stale).toBe(true);
    expect(getYahooFreshCache(key)).toBeNull();
    const before = calls;
    const r2 = await searchYahooWeb(opts, fail);
    expect(r2.stale).toBe(true);
    expect(calls - before).toBe(2); // 取り直しを試す（新しいキャッシュから返さない）
  });
  test('10 concurrent identical searches issue one provider request', async () => {
    let calls = 0;
    const deps = {
      callYahooMcp: async () => { throw new Error('must not be called'); },
      fetchYahooWebDirect: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 10));
        return [{ url: 'https://e/sf', title: 'SF', snippet: 's' }];
      },
    } as any;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => searchYahooWeb({ query: 'sf probe', disableFallback: true }, deps)),
    );
    expect(calls).toBe(1);
    expect(results.every((r) => r.items.length === 1)).toBe(true);
  });
});

// 同梱バイナリの知恵袋の欄（posted_at・updated_at・answer_count）を、文書の欄（postedAt・updatedAt）にも入れる。
// 以前は、文書の bestAnswer・postedAt・updatedAt が作られず、ベストアンサーの欄（best_answer）を読むコードは届かなかった
describe('searchYahooChiebukuro の欄', () => {
  test('posted_at・updated_at を postedAt・updatedAt に入れ、bestAnswer は作らない', async () => {
    const spy = spyOn(yahooModule, 'callYahooMcp').mockResolvedValue({ content: [{ type: 'text', text: JSON.stringify({ items: [
      { title: '質問', url: 'https://detail.chiebukuro.yahoo.co.jp/qa/question_detail/q1', snippet: '本文', posted_at: '2026/11/30 10:00', updated_at: '2026/12/01 09:00', answer_count: 3, status: '解決済み' },
      { title: '日時なし', url: 'https://detail.chiebukuro.yahoo.co.jp/qa/question_detail/q2', snippet: 'x' },
    ] }) }] } as never);
    try {
      const r = await yahooModule.searchYahooChiebukuro({ query: '質問' });
      const first = r.items.find((i: any) => i.title === '質問');
      expect(first).toMatchObject({ postedAt: '2026/11/30 10:00', updatedAt: '2026/12/01 09:00', answer_count: 3, publishedTime: '2026/11/30 10:00' });
      expect('bestAnswer' in first).toBe(false);
      const second = r.items.find((i: any) => i.title === '日時なし');
      expect('postedAt' in second).toBe(false);
      expect('updatedAt' in second).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('文書（スキーマ・MCP の説明）に bestAnswer が無く、answer_count がある', async () => {
    const { ChiebukuroSearchItemSchema } = await import('../openapi.js');
    expect(Object.keys(ChiebukuroSearchItemSchema.shape)).not.toContain('bestAnswer');
    expect(Object.keys(ChiebukuroSearchItemSchema.shape)).toContain('answer_count');
  });
});
