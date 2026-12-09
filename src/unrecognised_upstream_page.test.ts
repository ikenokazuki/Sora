import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as cache from './cache.js';
import * as httpFetcher from './http_fetcher.js';
import { app } from './index.js';
import { clearYahooSearchCache } from './retrieval/yahoo_cache.js';
import { defaultCountryIntelProviderIds, researchCountryWithDefaults } from './services/country_intel/runtime.js';
import { getLyrics } from './services/lyrics.js';
import { getTiktokPage } from './services/tiktok.js';
import * as yahoo from './services/yahoo.js';

/**
 * 200 で返った、期待のデータの無いページ（保守・混雑の知らせ、確認の画面、形の変わったページ）を、本当の空の答え（0 件・歌詞なし・字幕なし）にしない
 * （v5 の前の 5 回目の再監査 C F3・F4・F5）。上流（Yahoo・LRCLIB・LinkCore・TikTok の字幕）の応答だけを作り物にし、本物の経路（REST・公開の関数）を通す。
 * 同梱の Yahoo のバイナリは起動しない（ブレーカーを開けておく）。曲名・歌手名・歌詞はすべて作り物。
 */

const NOTICE = '<html><head><title>Yahoo! JAPAN</title></head><body><p>ただいまアクセスが集中しています。しばらくしてからお試しください。</p></body></html>';
const MAINTENANCE = '<html><head><title>Maintenance</title></head><body><p>ただいまメンテナンス中です</p></body></html>';
const ARTIST = 'テスト楽団';
const SONG = '作り物の歌';

const serp = (items: Array<{ url: string; title: string }>) => `<html><head><title>「q」の検索結果 - Yahoo!検索</title></head><body>${items
  .map((i) => `<a href="${i.url}" class="sw-Card__titleInner"><br/><h3 class="t"><span>${i.title}</span></h3></a><p class="sw-Card__summary">s</p>`).join('') || '<p>一致する情報は見つかりませんでした</p>'}</body></html>`;
const release = (rid: string, withLyrics: boolean, siblings: string[] = [], song = SONG) => `<!DOCTYPE html><html><head><title>R by ${ARTIST} | TuneCore Japan</title></head><body>`
  + siblings.map((s) => `<a href="https://linkco.re/${s}?lang=ja">x</a>`).join('')
  + `<div class="trackList_block"><div class="list_song_title"><p>${song}</p></div><div class="list_song_artistname">${ARTIST}</div>`
  + `${withLyrics ? `<div class="lyrics_btn"><a href="https://linkco.re/${rid}/songs/1/lyrics">歌詞</a></div>` : ''}</div></body></html>`;
const LYRICS_PAGE = '<html><body><div class="lyric_text"><p>一行目</p><p>二行目</p></div></body></html>';

/** 宛先ごとの応答（試験ごとに差し替える）。Yahoo は検索語（p）で、LinkCore は URL のパスで分ける */
let yahooPage: (p: string) => string;
let linkcorePage: (path: string) => string;
let yahooHits: string[];
let fetchSpy: ReturnType<typeof spyOn>;
let safeSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  process.env.SORA_MODULES = 'all,lyrics';
  cache.clearCache();
  clearYahooSearchCache();
  yahoo.resetYahooBreaker();
  yahoo.resetYahooCallGate();
  yahoo.resetYahooWebPressure();
  yahoo.tripYahooBreaker(); // 同梱のバイナリは呼ばない
  yahooHits = [];
  yahooPage = () => serp([]);
  linkcorePage = () => { throw new Error('unexpected LinkCore page'); };
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(href).hostname === 'lrclib.net') return Response.json([]); // LRCLIB は答える（その曲が無い）
    throw new Error(`unexpected upstream in test: ${href}`);
  }) as never);
  safeSpy = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
    const u = new URL(url);
    if (u.hostname === 'search.yahoo.co.jp') {
      const p = u.searchParams.get('p') ?? '';
      yahooHits.push(p);
      return { finalUrl: url, response: new Response(yahooPage(p), { headers: { 'content-type': 'text/html' } }) };
    }
    if (u.hostname === 'linkco.re') return { finalUrl: url, response: new Response(linkcorePage(u.pathname), { headers: { 'content-type': 'text/html' } }) };
    throw new Error(`unexpected upstream in test: ${url}`);
  }) as never);
});
afterEach(() => {
  fetchSpy.mockRestore();
  safeSpy.mockRestore();
  yahoo.resetYahooBreaker();
  yahoo.resetYahooWebPressure();
  delete process.env.SORA_MODULES;
});

async function lyricsRest(body: Record<string, unknown>): Promise<any> {
  const res = await app.request('/lyrics', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(res.status).toBe(200);
  return res.json();
}

/** LinkCore の検索（site:linkco.re）だけに、そのリリースを返す。AWA の検索は 0 件（本当の 0 件のページ） */
const linkcoreSearch = (rid: string) => (p: string) => (p.includes('site:linkco.re') ? serp([{ url: `https://linkco.re/${rid}`, title: `R by ${ARTIST} | TuneCore Japan` }]) : serp([]));

describe('C F3: Yahoo の Web 検索の直取得が、結果のページでない 200 を返した', () => {
  test('0 件の答えにせず失敗（failed）にし、混み具合の成功に数えない。0 件の結果のページは、これまでどおり本当の 0 件', async () => {
    yahooPage = () => NOTICE;
    const r = await yahoo.searchYahooWeb({ query: '作り物の検索語', disableFallback: true, noCache: true });
    expect(r.items).toEqual([]);
    expect(r.failed).toBe(true);
    expect(r.providerErrors?.[0]?.message).toContain('not a results page');
    expect(yahoo.yahooWebPressure.snapshot().recentSuccesses).toBe(0);

    yahooPage = () => serp([]);
    const zero = await yahoo.searchYahooWeb({ query: '作り物の検索語', disableFallback: true, noCache: true });
    expect(zero.items).toEqual([]);
    expect(zero.failed).toBeUndefined();
    expect(yahoo.yahooWebPressure.snapshot().recentSuccesses).toBe(1);
  });

  test('結果のカードがあるのに読めない形（マークアップの変化）も 0 件にしない', () => {
    const changed = '<html><head><title>「q」の検索結果 - Yahoo!検索</title></head><body><a class="sw-Card__titleInner" href="https://example.org/a"><h3><span>A</span></h3></a></body></html>';
    expect(() => yahoo.parseYahooWebHtml(changed)).toThrow('not a results page');
  });

  test('REST /lyrics: 歌詞の入口の検索が知らせのページなら search-unavailable で、キャッシュせず、戻った次の呼び出しで見つかる', async () => {
    yahooPage = () => NOTICE;
    const down = await lyricsRest({ title: SONG, artist: ARTIST });
    expect(down).toMatchObject({ found: false, reason: 'search-unavailable' });

    yahooPage = linkcoreSearch('AbCd1234');
    linkcorePage = (path) => (path.endsWith('/lyrics') ? LYRICS_PAGE : release('AbCd1234', true));
    const up = await lyricsRest({ title: SONG, artist: ARTIST });
    expect(up).toMatchObject({ found: true, source: 'tunecore' });
  });

  test('official_web: 知らせのページを 0 件の成功として共有のキャッシュ（1 時間）に入れない', async () => {
    yahooPage = () => NOTICE;
    process.env.SORA_INTEL_WEB_SEARCH = 'on';
    try {
      const sets: Array<{ value: { items: unknown[] }; ttl: number }> = [];
      const providerCache = { get: () => undefined, set: (_key: string, value: { items: unknown[] }, ttl: number) => { sets.push({ value, ttl }); } };
      const r = await researchCountryWithDefaults(
        { region: 'Japan', noCache: false },
        { cache: providerCache as never, timeoutMs: 10_000 },
        { disabledProviders: defaultCountryIntelProviderIds.filter((id) => id !== 'official_web'), scrapeArticle: async () => ({}) as never },
      );
      expect(r.providerCoverage.find((p: { provider: string }) => p.provider === 'official_web')?.status).not.toBe('success');
      expect(sets).toEqual([]);
    } finally {
      delete process.env.SORA_INTEL_WEB_SEARCH;
    }
  });
});

describe('C F4: LinkCore の、データの無い 200 のページと時間の予算の切れ', () => {
  test('(a) 歌詞のページに lyric_text が無い（保守の画面）: 歌詞なし（30 分キャッシュ）にせず、戻った次の呼び出しで見つかる', async () => {
    yahooPage = linkcoreSearch('AbCd1234');
    let lyricsUp = false;
    linkcorePage = (path) => (path.endsWith('/lyrics') ? (lyricsUp ? LYRICS_PAGE : MAINTENANCE) : release('AbCd1234', true));
    const down = await lyricsRest({ title: SONG, artist: ARTIST });
    expect(down.reason).not.toBe('no-lyrics-registered');
    expect(down).toMatchObject({ found: false, reason: 'search-unavailable' });
    lyricsUp = true;
    expect(await lyricsRest({ title: SONG, artist: ARTIST })).toMatchObject({ found: true, source: 'tunecore' });
  });

  test('(b) リリースのページに曲の一覧が無い: 曲の無いリリースを 24 時間キャッシュせず、戻った次の呼び出しで見つかる', async () => {
    yahooPage = linkcoreSearch('ZyXw9876');
    let releaseUp = false;
    linkcorePage = (path) => (path.endsWith('/lyrics') ? LYRICS_PAGE : releaseUp ? release('ZyXw9876', true) : MAINTENANCE);
    const down = await lyricsRest({ title: SONG, artist: ARTIST });
    expect(down).toMatchObject({ found: false, reason: 'search-unavailable' });
    expect(cache.getFromCache('lyrics:linkcore:release:ZyXw9876')).toBeNull();
    releaseUp = true;
    expect(await lyricsRest({ title: SONG, artist: ARTIST })).toMatchObject({ found: true, source: 'tunecore' });
  });

  test('(b) noCache: true は、リリースのページのキャッシュ（24 時間）も読まない（REST と MCP の説明どおり）', async () => {
    yahooPage = linkcoreSearch('NoCa1234');
    let withLyrics = false;
    linkcorePage = (path) => (path.endsWith('/lyrics') ? LYRICS_PAGE : release('NoCa1234', withLyrics));
    // 歌詞のボタンの無いリリース（本当の答え）をキャッシュに入れる
    expect(await lyricsRest({ title: SONG, artist: ARTIST })).toMatchObject({ found: false, reason: 'no-lyrics-registered' });
    expect(cache.getFromCache('lyrics:linkcore:release:NoCa1234')).not.toBeNull();
    withLyrics = true; // 権利者が歌詞を登録した
    expect(await lyricsRest({ title: SONG, artist: ARTIST, noCache: true })).toMatchObject({ found: true, source: 'tunecore' });
  });

  test('(c) 時間の予算（20 秒）を使い切って、読んでいないリリースが残った: no-match をキャッシュしない', async () => {
    const realNow = Date.now;
    let shift = 0;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
    try {
      yahooPage = linkcoreSearch('Aaaa0001');
      linkcorePage = (path) => {
        const id = path.slice(1);
        if (id === 'Aaaa0001') {
          shift += 21_000; // 遅い上流: 最初のページで予算を使い切る
          return release(id, false, ['Aaaa0002', 'Aaaa0003'], '別の歌');
        }
        if (path.endsWith('/lyrics')) return LYRICS_PAGE;
        return release(id, id === 'Aaaa0003', [], id === 'Aaaa0003' ? SONG : 'また別の歌');
      };
      const cut = await lyricsRest({ title: SONG, artist: ARTIST });
      expect(cut.reason).not.toBe('no-match');
      expect(cut).toMatchObject({ found: false, reason: 'search-unavailable' });
      shift = 0;
      expect(await lyricsRest({ title: SONG, artist: ARTIST })).toMatchObject({ found: true, source: 'tunecore' });
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('LRCLIB が配列でない応答を返した: 0 件にせず失敗にする（見つからない答えをキャッシュしない）', async () => {
    fetchSpy.mockImplementation((async () => Response.json({ error: 'maintenance' })) as never);
    const r = await getLyrics({ title: SONG }); // 歌手なし: LRCLIB だけを引く
    expect(r).toMatchObject({ found: false, reason: 'search-unavailable' });
    expect(cache.getFromCache(`lyrics:v2:${cache.cacheKeyDigest({ title: '作り物の歌', artist: null })}`)).toBeNull();
  });
});

describe('C F5: TikTok の字幕の URL が、WebVTT でない 200 を返した', () => {
  const pageHtml = `<html><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
    __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: {
      desc: '作り物の動画', createTime: 1_700_000_000, author: { uniqueId: 'someone', nickname: 'Someone' },
      video: { duration: 30, claInfo: { captionInfos: [{ url: 'https://v16.tiktokcdn.com/caption/abc.vtt', isOriginalCaption: true, isAutoGen: true }] } },
    } } } },
  })}</script></body></html>`;

  for (const [label, body] of [['HTML のエラーの画面', '<html><body>Access denied</body></html>'], ['空の本文', '']] as const) {
    test(`${label}: 「字幕の無い動画」にせず、字幕の取得の失敗（captionFailed。scrape は 1 分だけキャッシュ）にする`, async () => {
      safeSpy.mockImplementation((async (url: string) => ({ finalUrl: url, response: new Response(body, { status: 200 }) })) as never);
      const page = await getTiktokPage(pageHtml, 'https://www.tiktok.com/@someone/video/123');
      expect(page?.contentStatus).toBe('metadata_only');
      expect(page?.captionFailed).toBe(true);
      expect(page?.content).not.toContain('字幕（自動字幕を含む）がありません');
    });
  }
});
