import { describe, expect, test } from 'bun:test';
import ts from 'typescript';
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
import { parseFeed } from './services/country_intel/providers/feeds.js';
import { parseMastodonStatuses, parseMisskeyNotes } from './services/country_intel/providers/fediverse.js';
import type { ProviderInput } from './services/country_intel/provider_registry.js';

/**
 * 上流のページ・応答を読む関数（export した parse で始まる名前）の約束（v5 の前の 5 回目の再監査。C F3〜F5 の型）。
 * 関係のない HTML のページ（保守・混雑の知らせ・確認の画面）と空の本文を渡したら、投げるか、「読めない」をはっきり返す（null・undefined、または下の unrecognised で決めた値）。
 * 空の配列・空の文字列のような「正しい空の答え」を返すと、呼ぶ側は本当の 0 件・歌詞なし・字幕なしと取り違え、共有のキャッシュに入れてしまう。
 * src の中の export した parse* は、AST で全部を数える。新しく足したら、下の CHECKED（実際に呼んで確かめる）か ALLOWED（理由つき）か GAPS に入れる。
 */

const UNRELATED_PAGE = '<!doctype html><html lang="ja"><head><title>Service Unavailable</title></head><body><h1>ただいまメンテナンス中です</h1><p>しばらくしてから、もう一度お試しください。</p><a href="https://example.org/">トップへ</a></body></html>';
const INPUTS: ReadonlyArray<readonly [string, string]> = [['関係のない HTML', UNRELATED_PAGE], ['空の本文', '']];

const INPUT = { request: { region: 'Japan' }, region: { id: 'country:JP', name: 'Japan', countryCode: 'JP', languages: ['ja'], aliases: [] }, queries: [] } as unknown as ProviderInput;
const NOW = new Date('2026-12-06T00:00:00Z');
/** 型の合わない値（文字列）を、JSON の値として渡す（JSON の本文が文字列でも、res.json() はそのまま返す） */
const any = (body: string) => body as never;

type Check = { call: (body: string) => unknown; unrecognised?: (result: unknown) => boolean };

/** 実際に呼んで確かめる（キーは「ファイル#関数名」）。unrecognised を省くと、null・undefined だけを「読めない」とみなす */
const CHECKED: Record<string, Check> = {
  'src/pdf.ts#parsePdfToMarkdown': { call: (b) => parsePdfToMarkdown(new TextEncoder().encode(b), 'https://example.org/a.pdf', 1000, { inline: true, tenantId: 'legacy' }) },
  'src/services/yahoo.ts#parseYahooWebHtml': { call: (b) => parseYahooWebHtml(b) },
  'src/services/yahoo.ts#parseYahooVideoHtml': { call: (b) => parseYahooVideoHtml(b) },
  'src/services/yahoo_realtime_api.ts#parseYahooRealtimePayload': { call: (b) => parseYahooRealtimePayload(b) },
  'src/services/yahoo_realtime_api.ts#parseRetryAfterMs': { call: (b) => parseRetryAfterMs(b) },
  'src/services/lyrics_linkcore.ts#parseReleasePage': { call: (b) => parseReleasePage(b, 'AbCd1234') },
  'src/services/lyrics_linkcore.ts#parseLyricsPage': { call: (b) => parseLyricsPage(b) },
  'src/services/lyrics_awa.ts#parseAwaTrackPage': { call: (b) => parseAwaTrackPage(b) },
  'src/services/tiktok.ts#parseWebVtt': { call: (b) => parseWebVtt(b) },
  'src/services/tiktok.ts#parseTikTokVideoUrl': { call: (b) => parseTikTokVideoUrl(b) },
  // null は「当たらなかった」（本当の答え）なので、読めない応答は投げる
  'src/services/song_recognition.ts#parseShazamResponse': { call: (b) => parseShazamResponse(any(b)), unrecognised: () => false },
  'src/services/tracking/carriers/fedex.ts#parseFedexTrackPage': { call: (b) => parseFedexTrackPage(b, 'https://www.fedex.com/fedextrack/', 'x') },
  'src/services/tracking/carriers/ups.ts#parseUpsTrackPage': { call: (b) => parseUpsTrackPage(b, 'x') },
  'src/services/tracking/carriers/dhl.ts#parseDhlTrackPage': { call: (b) => parseDhlTrackPage(b, 'x') },
  'src/services/tracking/postal.ts#parseS10TrackingNumber': { call: (b) => parseS10TrackingNumber(b), unrecognised: (r) => (r as { valid: boolean }).valid === false },
  'src/html_parser.ts#parseYouTubeUrl': { call: (b) => parseYouTubeUrl(b) },
  'src/html_parser.ts#parseYouTubeChannelRef': { call: (b) => parseYouTubeChannelRef(b) },
  'src/x_source_isolation.ts#parseXDiscoverySeed': { call: (b) => parseXDiscoverySeed(b) },
  'src/net/ip_policy.ts#parseIpv4ToUint32': { call: (b) => parseIpv4ToUint32(b) },
  'src/net/egress_gateway.ts#parseUpstreamProxyUrl': { call: (b) => parseUpstreamProxyUrl(b) },
  'src/events.ts#parseEventTime': { call: (b) => parseEventTime(b, 'start') },
  'src/security/api_keys.ts#parseApiKeyFile': { call: (b) => parseApiKeyFile(b), unrecognised: (r) => (r as { errors: string[] }).errors.length > 0 },
  'src/services/postal_code.ts#parseChomeRange': { call: (b) => parseChomeRange(b) },
  'src/services/social/weibo.ts#parseWeiboTime': { call: (b) => parseWeiboTime(b) },
  'src/services/country_intel/providers/wallstreet_live.ts#parseWallstreetLiveJson': { call: (b) => parseWallstreetLiveJson(b) },
  'src/services/country_intel/providers/weibo_hot.ts#parseWeiboHotJson': { call: (b) => parseWeiboHotJson(b) },
  'src/services/country_intel/providers/weibo_hot.ts#parseNewsnowWeiboMirror': { call: (b) => parseNewsnowWeiboMirror(b) },
  'src/services/country_intel/providers/zhihu_hot.ts#parseZhihuHotJson': { call: (b) => parseZhihuHotJson(b) },
  'src/services/country_intel/providers/toutiao_hot.ts#parseToutiaoHotJson': { call: (b) => parseToutiaoHotJson(b) },
  'src/services/country_intel/providers/thepaper_hot.ts#parseThepaperHotJson': { call: (b) => parseThepaperHotJson(b) },
  'src/services/country_intel/providers/cctv_news.ts#parseCctvNewsJsonp': { call: (b) => parseCctvNewsJsonp(b, 'world') },
  'src/services/country_intel/providers/nager.ts#parseNagerDetails': { call: (b) => parseNagerDetails(any(b), INPUT, NOW) },
  'src/services/country_intel/providers/nager.ts#parseNagerResponse': { call: (b) => parseNagerResponse(any(b), INPUT) },
  'src/services/country_intel/providers/worldbank.ts#parseWorldBankIndicator': { call: (b) => parseWorldBankIndicator(any(b), WORLD_BANK_INDICATORS[0], 'https://api.worldbank.org/x', INPUT, NOW) },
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
};

/**
 * 約束を守らず、呼ぶ側も確かめていない（担当の外。5 回目の再監査の報告で、取りまとめに渡した）。
 * 直したら、ここから CHECKED へ移す（直ったのにここに残すと、試験が落ちる）
 */
const GAPS: Record<string, Check & { reason: string }> = {
  'src/services/country_intel/providers/gdacs.ts#parseGdacsFeed': {
    call: (b) => parseGdacsFeed(b, INPUT, NOW),
    reason: 'GDACS の RSS（API の代わり）。呼ぶ側は本文が RSS かを確かめず、HTML の画面も 0 件の成功になる',
  },
  'src/services/country_intel/providers/feeds.ts#parseFeed': {
    call: (b) => parseFeed(b, 'test'),
    reason: 'bing_news は <rss|feed を確かめるが、feeds（配信の一覧）と google_news は確かめず、HTML の画面も 0 件になる',
  },
  'src/services/country_intel/providers/fediverse.ts#parseMisskeyNotes': {
    call: (b) => parseMisskeyNotes(any(b), 'https://misskey.example'),
    reason: '配列でない JSON（保守・エラーの知らせ）を 0 件の投稿にする',
  },
  'src/services/country_intel/providers/fediverse.ts#parseMastodonStatuses': {
    call: (b) => parseMastodonStatuses(any(b)),
    reason: '同上（Mastodon のタグの時系列）',
  },
};

/** src の中の export した parse* の関数（「ファイル#名前」）。export { … } で出し直したものは、元の関数として数える */
async function exportedParsers(): Promise<string[]> {
  const found: string[] = [];
  for await (const file of new Bun.Glob('src/**/*.ts').scan({ cwd: `${import.meta.dir}/..` })) {
    if (/\.test\.ts$|^src\/test_fixtures\/|^src\/test_preload\.ts$/.test(file)) continue;
    const source = ts.createSourceFile(file, await Bun.file(`${import.meta.dir}/../${file}`).text(), ts.ScriptTarget.Latest, true);
    const exported = (n: ts.Node) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    for (const stmt of source.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && /^parse[A-Z]/.test(stmt.name.text) && exported(stmt)) found.push(`${file}#${stmt.name.text}`);
      if (ts.isVariableStatement(stmt) && exported(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && /^parse[A-Z]/.test(d.name.text) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) found.push(`${file}#${d.name.text}`);
        }
      }
    }
  }
  return found.sort();
}

/** 約束を守らなかった入力の一覧（空なら守った） */
async function violations(check: Check): Promise<string[]> {
  const bad: string[] = [];
  for (const [label, body] of INPUTS) {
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
  test('export した parse* は全部、CHECKED・ALLOWED・GAPS のどれか 1 つにある（足りない・余計な・重なった項目が無い）', async () => {
    const found = await exportedParsers();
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

  test('GAPS は今も約束を守っていない（直したら CHECKED へ移す）', async () => {
    const fixed: string[] = [];
    for (const [key, check] of Object.entries(GAPS)) if ((await violations(check)).length === 0) fixed.push(key);
    expect(fixed).toEqual([]);
  });
});
