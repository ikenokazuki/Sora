import { describe, expect, test } from 'bun:test';
import { project } from './test_fixtures/ast_calls.js';
import { parsePdfToMarkdown } from './pdf.js';
import { parseFedexTrackPage } from './services/tracking/carriers/fedex.js';
import { parseUpsTrackPage } from './services/tracking/carriers/ups.js';
import { parseDhlTrackPage } from './services/tracking/carriers/dhl.js';
import { parseS10TrackingNumber } from './services/tracking/postal.js';
import { parseYahooVideoHtml, parseYahooWebHtml } from './services/yahoo.js';
import { parseRetryAfterMs, parseYahooRealtimePayload } from './services/yahoo_realtime_api.js';
import { parseLyricsPage, parseReleasePage } from './services/lyrics_linkcore.js';
import { parseAwaTrackPage } from './services/lyrics_awa.js';
import { parseTikTokVideoUrl, parseWebVtt } from './services/tiktok.js';
import { parseShazamResponse } from './services/song_recognition.js';
import { parseYouTubeChannelRef, parseYouTubeUrl } from './html_parser.js';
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
};

/**
 * 約束を守らず、呼ぶ側も確かめていない（担当の外。5 回目の再監査の報告で、取りまとめに渡した）。
 * 直したら、ここから CHECKED へ移す（直ったのにここに残すと、試験が落ちる）
 */
const GAPS: Record<string, Check & { reason: string }> = {};

/**
 * src の中の export した parse* の関数（「ファイル#名前」）。型検査器で数える: export { … } で出し直したもの（元の関数として）・
 * どんな式で作った export const（呼べる型なら）・export したクラスの static メソッド（名前は「クラス.メソッド」）
 */
function exportedParsers(): string[] {
  return project().exportedFunctions(/^parse[A-Z]/).map((f) => `${f.file}#${f.name}`).sort();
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
  test('export した parse* は全部、CHECKED・ALLOWED・GAPS のどれか 1 つにある（足りない・余計な・重なった項目が無い）', () => {
    const found = exportedParsers();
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

  test('GAPS は今も約束を守っていない（直したら CHECKED へ移す）', async () => {
    const fixed: string[] = [];
    for (const [key, check] of Object.entries(GAPS)) if ((await violations(check, [...INPUTS, ...(check.shells ?? [])])).length === 0) fixed.push(key);
    expect(fixed).toEqual([]);
  });
});
