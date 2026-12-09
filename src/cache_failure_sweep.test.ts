import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as browserEngine from './browser_engine.js';
import * as browserStealth from './browser_stealth.js';
import * as cache from './cache.js';
import { CACHE_TTL_EMPTY, CACHE_TTL_TREND } from './cache.js';
import * as httpFetcher from './http_fetcher.js';
import { clearYahooSearchCache } from './retrieval/yahoo_cache.js';
import { crawlSiteUrl, fetchRealtimeTrends, integratedSearch, mapSiteUrl, scrapeBatchUrls, scrapeUrl } from './scraper.js';
import { searchWebForRest, searchWebWithFormats } from './search_web_formats.js';
import { inspectImage } from './services/image_inspect.js';
import { getLyrics } from './services/lyrics.js';
import { findAwaLyrics } from './services/lyrics_awa.js';
import { findLinkcoreLyrics } from './services/lyrics_linkcore.js';
import { searchArtist, searchMusic, searchSong } from './services/music.js';
import { recognizeSong } from './services/song_recognition.js';
import { defaultXDetailProvider, enrichRealtimeItemsWithXDetail } from './services/x_detail.js';
import * as yahoo from './services/yahoo.js';
import { attachVideoTranscripts, getYoutubeChannel, getYoutubeExcerpt, getYoutubePage, getYoutubeTranscript } from './services/youtube.js';
import { project } from './test_fixtures/ast_calls.js';
import { cacheWriteSites } from './test_fixtures/cache_write_sites.js';
import { SEARCH_CACHE_SCOPE } from './test_fixtures/cache_scope_search.js';
import { DATA_CACHE_SWEEP_SCOPE } from './test_fixtures/data_cache_scope.js';
import { toneBursts } from './test_fixtures/audio.js';
import { searchChiebukuroCached, searchImageCached, searchNewsCached, searchRealtimeCached, searchVideoCached, suggestKeywordsCached } from './yahoo_search_cache.js';

/**
 * 検索・取得・メディアの範囲（SEARCH_CACHE_SCOPE）のキャッシュへの書き込みは、上流の失敗の結果を、上流が戻ったあとも返し続けない（v5 の前の 5 回目の再監査）。
 * 書き込みの場所は、型検査器で数え（src/test_fixtures/cache_write_sites.ts。別名・名前空間・ほかのファイルから呼ぶ包み・モジュールの置き場（Yahoo の結果の覚えなど）も）、
 * どれも下の SITES のどれかの駆動（公開の関数を、上流だけを作り物にして呼ぶ）に結び付いていないと落ちる（6 回目の再監査 C CHECK-B）。
 * 駆動ごとに、健全な 1 回で使った上流と、その呼び出しの回数を数え、その 1 つずつを、503・時間切れ・関係のない HTML・関係のない JSON・本文の途中で切れる接続にして呼び（全部の呼び出し）、
 * さらに k 回目の呼び出しだけを 503・時間切れ・本文の途中の切断にして呼び（6 回目の再監査 C CHECK-C。主の検索語だけの失敗など。7 回目 N4）、上流を戻して、もう 1 回呼ぶ。
 * 2 回目が完全な答えでなければ、1 回目の結果に失敗・欠けの印があり、かつ、その範囲の短い時間（既定 1 分）を過ぎたら完全な答えに戻ることを求める。
 * noCache を受け取る入口（型検査器で数える）は、noCache: true で 2 回呼び、2 回目も 1 回目が呼んだ上流を同じ回数以上呼ぶことを求める（6 回目の再監査 C F-D・E M5）。
 * 同梱の Yahoo のバイナリは起動しない（callYahooMcp を作り物にする）。外への通信は無い（fetch・fetchWithSafeRedirects・ブラウザの取得を作り物にする）。
 */

const MODES = ['503', 'timeout', 'html', 'json', 'bodyerr'] as const;
type Mode = (typeof MODES)[number];
/** k 回目の呼び出しだけを失敗にするときの形 */
const NTH_MODES: readonly Mode[] = ['503', 'timeout', 'bodyerr'];
const UNRELATED_HTML = '<!doctype html><html><head><title>Service Unavailable</title></head><body><h1>ただいまメンテナンス中です</h1><p>しばらくしてから、もう一度お試しください。</p></body></html>';
const UNRELATED_JSON = '{"status":"maintenance","message":"try again later"}';

// ---- 作り物の上流（名前ごと）----
const VID = 'AbCdEfGhIjK';
const CHANNEL = 'UCabcdefghijklmnopqrstuv';
const STATUS = '1900000000000000001';
const TWEET = '作り物の投稿の本文です';
const ARTIST = 'テスト楽団';
const SONG = '作り物の歌';
const ARTICLE_MARK = '作り物の記事の本文です';
const ARTICLE = (path: string) => `<!doctype html><html lang="ja"><head><title>作り物の記事 ${path}</title><meta name="description" content="作り物の記事の概要"></head><body><main><article><h1>作り物の記事 ${path}</h1>${
  Array.from({ length: 6 }, (_, i) => `<p>${ARTICLE_MARK}。段落 ${i + 1} では、試験のための長めの文を書いて、本文として十分な長さになるようにしています。検索語の作り物の話題にも触れます。</p>`).join('')}<a href="https://news.example/a2">次の記事</a></article></main></body></html>`;
const serp = (items: Array<{ url: string; title: string }>) => `<html><head><title>「q」の検索結果 - Yahoo!検索</title></head><body>${items
  .map((i) => `<a href="${i.url}" class="sw-Card__titleInner"><br/><h3 class="t"><span>${i.title}</span></h3></a><p class="sw-Card__summary">作り物の話題の概要</p>`).join('') || '<p>一致する情報は見つかりませんでした</p>'}</body></html>`;
const PLAYER = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: VID, title: 'テストの動画', lengthSeconds: '60', author: 'テストの局', shortDescription: '作り物の説明' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: `https://www.youtube.com/api/timedtext?v=${VID}&lang=ja`, languageCode: 'ja' }] } } };
const WATCH = `<html><body><script>var ytInitialPlayerResponse = ${JSON.stringify({ ...PLAYER, microformat: { playerMicroformatRenderer: { publishDate: '2026-01-01', category: 'Education' } } })};</script></body></html>`;
const FEED = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"><title>テストの局</title>`
  + `<entry><yt:videoId>${VID}</yt:videoId><title>テストの動画</title><published>2026-01-01T00:00:00+00:00</published><media:group><media:description>説明</media:description></media:group></entry></feed>`;
/** Yahoo が途中で切った形の長い投稿（全文を FxTwitter から補う）だけを返す検索語 */
const LONG_POST = '作り物の長い投稿';
const REALTIME = (n = 3, text = (i: number) => `作り物の話題 その ${i + 1}`) => ({ timeline: { head: { totalResultsAvailable: 1234 }, entry: Array.from({ length: n }, (_, i) => ({
  id: `19000000000000000${10 + i}`, screenName: 'someone', displayText: text(i), createdAt: Math.floor(Date.now() / 1000) - 60 * i, url: `https://x.com/someone/status/19000000000000000${10 + i}` })) } });
/** 日付の付いた検索語（主の検索語が失敗すると、日付を外した検索語に緩める） */
const DATED = '作り物の話題 12月8日';
const YAHOO_VIDEO_PAGE = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { initialState: { domainState: { videoAlgo: { items: [
  { id: 'v1', title: 'テストの動画', refererUrl: `https://www.youtube.com/watch?v=${VID}`, duration: '1:00', summary: '作り物の説明', thumbnail: { url: 'https://img.example/t.png' } },
] } } } } })}</script></body></html>`;
const TIKTOK_VIDEO = 'https://www.tiktok.com/@someone/video/7000000000000000001';
const TIKTOK_CAPTION = 'https://v16-webapp.tiktok.com/abc/caption.vtt';
const TIKTOK_PAGE = `<html><head><title>作り物の動画 | TikTok</title></head><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': { statusCode: 0, itemInfo: { itemStruct: {
  desc: '作り物の動画の説明', createTime: '1760000000', author: { uniqueId: 'someone', nickname: 'Someone' },
  video: { duration: 30, claInfo: { enableAutoCaption: true, captionInfos: [{ url: TIKTOK_CAPTION, languageCode: 'ja', isAutoGen: true, isOriginalCaption: true, captionFormat: 'webvtt' }] } },
} } } } })}</script></body></html>`;
const AWA_ID = '0123456789abcdef0123';
const AWA_PAGE = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { dehydrated: { context: { dispatcher: { stores: { TrackStore: {
  track: { keys: [AWA_ID], map: { [AWA_ID]: { name: 'AWA の歌', artist: { name: ARTIST } } } }, lyrics: { map: { [AWA_ID]: { text: '一行目\n二行目' } } }, artistTracks: { map: { [AWA_ID]: [] } } } } } } } } } })}</script></body></html>`;
const RELEASE = `<!DOCTYPE html><html><head><title>R by ${ARTIST} | TuneCore Japan</title></head><body><div class="trackList_block"><div class="list_song_title"><p>${SONG}</p></div>`
  + `<div class="list_song_artistname">${ARTIST}</div><div class="lyrics_btn"><a href="https://linkco.re/AbCd1234/songs/1/lyrics">歌詞</a></div></div></body></html>`;
const SHAZAM_HIT = { matches: [{ id: '900001', offset: 61.25, timeskew: 0.0001, frequencyskew: 0 }], track: { key: '900001', title: 'テスト曲', subtitle: 'テスト歌手', trackadamid: '1700000001', sections: [] } };
const ITUNES_TRACK = { wrapperType: 'track', kind: 'song', trackId: 1700000001, trackName: 'テスト曲', artistName: 'テスト歌手', trackViewUrl: 'https://music.apple.com/jp/album/x/1?i=1700000001' };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89]);
/** 歌詞の取得元の答え方（駆動ごとに、どの取得元で見つかるかを決める） */
let lyricsVia: 'linkcore' | 'awa' = 'linkcore';

const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
/** 上流の名前と、健全な応答 */
const UPSTREAMS: Array<{ name: string; match: (u: URL) => boolean; ok: (u: URL) => Response }> = [
  // サイトマップは robots.txt だけが知らせる（robots.txt の失敗で、サイトマップの無い答えになる）
  { name: 'page', match: (u) => u.hostname === 'news.example', ok: (u) => (u.pathname === '/robots.txt' ? new Response('User-agent: *\nAllow: /\nSitemap: https://news.example/wp-sitemap.xml\n')
    : u.pathname === '/wp-sitemap.xml' ? new Response(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['a1', 'a2', 'a3'].map((p) => `<url><loc>https://news.example/${p}</loc></url>`).join('')}</urlset>`, { headers: { 'content-type': 'application/xml' } })
      : /sitemap/.test(u.pathname) ? new Response('not found', { status: 404 }) : html(ARTICLE(u.pathname))) },
  { name: 'image', match: (u) => u.hostname === 'img.example', ok: () => new Response(PNG, { headers: { 'content-type': 'image/png' } }) },
  { name: 'yt-player', match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/youtubei/v1/player', ok: () => Response.json(PLAYER) },
  { name: 'yt-watch', match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/watch', ok: () => html(WATCH) },
  { name: 'yt-caption', match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/api/timedtext', ok: () => Response.json({ events: [{ tStartMs: 0, segs: [{ utf8: '字幕の文です' }] }] }) },
  { name: 'yt-channel', match: (u) => u.hostname === 'www.youtube.com' && u.pathname.startsWith('/@'), ok: () => html(`<html><head><link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL}"></head></html>`) },
  { name: 'yt-feed', match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/feeds/videos.xml', ok: () => new Response(FEED, { headers: { 'content-type': 'application/atom+xml' } }) },
  { name: 'fxtwitter', match: (u) => u.pathname.startsWith('/2/status/'), ok: (u) => Response.json({ tweet: { id: u.pathname.split('/').at(-1), text: TWEET, author: { name: 'Someone', screen_name: 'someone' } } }) },
  { name: 'yahoo-trends', match: (u) => u.hostname === 'search.yahoo.co.jp' && u.pathname === '/realtime', ok: () => html(`<html><body><div id="atkey"><a href="/realtime/search?p=x"><span>1</span><h1>作り物のトレンド</h1></a></div></body></html>`) },
  { name: 'yahoo-realtime', match: (u) => u.hostname === 'search.yahoo.co.jp' && u.pathname.startsWith('/realtime/api/'), ok: (u) => Response.json(u.searchParams.get('p') === LONG_POST ? REALTIME(1, () => `${LONG_POST}${'。続きの文'.repeat(60)}`) : REALTIME()) },
  { name: 'yahoo-web', match: (u) => u.hostname === 'search.yahoo.co.jp' && u.pathname === '/search', ok: (u) => {
    const p = u.searchParams.get('p') ?? '';
    if (p.includes('site:linkco.re')) return html(lyricsVia === 'linkcore' ? serp([{ url: 'https://linkco.re/AbCd1234', title: `R by ${ARTIST} | TuneCore Japan` }]) : serp([]));
    if (p.includes('site:s.awa.fm')) return html(lyricsVia === 'awa' ? serp([{ url: `https://s.awa.fm/track/${AWA_ID}`, title: `”AWA の歌” by ${ARTIST} - トラック・歌詞情報` }]) : serp([]));
    // 日付の付いた検索語は、その日の記事（緩めた検索語の答えと違う記事。緩めた答えを見分けられるように）
    if (p === DATED) return html(serp([{ url: 'https://news.example/d1', title: '作り物の記事 12月8日' }, { url: 'https://news.example/d2', title: '作り物の記事 12月8日 その 2' }]));
    // 歌手の名前を含む検索語は、題名に歌手の名前のある記事（X の検索の固有名詞の判定が、歌手の名前を固有名詞に選ぶ）。x.com に絞ると、歌手の公式アカウント
    if (p === `${ARTIST} site:x.com`) return html(serp([{ url: 'https://x.com/test_band', title: `${ARTIST} (@test_band) / X` }]));
    if (p.includes(ARTIST)) return html(serp([{ url: 'https://news.example/b1', title: `${ARTIST} の作り物の記事` }]));
    return html(serp([{ url: 'https://news.example/a1', title: '作り物の記事 1' }, { url: 'https://news.example/a2', title: '作り物の記事 2' }]));
  } },
  { name: 'lrclib', match: (u) => u.hostname === 'lrclib.net', ok: () => Response.json([]) },
  { name: 'awa', match: (u) => u.hostname === 's.awa.fm', ok: () => html(AWA_PAGE) },
  { name: 'linkcore', match: (u) => u.hostname === 'linkco.re', ok: (u) => html(u.pathname.endsWith('/lyrics') ? '<html><body><div class="lyric_text"><p>一行目</p><p>二行目</p></div></body></html>' : RELEASE) },
  { name: 'yahoo-video', match: (u) => u.hostname === 'search.yahoo.co.jp' && u.pathname === '/video/search', ok: () => html(YAHOO_VIDEO_PAGE) },
  { name: 'tiktok-page', match: (u) => u.hostname === 'www.tiktok.com', ok: () => html(TIKTOK_PAGE) },
  { name: 'tiktok-caption', match: (u) => u.href === TIKTOK_CAPTION, ok: () => new Response('WEBVTT\n\n00:00:00.320 --> 00:00:01.280\nTikTok の字幕の文です\n', { headers: { 'content-type': 'text/vtt' } }) },
  { name: 'shazam', match: (u) => u.hostname === 'amp.shazam.com', ok: () => Response.json(SHAZAM_HIT) },
  { name: 'itunes', match: (u) => u.hostname === 'itunes.apple.com', ok: () => Response.json({ resultCount: 1, results: [ITUNES_TRACK] }) },
];
/** 同梱の Yahoo のバイナリ（callYahooMcp）の健全な答え */
const BINARY_ITEMS: Record<string, unknown> = {
  yahoo_image_search: { items: [{ title: '作り物の画像', url: 'https://img.example/a.png', thumbnail: 'https://img.example/t.png' }] },
  yahoo_news_search: { items: [{ title: '作り物のニュース', url: 'https://news.example/n1' }] },
  yahoo_chiebukuro_search: { items: [{ title: '作り物の質問', url: 'https://detail.chiebukuro.yahoo.co.jp/qa/question_detail/q1' }] },
  yahoo_suggest_keywords: { count: 1, suggestions: [{ keyword: '作り物 候補', search_url: 'https://search.yahoo.co.jp/search?p=x' }] },
  yahoo_video_search: { items: [{ title: 'テストの動画', url: `https://www.youtube.com/watch?v=${VID}` }] },
};

/** 失敗にする上流と形。nth があれば、その上流の nth 回目の呼び出しだけを失敗にする */
let failing: { upstream: string; mode: Mode; nth?: number } | null = null;
/** 上流ごとの呼び出しの回数（呼ぶたびに数える） */
let used = new Map<string, number>();
const count = (name: string): number => {
  const n = (used.get(name) ?? 0) + 1;
  used.set(name, n);
  return n;
};
const failsNow = (name: string, n: number) => failing?.upstream === name && (failing.nth === undefined || failing.nth === n);

function failure(mode: Mode): Response {
  if (mode === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError');
  if (mode === '503') return new Response('Service Unavailable', { status: 503 });
  // ヘッダーは 200 で届き、本文の途中で接続が切れる
  if (mode === 'bodyerr') return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('<')); c.error(new TypeError('socket connection was closed unexpectedly')); } }), { headers: { 'content-type': 'text/html; charset=utf-8' } });
  return mode === 'html' ? html(UNRELATED_HTML) : new Response(UNRELATED_JSON, { headers: { 'content-type': 'application/json' } });
}
function respond(href: string): Response {
  const u = new URL(href);
  const up = UPSTREAMS.find((x) => x.match(u));
  if (!up) throw new Error(`unexpected upstream in test: ${href}`);
  return failsNow(up.name, count(up.name)) ? failure((failing as { mode: Mode }).mode) : up.ok(u);
}
/** ブラウザで開くページ（TikTok の動画など）。ブラウザは起動せず、上流の作り物の答えを、描画した結果の形にする */
async function browse(url: string): Promise<unknown> {
  const res = respond(url);
  const body = await res.text();
  return { html: body, title: /<title>([^<]*)<\/title>/.exec(body)?.[1] ?? '', finalUrl: url, status: res.status };
}
function binary(tool: string): unknown {
  if (failsNow('yahoo-binary', count('yahoo-binary')) && failing) {
    if (failing.mode === 'timeout') throw new Error(`Yahoo MCP tool "${tool}" timed out after 15000ms`);
    return { isError: failing.mode === '503', content: [{ type: 'text', text: failing.mode === '503' ? 'Error: Yahoo HTTP 503' : failing.mode === 'html' ? UNRELATED_HTML : UNRELATED_JSON }] };
  }
  const items = BINARY_ITEMS[tool];
  if (!items) throw new Error(`unexpected binary tool in test: ${tool}`);
  return { content: [{ type: 'text', text: JSON.stringify(items) }] };
}

// ---- 駆動 ----
type Driver = {
  label: string;
  /** noCache は、noCache の入口の検査が true を渡す（失敗の総当たりは渡さない） */
  call: (noCache?: boolean) => Promise<unknown>;
  /** 完全な答えか */
  ok: (r: any) => boolean;
  /** 失敗・欠けの印（省くと MARKED） */
  marked?: (r: any) => boolean;
  /** その範囲の短い時間（既定 CACHE_TTL_EMPTY） */
  shortTtlMs?: number;
  /** 「上流」または「上流:モード」→ 試さない理由（決めてあること） */
  skip?: Record<string, string>;
  before?: () => void;
  /** Yahoo のブレーカーを閉じたまま呼ぶ（動画の直取得はブレーカーを見る。Web 検索の代わりのバイナリは、作り物が答えを持たないので失敗する） */
  breakerClosed?: boolean;
};
const MARKED = (r: any): boolean => !!r && typeof r === 'object' && (
  r.contentStatus === 'unavailable' || (Array.isArray(r.warnings) && r.warnings.length > 0) || r.failed === true || r.partial === true
  || r.throttled === true || r.stale === true || (r.degraded !== undefined && r.degraded !== false) || 'raw' in r
  || (r.found === false && r.reason !== 'no-match') || (r.data !== undefined && MARKED(r.data)));
/** 一覧の検索は、0 件の答え（count 0・items が空）も、それと分かる印（searchCacheTtl が 1 分だけ残す） */
const LIST_MARKED = (r: any): boolean => MARKED(r) || cache.isEmptySearchResult(r) || cache.isEmptySearchResult(r?.data);
const TENANT = 'public';
/** 4 回目の再監査で決めたこと（RULES.md「Already decided」）: search_deep・search_web の中の結果のページの状態（HTTP の誤りのページ・時間切れ・ブラウザの代わり・PDF の一部）は、X の代わりのページのほかは 30 分 */
const PAGE_STATES_DECIDED = '決めてあること: search_deep・search_web の中のページの状態は、X の代わりのページ（1 分）のほかは 30 分（4 回目の再監査）';
const PAGE_CONTENT_IS_ANSWER = '取得先は利用者の選んだページで、200 の本文（HTML・JSON）は、そのページの答え（見分ける規則が無い）';
/** Web 検索の一覧が、日付の付いた検索語そのもの（緩めていない）の答えの記事を含むか */
const datedOk = (r: any) => r?.effectiveQuery === DATED && ['/d1', '/d2'].every((p) => r.items?.some((x: any) => String(x.url).endsWith(p)));
/** Web 検索の結果が、頼んだ検索語（緩めていない）の、完全な 2 件の本文か */
const webOk = (items: any[] | undefined, query: string, effectiveQuery: unknown) => effectiveQuery === query && items?.length === 2
  && items.every((x: any) => String(x.markdown ?? x.content ?? '').includes(ARTICLE_MARK));

const scrapeYoutube: Driver = {
  label: 'scrape の YouTube の動画',
  call: (noCache) => scrapeUrl({ url: `https://www.youtube.com/watch?v=${VID}`, tenantId: TENANT, noCache }),
  ok: (r) => r.contentStatus === 'body' && String(r.content).includes('字幕の文です') && String(r.content).includes('公開日'),
};
const scrapeX: Driver = {
  label: 'scrape の X の投稿', call: (noCache) => scrapeUrl({ url: `https://x.com/someone/status/${STATUS}`, tenantId: TENANT, noCache }),
  ok: (r) => String(r.content).includes(TWEET) && !r.warnings,
};
const scrapeTiktok: Driver = {
  label: 'scrape の TikTok の動画（ブラウザは作り物）',
  call: async (noCache) => {
    const chromium = spyOn(browserEngine, 'resolveChromiumPath').mockReturnValue('/test/chromium');
    try {
      return await scrapeUrl({ url: TIKTOK_VIDEO, tenantId: TENANT, noCache });
    } finally {
      chromium.mockRestore();
    }
  },
  ok: (r) => r.contentStatus === 'body' && String(r.content).includes('TikTok の字幕の文です') && !r.warnings,
};
const scrapePage: Driver = {
  label: 'scrape の静的なページ', call: (noCache) => scrapeUrl({ url: 'https://news.example/a1', tenantId: TENANT, mode: 'fast', noCache }),
  ok: (r) => r.contentStatus === 'body' && String(r.content).includes(ARTICLE_MARK), skip: { 'page:html': PAGE_CONTENT_IS_ANSWER, 'page:json': PAGE_CONTENT_IS_ANSWER },
};
const lyricsLinkcore: Driver = {
  label: '歌詞（LinkCore で見つかる）',
  before: () => { lyricsVia = 'linkcore'; },
  call: (noCache) => getLyrics({ title: SONG, artist: ARTIST, noCache }, { sleep: async () => {} }),
  ok: (r) => r.found === true && r.source === 'tunecore',
};
const lyricsAwa: Driver = {
  label: '歌詞（AWA で見つかる）', before: () => { lyricsVia = 'awa'; },
  call: (noCache) => getLyrics({ title: 'AWA の歌', artist: ARTIST, noCache }, { sleep: async () => {} }), ok: (r) => r.found === true && r.source === 'awa',
};
const searchWebPlain: Driver = {
  label: 'search_web（日付の付いた検索語）', call: (noCache) => searchWebForRest({ query: DATED, noCache } as never, TENANT),
  ok: (r) => datedOk(r.data), marked: LIST_MARKED,
};
const searchWebFormats: Driver = {
  label: 'search_web の formats（日付の付いた検索語）', call: (noCache) => searchWebForRest({ query: DATED, formats: ['markdown'], limit: 2, noCache } as never, TENANT),
  ok: (r) => webOk(r.data?.items, DATED, r.data?.effectiveQuery), marked: LIST_MARKED, skip: { page: PAGE_STATES_DECIDED },
};
const searchDeep: Driver = {
  label: 'search_deep（日付の付いた検索語）', call: (noCache) => integratedSearch({ query: DATED, limit: 2, includeRealtime: false, tenantId: TENANT, maxChars: 2000, noCache }),
  ok: (r) => !r.degraded && r.results?.length === 2 && r.results.every((x: any) => /\/d[12]$/.test(String(x.url)) && String(x.content ?? x.markdown ?? '').includes(ARTICLE_MARK)), skip: { page: PAGE_STATES_DECIDED },
};
/** X の投稿に無い 2 語（固有名詞の候補が 2 つ）の検索語。X の検索が固有名詞を判定する枝（Web の題名・語ごとの総件数・公式アカウントの探索）を通り、歌手の名前を選ぶ */
const ANCHORED = `作り物の催し ${ARTIST}`;
const realtimeAnchored: Driver = {
  label: 'リアルタイム検索（固有名詞の判定の枝）', call: (noCache) => searchRealtimeCached({ query: ANCHORED, verbose: true, noCache }), ok: (r) => r.anchorTerm === ARTIST,
};
const searchDeepAnchored: Driver = {
  label: 'search_deep（X の検索の固有名詞の判定の枝）', call: (noCache) => integratedSearch({ query: ANCHORED, limit: 1, includeRealtime: true, tenantId: TENANT, maxChars: 500, verbose: true, noCache }),
  ok: (r) => r.realtime?.anchorTerm === ARTIST,
};
const realtimeLongPost: Driver = {
  label: 'リアルタイム検索（投稿の全文を補う）', call: (noCache) => searchRealtimeCached({ query: LONG_POST, noCache }), ok: (r) => r.data?.items?.[0]?.text === TWEET,
};
const searchDeepLongPost: Driver = {
  label: 'search_deep（X の投稿の全文を補う）', call: (noCache) => integratedSearch({ query: LONG_POST, limit: 1, includeRealtime: true, tenantId: TENANT, maxChars: 500, noCache }),
  ok: (r) => r.realtime?.items?.some((x: any) => x.text === TWEET),
};
const searchDeepWide: Driver = {
  label: 'search_deep（X の検索・動画つき）', breakerClosed: true,
  call: (noCache) => integratedSearch({ query: '作り物の話題', limit: 2, includeRealtime: true, videos: 1, tenantId: TENANT, maxChars: 2000, noCache }),
  ok: (r) => !r.degraded && r.results?.some((x: any) => String(x.content ?? x.markdown ?? '').includes(ARTICLE_MARK)) && r.results?.some((x: any) => String(x.content ?? x.markdown ?? '').includes('字幕の文です'))
    && r.realtime?.items?.length > 0,
  skip: { page: PAGE_STATES_DECIDED },
};

/** 書き込みの場所（「ファイル 囲む関数」。キーを引数で受け取る包みは、包みを呼ぶ関数）→ 駆動 */
const SITES: Record<string, Driver[]> = {
  'src/scraper.ts cacheResult': [scrapePage, scrapeYoutube, scrapeX, scrapeTiktok],
  'src/scraper.ts finish': [
    { label: 'map_site', call: (noCache) => mapSiteUrl({ url: 'https://news.example/', tenantId: TENANT, limit: 10, noCache }), ok: (r) => r.links.length >= 3 && !r.warnings,
      skip: { 'page:html': PAGE_CONTENT_IS_ANSWER, 'page:json': PAGE_CONTENT_IS_ANSWER } },
  ],
  'src/scraper.ts fetchRealtimeTrends': [
    { label: 'トレンド', call: () => fetchRealtimeTrends(10), ok: (r) => r.items.length > 0, shortTtlMs: CACHE_TTL_TREND },
  ],
  'src/scraper.ts cacheResponse': [searchDeep, searchDeepWide],
  'src/search_web_formats.ts searchWebForRestTracked': [searchWebPlain, searchWebFormats],
  'src/yahoo_search_cache.ts searchImageCached': [{ label: '画像の検索', call: (noCache) => searchImageCached({ query: '作り物', noCache }), ok: (r) => r.items?.length > 0, marked: LIST_MARKED }],
  'src/yahoo_search_cache.ts searchVideoCached': [
    { label: '動画の検索（字幕つき）', call: (noCache) => searchVideoCached({ query: '作り物', transcripts: 1, noCache }),
      ok: (r) => r.items?.length > 0 && r.items[0].transcript?.status === 'ok', marked: (r) => LIST_MARKED(r) || r.items?.some((x: any) => x.transcript && x.transcript.status !== 'ok') },
  ],
  'src/yahoo_search_cache.ts searchNewsCached': [{ label: 'ニュースの検索', call: (noCache) => searchNewsCached({ query: '作り物', noCache }), ok: (r) => r.items?.length > 0, marked: LIST_MARKED }],
  'src/yahoo_search_cache.ts searchChiebukuroCached': [{ label: '知恵袋の検索', call: (noCache) => searchChiebukuroCached({ query: '作り物', noCache }), ok: (r) => r.items?.length > 0, marked: LIST_MARKED }],
  'src/yahoo_search_cache.ts suggestKeywordsCached': [{ label: 'サジェスト', call: (noCache) => suggestKeywordsCached({ query: '作り物', noCache }), ok: (r) => r.suggestions?.length > 0, marked: LIST_MARKED }],
  'src/yahoo_search_cache.ts searchRealtimeCached': [
    { label: 'リアルタイム検索', call: (noCache) => searchRealtimeCached({ query: '作り物の話題', noCache }), ok: (r) => r.data?.items?.length > 0 && !r.partial, marked: LIST_MARKED, shortTtlMs: CACHE_TTL_TREND },
  ],
  'src/services/youtube.ts loadRecord': [
    { label: 'get_youtube の字幕', call: (noCache) => getYoutubeTranscript({ url: VID, noCache }), ok: (r) => r.found && r.transcript?.status === 'ok' && !!r.publishedAt },
    scrapeYoutube,
  ],
  'src/services/youtube.ts resolveChannelId': [
    { label: 'get_youtube のチャンネル（ハンドル）', call: (noCache) => getYoutubeChannel({ url: 'https://www.youtube.com/@someone', noCache }), ok: (r) => r.found && r.videos?.length > 0 },
  ],
  'src/services/youtube.ts getYoutubeChannel': [
    { label: 'get_youtube のチャンネル（ID）', call: (noCache) => getYoutubeChannel({ url: `https://www.youtube.com/channel/${CHANNEL}`, noCache }), ok: (r) => r.found && r.videos?.length > 0 },
  ],
  'src/services/yahoo.ts searchYahooWeb': [
    { label: 'Yahoo の Web 検索（結果の覚え。日付の付いた検索語）', call: (noCache) => yahoo.searchYahooWeb({ query: DATED, noCache }),
      ok: datedOk, marked: LIST_MARKED },
    searchWebPlain, searchDeep,
  ],
  'src/services/yahoo.ts fetchRealtimeTermTotals': [
    { label: '語ごとの X の総件数', call: (noCache) => yahoo.fetchRealtimeTermTotals(['作り物'], undefined, { noCache }), ok: (r) => r['作り物'] === 1234 },
  ],
  'src/services/x_detail.ts fetchStatus': [
    { label: 'X の投稿の詳細（FxTwitter）', call: () => defaultXDetailProvider.fetchStatus(STATUS), ok: (r) => r?.text === TWEET },
  ],
  'src/services/song_recognition.ts recognizeSong': [
    { label: '曲の特定（音のアップロード）', call: (noCache) => recognizeSong({ audio: { bytes: new Uint8Array([1, 2, 3, 4]), contentType: 'audio/mp4' }, noCache }, {
      decode: async (_b: Uint8Array, pick: (d: number) => number[]) => ({ durationSec: 30, windows: pick(30).map((offsetSec) => ({ offsetSec, pcm: toneBursts(1000) })) }),
    } as never), ok: (r) => r.found === true && r.itunes !== null && !r.message, marked: (r) => MARKED(r) || typeof r?.message === 'string' },
  ],
  'src/services/music.ts searchMusic': [{ label: '音楽の検索', call: (noCache) => searchMusic({ query: '作り物', noCache }), ok: (r) => r.items.length > 0 }],
  'src/services/lyrics.ts getLyrics': [lyricsLinkcore, lyricsAwa],
  'src/services/lyrics_linkcore.ts loadRelease': [lyricsLinkcore],
  'src/services/image_inspect.ts inspectImage': [{ label: '画像の取得', call: () => inspectImage({ url: 'https://img.example/a.png' }), ok: (r) => r.success === true }],
};

/**
 * noCache を受け取る入口（「ファイル#関数」）→ noCache: true で 2 回呼ぶ駆動か、駆動の要らない理由。
 * 入口は、検索・取得・メディアの側の export した関数のうち、引数の型に noCache の欄があるもの（型検査器で数える）
 */
const KEY_ONLY = 'キャッシュのキーを作るだけ（上流を呼ばない）';
const NO_CACHE: Record<string, Driver[] | string> = {
  'src/scraper.ts#buildScrapeCacheKey': KEY_ONLY,
  'src/scraper.ts#scrapeUrl': [scrapePage, scrapeYoutube, scrapeX, scrapeTiktok],
  'src/scraper.ts#scrapeBatchUrls': [{ label: 'scrape の urls', call: (noCache) => scrapeBatchUrls({ urls: ['https://news.example/a1', `https://x.com/someone/status/${STATUS}`], mode: 'fast', tenantId: TENANT, noCache } as never), ok: () => true }],
  'src/scraper.ts#mapSiteUrl': SITES['src/scraper.ts finish'] as Driver[],
  'src/scraper.ts#crawlSiteUrl': [{ label: 'crawl_site', call: (noCache) => crawlSiteUrl({ url: 'https://news.example/a1', maxPages: 2, tenantId: TENANT, noCache }), ok: () => true }],
  'src/scraper.ts#integratedSearch': [searchDeep, searchDeepWide, searchDeepAnchored, searchDeepLongPost],
  'src/search_web_formats.ts#buildSearchWebCacheKey': KEY_ONLY,
  'src/search_web_formats.ts#searchWebForRest': [searchWebPlain, searchWebFormats],
  'src/search_web_formats.ts#searchWebWithFormats': [{ label: 'search_web（MCP）', call: (noCache) => searchWebWithFormats({ query: DATED, formats: ['markdown'], limit: 2, noCache } as never, TENANT), ok: () => true }],
  'src/services/yahoo.ts#yahooWebSearchFlightKey': KEY_ONLY,
  'src/services/yahoo.ts#searchYahooWeb': SITES['src/services/yahoo.ts searchYahooWeb'] as Driver[],
  'src/services/yahoo.ts#buildRealtimeSearchCacheKey': KEY_ONLY,
  'src/services/yahoo.ts#buildYahooRealtimeQuery': 'X の検索語を作るだけ（上流を呼ばない）',
  'src/services/yahoo.ts#searchYahooRealtime': [{ label: 'X の検索（固有名詞の判定の枝）',
    call: (noCache) => yahoo.searchYahooRealtime({ query: ANCHORED, verbose: true, noCache, anchorHints: yahoo.createWebAnchorHints(ANCHORED, { noCache }) }), ok: (r) => r.anchorTerm === ARTIST }],
  'src/services/yahoo.ts#createWebAnchorHints': [{ label: '固有名詞の判定材料（Web の題名・公式アカウントの投稿）', call: async (noCache) => {
    const hints = yahoo.createWebAnchorHints(ANCHORED, { noCache });
    return [await hints.webTitles(), await hints.officialPosts(ARTIST)];
  }, ok: ([titles, posts]) => titles.length > 0 && posts.length > 0 }],
  'src/services/yahoo.ts#findOfficialXHandle': [{ label: '公式の X アカウントの探索', call: (noCache) => yahoo.findOfficialXHandle(ARTIST, [], { noCache }), ok: (r) => r === 'test_band' }],
  'src/services/yahoo.ts#fetchRealtimeTermTotals': SITES['src/services/yahoo.ts fetchRealtimeTermTotals'] as Driver[],
  'src/services/x_detail.ts#enrichRealtimeItemsWithXDetail': [{ label: 'X の投稿の全文を補う',
    call: (noCache) => enrichRealtimeItemsWithXDetail([{ id: STATUS, text: `${LONG_POST}${'。続きの文'.repeat(60)}` }], LONG_POST, defaultXDetailProvider, { noCache }), ok: (r) => r.items[0]?.text === TWEET }],
  'src/services/yahoo.ts#fetchTweetsForUrlOrUser': [{ label: 'X の投稿の本文（scrape の近道）', call: (noCache) => yahoo.fetchTweetsForUrlOrUser(`https://x.com/someone/status/${STATUS}`, { noCache }), ok: (r) => String(r?.content).includes(TWEET) }],
  'src/services/lyrics.ts#getLyrics': [lyricsLinkcore, lyricsAwa],
  'src/services/lyrics_linkcore.ts#findLinkcoreLyrics': [{ label: 'LinkCore の歌詞', before: () => { lyricsVia = 'linkcore'; }, call: (noCache) => findLinkcoreLyrics(ARTIST, SONG, {}, { noCache }), ok: () => true }],
  'src/services/lyrics_awa.ts#findAwaLyrics': [{ label: 'AWA の歌詞', before: () => { lyricsVia = 'awa'; }, call: (noCache) => findAwaLyrics(ARTIST, 'AWA の歌', {}, { noCache }), ok: () => true }],
  'src/services/music.ts#searchMusic': SITES['src/services/music.ts searchMusic'] as Driver[],
  'src/services/music.ts#searchSong': [{ label: '曲の検索', call: (noCache) => searchSong({ query: '作り物', noCache }), ok: () => true }],
  'src/services/music.ts#searchArtist': [{ label: '歌手の検索', call: (noCache) => searchArtist({ query: '作り物', noCache }), ok: () => true }],
  'src/services/song_recognition.ts#recognizeSong': SITES['src/services/song_recognition.ts recognizeSong'] as Driver[],
  'src/services/youtube.ts#getYoutubeTranscript': [(SITES['src/services/youtube.ts loadRecord'] as Driver[])[0] as Driver],
  'src/services/youtube.ts#getYoutubeExcerpt': [{ label: '動画の字幕の抜き出し', call: (noCache) => getYoutubeExcerpt({ url: VID, query: '字幕', maxChars: 500, noCache }), ok: () => true }],
  'src/services/youtube.ts#attachVideoTranscripts': [{ label: '動画の一覧に字幕を付ける', call: (noCache) => attachVideoTranscripts({ items: [{ url: `https://www.youtube.com/watch?v=${VID}` }] }, '字幕', { count: 1, maxChars: 500, noCache }), ok: () => true }],
  'src/services/youtube.ts#getYoutubePage': [{ label: 'scrape 用の動画の本文', call: (noCache) => getYoutubePage(`https://www.youtube.com/watch?v=${VID}`, { noCache }), ok: () => true }],
  'src/services/youtube.ts#getYoutubeChannel': [...SITES['src/services/youtube.ts resolveChannelId'] as Driver[], ...SITES['src/services/youtube.ts getYoutubeChannel'] as Driver[]],
  'src/yahoo_search_cache.ts#searchImageCached': SITES['src/yahoo_search_cache.ts searchImageCached'] as Driver[],
  'src/yahoo_search_cache.ts#searchVideoCached': SITES['src/yahoo_search_cache.ts searchVideoCached'] as Driver[],
  'src/yahoo_search_cache.ts#searchNewsCached': SITES['src/yahoo_search_cache.ts searchNewsCached'] as Driver[],
  'src/yahoo_search_cache.ts#searchChiebukuroCached': SITES['src/yahoo_search_cache.ts searchChiebukuroCached'] as Driver[],
  'src/yahoo_search_cache.ts#suggestKeywordsCached': SITES['src/yahoo_search_cache.ts suggestKeywordsCached'] as Driver[],
  'src/yahoo_search_cache.ts#searchRealtimeCached': [...SITES['src/yahoo_search_cache.ts searchRealtimeCached'] as Driver[], realtimeAnchored, realtimeLongPost],
  'src/services/poi.ts#searchOpenPoi': '場所の検索（get_place・/places）。データの側の入口で、ただ 1 つのキャッシュ（座標の解決の geocodeAddress）に noCache をそのまま渡す（poi.ts の geocode の呼び出し）',
};
/** データの側（src/data_cache_failure_sweep.test.ts と、国の情報の提供元）の入口。ここでは見ない */
const DATA_SIDE: readonly string[] = [...DATA_CACHE_SWEEP_SCOPE, 'src/services/country_intel/'];

/** 引数の型に noCache の欄のある、export した関数（「ファイル#関数」） */
function noCacheEntries(): string[] {
  const p = project();
  return p.exportedFunctions(/./).filter((f) => !DATA_SIDE.some((prefix) => f.file.startsWith(prefix))).filter((f) => p.checker.getTypeAtLocation(f.node).getCallSignatures()
    .some((sig) => sig.parameters.some((param) => {
      const t = p.checker.getTypeOfSymbolAtLocation(param, f.node);
      return [t, ...(t.isUnion() ? t.types : [])].some((x) => x.getProperty('noCache'));
    }))).map((f) => `${f.file}#${f.name}`).sort();
}

// ---- 走らせる ----
const spies: Array<{ mockRestore: () => void }> = [];
let clockShift = 0;
let breakerClosed = false;
function resetLoadControl() {
  yahoo.resetYahooBreaker();
  yahoo.resetYahooCallGate();
  yahoo.resetYahooWebPressure();
  if (!breakerClosed) yahoo.tripYahooBreaker(); // Web 検索の代わりの経路（バイナリ）は使わない（直取得の失敗を隠さない）
}
function resetAll() {
  cache.clearCache();
  clearYahooSearchCache();
  clockShift = 0;
  resetLoadControl();
}
const previousModules = process.env.SORA_MODULES;
beforeEach(() => {
  process.env.SORA_MODULES = 'all,lyrics,shazam';
  const realNow = Date.now.bind(Date);
  spies.push(spyOn(Date, 'now').mockImplementation(() => realNow() + clockShift));
  spies.push(spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => respond(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)) as never));
  spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => ({ finalUrl: url, response: respond(url) })) as never));
  spies.push(spyOn(browserStealth, 'fetchWithStealthBrowser').mockImplementation((async (url: string) => browse(url)) as never));
  spies.push(spyOn(yahoo, 'callYahooMcp').mockImplementation((async (tool: string) => binary(tool)) as never));
  // 検索語の候補の間の待ち（混み具合の間隔。最大 250 ミリ秒）を 0 にする（待つかどうかは結果を変えない。総当たりの時間を縮める）
  const snapshot = yahoo.yahooWebPressure.snapshot.bind(yahoo.yahooWebPressure);
  spies.push(spyOn(yahoo.yahooWebPressure, 'snapshot').mockImplementation(() => ({ ...snapshot(), spacingMs: 0 })));
  resetAll();
});
afterEach(() => {
  for (const spy of spies.splice(0).reverse()) spy.mockRestore();
  failing = null;
  breakerClosed = false;
  resetAll();
  yahoo.resetYahooBreaker();
  if (previousModules === undefined) delete process.env.SORA_MODULES; else process.env.SORA_MODULES = previousModules;
});

const settle = async (p: () => Promise<unknown>): Promise<any> => {
  try {
    return await p();
  } catch (err) {
    return { thrown: String((err as Error)?.message ?? err).slice(0, 160) };
  }
};
const brief = (r: any) => JSON.stringify(r)?.slice(0, 200);

/** 1 つの駆動を、使った上流ごと・失敗の形ごと（全部の呼び出し・k 回目の呼び出しだけ）に試す。問題の一覧を返す */
async function sweep(driver: Driver): Promise<string[]> {
  const problems: string[] = [];
  driver.before?.();
  breakerClosed = driver.breakerClosed === true;
  resetAll();
  used = new Map();
  const baseline = await settle(() => driver.call());
  if (!driver.ok(baseline)) return [`${driver.label}: 健全な上流で完全な答えにならない（駆動か作り物の誤り）: ${brief(baseline)}`];
  const calls = new Map(used);
  const cases: Array<{ upstream: string; mode: Mode; nth?: number }> = [];
  for (const [upstream, n] of [...calls].sort(([a], [b]) => a.localeCompare(b))) {
    for (const mode of MODES) if (!driver.skip?.[upstream] && !driver.skip?.[`${upstream}:${mode}`]) cases.push({ upstream, mode });
    // 同じ上流を何度も呼ぶ駆動は、k 回目だけの失敗も試す（主の検索語だけの失敗・追加の検索だけの失敗など）
    if (n > 1) for (let nth = 1; nth <= n; nth++) for (const mode of NTH_MODES) if (!driver.skip?.[upstream] && !driver.skip?.[`${upstream}:${mode}`]) cases.push({ upstream, mode, nth });
  }
  for (const c of cases) {
    resetAll();
    used = new Map();
    failing = c;
    const first = await settle(() => driver.call());
    failing = null;
    resetLoadControl();
    const second = await settle(() => driver.call());
    if (driver.ok(second)) continue;
    const where = `${driver.label}: ${c.upstream} が ${c.nth ? `${c.nth} 回目だけ ` : ''}${c.mode}`;
    if (!(driver.marked ?? MARKED)(first)) {
      problems.push(`${where} → 印の無い失敗の結果を返し続ける: ${brief(second)}`);
      continue;
    }
    clockShift = (driver.shortTtlMs ?? CACHE_TTL_EMPTY) + 1000;
    resetLoadControl();
    const third = await settle(() => driver.call());
    if (!driver.ok(third)) problems.push(`${where} → 短い時間（${(driver.shortTtlMs ?? CACHE_TTL_EMPTY) / 1000} 秒）を過ぎても失敗の結果を返す: ${brief(third)}`);
  }
  if (calls.size === 0) problems.push(`${driver.label}: 上流を 1 つも使わない（駆動の誤り）`);
  return problems;
}

/** noCache: true で 2 回呼び、2 回目が 1 回目の呼んだ上流を同じ回数以上呼ぶか。問題の一覧を返す */
async function bypasses(driver: Driver): Promise<string[]> {
  driver.before?.();
  breakerClosed = driver.breakerClosed === true;
  resetAll();
  used = new Map();
  const first = await settle(() => driver.call(true));
  if (!driver.ok(first)) return [`${driver.label}: 健全な上流で完全な答えにならない（駆動か作り物の誤り）: ${brief(first)}`];
  const once = new Map(used);
  resetLoadControl();
  used = new Map();
  await settle(() => driver.call(true));
  const short = [...once].filter(([name, n]) => (used.get(name) ?? 0) < n).map(([name, n]) => `${name} ${n} → ${used.get(name) ?? 0} 回`);
  if (once.size === 0) return [`${driver.label}: 上流を 1 つも使わない（駆動の誤り）`];
  return short.length > 0 ? [`${driver.label}: noCache の 2 回目が上流を呼ばない（中のキャッシュを読んだ）: ${short.join(', ')}`] : [];
}

describe('検索・取得・メディアのキャッシュは、上流の失敗の結果を、戻ったあとも返し続けない', () => {
  test('範囲の書き込みの場所は全部、SITES の駆動に結び付いている（足りない・余計な項目が無い。値として外へ出た書き込みの関数も無い）', () => {
    const inScope = cacheWriteSites().filter((s) => SEARCH_CACHE_SCOPE.some((prefix) => s.file.startsWith(prefix)));
    expect(inScope.filter((s) => s.how === 'value' || s.how === 'bind').map((s) => `${s.at}:${s.line} ${s.how}`)).toEqual([]);
    const sites = [...new Set(inScope.map((s) => s.at))];
    expect(sites.filter((s) => !(s in SITES))).toEqual([]);
    expect(Object.keys(SITES).filter((s) => !sites.includes(s))).toEqual([]);
  });

  for (const [site, drivers] of Object.entries(SITES)) {
    test(site, async () => {
      const problems: string[] = [];
      for (const driver of drivers) problems.push(...(await sweep(driver)));
      expect(problems).toEqual([]);
    });
  }
});

describe('noCache: true は、入口の中のキャッシュも読まない（2 回目も、1 回目が呼んだ上流を呼ぶ）', () => {
  test('noCache を受け取る入口は全部、NO_CACHE の駆動か理由に結び付いている（足りない・余計な項目が無い）', () => {
    const entries = noCacheEntries();
    expect(entries.filter((e) => !(e in NO_CACHE))).toEqual([]);
    expect(Object.keys(NO_CACHE).filter((e) => !entries.includes(e))).toEqual([]);
  });

  for (const [entry, drivers] of Object.entries(NO_CACHE)) {
    if (typeof drivers === 'string') continue;
    test(entry, async () => {
      const problems: string[] = [];
      for (const driver of drivers) problems.push(...(await bypasses(driver)));
      expect(problems).toEqual([]);
    });
  }
});
