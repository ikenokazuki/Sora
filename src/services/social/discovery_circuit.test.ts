import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import * as httpFetcher from '../../http_fetcher.js';
import { clearYahooSearchCache } from '../../retrieval/yahoo_cache.js';
import { createSocialRoutes } from '../../routes/social.js';
import * as yahoo from '../yahoo.js';

// 以前は、Meta（threads・instagram・facebook）の投稿探しが、Yahoo の直取得を直に呼び、Yahoo Web の回路（開いている間・冷却・Retry-After）を通らず、
// その 429 も混み具合に記録しなかった（回路が開いていても Yahoo へ出し、429 を重ねた）

const ZERO_RESULTS_PAGE = '<!doctype html><html><head><title>「success check」の検索結果 - Yahoo!検索</title></head><body><p>一致する情報は見つかりませんでした</p></body></html>';
let sent = 0;
let status = 429;
const spies: Array<{ mockRestore: () => void }> = [];
beforeEach(() => {
  yahoo.resetYahooBreaker();
  yahoo.resetYahooCallGate();
  yahoo.resetYahooWebPressure();
  clearYahooSearchCache();
  yahoo.tripYahooBreaker(); // 同梱バイナリは起動しない
  sent = 0;
  status = 429;
  spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
    if (new URL(url).hostname !== 'search.yahoo.co.jp') throw new Error(`unexpected host in test: ${url}`);
    sent++;
    // 200 は、本当の 0 件の検索結果のページ（題名が「…の検索結果 - Yahoo!検索」。中身の無い 200 は、結果のページでないので失敗になる）
    return { response: new Response(status === 200 ? ZERO_RESULTS_PAGE : 'limited', { status }) };
  }) as never));
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  yahoo.resetYahooBreaker();
  yahoo.resetYahooWebPressure();
});

const search = async (query: string) => {
  const app = new Hono();
  app.route('/', createSocialRoutes());
  const res = await app.request('/social/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ platform: 'threads', query }) });
  return { status: res.status, body: await res.json() as { status: string } };
};

test('回路が開いている間は、Meta の投稿探しも Yahoo へ出さない', async () => {
  for (let i = 0; i < 3; i++) yahoo.recordYahooWebResult(new yahoo.YahooProviderError('Yahoo direct fetch failed: 429', 429));
  expect(yahoo.yahooWebPressure.snapshot().circuit).toBe('open');
  const r = await search('circuit open check');
  expect(r.status).toBe(200);
  expect(r.body.status).toBe('unavailable');
  expect(sent).toBe(0);
});

test('Meta の投稿探しの 429 は、Web 検索の混み具合に記録する（3 回で回路が開き、4 回目は出さない）', async () => {
  for (let i = 0; i < 3; i++) await search(`rate limited check ${i}`);
  expect(sent).toBe(3);
  expect(yahoo.yahooWebPressure.snapshot().recentRateLimits).toBe(3);
  expect(yahoo.yahooWebPressure.snapshot().circuit).toBe('open');
  await search('rate limited check 4');
  expect(sent).toBe(3);
});

test('成功も記録する（回路が閉じているときは、これまでどおり 1 回出す）', async () => {
  status = 200;
  const r = await search('success check');
  expect(r.body.status).not.toBe('unavailable');
  expect(sent).toBe(1);
  expect(yahoo.yahooWebPressure.snapshot().recentSuccesses).toBe(1);
});
