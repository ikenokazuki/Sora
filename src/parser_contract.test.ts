import { describe, expect, spyOn, test } from 'bun:test';
import ts from 'typescript';
import { clearCache } from './cache.js';
import { project } from './test_fixtures/ast_calls.js';
import { parsePdfToMarkdown } from './pdf.js';
import { parseFedexTrackPage } from './services/tracking/carriers/fedex.js';
import { parseUpsTrackPage } from './services/tracking/carriers/ups.js';
import { parseDhlTrackPage } from './services/tracking/carriers/dhl.js';
import { parseS10TrackingNumber } from './services/tracking/postal.js';
import { parseYahooVideoHtml, parseYahooWebHtml } from './services/yahoo.js';
import { parseRetryAfterMs, parseYahooRealtimePayload } from './services/yahoo_realtime_api.js';
import { getYoutubeChannel } from './services/youtube.js';
import { searchTransitRoute } from './services/life.js';
import { searchLaws } from './services/gov.js';
import { createGeocoder } from './services/geocoding.js';
import { sagawaAdapter } from './services/tracking/carriers/sagawa.js';
import { parseLyricsPage, parseReleasePage } from './services/lyrics_linkcore.js';
import { parseAwaTrackPage } from './services/lyrics_awa.js';
import { parseTikTokVideoUrl, parseWebVtt } from './services/tiktok.js';
import { parseShazamResponse } from './services/song_recognition.js';
import { parseYouTubeChannelRef, parseYouTubeUrl } from './html_parser.js';
import { getLyrics } from './services/lyrics.js';
import { searchMusic } from './services/music.js';
import { recognizeSignature } from './services/song_recognition.js';
import { DATA_URI_PREFIX, signatureUri } from './services/shazam_signature.js';
import { toneBursts } from './test_fixtures/audio.js';
import { parseXDiscoverySeed } from './x_source_isolation.js';
import { parseIpv4ToUint32 } from './net/ip_policy.js';
import { parseUpstreamProxyUrl } from './net/egress_gateway.js';
import { parseEventTime } from './events.js';
import { parseApiKeyFile } from './security/api_keys.js';
import { parseChomeRange } from './services/postal_code.js';
import { parseWeiboTime } from './services/social/weibo.js';
import { parseWallstreetLiveJson } from './services/country_intel/providers/wallstreet_live.js';
import { parseNewsnowWeiboMirror, parseWeiboHotJson } from './services/country_intel/providers/weibo_hot.js';
import { parseZhihuHotJson } from './services/country_intel/providers/zhihu_hot.js';
import { parseToutiaoHotJson } from './services/country_intel/providers/toutiao_hot.js';
import { parseThepaperHotJson } from './services/country_intel/providers/thepaper_hot.js';
import { parseCctvNewsJsonp } from './services/country_intel/providers/cctv_news.js';
import { parseNagerDetails, parseNagerResponse } from './services/country_intel/providers/nager.js';
import { parseWorldBankIndicator, WORLD_BANK_INDICATORS } from './services/country_intel/providers/worldbank.js';
import { parseGdacsFeed } from './services/country_intel/providers/gdacs.js';
import { parseMastodonStatuses, parseMisskeyNotes } from './services/country_intel/providers/fediverse.js';
import type { ProviderInput } from './services/country_intel/provider_registry.js';

/**
 * 上流のページ・応答を読む関数（export した parse で始まる名前）の約束（v5 の前の 5 回目の再監査。C F3〜F5 の型）。
 * 関係のない HTML のページ（保守・混雑の知らせ・確認の画面）と空の本文を渡したら、投げるか、「読めない」をはっきり返す（null・undefined、または下の unrecognised で決めた値）。
 * 空の配列・空の文字列のような「正しい空の答え」を返すと、呼ぶ側は本当の 0 件・歌詞なし・字幕なしと取り違え、共有のキャッシュに入れてしまう。
 * src の中の export した parse* は、型検査器で全部を数える（ast_calls の exportedFunctions。出し直し・どんな式の初期化・クラスの static メソッドも）。
 * 新しく足したら、下の CHECKED（実際に呼んで確かめる）か ALLOWED（理由つき）か GAPS に入れる。
 * 6 回目の再監査（C CHECK-A）: 関係のないページだけでなく、その parse の上流のページ・本文の形（殻）のまま、データの部分の名前を変えた・外した入力（shells）も渡す。
 * 0 件の知らせ（Yahoo の「一致する情報は見つかりませんでした」など）をはっきり読めたときのほかは、投げるか「読めない」を返す（C F-B の型。殻が合うだけで 0 件にしない）。
 * CHECKED の項目は、shells か、殻の無い理由（noShell。URL・時刻などページでない値を読む）のどちらかを持つ。
 * 7 回目の再監査（C N5）: export していない parse*（最上位の関数・クラスのメソッド。exportedFunctions の local）も数える。モジュールから取り出せないので、
 * CHECKED の call は、それを呼ぶ export した関数を、上流（fetch）だけを作り物にして呼ぶ。項目の一覧を読む parse には、一覧はあるが
 * 項目の欄の名前を変えた殻も渡す（項目を 1 つも読めないページは、0 件にしない）。
 * 8 回目の再監査（C F3）: parse* の名前でなくても、上流の応答（Response）を JSON として読む関数（readJson* を呼ぶ・readText* と JSON.parse を同じ関数で呼ぶ。
 * jsonReaders）も数える。CHECKED に入れるときは、項目の欄の名前を変えた殻（shells）が要る。値を parse* に渡すだけ・1 つの値を読むものは ALLOWED、
 * 担当の外で殻をまだ確かめていないものは HANDED_OVER に、理由を書く。
 */

const UNRELATED_PAGE = '<!doctype html><html lang="ja"><head><title>Service Unavailable</title></head><body><h1>ただいまメンテナンス中です</h1><p>しばらくしてから、もう一度お試しください。</p><a href="https://example.org/">トップへ</a></body></html>';
const INPUTS: ReadonlyArray<readonly [string, string]> = [['関係のない HTML', UNRELATED_PAGE], ['空の本文', '']];

const INPUT = { request: { region: 'Japan' }, region: { id: 'country:JP', name: 'Japan', countryCode: 'JP', languages: ['ja'], aliases: [] }, queries: [] } as unknown as ProviderInput;
const NOW = new Date('2026-12-06T00:00:00Z');
/** 型の合わない値（文字列）を、JSON の値として渡す（JSON の本文が文字列でも、res.json() はそのまま返す） */
const any = (body: string) => body as never;

type Check = {
  call: (body: any) => unknown;
  unrecognised?: (result: unknown) => boolean;
  /** その上流のページ・本文の形のまま、データの部分の名前を変えた・外した入力（JSON の値を読む parse にはオブジェクトを渡す） */
  shells?: ReadonlyArray<readonly [string, unknown]>;
  /** 殻の入力が無い理由 */
  noShell?: string;
};
const NOT_A_PAGE = 'ページ・応答の本文でない値（URL・時刻・番号・設定の値など）を読む';
const yahooSerp = (body: string) => `<html><head><title>「q」の検索結果 - Yahoo!検索</title></head><body>${body}</body></html>`;
const nextData = (data: unknown) => `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;
const bodyOf = (b: unknown) => (typeof b === 'string' ? b : JSON.stringify(b));
/** 上流の本文（文字列・JSON の値）を、fetch の答えにして、export した呼ぶ側を通して読ませる（キャッシュは残さない） */
async function viaFetch<T>(b: unknown, run: () => Promise<T>): Promise<T> {
  let fetchSpy: { mockRestore: () => void } | undefined;
  try {
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(bodyOf(b))) as never);
    return await run();
  } finally {
    fetchSpy?.mockRestore();
    clearCache();
  }
}
const ATOM = (entry: string) => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015"><title>テストの局</title>${entry}</feed>`;
const NOMINATIM_HIT = [{ display_name: '作り物の地名', lat: '35.6', lon: '139.7' }];
const SHAZAM_HIT = { matches: [{ id: '900001', offset: 61.25, timeskew: 0.0001, frequencyskew: 0 }], track: { key: '900001', title: '作り物の曲', subtitle: '作り物の歌手', trackadamid: '1700000001', sections: [] } };

/** 実際に呼んで確かめる（キーは「ファイル#関数名」）。unrecognised を省くと、null・undefined だけを「読めない」とみなす */
const CHECKED: Record<string, Check> = {
  'src/pdf.ts#parsePdfToMarkdown': { call: (b) => parsePdfToMarkdown(new TextEncoder().encode(b), 'https://example.org/a.pdf', 1000, { inline: true, tenantId: 'legacy' }),
    noShell: 'PDF は形そのものが本文（文字の無い PDF は、その PDF の本当の答え）。PDF でない本文は上の 2 つの入力で投げる' },
  'src/services/yahoo.ts#parseYahooWebHtml': { call: (b) => parseYahooWebHtml(b), shells: [
    ['結果のカードの名前が変わった検索結果のページ', yahooSerp('<ol><li><a href="https://example.org/a" class="sw-CardV2__titleLink"><h3><span>A</span></h3></a><p class="sw-CardV2__summary">s</p></li></ol>')],
    ['結果の領域（#web）はあるが項目の形が変わったページ', yahooSerp('<div id="web"><ol><li><span data-href="https://example.org/a">A</span></li></ol></div>')],
    ['検索結果の題名だけのページ（0 件の知らせも結果も無い）', yahooSerp('<div class="sw-Footer"></div>')],
  ] },
  'src/services/yahoo.ts#parseYahooVideoHtml': { call: (b) => parseYahooVideoHtml(b), shells: [
    ['動画の一覧の欄の名前が変わったページ', nextData({ props: { initialState: { domainState: { videoAlgoV2: { items: [{ id: 'x', title: 't', refererUrl: 'https://example.org/v' }] } } } } })],
    ['埋め込みのデータの無い検索結果のページ', yahooSerp('<div id="root"></div>')],
    ['一覧はあるが項目の欄の名前が全部変わったページ', nextData({ props: { initialState: { domainState: { videoAlgo: { items: [{ idV2: 'x', titleV2: 't', refererUrlV2: 'https://example.org/v' }] } } } } })],
  ] },
  'src/services/yahoo_realtime_api.ts#parseEntry': { call: (b) => parseYahooRealtimePayload({ timeline: { head: { totalResultsAvailable: 1 }, entry: [b] } }), shells: [
    ['投稿の欄（id・本文）の名前が変わった項目', { postId: '1', body: 'x', author: 'y' }],
    ['本文の欄の名前が変わった項目', { id: '1', screenName: 's', displayTextV2: 'x' }],
  ] },
  'src/services/youtube.ts#parseChannelFeed': { call: (b) => getYoutubeChannel({ url: 'UCparsercontract00000001', noCache: true }, { fetchFn: (async () => new Response(bodyOf(b))) as unknown as typeof fetch }), shells: [
    ['フィードの根の名前が変わった本文', ATOM('<entry><yt:videoId>AbCdEfGhIjK</yt:videoId><title>v</title></entry>').replace(/<(\/?)feed\b/g, '<$1feedV2')],
    ['項目はあるが動画の ID の欄の名前が変わったフィード', ATOM('<entry><yt:videoIdV2>AbCdEfGhIjK</yt:videoIdV2><title>v</title></entry>')],
  ] },
  'src/services/life.ts#parseTransitHtml': { call: (b) => viaFetch(b, () => searchTransitRoute({ from: '作り物駅', to: '作り物港' })), unrecognised: (r) => typeof (r as { note?: unknown }).note === 'string', shells: [
    ['経路の一覧の名前が変わったページ', '<html><body><div class="routeListV2"><div class="routeV2"><div class="summary"><span class="time">1時間</span></div></div></div></body></html>'],
    ['経路はあるが欄の名前が変わったページ', '<html><body><div class="routeList"><div class="route"><div class="summaryV2"><span class="timeV2">1時間</span></div></div></div></body></html>'],
  ] },
  'src/services/gov.ts#parseGovLawList': { call: (b) => viaFetch(b, () => searchLaws({ keyword: '作り物法', noCache: true })), shells: [
    ['法令の一覧の欄の名前が変わった答え', { itemsV2: [{ law_info: { law_id: '1' } }] }],
    ['一覧はあるが法令の欄の名前が変わった答え', { items: [{ law_infoV2: { law_idV2: '1', law_num: 'x' } }] }],
  ] },
  'src/services/geocoding.ts#parseLocation': { call: (b) => createGeocoder({ fetchFn: async () => new Response(bodyOf(b)), local: async () => null })('作り物の駅'), shells: [
    ['候補の座標の欄の名前が変わった答え', [{ display_name: '作り物の地名', latitude: '35.6', longitude: '139.7' }]],
  ] },
  // 国土地理院を読めなければ、Nominatim の答えに degraded の印を付けて返す（読めない国土地理院の答えを、該当なしにしない）
  'src/services/geocoding.ts#parseGsiLocation': { call: (b) => createGeocoder({
    fetchFn: async (url) => new Response(new URL(url).hostname === 'msearch.gsi.go.jp' ? bodyOf(b) : JSON.stringify(NOMINATIM_HIT)), local: async () => null,
  })('作り物市1-2-3'), unrecognised: (r) => (r as { degraded?: boolean }).degraded === true, shells: [
    ['住所の座標の欄の名前が変わった答え', [{ geometryV2: { coordinates: [139.7, 35.6] }, properties: { title: '作り物市' } }]],
  ] },
  'src/services/tracking/carriers/sagawa.ts#parseSearchResult': { call: (b) => viaFetch(b, () => sagawaAdapter.track('123456789012')), unrecognised: (r) => (r as { status?: string }).status === 'error', shells: [
    ['アクションの戻り値の欄の名前が変わった答え', '0:["$@1",[]]\n1:{"okV2":true,"resultsV2":[{"status":"配達完了"}]}\n'],
  ] },
  'src/services/yahoo_realtime_api.ts#parseYahooRealtimePayload': { call: (b) => parseYahooRealtimePayload(b), shells: [
    ['投稿の一覧の欄の名前が変わった答え', { timeline: { head: { totalResultsAvailable: 3 }, entries: [{ id: '1', displayText: 'x' }] } }],
    ['投稿の欄の名前が変わった答え', { timeline: { head: { totalResultsAvailable: 1 }, entry: [{ postId: '1', body: 'x', author: 'y' }] } }],
  ] },
  'src/services/yahoo_realtime_api.ts#parseRetryAfterMs': { call: (b) => parseRetryAfterMs(b), noShell: NOT_A_PAGE },
  'src/services/lyrics_linkcore.ts#parseReleasePage': { call: (b) => parseReleasePage(b, 'AbCd1234'), shells: [
    ['曲の一覧の名前が変わったリリースのページ', '<!DOCTYPE html><html><head><title>R by テスト楽団 | TuneCore Japan</title></head><body><div class="trackListV2"><div class="songTitle"><p>作り物の歌</p></div></div></body></html>'],
  ] },
  'src/services/lyrics_linkcore.ts#parseLyricsPage': { call: (b) => parseLyricsPage(b), shells: [
    ['歌詞の欄の名前が変わったページ', '<html><body><div class="lyricV2"><p>一行目</p></div></body></html>'],
    ['歌詞の欄はあるが行の形が変わったページ', '<html><body><div class="lyric_text"><div class="line">一行目</div></div></body></html>'],
  ] },
  'src/services/lyrics_awa.ts#parseAwaTrackPage': { call: (b) => parseAwaTrackPage(b), shells: [
    ['曲のデータの欄の名前が変わったページ', nextData({ props: { pageProps: { dehydrated: { context: { dispatcher: { stores: { TrackStoreV2: { track: { keys: ['0123456789abcdef0123'] } } } } } } } } })],
  ] },
  'src/services/tiktok.ts#parseWebVtt': { call: (b) => parseWebVtt(b), shells: [
    ['WebVTT の頭のあとの字幕の行の形が変わった本文', 'WEBVTT\n\n00:00:00.320 => 00:00:01.280\nこんにちは\n\n00:00:02.000 => 00:00:03.500\nテストです\n'],
  ] },
  'src/services/tiktok.ts#parseTikTokVideoUrl': { call: (b) => parseTikTokVideoUrl(b), noShell: NOT_A_PAGE },
  // null は「当たらなかった」（本当の答え）なので、読めない応答は投げる
  'src/services/song_recognition.ts#parseShazamResponse': { call: (b) => parseShazamResponse(any(b)), unrecognised: () => false, shells: [
    ['当たりの一覧の欄の名前が変わった答え', { matchesV2: [{ id: '1', offset: 1 }], track: { key: '1', title: 't', subtitle: 'a' } }],
    ['当たりはあるが曲の欄の名前が変わった答え', { matches: [{ id: '1', offset: 1 }], trackV2: { key: '1', title: 't', subtitle: 'a' } }],
  ] },
  'src/services/tracking/carriers/fedex.ts#parseFedexTrackPage': { call: (b) => parseFedexTrackPage(b, 'https://www.fedex.com/fedextrack/', 'x'), shells: [
    ['追跡のページの枠だけ（状態の欄が無い）', '<html><head><title>FedEx Tracking</title></head><body><header>FedEx</header><div id="trackingResult"></div></body></html>'],
  ] },
  'src/services/tracking/carriers/ups.ts#parseUpsTrackPage': { call: (b) => parseUpsTrackPage(b, 'x'), shells: [
    ['追跡のページの枠だけ（状態の欄が無い）', '<html><head><title>Tracking | UPS</title></head><body><header>UPS</header><div id="stApp_trackingResult"></div></body></html>'],
  ] },
  'src/services/tracking/carriers/dhl.ts#parseDhlTrackPage': { call: (b) => parseDhlTrackPage(b, 'x'), shells: [
    ['追跡のページの枠だけ（状態の欄が無い）', '<html><head><title>DHL Tracking</title></head><body><header>DHL</header><div class="c-tracking-result"></div></body></html>'],
  ] },
  'src/services/tracking/postal.ts#parseS10TrackingNumber': { call: (b) => parseS10TrackingNumber(b), unrecognised: (r) => (r as { valid: boolean }).valid === false, noShell: NOT_A_PAGE },
  'src/html_parser.ts#parseYouTubeUrl': { call: (b) => parseYouTubeUrl(b), noShell: NOT_A_PAGE },
  'src/html_parser.ts#parseYouTubeChannelRef': { call: (b) => parseYouTubeChannelRef(b), noShell: NOT_A_PAGE },
  'src/x_source_isolation.ts#parseXDiscoverySeed': { call: (b) => parseXDiscoverySeed(b), noShell: NOT_A_PAGE },
  'src/net/ip_policy.ts#parseIpv4ToUint32': { call: (b) => parseIpv4ToUint32(b), noShell: NOT_A_PAGE },
  'src/net/egress_gateway.ts#parseUpstreamProxyUrl': { call: (b) => parseUpstreamProxyUrl(b), noShell: NOT_A_PAGE },
  'src/events.ts#parseEventTime': { call: (b) => parseEventTime(b, 'start'), noShell: NOT_A_PAGE },
  'src/security/api_keys.ts#parseApiKeyFile': { call: (b) => parseApiKeyFile(b), unrecognised: (r) => (r as { errors: string[] }).errors.length > 0, noShell: '運用者の API キーのファイルを読む（上流の応答ではない）' },
  'src/services/postal_code.ts#parseChomeRange': { call: (b) => parseChomeRange(b), noShell: NOT_A_PAGE },
  'src/services/social/weibo.ts#parseWeiboTime': { call: (b) => parseWeiboTime(b), noShell: NOT_A_PAGE },
  'src/services/country_intel/providers/wallstreet_live.ts#parseWallstreetLiveJson': { call: (b) => parseWallstreetLiveJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ data: { itemsV2: [{ title: 't', uri: 'https://example.org/a' }] } })]] },
  'src/services/country_intel/providers/weibo_hot.ts#parseWeiboHotJson': { call: (b) => parseWeiboHotJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ data: { realtimeV2: [{ word: 't', num: 1 }] } })]] },
  'src/services/country_intel/providers/weibo_hot.ts#parseNewsnowWeiboMirror': { call: (b) => parseNewsnowWeiboMirror(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ itemsV2: [{ title: 't' }] })]] },
  'src/services/country_intel/providers/zhihu_hot.ts#parseZhihuHotJson': { call: (b) => parseZhihuHotJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ dataV2: [{ target: { title_area: { text: 't' } } }] })]] },
  'src/services/country_intel/providers/toutiao_hot.ts#parseToutiaoHotJson': { call: (b) => parseToutiaoHotJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ dataV2: [{ Title: 't' }] })]] },
  'src/services/country_intel/providers/thepaper_hot.ts#parseThepaperHotJson': { call: (b) => parseThepaperHotJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ data: { hotNewsV2: [{ contId: '1', name: 't' }] } })]] },
  'src/services/country_intel/providers/cctv_news.ts#parseCctvNewsJsonp': { call: (b) => parseCctvNewsJsonp(b, 'world'), shells: [['一覧の欄の名前が変わった答え', `world(${JSON.stringify({ data: { listV2: [{ title: 't', url: 'https://example.org/a' }] } })})`]] },
  'src/services/country_intel/providers/nager.ts#parseNagerDetails': { call: (b) => parseNagerDetails(any(b), INPUT, NOW), shells: [['祝日の一覧を包む形に変わった答え', { holidays: [{ date: '2026-01-01', localName: 't' }] }]] },
  'src/services/country_intel/providers/nager.ts#parseNagerResponse': { call: (b) => parseNagerResponse(any(b), INPUT), shells: [['祝日の一覧を包む形に変わった答え', { holidays: [{ date: '2026-01-01', localName: 't' }] }]] },
  'src/services/country_intel/providers/worldbank.ts#parseWorldBankIndicator': { call: (b) => parseWorldBankIndicator(any(b), WORLD_BANK_INDICATORS[0], 'https://api.worldbank.org/x', INPUT, NOW), shells: [
    ['系列の欄が無い答え（頭の情報だけ）', [{ page: 1, pages: 1, total: 1 }]],
  ] },
  'src/services/country_intel/providers/gdacs.ts#parseGdacsFeed': { call: (b) => parseGdacsFeed(b, INPUT, NOW), shells: [['channel の名前が変わった RSS', '<?xml version="1.0"?><rss version="2.0"><channelV2><item><title>t</title></item></channelV2></rss>']] },
  'src/services/country_intel/providers/fediverse.ts#parseMisskeyNotes': { call: (b) => parseMisskeyNotes(any(b), 'https://misskey.example'), shells: [['ノートの一覧を包む形に変わった答え', { notes: [{ id: '1', text: 't' }] }]] },
  'src/services/country_intel/providers/fediverse.ts#parseMastodonStatuses': { call: (b) => parseMastodonStatuses(any(b)), shells: [['投稿の一覧を包む形に変わった答え', { statuses: [{ id: '1', url: 'https://example.org/a', content: 't' }] }]] },
};

// 上流の JSON の一覧を自分で読む関数（8 回目の再監査 C F3）。歌詞の本文は出力しない
Object.assign(CHECKED, {
  // 歌手を省くと AWA・TuneCore は引かない。LRCLIB の失敗は search-unavailable（キャッシュしない）、本当の 0 件は no-match
  'src/services/lyrics.ts#lrclibSearch': { call: (b) => getLyrics({ title: '作り物の歌' }, { fetchFn: (async () => new Response(bodyOf(b))) as unknown as typeof fetch, sleep: async () => {} }),
    unrecognised: (r) => (r as { reason?: string }).reason === 'search-unavailable', shells: [
      ['記録はあるが欄の名前が全部変わった一覧', [{ id: 1, name: '作り物の歌', artist: '作り物の歌手', lyricsPlain: 'x' }]],
      ['記録はあるが歌詞の欄が無い一覧', [{ id: 1, trackName: '作り物の歌', artistName: '作り物の歌手', lyricsPlain: 'x' }]],
    ] },
  'src/services/music.ts#searchMusic': { call: (b) => viaFetch(b, () => searchMusic({ query: '作り物', noCache: true })), shells: [
    ['結果はあるが項目の欄の名前が全部変わった答え', { resultCount: 2, results: [{ idV2: 1, nameV2: 'a' }, { idV2: 2, nameV2: 'b' }] }],
  ] },
  // 指紋の照会（Shazam が当てた曲を iTunes につなぐ）。iTunes を読めないときは 502（iTunes lookup failed）
  'src/services/song_recognition.ts#itunesResults': { call: (b) => {
    const { uri, sampleMs } = signatureUri(toneBursts(1000, 12));
    const fetchFn = (async (url: string) => new Response(url.startsWith('https://amp.shazam.com/') ? JSON.stringify(SHAZAM_HIT) : bodyOf(b))) as unknown as typeof fetch;
    return recognizeSignature({ signature: uri.slice(DATA_URI_PREFIX.length), sampleMs }, { fetchFn });
  }, shells: [
    ['結果はあるが項目の欄の名前が全部変わった答え', { resultCount: 1, results: [{ wrapperTypeV2: 'track', trackIdV2: 1700000001, trackNameV2: 't', artistNameV2: 'a' }] }],
  ] },
} satisfies Record<string, Check>);

/** 呼ばずに認める（理由は今の呼ぶ側について本当のこと。上流の本文を読まない補助も、ここ） */
const ALLOWED: Record<string, string> = {
  'src/extractor/markdown_sections.ts#parseMarkdownSections': 'Sora が作った Markdown を節に分ける（上流の応答をじかに読まない）',
  'src/html_parser.ts#parseTimestampChapters': '説明文などの文の中の時刻の行を拾う補助。章が無いのは、その文についての本当の答え（ページかどうかは呼ぶ側が先に確かめる）',
  'src/services/postal_code.ts#parseKenAll': '呼ぶ側（郵便番号の構築）は zip を開いてから渡し（HTML・空の本文は開けずに投げる）、件数の下限と 1000001 を確かめる',
  'src/services/postal_code.ts#parseJigyosyo': '同上（郵便番号の構築。zip・件数の下限）',
  'src/services/address_csv.ts#parseCsvRows': '呼ぶ側（住所データの構築）は zip を開いてから渡す（HTML・空の本文は zip として開けずに投げる）',
  'src/services/address_csv.ts#parseCsvMatrix': '郵便番号の CSV（parseKenAll・parseJigyosyo）だけが使う。同上（zip を開いてから）',
  'src/services/address_reverse.ts#parseSection': 'Sora が作った手元の住所データのファイルの一部を読む（上流の応答ではない）',
  'src/services/address_build_main.ts#parseChildArgs': '別プロセスの起動の引数を読む（上流の応答ではない）',
  'src/pdf_child_main.ts#parseChildParams': '同上（PDF の解析の別プロセスの引数）',
  'src/tls_trust.ts#parseTrustStoreMode': '環境変数の値を読む補助（上流の応答ではない）',
  'src/http_fetcher.ts#parseMaxChromeProfile': '環境変数の値を読む補助。読めない値は警告を出して既定の版に戻す（上流の応答ではない）',
  'src/browser_engine.ts#parseChromiumMajorVersion': '手元の Chromium の --version の出力を読む（上流の応答ではない）',
  'src/services/trade.ts#parseFiberContent': '利用者が入力した素材の文を読む補助（上流の応答ではない）',
  'src/services/social/meta.ts#parseMetaPage': '呼ぶ側（metaPageToPost）は本文（og:description・oEmbed）が無ければ null にし、"no readable body" の失敗にする',
  'src/services/social/meta.ts#parseInstagramDescription': 'parseMetaPage の og:description の文を分ける補助。本文が無いときは呼ぶ側が失敗にする（同上）',
  'src/services/country_intel/providers/gdelt_files.ts#parseGdeltExport': '呼ぶ側は zip を開いてから渡す（HTML・空の本文は開けずに DECOMPRESS_FAILED）',
  'src/services/country_intel/providers/gdelt_files.ts#parseGdeltLastUpdate': '呼ぶ側は一覧が空なら 502（GDELT export list is empty）にする',
  'src/services/country_intel/providers/gdelt_events.ts#parseGdeltEventsResponse': 'parseGdeltExport の行（Sora の側で作った値）だけを受け取る',
  'src/services/country_intel/providers/eonet.ts#parseEonetResponse': '呼ぶ側が JSON と events の配列を確かめてから渡す（違えば 502）',
  'src/services/country_intel/providers/bluesky.ts#parseBlueskySearchResponse': '呼ぶ側が posts の配列を確かめてから渡す（違えば 502）',
  'src/services/country_intel/providers/usgs.ts#parseUsgsResponse': '呼ぶ側が JSON の型と features の配列を確かめてから渡す（違えば 502）',
  'src/services/country_intel/providers/gdacs.ts#parseGdacsApi': '同上（GDACS の API。型と features の配列）',
  'src/services/country_intel/providers/gdacs.ts#parseGdacsResponse': 'src の中に呼ぶ側が無い（試験だけが使う）',
  'src/services/country_intel/providers/worldbank.ts#parseWorldBankResponse': 'src の中に呼ぶ側が無い（試験だけが使う）',
  'src/services/country_intel/providers/baidu_hot.ts#parseBaiduHotHtml': '呼ぶ側は空なら次の段へ進み、全部の段が空なら 502（envelope unexpected）にする',
  'src/services/country_intel/providers/baidu_hot.ts#parseTopHubBaiduHtml': '同上（百度の熱搜の最後の段）',
  'src/services/country_intel/providers/so360_search.ts#parseSo360Html': '呼ぶ側は空なら 502（so360 result list envelope unexpected）にする',
  'src/services/country_intel/providers/feeds.ts#parseFeed': '呼ぶ側（feeds・google_news・bing_news）が、本文が RSS・Atom（<rss・<feed・<rdf:RDF）かを確かめてから渡す（違えば 502）',
  // export していないもの（上流のページ・本文でない値を読む）
  'src/browser_launch_plan.ts#parseUid': '環境変数の値を読む（上流の応答ではない）',
  'src/browser_launch_plan.ts#parseSandbox': '同上（環境変数）',
  'src/child_uid.ts#parseChildUid': '同上（環境変数）',
  'src/net/egress.ts#parseAllowedDestination': '同上（運用者の設定の値）',
  'src/extractor/temporal_anchor.ts#parseReferenceDate': '日付の文字列を読む補助（ページの本文ではない）',
  'src/html_parser.ts#parseYouTubeStart': 'URL の t= の値を読む（ページの本文ではない）',
  'src/net/ip_policy.ts#parseIpv6': 'IP アドレスの文字列を読む（ページの本文ではない）',
  'src/http_fetcher.ts#parseSetCookie': '上流の Set-Cookie ヘッダーの値の 1 つを読む（ページの本文ではない）。読めない値は undefined で、その Cookie を残さないだけ',
  'src/net/egress_gateway.ts#EgressGateway.parseAbsoluteUri': '出口のゲートウェイが、手元のブラウザから受けた要求の行を読む（上流の応答ではない）',
  'src/net/egress_gateway.ts#EgressGateway.parseHeaders': '同上（手元のブラウザからの要求のヘッダー）',
  'src/net/egress_gateway.ts#EgressGateway.parseAuthority': '同上（手元のブラウザからの CONNECT の宛先）',
  'src/services/disaster.ts#parseQuakeCoordinate': '気象庁の地震の JSON の、震源の座標の文字列（1 つの欄の値）を読む補助。読めない値は座標を省くだけ（地震の一覧の形は呼ぶ側が確かめる）',
  'src/services/country_intel/providers/cctv_news.ts#parseFocusDate': '記事の欄の日付の文字列を読む補助（ページの本文ではない）',
  'src/services/country_intel/providers/gdelt_events.ts#parseSqlDate': 'GDELT の行の日付の値を読む補助（ページの本文ではない）',
  // 上流の JSON を読む関数（jsonReaders）のうち、値を CHECKED の parse* に渡すだけのもの・1 つの値を読むもの
  'src/services/song_recognition.ts#sendSignature': 'Shazam の答えを、そのまま parseShazamResponse（CHECKED。当たりはあるが曲の欄の名前が変わった殻）に渡す',
  'src/services/yahoo_realtime_api.ts#searchYahooRealtimePage': '投稿の一覧を parseYahooRealtimePayload（CHECKED。投稿の欄の名前が変わった殻）で読む',
  'src/services/geocoding.ts#fetchJson': 'JSON を返すだけ。呼ぶ側が parseLocation・parseGsiLocation（CHECKED。座標の欄の名前が変わった殻）で読む',
  'src/services/gov.ts#fetchGovApiJson': 'JSON を返すだけ。法令の一覧は呼ぶ側が parseGovLawList（CHECKED。一覧はあるが法令の欄の名前が変わった殻）で読む',
  'src/services/country_intel/providers/fediverse.ts#postJson': 'JSON を返すだけ。呼ぶ側が parseMisskeyNotes（CHECKED）で読む',
  'src/services/country_intel/providers/nager.ts#run': '祝日の一覧を parseNagerResponse（CHECKED）で読む',
  'src/services/country_intel/providers/worldbank.ts#run': '系列を parseWorldBankIndicator（CHECKED）で読む',
  'src/services/x_detail.ts#fetchStatus': '1 つの投稿を読む（一覧ではない）。投稿（id の欄）の無い答えは失敗',
  'src/services/gov.ts#getLawData': '1 つの法令の本文（law_full_text）を読む（一覧ではない）。law_full_text の無い答えは失敗',
  'src/services/disaster.ts#fetchElevationAndCoordinates': '1 つの値（標高）を読む（一覧ではない）。elevation の無い答えは失敗',
  'src/services/tracking/carriers/fedex.ts#getFedExAccessToken': 'API のトークン（1 つの値。結果ではない）を読む',
};

/**
 * 上流の JSON を読む関数（jsonReaders）のうち、担当の外で、項目の欄の名前を変えた殻をまだ確かめていないもの（8 回目の再監査 C F3 の報告で、取りまとめに渡した）。
 * 確かめたら CHECKED か ALLOWED へ移す
 */
const HANDED_OVER: Record<string, string> = {
  'src/services/disaster.ts#fetchJmaQuake': '気象庁の地震の一覧と各報（データの側）',
  'src/services/disaster.ts#fetchEarthquakesFromP2p': 'P2P地震情報の一覧（データの側）',
  'src/services/disaster.ts#fetchWeatherWarnings': '気象庁の警報の報の一覧（データの側）',
  'src/services/life.ts#fetchWeatherForecast': '気象庁の予報の時系列（データの側）',
  'src/services/gov.ts#searchDietMinutes': '国会会議録の発言の一覧（データの側）',
  'src/services/traffic.ts#fetchFlightStatus': '空港の運航の一覧（データの側）',
  'src/services/tracking/carriers/dhl.ts#track': 'DHL の API の荷物の一覧（データの側）',
  'src/services/tracking/carriers/fedex.ts#track': 'FedEx の API の照会の結果の一覧（データの側）',
  'src/services/tracking/carriers/ups.ts#track': 'UPS の API の荷物の一覧（データの側）',
  'src/services/hts_data.ts#fetchExport': 'USITC の HTS の全件の行（貿易）',
  'src/services/poi.ts#searchOpenPoi': 'OpenPOI の場所の一覧（場所）',
  'src/services/social/transport.ts#getJson': 'Weibo の JSON（国の情報の SNS。呼ぶ側が一覧を読む）',
};

/**
 * 約束を守らず、呼ぶ側も確かめていない（担当の外。5 回目の再監査の報告で、取りまとめに渡した）。
 * 直したら、ここから CHECKED へ移す（直ったのにここに残すと、試験が落ちる）
 */
const GAPS: Record<string, Check & { reason: string }> = {};

/**
 * src の中の parse* の関数（「ファイル#名前」）。型検査器で数える: export { … } で出し直したもの（元の関数として）・
 * どんな式で作った export const（呼べる型なら）・export したクラスの static メソッド（名前は「クラス.メソッド」）。
 * export していない最上位の関数・クラスのメソッドも（7 回目の再監査 C N5）。関数の中の関数・オブジェクトの欄の関数は数えない
 */
function parsers(): string[] {
  return project().exportedFunctions(/^parse[A-Z]/, { local: true }).map((f) => `${f.file}#${f.name}`).sort();
}

/** 場所を囲む関数の宣言（ast_calls の enclosingName と同じ決め方） */
function ownerNode(node: ts.Node): ts.Node | undefined {
  for (let q = node.parent; q; q = q.parent) {
    if ((ts.isFunctionDeclaration(q) || ts.isMethodDeclaration(q) || ts.isGetAccessor(q) || ts.isSetAccessor(q)) && q.name) return q;
    if (ts.isConstructorDeclaration(q) || ts.isPropertyDeclaration(q)) return q;
    if ((ts.isArrowFunction(q) || ts.isFunctionExpression(q)) && (ts.isVariableDeclaration(q.parent) || ts.isPropertyAssignment(q.parent))) return q;
  }
  return undefined;
}

/**
 * 上流の応答を JSON として読む関数（「ファイル#囲む関数」。8 回目の再監査 C F3）。読み口は、src の read(Json|Text)* のうち、最初の引数が Response のもの
 * （型検査器で数える）。readJson* を呼ぶ関数と、readText* と JSON.parse を同じ関数で呼ぶ関数を返す（読み口どうしの呼び出しは除く）
 */
function jsonReaders(): string[] {
  const p = project();
  const readers = p.exportedFunctions(/^read(Json|Text)[A-Z]/, { local: true }).filter((f) => {
    const first = p.checker.getTypeAtLocation(f.node).getCallSignatures()[0]?.parameters[0];
    return first !== undefined && p.checker.typeToString(p.checker.getTypeOfSymbolAtLocation(first, f.node)) === 'Response';
  });
  const readerKeys = new Set(readers.map((f) => `${f.file}#${f.name}`));
  const found = new Set<string>();
  for (const reader of readers) {
    for (const site of p.references({ file: reader.file, name: reader.name })) {
      const key = `${site.file}#${site.owner}`;
      if (readerKeys.has(key) || (site.kind !== 'call' && site.kind !== 'alias-call')) continue;
      if (/^readJson/.test(reader.name) || ownerNode(site.node)?.getText().includes('JSON.parse(')) found.add(key);
    }
  }
  return [...found].sort();
}

/** 約束を守らなかった入力の一覧（空なら守った）。inputs を省くと、関係のない HTML と空の本文 */
async function violations(check: Check, inputs: ReadonlyArray<readonly [string, unknown]> = INPUTS): Promise<string[]> {
  const bad: string[] = [];
  for (const [label, body] of inputs) {
    let result: unknown;
    try {
      result = await check.call(body);
    } catch {
      continue; // 投げた（読めない）
    }
    if (result === null || result === undefined) {
      if (!check.unrecognised) continue;
    } else if (check.unrecognised?.(result)) continue;
    bad.push(`${label} → ${JSON.stringify(result)?.slice(0, 120)}`);
  }
  return bad;
}

describe('上流を読む parse* は、関係のないページ・空の本文を、正しい空の答えにしない', () => {
  test('parse*（export していないものも）と上流の JSON を読む関数は全部、CHECKED・ALLOWED・GAPS・HANDED_OVER のどれか 1 つにある（足りない・余計な・重なった項目が無い）', () => {
    const found = [...new Set([...parsers(), ...jsonReaders()])];
    const listed = [...Object.keys(CHECKED), ...Object.keys(ALLOWED), ...Object.keys(GAPS), ...Object.keys(HANDED_OVER)];
    expect(found.filter((key) => !listed.includes(key))).toEqual([]);
    expect(listed.filter((key) => !found.includes(key))).toEqual([]);
    expect(listed.filter((key, i) => listed.indexOf(key) !== i)).toEqual([]);
  });

  test('CHECKED の関数は、関係のない HTML と空の本文で、投げるか「読めない」を返す', async () => {
    const failed: string[] = [];
    for (const [key, check] of Object.entries(CHECKED)) for (const v of await violations(check)) failed.push(`${key}: ${v}`);
    expect(failed).toEqual([]);
  });

  test('CHECKED の関数は、その上流のページの形のままデータの部分の名前を変えた・外した入力（殻）で、投げるか「読めない」を返す', async () => {
    const failed: string[] = [];
    for (const [key, check] of Object.entries(CHECKED)) for (const v of await violations(check, check.shells ?? [])) failed.push(`${key}: ${v}`);
    expect(failed).toEqual([]);
  });

  test('CHECKED の項目は、どれも殻の入力（shells）か、殻の無い理由（noShell）のどちらか 1 つを持つ', () => {
    const wrong = Object.entries(CHECKED).filter(([, c]) => (c.shells?.length ?? 0) > 0 === (c.noShell !== undefined)).map(([key]) => key);
    expect(wrong).toEqual([]);
  });

  test('上流の JSON を読む関数の CHECKED の項目は、項目の欄の名前を変えた殻（shells）を持つ（8 回目の再監査 C F3）', () => {
    expect(jsonReaders().filter((key) => key in CHECKED && !(CHECKED[key].shells?.length))).toEqual([]);
  });

  test('GAPS は今も約束を守っていない（直したら CHECKED へ移す）', async () => {
    const fixed: string[] = [];
    for (const [key, check] of Object.entries(GAPS)) if ((await violations(check, [...INPUTS, ...(check.shells ?? [])])).length === 0) fixed.push(key);
    expect(fixed).toEqual([]);
  });
});
