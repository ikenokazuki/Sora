import { describe, expect, test } from 'bun:test';
import { cacheWriteSites, moduleStoreKeys, STORES_NOT_CACHE } from './test_fixtures/cache_write_sites.js';
import { SEARCH_CACHE_SCOPE } from './test_fixtures/cache_scope_search.js';
import { DATA_CACHE_SWEEP_SCOPE } from './test_fixtures/data_cache_scope.js';

/**
 * 共有のキャッシュへの書き込みは、どれも、上流の失敗のあとに失敗の結果を返し続けないことを確かめる 2 つの検査
 * （データの側 src/data_cache_failure_sweep.test.ts、検索・取得・メディアの側 src/cache_failure_sweep.test.ts）のどちらかの範囲に入る（v5 の前の 5 回目の再監査）。
 * 範囲の外に新しい書き込みを足したら、ここで落ちる（どちらかの範囲と表に足す）。
 * 6 回目の再監査（C CHECK-B・F F6-7）で、場所を字でなく型検査器で数えるようにした（src/test_fixtures/cache_write_sites.ts）:
 * 別名・名前空間の import・欄に入れた関数・ほかのファイルから呼ぶ包み・f<T>(…)・関数を値として渡す形と、モジュールの最上位の置き場（Map など）への書き込みも数える。
 */

const inScope = (file: string, scope: readonly string[]) => scope.some((prefix) => file.startsWith(prefix));

describe('共有のキャッシュへの書き込みは、どれも失敗のキャッシュの検査のどちらかの範囲に入る', () => {
  test('範囲の外の書き込みが無い（別名・名前空間・包み・置き場への書き込みを含む）', () => {
    const sites = cacheWriteSites();
    expect(sites.length).toBeGreaterThan(20);
    const outside = sites.filter((s) => !inScope(s.file, DATA_CACHE_SWEEP_SCOPE) && !inScope(s.file, SEARCH_CACHE_SCOPE)).map((s) => `${s.at}:${s.line} ${s.how} (${s.via})`);
    expect(outside).toEqual([]);
  });

  test('キャッシュでない置き場の一覧の項目は、どれも今ある置き場に当たる（使われない項目を残さない）', () => {
    const stores = new Set(moduleStoreKeys());
    expect(Object.keys(STORES_NOT_CACHE).filter((key) => !stores.has(key))).toEqual([]);
  });

  test('2 つの範囲は重ならない（1 つのファイルは 1 つの検査が受け持つ）', () => {
    const both = DATA_CACHE_SWEEP_SCOPE.filter((a) => SEARCH_CACHE_SCOPE.some((b) => a.startsWith(b) || b.startsWith(a)));
    expect(both).toEqual([]);
  });
});
