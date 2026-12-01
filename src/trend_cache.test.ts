import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { app } from './index.js';
import * as httpFetcher from './http_fetcher.js';
import { clearCache, fetchRealtimeTrends, resolveTrendLimit } from './scraper.js';

// 急上昇トレンド（search_keywords の query なし・REST の /search/trend）のキャッシュ。以前は固定キー（trends:realtime）に、件数で切ったあとの配列を保存していた。
// limit=5 で呼んだ直後に limit=50 で呼ぶと 5 件しか返らず、REST では limit に負数や文字列を渡すだけで
// 他の利用者の結果も 2 分間おかしくなった（負数は slice(0, -n) で末尾を落とし、文字列の NaN は 0 件になる）。

/** トレンドのページの「トレンド」の一覧（#atkey）。項目のリンクの中は、順位・矢印・見出し（実際のページと同じ形） */
const trendItem = (rank: number, keyword: string) =>
  `<li><a href="/realtime/search?p=${encodeURIComponent(keyword)}&amp;rkf=1&amp;ifr=tp_bz" data-cl-params="_cl_link:atk;_cl_position:${rank}"><span>${rank}</span><div class="Trend_rankArrow"><svg viewBox="0 0 48 48"><path d="M0 0"></path></svg></div><article><h1>${keyword}</h1></article></a></li>`;
const trendHtml = (n: number) =>
  `<html><body><article id="atkey"><h1>トレンド<span>20:29更新</span></h1><section><ol>${Array.from({ length: n }, (_, i) => trendItem(i + 1, `トレンド${i + 1}語`)).join('')}</ol></section></article></body></html>`;

let fetchSpy: ReturnType<typeof spyOn> | undefined;

function stubTrends(available: number) {
  fetchSpy = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation(
    async () => ({ response: new Response(trendHtml(available)), finalUrl: 'https://search.yahoo.co.jp/realtime' }) as never,
  );
  return fetchSpy;
}

beforeEach(() => {
  clearCache();
});

afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  clearCache();
});

describe('resolveTrendLimit', () => {
  test('1〜50 の整数に収める。数として読めない値と 1 未満は既定の 20', () => {
    const cases: Array<[unknown, number]> = [
      [undefined, 20], [null, 20], ['', 20], [0, 20], [-5, 20], ['abc', 20], [Number.NaN, 20], [Number.POSITIVE_INFINITY, 20],
      [1, 1], [7, 7], ['7', 7], [7.9, 7], [50, 50], [51, 50], [1000, 50],
    ];
    for (const [raw, expected] of cases) expect(resolveTrendLimit(raw), String(raw)).toBe(expected);
  });
});

describe('fetchRealtimeTrends', () => {
  test('少ない件数で呼んだ直後に多い件数で呼んでも、その件数が返る（取得は 1 回）', async () => {
    const spy = stubTrends(60);

    const few = await fetchRealtimeTrends(5);
    const many = await fetchRealtimeTrends(50);

    expect(few.count).toBe(5);
    expect(few.items.map((i) => i.keyword)).toEqual(['トレンド1語', 'トレンド2語', 'トレンド3語', 'トレンド4語', 'トレンド5語']);
    expect(many.count).toBe(50);
    expect(many.items).toHaveLength(50);
    expect(many.items.slice(0, 5)).toEqual(few.items);
    expect((many as { cached?: boolean }).cached).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test('多い件数のあとに少ない件数で呼ぶと、その件数に切って返す', async () => {
    stubTrends(60);

    const many = await fetchRealtimeTrends(50);
    const few = await fetchRealtimeTrends(3);

    expect(many.count).toBe(50);
    expect(few.count).toBe(3);
    expect(few.items).toHaveLength(3);
    expect(few.items).toEqual(many.items.slice(0, 3));
  });

  test('取得できた件数より多く求められたら、取得できた分だけ返す', async () => {
    stubTrends(12);

    const first = await fetchRealtimeTrends(50);
    const second = await fetchRealtimeTrends(50);

    expect(first.count).toBe(12);
    expect(second.count).toBe(12);
    expect(second.items).toHaveLength(12);
  });

  test('不正な件数（負数・文字列）で呼んでも、あとの呼び出しの結果を壊さない', async () => {
    const spy = stubTrends(60);

    const negative = await fetchRealtimeTrends(-5);
    const garbage = await fetchRealtimeTrends('abc' as unknown as number);
    const normal = await fetchRealtimeTrends(10);

    expect(negative.count).toBe(20);
    expect(garbage.count).toBe(20);
    expect(normal.count).toBe(10);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('トレンドのページの読み方', () => {
  test('「トレンド」の順位つきの一覧だけを読み、キーワードに順位の数字を入れない（急上昇ワード・話題の投稿・運行情報のリンクは入れない）', async () => {
    const page = `<html><body><div id="contentsBody">
<article id="boost"><header><h1>急上昇ワード</h1></header><section><ul>
<li><a href="https://search.yahoo.co.jp/realtime/search?p=%E5%88%A5%E3%81%AE%E8%AA%9E&amp;ei=UTF-8&amp;ifr=tp_bst" data-cl-params="_cl_link:bzword;_cl_position:1">別の語</a></li>
<li><a href="https://search.yahoo.co.jp/realtime/search?p=%E6%B5%81%E8%A1%8C%E8%AA%9E&amp;ei=UTF-8&amp;ifr=tp_bst" data-cl-params="_cl_link:bzword;_cl_position:2">流行語</a></li>
</ul></section></article>
<article id="atkey"><h1>トレンド<span>20:29更新</span></h1><section><ol>${trendItem(1, '防災セット')}${trendItem(2, '流行語')}${trendItem(3, '2026年')}</ol></section></article>
<section><a href="/realtime/search/tweet/123?ifr=tp_tw" class="PopularTweetItem_anchor"><h1>短い投稿</h1></a></section>
<div><a href="/realtime/search/railway/04-0132-0132?ei=UTF-8&amp;ifr=tp_rl">東京メトロ銀座線</a></div>
</div></body></html>`;
    fetchSpy = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation(
      async () => ({ response: new Response(page), finalUrl: 'https://search.yahoo.co.jp/realtime' }) as never,
    );
    const trends = await fetchRealtimeTrends(20);
    expect(trends.items).toEqual([
      { rank: 1, keyword: '防災セット', url: `https://search.yahoo.co.jp/realtime/search?p=${encodeURIComponent('防災セット')}&rkf=1&ifr=tp_bz` },
      { rank: 2, keyword: '流行語', url: `https://search.yahoo.co.jp/realtime/search?p=${encodeURIComponent('流行語')}&rkf=1&ifr=tp_bz` },
      { rank: 3, keyword: '2026年', url: `https://search.yahoo.co.jp/realtime/search?p=${encodeURIComponent('2026年')}&rkf=1&ifr=tp_bz` },
    ]);
  });
});

describe('POST /search/trend', () => {
  const post = async (body: unknown) => {
    const res = await app.request('/search/trend', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as { count: number; items: unknown[] } };
  };

  test('null の limit は指定なし（既定の 20 件）として扱う', async () => {
    stubTrends(60);
    const res = await post({ limit: null });
    expect(res.status).toBe(200);
    expect(res.json.count).toBe(20);
  });

  test('limit は 1〜50 の整数だけを受け、ほかは 400（取りに行かない）', async () => {
    const spy = stubTrends(60);

    for (const limit of [-5, 0, 51, 1.5, 'abc', '4']) {
      const bad = await post({ limit });
      expect(bad.status).toBe(400);
      expect((bad.json as unknown as { error: string }).error).toStartWith('limit:');
    }
    expect(spy).not.toHaveBeenCalled();

    const three = await post({ limit: 3 });
    const none = await post({});
    expect(three.status).toBe(200);
    expect(three.json.count).toBe(3);
    expect(three.json.items).toHaveLength(3);
    expect(none.json.count).toBe(20);
  });
});
