import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { clearCache } from '../cache.js';
import { searchMusic } from './music.js';

// iTunes の検索。応答は作り物だけを使う
let calls = 0;
let body: unknown;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
beforeEach(() => {
  calls = 0;
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => {
    calls++;
    return Response.json(body);
  }) as never);
});
afterEach(() => {
  fetchSpy.mockRestore();
  clearCache();
});

// 以前は、結果はあるのに 1 つも読めない一覧（欄の名前の変化など）を、名前の無い項目（Unknown Title）の答えにして 30 分キャッシュしていた（8 回目の再監査 C F3）
test('a result list whose items cannot be read is a failure and is not cached', async () => {
  body = { resultCount: 2, results: [{ idV2: 1, nameV2: 'a' }, { idV2: 2, nameV2: 'b' }] };
  await expect(searchMusic({ query: '作り物の一覧' })).rejects.toThrow('without a readable item');
  await expect(searchMusic({ query: '作り物の一覧' })).rejects.toThrow('without a readable item');
  expect(calls).toBe(2);
});

test('an empty result list stays 0 items and is cached', async () => {
  body = { resultCount: 0, results: [] };
  expect((await searchMusic({ query: '作り物の空の一覧' })).count).toBe(0);
  await searchMusic({ query: '作り物の空の一覧' });
  expect(calls).toBe(1);
});
