import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import ts from 'typescript';
import * as cache from './cache.js';
import { CACHE_TTL_EMPTY, CACHE_TTL_TREND } from './cache.js';
import * as httpFetcher from './http_fetcher.js';
import { clearYahooSearchCache } from './retrieval/yahoo_cache.js';
import { fetchRealtimeTrends, integratedSearch, mapSiteUrl, scrapeUrl } from './scraper.js';
import { searchWebForRest } from './search_web_formats.js';
import { inspectImage } from './services/image_inspect.js';
import { getLyrics } from './services/lyrics.js';
import { searchMusic } from './services/music.js';
import { recognizeSong } from './services/song_recognition.js';
import { defaultXDetailProvider } from './services/x_detail.js';
import * as yahoo from './services/yahoo.js';
import { getYoutubeChannel, getYoutubeTranscript } from './services/youtube.js';
import { SEARCH_CACHE_SCOPE } from './test_fixtures/cache_scope_search.js';
import { toneBursts } from './test_fixtures/audio.js';
import { searchChiebukuroCached, searchImageCached, searchNewsCached, searchRealtimeCached, searchVideoCached, suggestKeywordsCached } from './yahoo_search_cache.js';

/**
 * 検索・取得・メディアの範囲（SEARCH_CACHE_SCOPE）のキャッシュへの書き込みは、上流の失敗の結果を、上流が戻ったあとも返し続けない（v5 の前の 5 回目の再監査）。
 * 書き込みの場所（setToCache・setToTenantCache の呼び出し。キーを引数で受け取る包み（withCache）は、その呼び出し）は AST で数え、どれも下の SITES の
 * どれかの駆動（公開の関数を、上流だけを作り物にして呼ぶ）に結び付いていないと落ちる。
 * 駆動ごとに、健全な 1 回で使った上流を数え、その 1 つずつを、503・時間切れ・関係のない HTML・関係のない JSON にして呼び、上流を戻して、もう 1 回呼ぶ。
 * 2 回目が完全な答えでなければ、1 回目の結果に失敗・欠けの印があり、かつ、その範囲の短い時間（既定 1 分）を過ぎたら完全な答えに戻ることを求める。
 * 同梱の Yahoo のバイナリは起動しない（callYahooMcp を作り物にする）。外への通信は無い（fetch・fetchWithSafeRedirects を作り物にする）。
 */

const MODES = ['503', 'timeout', 'html', 'json'] as const;
type Mode = (typeof MODES)[number];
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
const REALTIME = (n = 3) => ({ timeline: { head: { totalResultsAvailable: 1234 }, entry: Array.from({ length: n }, (_, i) => ({
  id: `19000000000000000${10 + i}`, screenName: 'someone', displayText: `作り物の話題 その ${i + 1}`, createdAt: Math.floor(Date.now() / 1000) - 60 * i, url: `https://x.com/someone/status/19000000000000000${10 + i}` })) } });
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
  { name: 'page', match: (u) => u.hostname === 'news.example', ok: (u) => (u.pathname === '/robots.txt' ? new Response('User-agent: *\nAllow: /\n')
    : u.pathname === '/sitemap.xml' ? new Response(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['a1', 'a2', 'a3'].map((p) => `<url><loc>https://news.example/${p}</loc></url>`).join('')}</urlset>`, { headers: { 'content-type': 'application/xml' } })
      : /sitemap/.test(u.pathname) ? new Response('not found', { status: 404 }) : html(ARTICLE(u.pathname))) },
  { name: 'image', match: (u) => u.hostname === 'img.example', ok: () => new Response(PNG, { headers: { 'content-type': 'image/png' } }) },
  { name: 'yt-player', match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/youtubei/v1/player', ok: () => Response.json(PLAYER) },
  { name: 'yt-watch', match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/watch', ok: () => html(WATCH) },
  { name: 'yt-caption', match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/api/timedtext', ok: () => Response.json({ events: [{ tStartMs: 0, segs: [{ utf8: '字幕の文です' }] }] }) },
  { name: 'yt-channel', match: (u) => u.hostname === 'www.youtube.com' && u.pathname.startsWith('/@'), ok: () => html(`<html><head><link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL}"></head></html>`) },
  { name: 'yt-feed', match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/feeds/videos.xml', ok: () => new Response(FEED, { headers: { 'content-type': 'application/atom+xml' } }) },
  { name: 'fxtwitter', match: (u) => u.pathname.startsWith('/2/status/'), ok: (u) => Response.json({ tweet: { id: u.pathname.split('/').at(-1), text: TWEET, author: { name: 'Someone', screen_name: 'someone' } } }) },
  { name: 'yahoo-trends', match: (u) => u.hostname === 'search.yahoo.co.jp' && u.pathname === '/realtime', ok: () => html(`<html><body><div id="atkey"><a href="/realtime/search?p=x"><span>1</span><h1>作り物のトレンド</h1></a></div></body></html>`) },
  { name: 'yahoo-realtime', match: (u) => u.hostname === 'search.yahoo.co.jp' && u.pathname.startsWith('/realtime/api/'), ok: () => Response.json(REALTIME()) },
  { name: 'yahoo-web', match: (u) => u.hostname === 'search.yahoo.co.jp' && u.pathname === '/search', ok: (u) => {
    const p = u.searchParams.get('p') ?? '';
    if (p.includes('site:linkco.re')) return html(lyricsVia === 'linkcore' ? serp([{ url: 'https://linkco.re/AbCd1234', title: `R by ${ARTIST} | TuneCore Japan` }]) : serp([]));
    if (p.includes('site:s.awa.fm')) return html(lyricsVia === 'awa' ? serp([{ url: `https://s.awa.fm/track/${AWA_ID}`, title: `”AWA の歌” by ${ARTIST} - トラック・歌詞情報` }]) : serp([]));
    return html(serp([{ url: 'https://news.example/a1', title: '作り物の記事 1' }, { url: 'https://news.example/a2', title: '作り物の記事 2' }]));
  } },
  { name: 'lrclib', match: (u) => u.hostname === 'lrclib.net', ok: () => Response.json([]) },
  { name: 'awa', match: (u) => u.hostname === 's.awa.fm', ok: () => html(AWA_PAGE) },
  { name: 'linkcore', match: (u) => u.hostname === 'linkco.re', ok: (u) => html(u.pathname.endsWith('/lyrics') ? '<html><body><div class="lyric_text"><p>一行目</p><p>二行目</p></div></body></html>' : RELEASE) },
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

let failing: { upstream: string; mode: Mode } | null = null;
let used = new Set<string>();

function failure(mode: Mode): Response {
  if (mode === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError');
  if (mode === '503') return new Response('Service Unavailable', { status: 503 });
  return mode === 'html' ? html(UNRELATED_HTML) : new Response(UNRELATED_JSON, { headers: { 'content-type': 'application/json' } });
}
function respond(href: string): Response {
  const u = new URL(href);
  const up = UPSTREAMS.find((x) => x.match(u));
  if (!up) throw new Error(`unexpected upstream in test: ${href}`);
  used.add(up.name);
  return failing?.upstream === up.name ? failure(failing.mode) : up.ok(u);
}
function binary(tool: string): unknown {
  used.add('yahoo-binary');
  if (failing?.upstream === 'yahoo-binary') {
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
  call: () => Promise<unknown>;
  /** 完全な答えか */
  ok: (r: any) => boolean;
  /** 失敗・欠けの印（省くと MARKED） */
  marked?: (r: any) => boolean;
  /** その範囲の短い時間（既定 CACHE_TTL_EMPTY） */
  shortTtlMs?: number;
  /** 「上流」または「上流:モード」→ 試さない理由（決めてあること） */
  skip?: Record<string, string>;
  before?: () => void;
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

const scrapeYoutube: Driver = {
  label: 'scrape の YouTube の動画',
  call: () => scrapeUrl({ url: `https://www.youtube.com/watch?v=${VID}`, tenantId: TENANT }),
  ok: (r) => r.contentStatus === 'body' && String(r.content).includes('字幕の文です') && String(r.content).includes('公開日'),
};
const lyricsLinkcore: Driver = {
  label: '歌詞（LinkCore で見つかる）',
  before: () => { lyricsVia = 'linkcore'; },
  call: () => getLyrics({ title: SONG, artist: ARTIST }, { sleep: async () => {} }),
  ok: (r) => r.found === true && r.source === 'tunecore',
};

/** 書き込みの場所（「ファイル 囲む関数」。キーを引数で受け取る包みは、包みを呼ぶ関数）→ 駆動 */
const SITES: Record<string, Driver[]> = {
  'src/scraper.ts cacheResult': [
    { label: 'scrape の静的なページ', call: () => scrapeUrl({ url: 'https://news.example/a1', tenantId: TENANT, mode: 'fast' }),
      ok: (r) => r.contentStatus === 'body' && String(r.content).includes(ARTICLE_MARK), skip: { 'page:html': PAGE_CONTENT_IS_ANSWER, 'page:json': PAGE_CONTENT_IS_ANSWER } },
    scrapeYoutube,
    { label: 'scrape の X の投稿', call: () => scrapeUrl({ url: `https://x.com/someone/status/${STATUS}`, tenantId: TENANT }), ok: (r) => String(r.content).includes(TWEET) && !r.warnings },
  ],
  'src/scraper.ts finish': [
    { label: 'map_site', call: () => mapSiteUrl({ url: 'https://news.example/', tenantId: TENANT, limit: 10 }), ok: (r) => r.links.length >= 3 && !r.warnings },
  ],
  'src/scraper.ts fetchRealtimeTrends': [
    { label: 'トレンド', call: () => fetchRealtimeTrends(10), ok: (r) => r.items.length > 0, shortTtlMs: CACHE_TTL_TREND },
  ],
  'src/scraper.ts cacheResponse': [
    { label: 'search_deep', call: () => integratedSearch({ query: '作り物の話題', limit: 2, includeRealtime: false, tenantId: TENANT, maxChars: 2000 }),
      ok: (r) => !r.degraded && r.results?.length === 2 && r.results.every((x: any) => String(x.content ?? x.markdown ?? '').includes(ARTICLE_MARK)), skip: { page: PAGE_STATES_DECIDED } },
  ],
  'src/search_web_formats.ts searchWebForRestTracked': [
    { label: 'search_web の formats', call: () => searchWebForRest({ query: '作り物の話題', formats: ['markdown'], limit: 2 } as never, TENANT),
      ok: (r) => r.data?.items?.length === 2 && r.data.items.every((x: any) => String(x.markdown ?? x.content ?? '').includes(ARTICLE_MARK)), marked: LIST_MARKED, skip: { page: PAGE_STATES_DECIDED } },
  ],
  'src/yahoo_search_cache.ts searchImageCached': [{ label: '画像の検索', call: () => searchImageCached({ query: '作り物' }), ok: (r) => r.items?.length > 0, marked: LIST_MARKED }],
  'src/yahoo_search_cache.ts searchVideoCached': [
    { label: '動画の検索（字幕つき）', call: () => searchVideoCached({ query: '作り物', transcripts: 1 }),
      ok: (r) => r.items?.length > 0 && r.items[0].transcript?.status === 'ok', marked: (r) => LIST_MARKED(r) || r.items?.some((x: any) => x.transcript && x.transcript.status !== 'ok') },
  ],
  'src/yahoo_search_cache.ts searchNewsCached': [{ label: 'ニュースの検索', call: () => searchNewsCached({ query: '作り物' }), ok: (r) => r.items?.length > 0, marked: LIST_MARKED }],
  'src/yahoo_search_cache.ts searchChiebukuroCached': [{ label: '知恵袋の検索', call: () => searchChiebukuroCached({ query: '作り物' }), ok: (r) => r.items?.length > 0, marked: LIST_MARKED }],
  'src/yahoo_search_cache.ts suggestKeywordsCached': [{ label: 'サジェスト', call: () => suggestKeywordsCached({ query: '作り物' }), ok: (r) => r.suggestions?.length > 0, marked: LIST_MARKED }],
  'src/yahoo_search_cache.ts searchRealtimeCached': [
    { label: 'リアルタイム検索', call: () => searchRealtimeCached({ query: '作り物の話題' }), ok: (r) => r.data?.items?.length > 0 && !r.partial, marked: LIST_MARKED, shortTtlMs: CACHE_TTL_TREND },
  ],
  'src/services/youtube.ts loadRecord': [
    { label: 'get_youtube の字幕', call: () => getYoutubeTranscript({ url: VID }), ok: (r) => r.found && r.transcript?.status === 'ok' && !!r.publishedAt },
    scrapeYoutube,
  ],
  'src/services/youtube.ts resolveChannelId': [
    { label: 'get_youtube のチャンネル（ハンドル）', call: () => getYoutubeChannel({ url: 'https://www.youtube.com/@someone' }), ok: (r) => r.found && r.videos?.length > 0 },
  ],
  'src/services/youtube.ts getYoutubeChannel': [
    { label: 'get_youtube のチャンネル（ID）', call: () => getYoutubeChannel({ url: `https://www.youtube.com/channel/${CHANNEL}` }), ok: (r) => r.found && r.videos?.length > 0 },
  ],
  'src/services/yahoo.ts fetchRealtimeTermTotals': [
    { label: '語ごとの X の総件数', call: () => yahoo.fetchRealtimeTermTotals(['作り物']), ok: (r) => r['作り物'] === 1234 },
  ],
  'src/services/x_detail.ts fetchStatus': [
    { label: 'X の投稿の詳細（FxTwitter）', call: () => defaultXDetailProvider.fetchStatus(STATUS), ok: (r) => r?.text === TWEET },
  ],
  'src/services/song_recognition.ts recognizeSong': [
    { label: '曲の特定（音のアップロード）', call: () => recognizeSong({ audio: { bytes: new Uint8Array([1, 2, 3, 4]), contentType: 'audio/mp4' } }, {
      decode: async (_b: Uint8Array, pick: (d: number) => number[]) => ({ durationSec: 30, windows: pick(30).map((offsetSec) => ({ offsetSec, pcm: toneBursts(1000) })) }),
    } as never), ok: (r) => r.found === true && r.itunes !== null && !r.message, marked: (r) => MARKED(r) || typeof r?.message === 'string' },
  ],
  'src/services/music.ts searchMusic': [{ label: '音楽の検索', call: () => searchMusic({ query: '作り物' }), ok: (r) => r.items.length > 0 }],
  'src/services/lyrics.ts getLyrics': [
    lyricsLinkcore,
    { label: '歌詞（AWA で見つかる）', before: () => { lyricsVia = 'awa'; }, call: () => getLyrics({ title: 'AWA の歌', artist: ARTIST }, { sleep: async () => {} }), ok: (r) => r.found === true && r.source === 'awa' },
  ],
  'src/services/lyrics_linkcore.ts loadRelease': [lyricsLinkcore],
  'src/services/image_inspect.ts inspectImage': [{ label: '画像の取得', call: () => inspectImage({ url: 'https://img.example/a.png' }), ok: (r) => r.success === true }],
};

// ---- 書き込みの場所を AST で数える ----
function nameOf(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) return node.name.getText();
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent))) return node.parent.name.getText();
  return undefined;
}
const ownerOf = (n: ts.Node): ts.Node | undefined => {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) if (nameOf(p)) return p;
  return undefined;
};
/** 範囲の中の書き込みの場所（「ファイル 囲む関数」） */
async function cacheWriteSites(scope: readonly string[]): Promise<string[]> {
  const sites: string[] = [];
  for await (const file of new Bun.Glob('src/**/*.ts').scan({ cwd: `${import.meta.dir}/..` })) {
    if (/\.test\.ts$|^src\/test_fixtures\//.test(file) || !scope.some((prefix) => file.startsWith(prefix))) continue;
    const source = ts.createSourceFile(file, await Bun.file(`${import.meta.dir}/../${file}`).text(), ts.ScriptTarget.Latest, true);
    const wrappers = new Set<string>();
    const writes: ts.CallExpression[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && (n.expression.text === 'setToCache' || n.expression.text === 'setToTenantCache')) writes.push(n);
      ts.forEachChild(n, visit);
    };
    visit(source);
    for (const w of writes) {
      const owner = ownerOf(w) as ts.FunctionLikeDeclaration | undefined;
      const key = w.arguments[(w.expression as ts.Identifier).text === 'setToTenantCache' ? 1 : 0];
      const params = new Set((owner?.parameters ?? []).map((p) => p.name.getText()));
      // キーを引数で受け取る包み（withCache）は、その呼び出しを場所にする（呼ぶ側が上流とキーを決める）
      if (owner && key && ts.isIdentifier(key) && params.has(key.text)) wrappers.add(nameOf(owner) as string);
      else sites.push(`${file} ${owner ? nameOf(owner) : '(top)'}`);
    }
    const visitCalls = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && wrappers.has(n.expression.text)) {
        const owner = ownerOf(n);
        sites.push(`${file} ${owner ? nameOf(owner) : '(top)'}`);
      }
      ts.forEachChild(n, visitCalls);
    };
    if (wrappers.size > 0) visitCalls(source);
  }
  return sites.sort();
}

// ---- 走らせる ----
const spies: Array<{ mockRestore: () => void }> = [];
let clockShift = 0;
function resetLoadControl() {
  yahoo.resetYahooBreaker();
  yahoo.resetYahooCallGate();
  yahoo.resetYahooWebPressure();
  yahoo.tripYahooBreaker(); // Web 検索の代わりの経路（バイナリ）は使わない（直取得の失敗を隠さない）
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
  spies.push(spyOn(yahoo, 'callYahooMcp').mockImplementation((async (tool: string) => binary(tool)) as never));
  resetAll();
});
afterEach(() => {
  for (const spy of spies.splice(0).reverse()) spy.mockRestore();
  failing = null;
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

/** 1 つの駆動を、使った上流ごと・失敗の形ごとに試す。問題の一覧を返す */
async function sweep(driver: Driver): Promise<string[]> {
  const problems: string[] = [];
  driver.before?.();
  resetAll();
  used = new Set();
  const baseline = await settle(driver.call);
  if (!driver.ok(baseline)) return [`${driver.label}: 健全な上流で完全な答えにならない（駆動か作り物の誤り）: ${brief(baseline)}`];
  const upstreams = [...used].sort();
  for (const upstream of upstreams) {
    for (const mode of MODES) {
      if (driver.skip?.[upstream] || driver.skip?.[`${upstream}:${mode}`]) continue;
      resetAll();
      failing = { upstream, mode };
      const first = await settle(driver.call);
      failing = null;
      resetLoadControl();
      const second = await settle(driver.call);
      if (driver.ok(second)) continue;
      const where = `${driver.label}: ${upstream} が ${mode}`;
      if (!(driver.marked ?? MARKED)(first)) {
        problems.push(`${where} → 印の無い失敗の結果を返し続ける: ${brief(second)}`);
        continue;
      }
      clockShift = (driver.shortTtlMs ?? CACHE_TTL_EMPTY) + 1000;
      resetLoadControl();
      const third = await settle(driver.call);
      if (!driver.ok(third)) problems.push(`${where} → 短い時間（${(driver.shortTtlMs ?? CACHE_TTL_EMPTY) / 1000} 秒）を過ぎても失敗の結果を返す: ${brief(third)}`);
    }
  }
  if (upstreams.length === 0) problems.push(`${driver.label}: 上流を 1 つも使わない（駆動の誤り）`);
  return problems;
}

describe('検索・取得・メディアのキャッシュは、上流の失敗の結果を、戻ったあとも返し続けない', () => {
  test('範囲の書き込みの場所は全部、SITES の駆動に結び付いている（足りない・余計な項目が無い）', async () => {
    const sites = [...new Set(await cacheWriteSites(SEARCH_CACHE_SCOPE))];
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
