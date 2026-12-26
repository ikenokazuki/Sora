import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { GovInputError, getLawData, lawArticleNum } from './gov.js';
import { clearCache } from '../cache.js';
import { publicDataRoutes } from '../routes/public_data.js';

describe('条の指定（article）の読み方', () => {
  for (const [input, expected] of [
    ['709', '709'], ['第709条', '709'], ['第７０９条', '709'], ['第七百九条', '709'], ['千五十', '1050'], ['第千四十六条', '1046'],
    ['30条の2', '30_2'], ['第三十条の二', '30_2'], ['398の2', '398_2'], ['398-2', '398_2'], ['398_2', '398_2'], ['第 10 条の 2 の 3', '10_2_3'],
  ] as const) test(`${input} → ${expected}`, () => expect(lawArticleNum(input)).toBe(expected));

  for (const input of ['不法行為', '第709条第1項', '1〜3', '709,710', '0', '附則第1条', '第条', '99999']) {
    test(`${input} は入力の誤り`, () => expect(() => lawArticleNum(input)).toThrow(GovInputError));
  }
});

describe('getLawData の article: e-Gov の elm で、その条だけを取る', () => {
  // e-Gov の GET /api/2/law_data/{id}?elm=MainProvision-Article_30_2 の応答の形（2026-12-26 に確認）。文は合成
  const reply = {
    law_info: { law_id: '508AC0000000999', law_num: '令和八年法律第九百九十九号', law_num_era: 'Reiwa', law_type: 'Act' },
    revision_info: { law_title: '見本法', amendment_enforcement_date: '2026-04-01' },
    law_full_text: {
      tag: 'Article', attr: { Num: '30_2' }, children: [
        { tag: 'ArticleCaption', attr: {}, children: ['（見本の利用）'] },
        { tag: 'ArticleTitle', attr: {}, children: ['第三十条の二'] },
        { tag: 'Paragraph', attr: { Num: '1' }, children: [
          { tag: 'ParagraphNum', attr: {}, children: [] },
          { tag: 'ParagraphSentence', attr: {}, children: [{ tag: 'Sentence', attr: { Num: '1' }, children: ['見本は、自由に利用することができる。'] }] },
        ] },
      ],
    },
  };
  let status: number;
  let body: unknown;
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  beforeEach(() => {
    clearCache();
    status = 200;
    body = reply;
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as never);
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    clearCache();
  });
  const lawText = (args: Record<string, unknown>) => publicDataRoutes.request('/gov/law-text', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });

  test('その条の本文と、法令の題名・番号・施行日を返す', async () => {
    const result = await getLawData({ lawId: '508AC0000000999', article: '第30条の2' });
    expect(String(fetchSpy.mock.calls[0]![0])).toBe('https://laws.e-gov.go.jp/api/2/law_data/508AC0000000999?elm=MainProvision-Article_30_2');
    expect(result).toEqual({
      id: '508AC0000000999', title: '見本法', lawNum: '令和八年法律第九百九十九号', era: 'Reiwa', lawType: 'Act', enforcementDate: '2026-04-01',
      article: '30_2', markdown: expect.stringContaining('見本は、自由に利用することができる。'), articleCount: 1, source: 'e-gov',
    });
    expect(result.markdown).toStartWith('### 第三十条の二');
  });

  test('キャッシュは条ごと（書き方が違っても同じ条なら使い回し、別の条・全文とは分ける）', async () => {
    await getLawData({ lawId: '508AC0000000999', article: '30条の2' });
    await getLawData({ lawId: '508AC0000000999', article: '第三十条の二' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await getLawData({ lawId: '508AC0000000999', article: '30' });
    await getLawData({ lawId: '508AC0000000999' });
    expect(fetchSpy.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual(['?elm=MainProvision-Article_30_2', '?elm=MainProvision-Article_30', '']);
  });

  test('article が "" なら全文（LLM の空のプレースホルダ）', async () => {
    await getLawData({ lawId: '508AC0000000999', article: '' });
    expect(String(fetchSpy.mock.calls[0]![0])).toBe('https://laws.e-gov.go.jp/api/2/law_data/508AC0000000999');
  });

  test('その条が無い（400021）ときは、入力の誤り（REST は 400）。法令そのものが無いときの文とは分ける', async () => {
    status = 400;
    body = { code: '400021', message: '要素（elm）に合致する要素が法令本文に存在しません。' };
    const res = await lawText({ lawId: '508AC0000000999', article: '39条の2' });
    expect(res.status).toBe(400);
    const json = await res.json() as { code: string; error: string };
    expect(json.code).toBe('INVALID_INPUT');
    expect(json.error).toContain('第39条の2');
    expect(json.error).toContain('附則');
    status = 404;
    body = { code: '404004', message: '指定のパラメータで取得できる法令本文ファイルは存在しません。' };
    await expect(getLawData({ lawId: 'nope', article: '1' })).rejects.toThrow('指定された法令が見つかりません');
  });

  test('読めない article は、e-Gov に問い合わせず 400', async () => {
    const res = await lawText({ lawId: '508AC0000000999', article: '不法行為' });
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
