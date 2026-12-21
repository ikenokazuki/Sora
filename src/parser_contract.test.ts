import { describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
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
import { getYoutubeChannel, getYoutubeTranscript } from './services/youtube.js';
import { searchTransitRoute } from './services/life.js';
import { searchLaws } from './services/gov.js';
import { createGeocoder } from './services/geocoding.js';
import { sagawaAdapter } from './services/tracking/carriers/sagawa.js';
import { parseLyricsPage, parseReleasePage } from './services/lyrics_linkcore.js';
import { parseAwaTrackPage } from './services/lyrics_awa.js';
import { getTiktokPage, parseTikTokVideoUrl, parseWebVtt } from './services/tiktok.js';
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
import { createBlueskyProvider } from './services/country_intel/providers/bluesky.js';
import { createUsgsProvider } from './services/country_intel/providers/usgs.js';
import { createGdacsProvider } from './services/country_intel/providers/gdacs.js';
import { createEonetProvider } from './services/country_intel/providers/eonet.js';
import { fetchRecentEarthquakes, fetchWeatherWarnings } from './services/disaster.js';
import { fetchWeatherForecast } from './services/life.js';
import { searchDietMinutes } from './services/gov.js';
import { fetchFlightStatus } from './services/traffic.js';
import { trackPackage } from './services/tracking/index.js';
import * as browserTrack from './services/tracking/carriers/browser_track.js';
import { resetFedexTokenForTest } from './services/tracking/carriers/fedex.js';
import { htsDataInfo, resetHtsDataForTest } from './services/hts_data.js';
import { searchOpenPoi } from './services/poi.js';
import * as httpFetcher from './http_fetcher.js';
import { createSocialService } from './services/social/index.js';
import { createProdMetaHttp, createProdWeiboHttp } from './services/social/transport.js';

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
 * jsonReaders）も数える。CHECKED に入れるときは、項目の欄の名前を変えた殻（shells）が要る。値を parse* に渡すだけ・1 つの値を読むものは ALLOWED に、理由を書く。
 * 型が Response の値の .json() をじかに呼ぶ関数も、上流の JSON を読む関数として数える（8 回目の再監査の取りまとめ）。
 * 9 回目の再監査（C M3・D F2）: JSON.parse の呼び出しは全部数え（readBodyWithLimit・res.text() のあと、HTML に埋め込んだ JSON、名前を問わない）、
 * 型の名前が Response で終わる値（Puppeteer の HTTPResponse も）の .json() も数える。鍵は囲む関数の宣言ごと（同じ名前の宣言は @目印 で分ける）。
 * 殻は、包みだけでなく、正しい答え（手元の fixtures）の項目の欄の名前を全部変えたもの（renamed）も渡す。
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
/** URL ごとの上流の答え（route が数を返したら、その HTTP の状態）を fetch の答えにして、export した呼ぶ側を通して読ませる（キャッシュは前も後も空にする） */
async function viaRoute<T>(route: (url: URL) => unknown, run: () => Promise<T>): Promise<T> {
  let fetchSpy: { mockRestore: () => void } | undefined;
  try {
    clearCache();
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
      const b = route(new URL(input instanceof Request ? input.url : String(input)));
      return typeof b === 'number' ? new Response('', { status: b }) : new Response(bodyOf(b), { headers: { 'content-type': 'application/json' } });
    }) as never);
    return await run();
  } finally {
    fetchSpy?.mockRestore();
    clearCache();
  }
}
const CARRIER_KEYS: Record<string, string> = { SORA_TRACKING_DHL_API_KEY: 'k', SORA_TRACKING_FEDEX_CLIENT_ID: 'i', SORA_TRACKING_FEDEX_CLIENT_SECRET: 's', SORA_TRACKING_UPS_CLIENT_ID: 'i', SORA_TRACKING_UPS_CLIENT_SECRET: 's' };
/** 運送会社の追跡 API（鍵を設定した運用）の照会の答えを b にして、trackPackage を通して読ませる（トークンは正しい答え。ブラウザは使えない） */
async function viaCarrierApi(carrier: 'dhl' | 'fedex' | 'ups', trackingNumber: string, b: unknown) {
  const saved = Object.fromEntries(Object.keys(CARRIER_KEYS).map((k) => [k, process.env[k]]));
  const spies: Array<{ mockRestore: () => void }> = [];
  try {
    Object.assign(process.env, CARRIER_KEYS);
    spies.push(spyOn(browserTrack, 'renderTrackingPage').mockImplementation(async () => undefined), spyOn(console, 'warn').mockImplementation(() => {}));
    return await viaRoute((u) => (/\/oauth\/token$/.test(u.pathname) ? { access_token: 't', expires_in: 3600 } : b), () => trackPackage({ trackingNumber, carrier, noCache: true }));
  } finally {
    for (const spy of spies) spy.mockRestore();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    resetFedexTokenForTest();
  }
}
/** API を読めなかったときの答え（ブラウザも使えないので、API の失敗を書いた案内。「鍵が未設定」とは書かない） */
const apiFailed = (r: unknown) => (r as { status: string }).status === 'unknown' && !/not configured/.test((r as { statusText: string }).statusText);
/** Weibo の JSON の取得（本番の作り createProdWeiboHttp。fetchWithSafeRedirects だけを作り物にする）の答えを b にして、公開の social の検索を通して読ませる */
async function viaWeiboSearch(b: unknown) {
  let spy: { mockRestore: () => void } | undefined;
  try {
    spy = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => ({ finalUrl: url, response: new Response(bodyOf(b)) })) as never);
    const svc = createSocialService({ weiboHttp: createProdWeiboHttp(), sessionOpener: { openWeiboSession: async () => [{ name: 'SUB', value: 's', domain: 'm.weibo.cn' }] }, metaHttp: createProdMetaHttp(), webSearch: { search: async () => [] } });
    // 締め切りまで 5 秒より短くして、空のページの取り直し（1.5 秒待つ）をしない
    return await svc.search({ platform: 'weibo', query: '作り物', limit: 5, lookbackHours: 24 }, { signal: AbortSignal.timeout(10_000), deadlineAt: Date.now() + 4000 });
  } finally {
    spy?.mockRestore();
  }
}
const providerFetch = (route: (url: URL) => unknown) => (async (url: string) => {
  const b = route(new URL(url));
  return typeof b === 'number' ? new Response('', { status: b }) : new Response(bodyOf(b), { headers: { 'content-type': 'application/json' } });
}) as never;
const INPUT_SOCIAL = { ...INPUT, request: { region: 'Japan', includeSocial: true } } as unknown as ProviderInput;
const JMA_QUAKE_ENTRY = { eid: '20261108105319', ttl: '震源・震度情報', at: '2026-11-08T10:53:00+09:00', anm: '熊本県天草・芦北地方', cod: '+32.6+130.6-10000/', mag: '4.3', maxi: '4', json: '20261108105653_20261108105319_VXSE5k_1.json' };
const P2P_QUAKE = { id: 'q1', code: 551, time: '2026/09/30 18:30:00.000', earthquake: { time: '2026/09/30 18:25:00', maxScale: 30, domesticTsunami: 'None', hypocenter: { name: '千葉県北西部', magnitude: 4.5, depth: 70, latitude: 35.6, longitude: 140.1 } } };
const FAR = '2099-01-01T05:00:00+09:00';
const flightPage = (diainfo: unknown[]) => nextData({ props: { pageProps: { updateTimeText: '12月6日 10時00分 時点', diainfoAirportParam: { domesticDepature: { diainfo } } } } });
const ATOM = (entry: string) => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015"><title>テストの局</title>${entry}</feed>`;
const NOMINATIM_HIT = [{ display_name: '作り物の地名', lat: '35.6', lon: '139.7' }];
const SHAZAM_HIT = { matches: [{ id: '900001', offset: 61.25, timeskew: 0.0001, frequencyskew: 0 }], track: { key: '900001', title: '作り物の曲', subtitle: '作り物の歌手', trackadamid: '1700000001', sections: [] } };
/** 正しい答えの項目の、欄の名前を全部変える（9 回目の再監査 D F2。包みだけを変えた殻では、項目を読めない一覧を見落とす） */
const renamed = (item: object) => Object.fromEntries(Object.entries(item).map(([k, v]) => [`${k}V2`, v]));
/** 国の情報の提供元の、手元の正しい答え（src/services/country_intel/fixtures） */
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./services/country_intel/fixtures/${name}`, import.meta.url), 'utf8'));
const NAGER_OK = fixture('nager.json');
const WORLD_BANK_OK = fixture('worldbank.json');
const EONET_OK = fixture('eonet.json');
const YT_ID = 'PcYtContrct';
const YT_TRACK = { baseUrl: `https://www.youtube.com/api/timedtext?v=${YT_ID}&lang=ja`, languageCode: 'ja', name: { simpleText: '日本語' } };
const ytPlayer = (tracks: unknown[]) => ({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: YT_ID, title: '作り物の動画', lengthSeconds: '60' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } } });
const YT_JSON3 = { events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '作り物の字幕' }] }] };
/** YouTube の字幕（getYoutubeTranscript）を、player の答え（省けば 500）・動画のページ・字幕の本文を作り物にして読ませる（キャッシュは残さない） */
async function viaYoutube(o: { player?: unknown; watch?: string; captions?: unknown }) {
  try {
    return await getYoutubeTranscript({ url: YT_ID, noCache: true }, {
      fetchFn: (async (url: string) => {
        const path = new URL(url).pathname;
        if (path === '/youtubei/v1/player') return o.player === undefined ? new Response('', { status: 500 }) : new Response(bodyOf(o.player));
        if (path === '/api/timedtext') return new Response(bodyOf(o.captions));
        throw new Error(`unexpected fetch ${url}`);
      }) as unknown as typeof fetch,
      fetchWatchPage: async () => o.watch ?? '<html><body></body></html>',
    });
  } finally {
    clearCache();
  }
}
/** 字幕を読めない答え（unavailable）。字幕の無い動画（none）にしない */
const transcriptUnreadable = (r: unknown) => (r as { transcript?: { status?: string } }).transcript?.status === 'unavailable';
const TT_URL = 'https://www.tiktok.com/@parser_contract/video/7000000000000000777';
const tiktokPage = (video: object) => `<html><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': { statusCode: 0, itemInfo: { itemStruct: { desc: '作り物の動画', createTime: '1760000000', author: { uniqueId: 'parser_contract' }, video: { duration: 30, ...video } } } } } })}</script></body></html>`;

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
  // 荷物の欄を読めない結果は unknown（状態を決めない。確かめた答えにしないので、短くだけキャッシュ）でもよい
  'src/services/tracking/carriers/sagawa.ts#parseSearchResult': { call: (b) => viaFetch(b, () => sagawaAdapter.track('123456789012')), unrecognised: (r) => ['error', 'unknown'].includes((r as { status?: string }).status ?? ''), shells: [
    ['アクションの戻り値の欄の名前が変わった答え', '0:["$@1",[]]\n1:{"okV2":true,"resultsV2":[{"status":"配達完了"}]}\n'],
    ['結果はあるが荷物の欄の名前が全部変わった答え', `0:["$@1",[]]\n1:${JSON.stringify({ ok: true, results: [renamed({ status: '配達完了', dateLines: [{ label: '配達完了日', value: '12月1日' }], history: [{ status: '配達完了', date: '12/1', office: 'B' }] })] })}\n`],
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
  // 運用者の API キーのファイル（上流の応答ではない）。JSON の一覧なので、項目の欄の名前を変えた殻も渡す
  'src/security/api_keys.ts#parseApiKeyFile': { call: (b) => parseApiKeyFile(b), unrecognised: (r) => (r as { errors: string[] }).errors.length > 0, shells: [
    ['鍵の一覧はあるが鍵の欄の名前が全部変わったファイル', JSON.stringify({ keys: [renamed({ name: 'ops', key: 'k'.repeat(32) })] })],
  ] },
  'src/services/postal_code.ts#parseChomeRange': { call: (b) => parseChomeRange(b), noShell: NOT_A_PAGE },
  'src/services/social/weibo.ts#parseWeiboTime': { call: (b) => parseWeiboTime(b), noShell: NOT_A_PAGE },
  'src/services/country_intel/providers/wallstreet_live.ts#parseWallstreetLiveJson': { call: (b) => parseWallstreetLiveJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ data: { itemsV2: [{ title: 't', uri: 'https://example.org/a' }] } })], ['一覧はあるが項目の欄の名前が全部変わった答え', JSON.stringify({ data: { items: [renamed({ id: 1, title: 't', content_text: 'x', uri: 'https://example.org/a' })] } })]] },
  'src/services/country_intel/providers/weibo_hot.ts#parseWeiboHotJson': { call: (b) => parseWeiboHotJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ data: { realtimeV2: [{ word: 't', num: 1 }] } })], ['一覧はあるが項目の欄の名前が全部変わった答え', JSON.stringify({ data: { realtime: [renamed({ word: 't', note: 't', word_scheme: '#t#', num: 1 })] } })]] },
  'src/services/country_intel/providers/weibo_hot.ts#parseNewsnowWeiboMirror': { call: (b) => parseNewsnowWeiboMirror(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ itemsV2: [{ title: 't' }] })], ['一覧はあるが項目の欄の名前が全部変わった答え', JSON.stringify({ items: [renamed({ id: '1', title: 't', url: 'https://example.org/a' })] })]] },
  'src/services/country_intel/providers/zhihu_hot.ts#parseZhihuHotJson': { call: (b) => parseZhihuHotJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ dataV2: [{ target: { title_area: { text: 't' } } }] })], ['一覧はあるが項目の欄の名前が全部変わった答え', JSON.stringify({ data: [renamed({ target: { title_area: { text: 't' }, link: { url: 'https://example.org/a' } } })] })]] },
  'src/services/country_intel/providers/toutiao_hot.ts#parseToutiaoHotJson': { call: (b) => parseToutiaoHotJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ dataV2: [{ Title: 't' }] })], ['一覧はあるが項目の欄の名前が全部変わった答え', JSON.stringify({ data: [renamed({ ClusterIdStr: '1', Title: 't', Url: 'https://example.org/a' })] })]] },
  'src/services/country_intel/providers/thepaper_hot.ts#parseThepaperHotJson': { call: (b) => parseThepaperHotJson(b), shells: [['一覧の欄の名前が変わった答え', JSON.stringify({ data: { hotNewsV2: [{ contId: '1', name: 't' }] } })], ['一覧はあるが項目の欄の名前が全部変わった答え', JSON.stringify({ data: { hotNews: [renamed({ contId: '1', name: 't' })] } })]] },
  'src/services/country_intel/providers/cctv_news.ts#parseCctvNewsJsonp': { call: (b) => parseCctvNewsJsonp(b, 'world'), shells: [['一覧の欄の名前が変わった答え', `world(${JSON.stringify({ data: { listV2: [{ title: 't', url: 'https://example.org/a' }] } })})`], ['一覧はあるが項目の欄の名前が全部変わった答え', `world(${JSON.stringify({ data: { list: [renamed({ title: 't', url: 'https://example.org/a' })] } })})`]] },
  'src/services/country_intel/providers/nager.ts#parseNagerDetails': { call: (b) => parseNagerDetails(any(b), INPUT, NOW), shells: [['祝日の一覧を包む形に変わった答え', { holidays: [{ date: '2026-01-01', localName: 't' }] }], ['一覧はあるが祝日の欄の名前が全部変わった答え', NAGER_OK.map(renamed)]] },
  'src/services/country_intel/providers/nager.ts#parseNagerResponse': { call: (b) => parseNagerResponse(any(b), INPUT), shells: [['祝日の一覧を包む形に変わった答え', { holidays: [{ date: '2026-01-01', localName: 't' }] }], ['一覧はあるが祝日の欄の名前が全部変わった答え', NAGER_OK.map(renamed)]] },
  // undefined は「値の無い指標」（本当の答え）なので、読めない答えは投げる
  'src/services/country_intel/providers/worldbank.ts#parseWorldBankIndicator': { call: (b) => parseWorldBankIndicator(any(b), WORLD_BANK_INDICATORS[0], 'https://api.worldbank.org/x', INPUT, NOW), unrecognised: () => false, shells: [
    ['系列の欄が無い答え（頭の情報だけ）', [{ page: 1, pages: 1, total: 1 }]],
    ['系列はあるが観測の欄の名前が全部変わった答え', [WORLD_BANK_OK[0], WORLD_BANK_OK[1].map(renamed)]],
  ] },
  'src/services/country_intel/providers/gdacs.ts#parseGdacsFeed': { call: (b) => parseGdacsFeed(b, INPUT, NOW), shells: [['channel の名前が変わった RSS', '<?xml version="1.0"?><rss version="2.0"><channelV2><item><title>t</title></item></channelV2></rss>']] },
  'src/services/country_intel/providers/fediverse.ts#parseMisskeyNotes': { call: (b) => parseMisskeyNotes(any(b), 'https://misskey.example'), shells: [
    ['ノートの一覧を包む形に変わった答え', { notes: [{ id: '1', text: 't' }] }],
    ['一覧はあるがノートの欄の名前が変わった答え', [{ idV2: '1', textV2: '#Japan' }]],
  ] },
  'src/services/country_intel/providers/fediverse.ts#parseMastodonStatuses': { call: (b) => parseMastodonStatuses(any(b)), shells: [
    ['投稿の一覧を包む形に変わった答え', { statuses: [{ id: '1', url: 'https://example.org/a', content: 't' }] }],
    ['一覧はあるが投稿の欄の名前が変わった答え', [{ idV2: '1', urlV2: 'https://mastodon.example/@a/1', contentV2: '<p>#Japan</p>' }]],
  ] },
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

// 上流の JSON の一覧を自分で読む関数のうち、8 回目の再監査で取りまとめに渡されたもの。一覧はあるが項目を 1 つも読めない答え・データの欄の無い答えは、
// その領域の上流の失敗にする（キャッシュしない。退避先があれば退避先へ）
Object.assign(CHECKED, {
  'src/services/disaster.ts#fetchWeatherWarnings': { call: (b) => viaRoute(() => b, () => fetchWeatherWarnings({ city: '東京' })), shells: [
    ['地域の欄はあるが警報の種類の欄の名前が変わった報', [{ reportDatetime: FAR, warning: { class10Items: [{ areaCode: '130010', kindsV2: [{ code: '10', status: '発表' }] }], class20Items: [] } }]],
    ['種類はあるが番号の欄の名前が変わった報', [{ reportDatetime: FAR, warning: { class10Items: [{ areaCode: '130010', kinds: [{ codeV2: '10', status: '発表' }] }], class20Items: [] } }]],
  ] },
  // 気象庁の一覧を読めなければ P2P地震情報へ退避する（ここでは P2P も 503 なので、投げる）
  'src/services/disaster.ts#fetchJmaQuake': { call: (b) => viaRoute((u) => (u.hostname === 'www.jma.go.jp' ? b : 503), () => fetchRecentEarthquakes()), shells: [
    ['一覧はあるが報の欄の名前が全部変わった答え', [Object.fromEntries(Object.entries(JMA_QUAKE_ENTRY).map(([k, v]) => [`${k}V2`, v]))]],
    ['報の最大震度の欄の名前が変わった答え', [{ ...JMA_QUAKE_ENTRY, maxi: undefined, maxInt: '4' }]],
  ] },
  'src/services/disaster.ts#fetchEarthquakesFromP2p': { call: (b) => viaRoute((u) => (u.hostname === 'api.p2pquake.net' ? b : 503), () => fetchRecentEarthquakes()), shells: [
    ['地震の欄の名前が変わった報の一覧', [{ ...P2P_QUAKE, earthquake: undefined, earthquakeV2: P2P_QUAKE.earthquake }]],
    ['報の種類の番号の欄の名前が変わった一覧', [{ ...P2P_QUAKE, code: undefined, codeV2: 551 }]],
    ['最大震度の欄の名前が変わった報', [{ ...P2P_QUAKE, earthquake: { ...P2P_QUAKE.earthquake, maxScale: undefined, maxScaleV2: 30 } }]],
  ] },
  'src/services/life.ts#fetchWeatherForecast': { call: (b) => viaRoute(() => b, () => fetchWeatherForecast({ city: '東京' })), shells: [
    ['予報の時系列はあるが地域の欄の名前が変わった答え', [{ reportDatetime: FAR, timeSeries: [{ timeDefines: [FAR], areas: [{ areaV2: { code: '130010', name: '東京地方' }, weatherCodesV2: ['100'], weathersV2: ['晴れ'] }] }] }]],
    ['予報の時刻の並びの名前が変わった答え', [{ reportDatetime: FAR, timeSeries: [{ timeDefinesV2: [FAR], areas: [{ area: { code: '130010', name: '東京地方' }, weatherCodes: ['100'], weathers: ['晴れ'] }] }] }]],
  ] },
  'src/services/gov.ts#searchDietMinutes': { call: (b) => viaRoute(() => b, () => searchDietMinutes({ keyword: '作り物' })), shells: [
    ['件数と一覧はあるが発言の欄の名前が全部変わった答え', { numberOfRecords: 1, speechRecord: [{ speechIDV2: 's1', speakerV2: '議員', speechV2: '予算について' }] }],
  ] },
  // 便が 1 件も読めない答えは「読み取れませんでした」（キャッシュしない）
  'src/services/traffic.ts#fetchFlightStatus': { call: (b) => viaRoute(() => b, () => fetchFlightStatus({ airport: '羽田' })),
    unrecognised: (r) => (r as { flights: unknown[]; summary: string }).flights.length === 0 && (r as { summary: string }).summary.includes('読み取れませんでした'), shells: [
      ['便の一覧はあるが便の欄の名前が全部変わったページ', flightPage([{ diaTimeV2: '10:00', letterCodeV2: 'JL', flightNumberV2: '101', airlineNameV2: '日本航空', depatureNameV2: '大阪(伊丹)', displayStatusV2: '出発済み' }])],
      // 要約（「順調に運航」）を決める欄だけの名前が変わったページ（9 回目の再監査 D F3）
      ['便はあるが運航の状態の欄の名前が変わったページ', flightPage([{ diaTime: '10:00', letterCode: 'JL', flightNumber: '101', airlineName: '日本航空', depatureName: '大阪(伊丹)', displayStatusV2: '欠航' }])],
    ] },
  'src/services/tracking/carriers/dhl.ts#track': { call: (b) => viaCarrierApi('dhl', '1234567890', b), unrecognised: apiFailed, shells: [
    ['荷物の一覧の欄の名前が変わった答え', { shipmentsV2: [{ id: '1234567890', status: { description: 'In transit' } }] }],
    ['荷物はあるが状態の欄の名前が変わった答え', { shipments: [{ id: '1234567890', statusV2: { description: 'Delivered' }, events: [] }] }],
    ['荷物はあるが履歴の欄の名前が変わった答え', { shipments: [{ id: '1234567890', status: { description: 'In transit' }, events: [{ timestampV2: '2026-12-01T10:00:00', descriptionV2: 'Processed' }] }] }],
  ] },
  'src/services/tracking/carriers/fedex.ts#track': { call: (b) => viaCarrierApi('fedex', '123456789012', b), unrecognised: apiFailed, shells: [
    ['照会の結果の欄の名前が変わった答え', { output: { completeTrackResultsV2: [{ trackResults: [{ latestStatusDetail: { description: 'In transit' } }] }] } }],
    ['結果はあるが状態の欄の名前が変わった答え', { output: { completeTrackResults: [{ trackResults: [{ latestStatusDetailV2: { description: 'Delivered' }, scanEvents: [] }] }] } }],
    ['結果はあるが履歴の欄の名前が変わった答え', { output: { completeTrackResults: [{ trackResults: [{ latestStatusDetail: { description: 'In transit' }, scanEvents: [{ dateV2: '2026-12-01T10:00:00Z', eventDescriptionV2: 'Departed' }] }] }] } }],
  ] },
  'src/services/tracking/carriers/ups.ts#track': { call: (b) => viaCarrierApi('ups', '1Z999AA10123456784', b), unrecognised: apiFailed, shells: [
    ['荷物の照会はあるが荷物の欄の名前が変わった答え（warnings も無い）', { trackResponse: { shipment: [{ inquiryNumber: '1Z999AA10123456784', packageV2: [{ currentStatus: { description: 'In Transit' } }] }] } }],
    ['荷物はあるが状態の欄の名前が変わった答え', { trackResponse: { shipment: [{ package: [{ currentStatusV2: { description: 'Delivered' }, activity: [] }] }] } }],
    ['荷物はあるが履歴の欄の名前が変わった答え', { trackResponse: { shipment: [{ package: [{ currentStatus: { description: 'In Transit' }, activity: [{ dateV2: '20261201', statusV2: { description: 'Departed' } }] }] }] } }],
  ] },
  'src/services/hts_data.ts#fetchExport': { call: async (b) => {
    try {
      resetHtsDataForTest();
      return await viaRoute(() => b, () => htsDataInfo());
    } finally {
      resetHtsDataForTest();
    }
  }, shells: [
    ['行の数はあるが行の欄の名前が変わった全件', Array.from({ length: 120 }, (_, i) => ({ htsnoV2: `0902.10.${String(i).padStart(2, '0')}`, indent: '1', descriptionV2: 'Tea', general: 'Free', special: '', other: '' }))],
  ] },
  'src/services/poi.ts#searchOpenPoi': { call: (b) => searchOpenPoi({ query: '作り物' }, providerFetch(() => b)), shells: [
    ['件数と一覧はあるが施設の欄の名前が変わった答え', { count: 2, results: [{ nameV2: '作り物の駅' }, { nameV2: '作り物の港' }] }],
  ] },
  // Weibo の検索（投稿の取得・コメントは src/services/social/index.test.ts）。読めないページは unavailable（empty にしない）
  'src/services/social/transport.ts#getJson@JSON.parse(text)': { call: (b) => viaWeiboSearch(b), unrecognised: (r) => (r as { status: string }).status === 'unavailable', shells: [
    ['検索の結果の欄（data）の名前が変わった答え', { ok: 1, dataV2: { cards: [{ card_type: 9, mblog: { id: '1', text: 'x' } }] } }],
    ['投稿はあるが投稿の欄の名前が変わった答え', { ok: 1, data: { cards: [{ card_type: 9, mblog: { idV2: '1', bidV2: 'B1', textV2: 'x' } }] } }],
  ] },
  // 型が Response の値の .json() を呼ぶ提供元
  'src/services/country_intel/providers/bluesky.ts#run': { call: (b) => createBlueskyProvider(providerFetch(() => b)).run(INPUT_SOCIAL, new AbortController().signal), shells: [
    ['投稿の一覧はあるが投稿の欄の名前が変わった答え', { posts: [{ uriV2: 'at://did:plc:x/app.bsky.feed.post/1', authorV2: { did: 'did:plc:x' }, recordV2: { text: 'Japan' } }] }],
  ] },
  'src/services/country_intel/providers/usgs.ts#run': { call: (b) => createUsgsProvider(providerFetch(() => b)).run(INPUT, new AbortController().signal), shells: [
    ['地震の一覧はあるが欄の名前が全部変わった答え', { features: [{ idV2: 'us1', propertiesV2: { mag: 5.1, place: 'near Tokyo, Japan', time: 1764979200000 } }] }],
    ['地震の ID はあるが中身（properties）の名前が変わった答え', { features: [{ id: 'us1', propertiesV2: { mag: 5.1, place: 'near Tokyo, Japan', time: 1764979200000 } }] }],
  ] },
  // API を読めなければ RSS へ退避する（ここでは RSS は 503 なので、投げる）
  'src/services/country_intel/providers/gdacs.ts#fetchGdacsApi': { call: (b) => createGdacsProvider(providerFetch((u) => (u.pathname.includes('/gdacsapi/') ? b : 503))).run(INPUT, new AbortController().signal), shells: [
    ['災害の一覧はあるが中身（properties）の名前が変わった答え', { features: [{ propertiesV2: { eventtype: 'EQ', eventid: 1, country: 'Japan', url: { report: 'https://www.gdacs.org/report.aspx?eventid=1' } } }] }],
    ['災害はあるが国と URL の欄の名前が変わった答え', { features: [{ properties: { eventtype: 'EQ', eventid: 1, countryV2: 'Japan', urlV2: { report: 'https://www.gdacs.org/report.aspx?eventid=1' } } }] }],
  ] },
} satisfies Record<string, Check>);

// JSON.parse で上流の本文を読む関数のうち、9 回目の再監査（C M3・D F2）で数えるようにしたもの。殻は、正しい答えの項目の欄の名前を全部変えたもの
Object.assign(CHECKED, {
  'src/services/country_intel/providers/eonet.ts#run': { call: (b) => createEonetProvider(providerFetch(() => b)).run(INPUT, new AbortController().signal), shells: [
    ['出来事の一覧はあるが欄の名前が全部変わった答え', { events: EONET_OK.events.map(renamed) }],
  ] },
  'src/services/youtube.ts#fetchPlayer': { call: (b) => viaYoutube({ player: b, captions: YT_JSON3 }), unrecognised: transcriptUnreadable, shells: [
    ['字幕の一覧はあるが字幕の欄の名前が全部変わった player の答え', ytPlayer([renamed(YT_TRACK)])],
  ] },
  // player が使えないときに読む、動画のページに埋め込まれた答え
  'src/services/youtube.ts#extractInitialPlayerResponse': { call: (b) => viaYoutube({ watch: b, captions: YT_JSON3 }), unrecognised: transcriptUnreadable, shells: [
    ['字幕の一覧はあるが字幕の欄の名前が全部変わった動画のページ', `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(ytPlayer([renamed(YT_TRACK)]))};</script></html>`],
  ] },
  'src/services/youtube.ts#fetchCaptions': { call: (b) => viaYoutube({ player: ytPlayer([YT_TRACK]), captions: b }), unrecognised: transcriptUnreadable, shells: [
    ['event はあるが欄の名前が全部変わった字幕（json3）', { events: YT_JSON3.events.map(renamed) }],
  ] },
  // 埋め込みのデータの無いページは undefined（scrape はふつうのページとして読む）。字幕の取得の失敗（captionFailed）も「読めない」とみなす
  'src/services/tiktok.ts#readItem': { call: async (b) => {
    const page = await getTiktokPage(b, TT_URL);
    return page?.captionFailed ? undefined : page;
  }, shells: [
    ['字幕の一覧はあるが字幕の欄の名前が全部変わった動画のページ', tiktokPage({ claInfo: { captionInfos: [renamed({ url: 'https://v16-webapp.tiktok.com/a.vtt', languageCode: 'ja', isAutoGen: true, isOriginalCaption: true })] } })],
    ['字幕の一覧（subtitleInfos）はあるが欄の名前が全部変わった動画のページ', tiktokPage({ subtitleInfos: [renamed({ Url: 'https://v16-webapp.tiktok.com/a.vtt', LanguageCodeName: 'jpn-JP', Format: 'webvtt', Source: 'ASR' })] })],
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
  'src/services/country_intel/providers/eonet.ts#parseEonetResponse': '呼ぶ側（run。CHECKED）が、JSON・events の配列と、id と URL を読める出来事が 1 つはあることを確かめてから渡す（違えば 502）',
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
  // 型が Response の値の .json() を呼ぶもの
  'src/services/country_intel/providers/fediverse.ts#run': 'Mastodon の投稿の一覧を parseMastodonStatuses（CHECKED。一覧はあるが投稿の欄の名前が変わった殻）で読む。読めないインスタンスは gaps（partial）',
  'src/services/country_intel/providers/wiki_current.ts#run': '1 つの値（頁の wikitext の文字列）を読む（項目の一覧ではない）。文字列の無い答えは 502',
  'src/mcp.ts#sanitizeMcpResponse': 'Sora の MCP の答え（Sora が作った JSON-RPC）を整形する（上流の応答ではない）',
  // JSON.parse を呼ぶ関数（9 回目の再監査で数えるようにしたもの）のうち、上流の項目の一覧を読まないもの
  'src/services/social/transport.ts#getJson@readJsonWithLimit': 'Meta の oEmbed の JSON（1 つの投稿の文。一覧ではない）。文が無ければ呼ぶ側が警告を付け、ページにも本文が無ければ "no readable body" の失敗にする',
  'src/browser_stealth.ts#renderWithStealthBrowser': 'TimeTree の予定の JSON（Puppeteer の HTTPResponse.json()）は、描いたページに足すだけ。読めない・予定を読めない答えは足さず、描いたページをそのまま読む（enrichTimeTreeHtml。0 件の答えを作らない）',
  'src/html_parser.ts#convertHtmlToMarkdown': 'ページの JSON-LD（題名・日付などの付け足しの情報）。読めない JSON-LD は省くだけで、本文は HTML から読む',
  'src/services/hts_archive.ts#runCheck': 'USITC の全件は行を読まず、受けたバイト列のまま保存する（配列で 100 行以上かだけを確かめる）。版の一覧は現行版（status: current）の名前を読めなければ失敗（lastError）にする',
  'src/services/hts_archive.ts#readArchiveIndex': 'Sora が書いた版の一覧のファイル（index.json）を読む（上流の応答ではない）',
  'src/services/cross_index.ts#download': '取得した索引の SHA-256 を、Sora に書き込んだ値と照らしてから読む（中身が変われば失敗。上流の形は変わりえない）',
  'src/services/country_intel/providers/baidu_hot.ts#jsonHotEntries': '呼ぶ側は空なら次の段（HTML・TopHub）へ進み、全部の段が空なら 502（envelope unexpected）にする',
  'src/services/yahoo.ts#yahooResultHasData': '同梱の検索バイナリの答えに項目があるかを、混雑の判定のためだけに見る（答えには使わない）',
  'src/services/yahoo.ts#callYahooMcp': '同梱の検索バイナリ（Sora と一緒に配る子のプロセス）の JSON-RPC の行を読む。一覧の中身は呼ぶ側（binaryListJson など）が読む',
  'src/services/yahoo.ts#binaryListJson': '同梱の検索バイナリの答え。一覧の欄の無い答えは投げる（呼ぶ側は raw・失敗）。項目の形はバイナリが作る（Yahoo のページを読むのはバイナリ）',
  'src/services/yahoo.ts#readRealtimeProviderList': '既定の取得（callYahooRealtimeJson）が Sora の側で JSON にした投稿の一覧を読み戻す。投稿の一覧は parseYahooRealtimePayload（CHECKED。投稿の欄の名前が変わった殻）が読む',
  'src/services/hts_model.ts#instantiateHtsModel': '同梱の関税分類モデル（WebAssembly）の出力を読む（上流の応答ではない）',
  'src/services/hts_model.ts#readNativeLine': '関税分類モデルの実行ファイル（zeiban の子のプロセス）の行を読む（上流の応答ではない。形の合わない行は約束違反として捨てる）',
  'src/extractor/rs_trafilatura.ts#runRs': '同梱の本文の抜き出し（rs-trafilatura の子のプロセス）の出力を読む。本文の欄が無ければ undefined で、ほかの抜き出しを使う',
  'src/html_convert.ts#readChildLine': 'HTML の変換の子のプロセスの行を読む（上流の応答ではない。形の合わない行は約束違反として捨てる）',
  'src/html_convert_protocol.ts#decodeConvertRequest': 'HTML の変換の子が、親（Sora）からの頼み方の行を読む（上流の応答ではない）',
  'src/pdf_child.ts#handleLine': 'PDF の解析の子のプロセスの行を読む（上流の応答ではない）',
  'src/browser_cdp_transport.ts##failedPaused': '手元の Chromium の CDP の通知を読む（上流の応答ではない）',
  'src/browser_session.ts#evaluateResult': 'Sora が JSON.stringify した値を、長さを確かめて戻す（上流の応答ではない）',
  'src/mcp.ts#transform': 'Sora の MCP の答え（Sora が作った SSE の data の行）を整形する（上流の応答ではない）',
  'src/db.ts#dbGetCache': 'Sora が書いたキャッシュの行を読む（上流の応答ではない）',
  'src/db.ts#dbGetTenantCookies': 'Sora が保存した Cookie の行を読む（上流の応答ではない）',
  'src/db.ts#dbGetTenantStorage': 'Sora が保存した localStorage の行を読む（上流の応答ではない）',
  'src/services/country_intel/db.ts#getCountryContext': 'Sora が保存した国の情報の報告を読む（上流の応答ではない）',
  'src/services/country_intel/db.ts#toEvidenceDetail': 'Sora が保存した根拠の詳細を読む（上流の応答ではない）',
  'src/services/country_intel/db.ts#decodePageCursor': 'Sora が出した続きの印（カーソル）を読む。読めなければ RangeError（上流の応答ではない）',
  'src/services/address_data.ts#master': 'Sora が作って保存した住所のデータ（ja.json）を読む（上流の応答ではない。上流の CSV は作るときに読む）',
  'src/services/address_data.ts#towns': '同上（town.json）',
  'src/services/address_data.ts#numbers': '同上（ranges.json）',
  'src/services/address_data.ts#mlit': '同上（index.json）',
  'src/services/address_jobs.ts#buildIndex': '同上（Sora が作った全国マスターの ja.json）',
  'src/services/address_jobs.ts#buildNum': '同上（Sora が作った町字の town.json）',
  'src/services/address_normalize.ts#json': '同上（住所の正規化の部品に渡す、Sora が作ったデータのファイル）',
  'src/services/address_normalize.ts#withJapaneseTown': '同上（town.json）',
  'src/services/address_normalize.ts#serveCity': '同上（town.json）',
  'src/services/address_store.ts#read': 'Sora が書いた住所のデータの状態のファイルを読む（上流の応答ではない）',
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
 * 上流の応答を JSON として読む場所を囲む関数（「ファイル#囲む関数」。8 回目の再監査 C F3、9 回目の再監査 C M3・D F2 で広げた）。型検査器で数える場所は、
 * ① src の read(Json|Text)* のうち最初の引数が Response のもの（読み口）の、readJson* の呼び出し、
 * ② JSON.parse の呼び出しの全部（readBodyWithLimit・res.text()・readText* のあと、HTML に埋め込んだ JSON、読む関数と分けた関数、名前を問わない）、
 * ③ 型の名前が Response で終わる値（fetch の Response・Puppeteer の HTTPResponse。null・undefined を除いて）の .json()。読み口の中の場所は除く。
 * 鍵は囲む関数の宣言ごと。同じ「ファイル#囲む関数」の宣言が 2 つ以上あるとき（2 つのオブジェクトの欄の getJson など）は、表の鍵に「@目印」を付けて分ける。
 * 目印は、その宣言の字にだけある字（どれにも合わない・2 つ以上に合う目印の鍵は、見つからない鍵として落ちる）。
 */
function jsonReaders(): string[] {
  const p = project();
  const readers = p.exportedFunctions(/^read(Json|Text)[A-Z]/, { local: true }).filter((f) => {
    const first = p.checker.getTypeAtLocation(f.node).getCallSignatures()[0]?.parameters[0];
    return first !== undefined && p.checker.typeToString(p.checker.getTypeOfSymbolAtLocation(first, f.node)) === 'Response';
  });
  const readerKeys = new Set(readers.map((f) => `${f.file}#${f.name}`));
  /** 「ファイル#囲む関数」→ 囲む関数の宣言（最上位なら、そのファイル） */
  const decls = new Map<string, Set<ts.Node>>();
  const add = (site: { file: string; owner: string; node: ts.Node }) => {
    const key = `${site.file}#${site.owner}`;
    if (readerKeys.has(key)) return;
    decls.set(key, (decls.get(key) ?? new Set()).add(ownerNode(site.node) ?? site.node.getSourceFile()));
  };
  for (const reader of readers.filter((f) => /^readJson/.test(f.name))) {
    for (const site of p.references({ file: reader.file, name: reader.name })) if (site.kind === 'call' || site.kind === 'alias-call') add(site);
  }
  for (const site of p.methodCalls(['parse'])) if (site.receiverType === 'JSON') add(site);
  for (const site of p.methodCalls(['json'])) {
    if (/Response$/.test(p.checker.typeToString(p.checker.getNonNullableType(p.checker.getTypeAtLocation(site.receiver))))) add(site);
  }
  const listed = [...Object.keys(CHECKED), ...Object.keys(ALLOWED), ...Object.keys(GAPS)];
  const found: string[] = [];
  for (const [key, nodes] of decls) {
    if (nodes.size === 1) {
      found.push(key);
      continue;
    }
    const only = (anchor: string) => [...nodes].filter((n) => n.getText().includes(anchor)).length === 1;
    for (const node of nodes) {
      const hits = listed.filter((k) => k.startsWith(`${key}@`) && node.getText().includes(k.slice(key.length + 1)) && only(k.slice(key.length + 1)));
      const line = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
      found.push(hits.length === 1 ? hits[0] : `${key}@（${line} 行目の宣言。同じ名前の関数がほかにもあるので、表の鍵に @目印 を付ける）`);
    }
  }
  return found.sort();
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
  test('parse*（export していないものも）と上流の JSON を読む関数は全部、CHECKED・ALLOWED・GAPS のどれか 1 つにある（足りない・余計な・重なった項目が無い）', () => {
    const found = [...new Set([...parsers(), ...jsonReaders()])];
    const listed = [...Object.keys(CHECKED), ...Object.keys(ALLOWED), ...Object.keys(GAPS)];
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
