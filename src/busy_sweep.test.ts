import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { BrowserHandle, BrowserPool } from './browser_pool.js';
import { startupProbePdf } from './pdf_probe.js';
import { SessionRegistry } from './browser_session_registry.js';
import { STANDARD_CHILD_MIN_TAGS } from './html_convert.js';
import * as cache from './cache.js';
import * as db from './db.js';
import { type BusyReason, type BusyResource, ResourceBusyError } from './errors.js';
import * as httpFetcher from './http_fetcher.js';
import { app } from './index.js';
import { createMcpServer, toolCatalogOf } from './mcp.js';
import { EXPLICIT_ONLY_MODULES } from './mcp/registry.js';
import { BodyBudget } from './net/body_budget.js';
import * as yahooCache from './retrieval/yahoo_cache.js';
import { SimpleSemaphore } from './security/fair_queue.js';
import { TenantBudget } from './security/tenant_budget.js';
import { setCrossSearchForTest } from './services/cbp_cross.js';
import { resetHtsDataForTest } from './services/hts_data.js';
import { setHtsModelForTest } from './services/hts_model.js';
import { resetProviderHttpState } from './services/country_intel/provider_http.js';
import * as yahoo from './services/yahoo.js';
import * as geocoding from './services/geocoding.js';
import { trackingPageUrl } from './services/tracking/page.js';
import { DATA_URI_PREFIX, signatureUri } from './services/shazam_signature.js';
import { toneBursts } from './test_fixtures/audio.js';
import { within } from './test_fixtures/browser_slots.js';
import { externalApiFixtureResponse } from './test_fixtures/external_apis.js';
import lawDataFixture from './test_fixtures/egov_law_data_synthetic.json';
import { fakeHtsModel, modelAnswer } from './test_fixtures/hts_model.js';
import { openMcpSession } from './test_fixtures/mcp_http.js';
import { project, REPO_ROOT } from './test_fixtures/ast_calls.js';
import { createTestAddressData, settleAddressData } from './test_fixtures/address/builders.js';
import { createAddressContext, setAddressContextForTest } from './services/address_context.js';

/**
 * 混み合いの注入の総当たり（v5 の前の 5 回目の再監査。型「Sora の側の混み合いを握りつぶす・欠けた結果にする」を閉じる）。
 * REST の全経路（app.routes）と MCP の全ツール（ツールの登録）を、下の表の入力で、作り物の上流に対して 1 回流し、上流の呼び出し
 * （静的な取得 fetchWithSafeRedirects・Bun の fetch・Yahoo のバイナリ・本文の予算・順番の枠（ブラウザ・PDF・変換・Yahoo ほか）・
 * 利用者ごとの予算）の列を記録する。次に、k 番目の呼び出しだけを Sora の側の混み合い（ResourceBusyError）にして流し直し（k は全部）、
 * 429 と Retry-After（MCP は isError、SSE は error の事象の RESOURCE_BUSY）になるか、RELEASE_NOTES の例外の一覧の経路なら
 * 結果の中の印があるかを確かめる。混み合いの回に、混み合いの無い回と違う中身をキャッシュ・DB へ書いたら落とす。
 * 経路・ツールを足したら、表にも足す（表に無いと落ちる）。混み合いの無い回は、どの行も 2xx（MCP は isError でない）か、free に書いた結果であること。
 * 6 回目の再監査で足したもの: 混み合いの源（上の呼び出しと、待てる数の確かめ assertCanWait・ブラウザのプロセス BrowserHandle/BrowserPool.get・
 * ブラウザのセッションの予約 SessionRegistry.reserve）の呼び出しを、ast_calls でコードから数え、どの行も通らない源があれば落とす
 * （通らない理由のあるものは UNREACHED に、場所ごとに理由を書く）。通ったかは、注入の部品で取ったスタックの行で見る。
 * 見ないもの: ブラウザを起動したあとの経路（BrowserHandle.get で止める。そのあとの catch の形は busy_catch_guard.test.ts）、
 * 関税分類モデルの取得（作り物のモデルを使う。busy_reaudit5.test.ts）、子プロセスの中の取得、静的な取得の中身（fetchWithSafeRedirects を作り物にする）。
 */

const MARK = '[busy-sweep]';

// ---- 上流の作り物 ----
const html = (body: string) => new Response(`<html><head><title>t</title></head><body>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
/** 行ごとの上流の作り物（共通の作り物より先に見る） */
let rowUpstream: ((url: URL) => Response | undefined) | undefined;
function upstream(href: string): Response {
  const url = new URL(href);
  const own = rowUpstream?.(url);
  if (own) return own;
  const fixture = externalApiFixtureResponse(url);
  if (fixture) return fixture;
  const page = PAGES.find((x) => x.match(url));
  if (page) return page.ok(url);
  // Yahoo の Web 検索: 結果のページ（example.com）と、SNS の候補（Threads の投稿）を返す
  if (url.hostname === 'search.yahoo.co.jp' && url.pathname === '/search') {
    const card = (href: string, title: string) => `<a href="${href}" class="sw-Card__titleInner"><h3><span>${title}</span></h3></a><p class="sw-Card__summary">${title} の概要</p>`;
    return html(card('https://example.com/r1', '結果一') + card('https://www.threads.com/@sweep/post/ABC', '投稿'));
  }
  // Yahoo のリアルタイム検索（X）: 0 件の正しい形
  if (url.hostname === 'search.yahoo.co.jp' && url.pathname.startsWith('/realtime/api/')) return Response.json({ timeline: { head: { totalResultsAvailable: 0 }, entry: [] } });
  if (/\.(png|jpe?g|gif|webp)$/.test(url.pathname)) return new Response(new Uint8Array(64), { headers: { 'content-type': 'image/png' } });
  if (/\.(mp3|m4a)$/.test(url.pathname)) return new Response(new Uint8Array(64), { headers: { 'content-type': 'audio/mpeg' } });
  if (url.pathname.endsWith('.json') || /api|json/.test(url.hostname + url.pathname)) return Response.json({});
  return html(`<a href="/next">next</a><p>${'sweep '.repeat(40)}</p>`);
}

// 経路ごとの上流（混み合いの無い回が 2xx になり、源を最後まで通るように。cache_failure_sweep・data_cache_failure_sweep の作り物と同じ形）
const VID_PLAYER = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'sweepBusy01', title: 'テストの動画', lengthSeconds: '60', author: 'テストの局', shortDescription: '説明' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=sweepBusy01&lang=ja', languageCode: 'ja' }] } } };
const CHANNEL_ID = `UC${'d'.repeat(22)}`;
const FEED = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"><title>テストの局</title>`
  + '<entry><yt:videoId>sweepBusy01</yt:videoId><title>テストの動画</title><published>2026-01-01T00:00:00+00:00</published><media:group><media:description>説明</media:description></media:group></entry></feed>';
const SHAZAM_HIT = { matches: [{ id: '900001', offset: 61.25, timeskew: 0.0001, frequencyskew: 0 }], track: { key: '900001', title: 'テスト曲', subtitle: 'テスト歌手', trackadamid: '1700000001', sections: [] } };
const ITUNES_TRACK = { wrapperType: 'track', kind: 'song', trackId: 1700000001, trackName: 'テスト曲', artistName: 'テスト歌手', trackViewUrl: 'https://music.apple.com/jp/album/x/1?i=1700000001' };
const SAGAWA_FLIGHT = `0:{"a":"$@1","q":"","i":false,"b":"build"}\n1:${JSON.stringify({ ok: true, results: [{ trackingNumber: '123456789012', status: '輸送中', messageLines: [], dateLines: [], history: [{ status: '↓集荷', date: '12/01 16:37', office: '渋谷営業所' }] }] })}\n`;
const PAGES: Array<{ match: (u: URL) => boolean; ok: (u: URL) => Response }> = [
  // 404 で終わる番号は、無い投稿（FxTwitter が 404 のときだけ、X の公式の埋め込みにも尋ねる）
  { match: (u) => u.hostname === 'publish.x.com' || (u.hostname === 'api.fxtwitter.com' && u.pathname.endsWith('404')), ok: () => new Response('{"status":null}', { status: 404 }) },
  { match: (u) => u.hostname === 'api.fxtwitter.com', ok: (u) => Response.json({ tweet: { id: u.pathname.split('/').at(-1), text: '作り物の投稿', author: { name: 'Someone', screen_name: 'someone' } } }) },
  { match: (u) => u.hostname === 'search.yahoo.co.jp' && u.pathname === '/realtime', ok: () => html('<div id="atkey"><a href="/realtime/search?p=x"><span>1</span><h1>作り物のトレンド</h1></a></div>') },
  { match: (u) => u.hostname === 'laws.e-gov.go.jp' && u.pathname.startsWith('/api/2/law_data/'), ok: () => Response.json(lawDataFixture) },
  // 法令の検索（キーワード・法令名）と国会会議録は、本物の形の一覧を返す（一覧の欄の無い 200 の JSON は、上流の失敗として 500 になる）
  { match: (u) => u.hostname === 'laws.e-gov.go.jp' && (u.pathname === '/api/2/keyword' || u.pathname === '/api/2/laws'), ok: () => Response.json({ items: [{ law_info: { law_id: '140AC0000000045', law_type: 'Act', law_num: '明治四十年法律第四十五号' }, revision_info: { law_title: '刑法', law_revision_id: '140AC0000000045_20250601_000000000000000' } }] }) },
  { match: (u) => u.hostname === 'kokkai.ndl.go.jp' && u.pathname === '/api/speech', ok: () => Response.json({ numberOfRecords: 1, numberOfReturn: 1, startRecord: 1, speechRecord: [{ speechID: '100000000X00120260101_001', issueID: '100000000X00120260101', session: 220, nameOfHouse: '衆議院', nameOfMeeting: '外務委員会', issue: '第1号', date: '2026-01-01', speaker: '作り物の議員', speech: '作り物の発言です。外交について。', speechURL: 'https://kokkai.ndl.go.jp/txt/100000000X00120260101/1' }] }) },
  { match: (u) => u.hostname === 'cyberjapandata2.gsi.go.jp', ok: () => Response.json({ elevation: 12.3, hsrc: '5m（レーザ）' }) },
  { match: (u) => u.hostname === 'msearch.gsi.go.jp', ok: () => Response.json([{ geometry: { coordinates: [139.745, 35.676] }, properties: { title: '東京都千代田区永田町一丁目' } }]) },
  { match: (u) => u.hostname === 'nominatim.openstreetmap.org', ok: () => Response.json([{ display_name: '原宿, 渋谷区, 東京都', lat: '35.670', lon: '139.702', address: { 'ISO3166-2-lvl4': 'JP-13' } }]) },
  { match: (u) => u.hostname === 'api.openpoiapi.com', ok: () => Response.json({ count: 0, results: [] }) },
  { match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/youtubei/v1/player', ok: () => Response.json(VID_PLAYER) },
  { match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/watch', ok: () => html(`<script>var ytInitialPlayerResponse = ${JSON.stringify({ ...VID_PLAYER, microformat: { playerMicroformatRenderer: { publishDate: '2026-01-01' } } })};</script>`) },
  { match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/api/timedtext', ok: () => Response.json({ events: [{ tStartMs: 0, segs: [{ utf8: '字幕の文です' }] }] }) },
  { match: (u) => u.hostname === 'www.youtube.com' && u.pathname.startsWith('/@'), ok: () => html(`<link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL_ID}">`) },
  { match: (u) => u.hostname === 'www.youtube.com' && u.pathname === '/feeds/videos.xml', ok: () => new Response(FEED, { headers: { 'content-type': 'application/atom+xml' } }) },
  { match: (u) => u.hostname === 'amp.shazam.com', ok: () => Response.json(SHAZAM_HIT) },
  { match: (u) => u.hostname === 'itunes.apple.com' && u.pathname === '/lookup', ok: () => Response.json({ resultCount: 1, results: [ITUNES_TRACK] }) },
  { match: (u) => u.hostname === 'lrclib.net', ok: () => Response.json([]) },
  { match: (u) => u.hostname === 'e-customer.sagawa-exp.co.jp', ok: () => new Response(SAGAWA_FLIGHT, { headers: { 'content-type': 'text/x-component' } }) },
  { match: (u) => u.hostname === 'trackings.post.japanpost.jp', ok: () => html('<table summary="照会結果"><tr><td>x</td></tr></table><table summary="履歴情報"><tr><th>状態発生日</th><th>配送履歴</th></tr><tr><td>2026/12/01 10:00</td><td>引受</td><td></td><td>東京中央郵便局</td><td>東京都</td></tr></table>') },
  { match: (u) => u.hostname === 'track.seino.co.jp' || u.hostname === 'corp.fukutsu.co.jp', ok: () => html('<table><tr><td>2026/12/01</td><td>発送</td><td>東京支店</td></tr></table>') },
  { match: (u) => u.hostname === 'api-eu.dhl.com', ok: () => Response.json({ shipments: [{ id: '1234567890', status: { statusCode: 'transit', description: 'In transit' }, events: [{ timestamp: '2026-12-01T10:00:00', description: 'Processed', location: { address: { addressLocality: 'Leipzig' } } }] }] }) },
  { match: (u) => u.hostname === 'apis.fedex.com', ok: (u) => (u.pathname === '/oauth/token' ? Response.json({ access_token: 'sweep-token', expires_in: 0 })
    : Response.json({ output: { completeTrackResults: [{ trackResults: [{ latestStatusDetail: { description: 'In transit' }, scanEvents: [] }] }] } })) },
  { match: (u) => u.hostname === 'onlinetools.ups.com', ok: (u) => (u.pathname.startsWith('/security/') ? Response.json({ access_token: 'sweep-token', expires_in: '0' })
    : Response.json({ trackResponse: { shipment: [{ package: [{ currentStatus: { description: 'In Transit' }, activity: [{ date: '20261201', time: '100000', status: { description: 'Departed' }, location: { address: { city: 'Louisville' } } }] }] }] } })) },
];

// ---- 呼び出しの記録と注入 ----
let events: string[] = [];
let injectAt = 0;
let firedAt = 0;
/** この回にキャッシュへ書いた値（キー → 時刻などを除いた JSON） */
let writes = new Map<string, string>();
let recording = false;
/** いまの回（once の 1 回）の番号。数えるのは、その回の要求から出た呼び出しだけ（同じプロセスの前のファイル・前の回の残りの処理は数えない） */
const roundScope = new AsyncLocalStorage<number>();
let round = 0;
/** 時刻・ID など、回ごとに変わる値を除く（同じ中身なら同じ文字列） */
const stable = (value: unknown) => JSON.stringify(value)
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?/g, 'T')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'U')
  .replace(/"(\w*(?:At|Ms|At_ms|Seconds))":\d+(?:\.\d+)?/g, '"$1":0')
  .replace(/\b1\d{12}\b/g, 'N')
  .replace(/\bwt_[0-9a-f]{12}\b/g, 'W')
  // 時刻の欄は、値の有無も比べない（断られた確認が last_checked_at を書かないのは、正しい）
  .replace(/"(\w+_at)":(?:null|N|\d+)/g, '"$1":0');

function busy(reason: BusyReason, resource: BusyResource, what: string): ResourceBusyError {
  return new ResourceBusyError(`${MARK} ${what}`, reason, 5, resource);
}
/** 通った混み合いの源: 種類（fetch・static・yahoo・queue・wait・budget・body・process・session）→ スタックの「ファイル:行」 */
const reachedFrames = new Map<string, Set<string>>();
/** 混み合いを実際に注入した源（同じ形）。通ったのに注入しなかった源は、NOT_INJECTED に理由が要る（7 回目の再監査 E 2） */
const injectedFrames = new Map<string, Set<string>>();
/** いま数えた呼び出しの、スタックの「ファイル:行」 */
let lastFrames: string[] = [];
const FRAME = /\(?(\/[^()]+?\.ts):(\d+):\d+\)?$/;
/** この回の呼び出しごとの、呼ばれ方（いちばん内側の src の関数の名前と、その外の src の行の列） */
let invocations: string[] = [];
/** 混み合いの源の呼び出しの、通った場所を覚え、呼ばれ方を返す。住所データの構築（本番は別プロセス）の中の呼び出しは undefined（数えない） */
function noteFrames(kind: string): string | undefined {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 200;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  const frames: Array<{ at: string; fn: string }> = [];
  for (const line of stack.split('\n')) {
    const m = FRAME.exec(line.trim());
    if (!m) continue;
    const file = relative(REPO_ROOT, m[1]!);
    if (!file.startsWith('src/') || file.endsWith('.test.ts')) continue;
    frames.push({ at: `${file}:${m[2]}`, fn: `${file} ${/^at (?:async )?([^\s(]+)/.exec(line.trim())?.[1] ?? ''}` });
  }
  // 住所データの構築（address_jobs.ts）は、本番は別プロセスで動き、Sora の枠・本文の予算の混み合いは出ない（試験は同じプロセスで動かす）
  if (frames.some((f) => f.at.startsWith('src/services/address_jobs.ts:'))) return undefined;
  let set = reachedFrames.get(kind);
  if (!set) reachedFrames.set(kind, (set = new Set()));
  for (const f of frames) set.add(f.at);
  lastFrames = frames.map((f) => f.at);
  return [frames[0]?.fn ?? '', ...frames.slice(1).map((f) => f.at)].join(' < ');
}
/** 呼び出しを 1 つ数え、注入の番なら混み合いを返す。source は混み合いの源の種類（通った場所を覚える） */
function step(kind: string, make: () => ResourceBusyError, source = kind.split(' ')[0]!): ResourceBusyError | undefined {
  if (!recording || roundScope.getStore() !== round) return undefined;
  const invocation = noteFrames(source);
  if (invocation === undefined) return undefined;
  events.push(kind);
  invocations.push(invocation);
  if (events.length !== injectAt) return undefined;
  firedAt = events.length;
  let set = injectedFrames.get(source);
  if (!set) injectedFrames.set(source, (set = new Set()));
  for (const at of lastFrames) set.add(at);
  return make();
}

const hrefOf = (input: unknown) => (typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);
const realDbSetCache = db.dbSetCache;
const realSetYahooSearchCache = yahooCache.setYahooSearchCache;
const realReserve = BodyBudget.prototype.reserve;
const realAcquire = SimpleSemaphore.prototype.acquire;
const realAssertCanWait = SimpleSemaphore.prototype.assertCanWait;
const realSpend = TenantBudget.prototype.spend;
const realSessionReserve = SessionRegistry.prototype.reserve;
const realPoolGet = BrowserPool.prototype.get;
const restore: Array<() => void> = [];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const [key, value] of Object.entries({
    SORA_MODULES: 'all,lyrics,shazam',
    SORA_MCP_DEFER_TOOLS: 'false',
    SORA_TRACKING_PAGE_SECRET: 'a'.repeat(64),
    SORA_PUBLIC_URL: 'https://sora.example',
    // Yahoo の順番（同梱バイナリ・動画の直取得）を通す。間隔は短く（既定の 500 ms だと、1 回の中の 2 回目から待つ）
    SORA_YAHOO_MIN_INTERVAL_MS: '1',
  })) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const href = hrefOf(input);
    const error = step(`fetch ${new URL(href).host}`, () => busy('connection_limit', 'egress', 'fetch'));
    if (error) throw error;
    return upstream(href);
  }) as typeof fetch;
  restore.push(() => { globalThis.fetch = originalFetch; });
  const spies = [
    spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
      const error = step(`static ${new URL(url).host}`, () => busy('connection_limit', 'egress', 'static'));
      if (error) throw error;
      return { finalUrl: url, response: upstream(url) };
    }) as never),
    // 共有の地名検索は、Nominatim の前に 1.1 秒の間隔を待つ（回ごとに待つと、1 行で数秒）。同じ作り方の、待たない地名検索で呼ぶ（順番・予算の源は同じ）
    spyOn(geocoding, 'geocodeAddress').mockImplementation((query, options) => geocoding.createGeocoder({ sleep: async () => {} })(query, options)),
    spyOn(yahoo, 'callYahooMcp').mockImplementation((async (tool: string) => {
      // 本物の callYahooMcp と同じに、先に Yahoo の順番・予算（yahooGate.admit）を通る。そのあとの同梱バイナリの代わりに、空の答えを返す
      (await yahoo.yahooGate.admit())();
      const error = step(`yahoo ${tool}`, () => busy('queue_full', 'yahoo', 'yahoo'));
      if (error) throw error;
      return { content: [{ type: 'text', text: JSON.stringify({ items: [] }) }] };
    }) as never),
    // 持ち主の型で差し替える（実例に持たせると、戻したあとも残り、ほかの試験の差し替えを隠す）
    spyOn(BodyBudget.prototype, 'reserve').mockImplementation(function (this: BodyBudget, owner: string, n: number) {
      const error = step('body', () => busy('memory_limit', 'body', 'body'));
      if (error) throw error;
      realReserve.call(this, owner, n);
    }),
    spyOn(SimpleSemaphore.prototype, 'acquire').mockImplementation(function (this: SimpleSemaphore, ...args: Parameters<SimpleSemaphore['acquire']>) {
      const resource = (this as unknown as { resource: BusyResource }).resource;
      const error = step(`queue ${resource}`, () => busy('queue_full', resource, `queue ${resource}`));
      if (error) return Promise.reject(error);
      return realAcquire.apply(this, args);
    }),
    spyOn(SimpleSemaphore.prototype, 'assertCanWait').mockImplementation(function (this: SimpleSemaphore, ...args: Parameters<SimpleSemaphore['assertCanWait']>) {
      const resource = (this as unknown as { resource: BusyResource }).resource;
      const error = step(`wait ${resource}`, () => busy('tenant_queue_full', resource, `wait ${resource}`));
      if (error) throw error;
      return realAssertCanWait.apply(this, args);
    }),
    // ブラウザのプロセス（strict の利用者ごとのプロセスの上限 BrowserPool.get と、起動する BrowserHandle.get）。混み合いを注入できる。
    // 起動はしない（ブラウザを起動したあとの経路は、ここでは見ない）
    spyOn(BrowserPool.prototype, 'get').mockImplementation(function (this: BrowserPool<never, never>, ...args: Parameters<BrowserPool<never, never>['get']>) {
      const error = step('process pool', () => busy('process_limit', 'browser', 'process'));
      if (error) return Promise.reject(error);
      return realPoolGet.apply(this, args);
    }),
    spyOn(BrowserHandle.prototype, 'get').mockImplementation(() => {
      const error = step('process browser', () => busy('process_limit', 'browser', 'process'));
      return Promise.reject(error ?? new Error('busy-sweep: no browser'));
    }),
    spyOn(SessionRegistry.prototype, 'reserve').mockImplementation(function (this: SessionRegistry<never>, ...args: Parameters<SessionRegistry<never>['reserve']>) {
      const error = step('session', () => busy('session_limit', 'browser', 'session'));
      if (error) throw error;
      return realSessionReserve.apply(this, args);
    }),
    spyOn(TenantBudget.prototype, 'spend').mockImplementation(function (this: TenantBudget, ...args: Parameters<TenantBudget['spend']>) {
      const resource = (this as unknown as { options: { resource: BusyResource } }).options.resource;
      const error = step(`budget ${resource}`, () => busy('tenant_budget', resource, `budget ${resource}`));
      if (error) throw error;
      return realSpend.apply(this, args);
    }),
    // キャッシュへの書き込みは、どれもここを通る（共有・利用者ごと・国の情報の提供元）
    spyOn(db, 'dbSetCache').mockImplementation(((key: string, value: unknown, ...rest: unknown[]) => {
      if (recording) writes.set(key, stable(value));
      return (realDbSetCache as (...a: unknown[]) => void)(key, value, ...rest);
    }) as never),
    // Yahoo の Web 検索の結果は、別の共有のキャッシュ（メモリ）に置く
    spyOn(yahooCache, 'setYahooSearchCache').mockImplementation(((key: string, value: unknown, ...rest: unknown[]) => {
      if (recording) writes.set(`yahoo:${key}`, stable(value));
      return (realSetYahooSearchCache as (...a: unknown[]) => void)(key, value, ...rest);
    }) as never),
  ];
  restore.push(() => { for (const spy of spies) spy.mockRestore(); });
  dbBaseline = dbSave();
  // 判例の手元の索引は、裏で用意する（待つ利用者がいない）。総当たりの回に、裏の取得を混ぜない
  setCrossSearchForTest(() => ({ rulings: [], totalHits: 0 }));
  restore.push(() => setCrossSearchForTest(undefined));
  const { warn, error } = console;
  console.warn = () => {};
  console.error = () => {};
  restore.push(() => { console.warn = warn; console.error = error; });
});

afterEach(async () => {
  await settleAddressData();
  for (const dir of addressDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const undo of restore.splice(0).reverse()) undo();
  // once() が置いた作り物の関税分類モデル・関税率表・手元の住所データを、あとのファイルに残さない
  setHtsModelForTest(undefined);
  resetHtsDataForTest();
  setAddressContextForTest(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ---- 表 ----
interface Case {
  /** 送るパス（:param を埋めたもの）。省くと経路のパス */
  path?: string;
  body?: unknown;
  /** 上流を呼ばない経路（理由）。1 回流して、呼び出しが 0 回であることを確かめる */
  none?: string;
  /** 結果の中で知らせる経路。doc は RELEASE_NOTES の例外の一覧の言葉（一覧に無いと落ちる）。marker は結果の中の混み合いの印（混み合いの無い回には出ないもの）で、省くと混み合いの文そのもの */
  inResult?: { doc: string | string[]; marker?: RegExp };
  /** 混み合いの回にも DB へ書く設計（理由） */
  dbWrite?: string;
  /** 記録の前に済ませておく準備（上流の呼び出しは数えない） */
  setup?: () => Promise<unknown>;
  /** この行だけの上流の作り物（共通の作り物より先に見る） */
  upstream?: (url: URL) => Response | undefined;
  /** この行だけの環境変数（運送会社の API の鍵。名前を型で決めて、試験の状態の検査が戻す名前を数えられるようにする） */
  env?: CarrierEnv;
  /** 混み合いの無い回が 2xx（MCP は isError でない）にならない行の、その結果と理由。status は REST の状態か、MCP の 'isError' */
  free?: { status: number | 'isError'; why: string };
}

const sig = signatureUri(toneBursts(1000, 5));
/** ブラウザで開く経路（総当たりはブラウザを起動しない。起動の手前の源まで注入する） */
const NO_BROWSER = { status: 500, why: 'ブラウザを起動しない（BrowserHandle.get で止める）' } as const;
/** 住所の取れている範囲で答える呼び出し（断られたデータの ID と文を unavailable に） */
const ADDRESS_PARTIAL = { doc: '住所の取れている範囲で答える呼び出し（断られたデータを `unavailable` に）', marker: /"unavailable":\[\{"artifact"/ };
type CarrierEnv = Partial<Record<'SORA_TRACKING_UPS_CLIENT_ID' | 'SORA_TRACKING_UPS_CLIENT_SECRET' | 'SORA_TRACKING_FEDEX_CLIENT_ID' | 'SORA_TRACKING_FEDEX_CLIENT_SECRET' | 'SORA_TRACKING_DHL_API_KEY', string>>;
const carrierRow = (carrier: string, trackingNumber: string, env?: CarrierEnv): Case => ({ body: { trackingNumber, carrier, noCache: true }, env });
/** 一括・crawl の、混み合いで断られた URL の印 */
const ITEM_BUSY = /"errorCode":"(?:RESOURCE|BROWSER)_BUSY","retryAfterSec":\d+/;
/** search_deep の X の検索・公式アカウント・動画の検索・結果のページの補いが断られた印 */
const DEEP_PARTS = { doc: '`search_deep` の X の検索・公式アカウント・動画の検索と、結果のページの補い（`degraded` の `realtime`・`videos`・`web`）', marker: /"degraded":\[[^\]]*"(?:realtime|videos|web)"/ };
/** ウォッチの確認の前に、対象を 1 つ登録しておく */
const registerWatch = async () => app.request('/watch/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com/pre' }) });
const REST: Record<string, Case> = {
  'GET /': { none: '案内の文だけ' },
  'GET /health': { none: '状態の集計だけ（detailed は管理者だけ）' },
  'GET /metrics': { none: '数の集計だけ' },
  'POST /cache/clear': { none: 'キャッシュを消すだけ' },
  'GET /openapi.json': { none: '文書を作るだけ' },
  'GET /docs': { none: '文書の画面だけ' },
  'POST /scrape': { body: { url: 'https://example.com/a', mode: 'fast', noCache: true } },
  'POST /scrape/stream': { body: { url: 'https://example.com/as', mode: 'fast', noCache: true } },
  'POST /scrape/batch': { body: { urls: ['https://example.com/b1', 'https://example.com/b2'], mode: 'fast', noCache: true }, inResult: { doc: '`/scrape/batch`（その URL を `errors` に。`errorCode`・`retryAfterSec`）', marker: ITEM_BUSY } },
  'POST /map': { body: { url: 'https://example.com/' } },
  'POST /crawl': { body: { url: 'https://example.com/', maxPages: 2, noCache: true }, inResult: { doc: '`/crawl`・`/crawl/stream` の起点以外のページ（`warnings`・`errors` の `errorCode`・`retryAfterSec`）', marker: ITEM_BUSY } },
  'POST /crawl/stream': { body: { url: 'https://example.com/', maxPages: 2, noCache: true }, inResult: { doc: '`/crawl`・`/crawl/stream` の起点以外のページ（`warnings`・`errors` の `errorCode`・`retryAfterSec`）', marker: ITEM_BUSY } },
  'POST /search/realtime': { body: { query: 'すいーぷ一', noCache: true } },
  'POST /realtime': { body: { query: 'すいーぷ一b', noCache: true } },
  'POST /realtime/post': { body: { statusId: '1900000000000000001' } },
  'POST /search/trend': { body: {} },
  'POST /search/web': { body: { query: 'すいーぷ二', noCache: true } },
  'POST /search': { body: { query: 'すいーぷ三', noCache: true, scrapeContent: false }, inResult: DEEP_PARTS },
  'POST /search/deep': { body: { query: 'すいーぷ四', noCache: true, scrapeContent: false }, inResult: DEEP_PARTS },
  'POST /search/integrated': { body: { query: 'すいーぷ五', noCache: true, scrapeContent: false }, inResult: DEEP_PARTS },
  'POST /deep-search': { body: { query: 'すいーぷ六', noCache: true, scrapeContent: false }, inResult: DEEP_PARTS },
  'POST /search/image': { body: { query: 'すいーぷ七', noCache: true } },
  'POST /search/video': { body: { query: 'すいーぷ八', noCache: true } },
  'POST /search/news': { body: { query: 'すいーぷ九', noCache: true } },
  'POST /search/chiebukuro': { body: { query: 'すいーぷ十', noCache: true } },
  'POST /search/suggest': { body: { query: 'すいーぷ十一', noCache: true } },
  'POST /transit/route': { body: { from: '東京', to: '大阪' } },
  'POST /search/song': { body: { query: 'アイドル', noCache: true } },
  'POST /search/music/song': { body: { query: '夜に駆ける', noCache: true } },
  'POST /search/artist': { body: { query: 'YOASOBI', noCache: true } },
  'POST /search/music/artist': { body: { query: 'Official髭男dism', noCache: true } },
  'POST /search/music': { body: { query: 'Pretender' } },
  'POST /browser/action': { body: { url: 'https://example.com/' }, free: NO_BROWSER },
  'POST /action': { body: { url: 'https://example.com/' }, free: NO_BROWSER },
  'POST /trade/cpsc-check': { body: { htsCode: '9503000073', targetAge: 'child' }, none: '同梱の CPSC の表だけ' },
  'POST /trade/fda-check': { body: { htsCode: '3004900000' }, none: '同梱の FDA の表だけ' },
  'POST /trade/eudr-check': { body: { cnCode: '44199000' }, none: '同梱の EUDR の附属書 I の表だけ' },
  'POST /trade/hs-verify': { body: { hsCode: '9503000073', productDescription: 'toy' } },
  'POST /trade/hs-predict': { body: { productName: 'wooden toy blocks' } },
  'POST /trade/compliance': { body: { productName: 'Ceramic Coffee Mug', material: 'ceramic', htsCode: '9503000073' } },
  'POST /trade/gcc-generate': { body: { allowDraft: true, items: [{ productName: 'Adult Bicycle Helmet', htsCode: '6506.10.60.45', url: 'https://example.com/helmet' }] }, inResult: { doc: '総合判定・GCC の商品ページ（`url`。`warnings`）' } },
  'POST /weather': { body: { city: '大阪', noCache: true } },
  'GET /weather/:city': { path: `/weather/${encodeURIComponent('神戸')}?noCache=true` },
  'GET /weather': { path: `/weather?city=${encodeURIComponent('京都')}&noCache=true` },
  'POST /disaster/warnings': { body: { city: '大阪', noCache: true } },
  'POST /disaster/earthquake': { body: { noCache: true } },
  'POST /traffic/road': { body: { pref: '東京都', noCache: true } },
  'GET /traffic/road': { path: `/traffic/road?pref=${encodeURIComponent('大阪府')}&noCache=true` },
  'GET /traffic/road/:pref': { path: `/traffic/road/${encodeURIComponent('愛知県')}?noCache=true` },
  'POST /gov/laws': { body: { keyword: '民法', noCache: true } },
  'POST /gov/law-text': { body: { lawId: '129AC0000000089', noCache: true } },
  'POST /gov/diet-minutes': { body: { keyword: '予算', noCache: true } },
  'GET /gov/diet-minutes': { path: `/gov/diet-minutes?keyword=${encodeURIComponent('法律')}&noCache=true` },
  'POST /geo/elevation': { body: { lat: 35.6, lon: 139.7, noCache: true } },
  'GET /geo/elevation': { path: '/geo/elevation?lat=35.61&lon=139.71&noCache=true' },
  'POST /geo/poi': { body: { query: 'カフェ', lat: 35.6, lon: 139.7, noCache: true } },
  'GET /geo/poi': { path: `/geo/poi?query=${encodeURIComponent('ラーメン')}&lat=35.6&lon=139.7&noCache=true` },
  'POST /geo/postal-code': { body: { zipcode: '100-0014' }, setup: freshAddressData, inResult: ADDRESS_PARTIAL },
  'GET /geo/postal-code': { path: '/geo/postal-code?zipcode=100-0014', setup: freshAddressData, inResult: ADDRESS_PARTIAL },
  'POST /geo/address/normalize': { body: { address: '東京都千代田区永田町1-7-1' }, setup: freshAddressData, inResult: ADDRESS_PARTIAL },
  'GET /geo/address/normalize': { path: `/geo/address/normalize?address=${encodeURIComponent('東京都千代田区永田町1-7-1')}`, setup: freshAddressData, inResult: ADDRESS_PARTIAL },
  'POST /geo/reverse': { body: { lat: 35.6758, lon: 139.7448 }, setup: freshAddressData, inResult: ADDRESS_PARTIAL },
  'GET /geo/reverse': { path: '/geo/reverse?lat=35.6758&lon=139.7448', setup: freshAddressData, inResult: ADDRESS_PARTIAL },
  'POST /traffic/flight': { body: { airport: '羽田', noCache: true } },
  'GET /traffic/flight': { path: `/traffic/flight?airport=${encodeURIComponent('成田')}&noCache=true` },
  'GET /traffic/flight/:airport': { path: `/traffic/flight/${encodeURIComponent('伊丹')}?noCache=true` },
  'POST /watch/register': { body: { url: 'https://example.com/w' }, inResult: { doc: '`/watch/register`（`initialError` の `WATCH_INITIAL_FETCH_FAILED`）', marker: /WATCH_INITIAL_FETCH_FAILED/ }, dbWrite: '初めの取得に失敗しても、対象は登録する（initialError で知らせる）' },
  'POST /watch/check': { body: {}, setup: registerWatch, inResult: { doc: '`id` を省いた `/watch/check`（その対象の `errorCode`・`retryAfterSec`）', marker: /"errorCode":"RESOURCE_BUSY"/ } },
  'GET /watch/list': { none: '保存した対象の一覧だけ' },
  'DELETE /watch/:id': { path: '/watch/wt_000000000000', none: '保存した対象を消すだけ' },
  'POST /media/inspect-image': { body: { url: 'https://example.com/a.png' } },
  'POST /tracking': { body: { trackingNumber: '123456789012', carrier: 'yamato', noCache: true } },
  'GET /tracking/:carrier/:number': { path: '/tracking/sagawa/123456789013?noCache=true' },
  'GET /t/:carrier/:number': {},
  // 佐川だけが荷物を見つける（日本郵便・福山は照会の失敗）。見つけた会社がほかにあれば、断られた候補は resolvedCarrier.confidence の weak で知らせる
  'GET /tracking/:number': {
    path: '/tracking/123456789014?noCache=true',
    upstream: (u) => (u.hostname === 'trackings.post.japanpost.jp' || u.hostname === 'corp.fukutsu.co.jp' ? new Response('unavailable', { status: 503 }) : undefined),
    inResult: { doc: '荷物追跡の自動判別（その候補を `status: "error"`。ほかの会社が見つけたときは `resolvedCarrier.confidence` を `weak`）', marker: /\[busy-sweep\]/ },
  },
  'POST /intelligence/country': { body: { region: 'JP', noCache: true }, inResult: { doc: '国の情報（その提供元を `PROVIDER_BUSY`。記事の本文の補いは `limitations` の `article_enrichment_busy`、出典の候補の確かめは `source_verification_busy`）', marker: /PROVIDER_BUSY|article_enrichment_busy|source_verification_busy/ } },
  'GET /intelligence/context/:contextId': { path: '/intelligence/context/00000000-0000-4000-8000-000000000000', none: '保存した結果を読むだけ', free: { status: 404, why: '保存した結果が無い（読むだけの経路）' } },
  'GET /intelligence/context/:contextId/evidence': { path: '/intelligence/context/00000000-0000-4000-8000-000000000000/evidence', none: '保存した結果を読むだけ' },
  'POST /social/search': { body: { platform: 'threads', query: 'すいーぷ' }, inResult: { doc: '`/social/*`（`status: "unavailable"`）' } },
  'POST /social/fetch': { body: { url: 'https://www.threads.com/@sweep/post/ABC' }, inResult: { doc: '`/social/*`（`status: "unavailable"`）' } },
  'POST /lyrics': { body: { title: 'すいーぷの曲', noCache: true } },
  'POST /youtube/transcript': { body: { url: 'sweepBusy01', noCache: true } },
  'POST /youtube/channel': { body: { url: `UC${'b'.repeat(22)}`, noCache: true } },
  'POST /music/recognize': { body: { url: 'https://example.com/a.mp3', noCache: true }, free: { status: 502, why: '音声の変換はブラウザで動く（総当たりはブラウザを起動しない）' } },
  'POST /music/recognize/signature': { body: { signature: sig.uri.slice(DATA_URI_PREFIX.length), sampleMs: sig.sampleMs } },
  'GET /tools': { none: 'ツールの一覧だけ' },
  'GET /tools/:name': { path: '/tools/scrape', none: 'ツールの説明だけ' },
};

/** 同じ経路の、別の分岐を通す入力（REST の表は経路ごとに 1 行なので、足りない分岐はここに足す） */
const REST_MORE: Record<string, Case[]> = {
  // 期間を指定した動画の検索（同梱のバイナリでなく、Yahoo の動画の検索のページを直に読む）
  'POST /search/video': [{ body: { query: 'すいーぷ八d', updated: 'day', noCache: true }, upstream: yahooVideoPage }],
  // 結果のページも読む Web 検索（キャッシュに書く。混み合いの回の欠けた応答は、書かないこと）
  'POST /search/web': [{ body: { query: 'すいーぷ二f', formats: ['markdown'], limit: 2 }, inResult: { doc: '`/search/web` の `formats`', marker: /"scrapeError":"[^"]*\[busy-sweep\]/ } }],
  // 地名の座標化: 番地まである住所（国土地理院）と、地名（Nominatim の順番・予算。1.1 秒の間隔を回ごとに待つので、この行だけで約 4 秒）
  'POST /geo/poi': [{ body: { query: 'カフェ', center: '東京都千代田区永田町1-7-1', noCache: true } }, { body: { query: 'カフェ', center: '原宿', noCache: true } }],
  'POST /geo/elevation': [{ body: { address: '東京都千代田区永田町1-7-1', noCache: true } }],
  'POST /scrape': [
    // PDF（PDF の解析の順番）
    { body: { url: 'https://example.com/doc.pdf', mode: 'fast', noCache: true }, upstream: (u) => (u.pathname === '/doc.pdf' ? new Response(startupProbePdf() as Uint8Array<ArrayBuffer>, { headers: { 'content-type': 'application/pdf' } }) : undefined) },
    // 自動の切り替え（本文の無いページ → ブラウザ。総当たりはブラウザを起動しないので、静的な取得の結果に警告を付けて返す）
    { body: { url: 'https://example.com/spa', mode: 'auto', noCache: true }, upstream: (u) => (u.pathname === '/spa' ? html('<div id="root"></div><script src="/app.js"></script>') : undefined), free: NO_BROWSER },
    // 要素の多いページ（ページの変換の別プロセスの順番）。要素の数は、別プロセスで変換する境のすぐ上（子の起動と変換を短く）
    { body: { url: 'https://example.com/big', mode: 'fast', noCache: true }, upstream: (u) => (u.pathname === '/big' ? html('<p>x</p>'.repeat(STANDARD_CHILD_MIN_TAGS + 1)) : undefined) },
  ],
  // 歌詞: LRCLIB に無く、AWA で見つかる・AWA に無く、TuneCore Japan（LinkCore）で見つかる
  'POST /lyrics': [
    { body: { title: 'AWA の歌', artist: 'テスト楽団', noCache: true }, upstream: lyricsVia('awa') },
    { body: { title: '作り物の歌', artist: 'テスト楽団', noCache: true }, upstream: lyricsVia('linkcore') },
  ],
  // 運送会社ごと（API の鍵があれば API、無ければブラウザ）
  'POST /tracking': [
    carrierRow('japanpost', '123456789016'),
    carrierRow('fukutsu', '1234567890'),
    carrierRow('seino', '1234567890'),
    carrierRow('ups', '1Z999AA10123456784', { SORA_TRACKING_UPS_CLIENT_ID: 'id', SORA_TRACKING_UPS_CLIENT_SECRET: 'secret' }),
    carrierRow('fedex', '123456789012', { SORA_TRACKING_FEDEX_CLIENT_ID: `sweep-${crypto.randomUUID()}`, SORA_TRACKING_FEDEX_CLIENT_SECRET: 'secret' }),
    carrierRow('dhl', '1234567890', { SORA_TRACKING_DHL_API_KEY: 'key' }),
    carrierRow('ups', '1Z999AA10123456784'),
  ],
  // YouTube のチャンネルのハンドル（チャンネルのページ）
  'POST /youtube/channel': [{ body: { url: 'https://www.youtube.com/@sweep', noCache: true } }],
  // 地震: 気象庁が使えないときの P2P 地震情報
  'POST /disaster/earthquake': [{ body: { noCache: true }, upstream: (u) => (u.hostname === 'www.jma.go.jp' && u.pathname.startsWith('/bosai/quake/') ? new Response('unavailable', { status: 503 }) : undefined) }],
  // 道路ごとの区間のページ
  'POST /traffic/road': [{ body: { road: '東名高速', noCache: true } }],
  // ブラウザのセッション（セッションの予約・利用者ごとの枠）
  'POST /browser/action': [{ body: { url: 'https://example.com/', sessionId: 'sweep-session' }, free: NO_BROWSER }],
  // Weibo（匿名のセッションをブラウザで開く。総当たりはブラウザを起動しないので、そこまで）
  'POST /social/search': [{ body: { platform: 'weibo', query: 'すいーぷ' }, inResult: { doc: '`/social/*`（`status: "unavailable"`）' } }],
};

/** Yahoo の動画の検索のページ（期間・動画サイトを指定したときの直取得）: 1 件 */
function yahooVideoPage(u: URL): Response | undefined {
  if (u.hostname !== 'search.yahoo.co.jp' || u.pathname !== '/video/search') return undefined;
  return html(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { initialState: { domainState: { videoAlgo: { items: [{ id: 'v1', title: '動画', refererUrl: 'https://www.youtube.com/watch?v=sweepBusy01', duration: '1:00' }] } } } } })}</script>`);
}

/** 歌詞の取得元の答え方: Yahoo の site: の検索で、指した取得元だけが当たる */
function lyricsVia(via: 'awa' | 'linkcore'): (u: URL) => Response | undefined {
  const AWA_ID = '0123456789abcdef0123';
  const serp = (items: Array<{ url: string; title: string }>) => html(items.map((i) => `<a href="${i.url}" class="sw-Card__titleInner"><h3><span>${i.title}</span></h3></a><p class="sw-Card__summary">概要</p>`).join(''));
  const awaPage = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { dehydrated: { context: { dispatcher: { stores: { TrackStore: {
    track: { keys: [AWA_ID], map: { [AWA_ID]: { name: 'AWA の歌', artist: { name: 'テスト楽団' } } } }, lyrics: { map: { [AWA_ID]: { text: '一行目\n二行目' } } }, artistTracks: { map: { [AWA_ID]: [] } } } } } } } } } })}</script>`;
  const release = '<title>R by テスト楽団 | TuneCore Japan</title><div class="trackList_block"><div class="list_song_title"><p>作り物の歌</p></div>'
    + '<div class="list_song_artistname">テスト楽団</div><div class="lyrics_btn"><a href="https://linkco.re/AbCd1234/songs/1/lyrics">歌詞</a></div></div>';
  return (u) => {
    if (u.hostname === 'search.yahoo.co.jp' && u.pathname === '/search') {
      const p = u.searchParams.get('p') ?? '';
      if (p.includes('site:s.awa.fm')) return serp(via === 'awa' ? [{ url: `https://s.awa.fm/track/${AWA_ID}`, title: '”AWA の歌” by テスト楽団 - トラック・歌詞情報' }] : []);
      if (p.includes('site:linkco.re')) return serp(via === 'linkcore' ? [{ url: 'https://linkco.re/AbCd1234', title: 'R by テスト楽団 | TuneCore Japan' }] : []);
    }
    if (u.hostname === 's.awa.fm') return html(awaPage);
    if (u.hostname === 'linkco.re') return html(u.pathname.endsWith('/lyrics') ? '<div class="lyric_text"><p>一行目</p><p>二行目</p></div>' : release);
    return undefined;
  };
}

type McpCase = Pick<Case, 'none' | 'inResult' | 'dbWrite' | 'setup' | 'upstream' | 'env' | 'free'> & { args: Record<string, unknown> };
const MCP: Record<string, McpCase[]> = {
  scrape: [{ args: { url: 'https://example.com/m1', mode: 'fast' } }, { args: { urls: ['https://example.com/m2', 'https://example.com/m3'], mode: 'fast' }, inResult: REST['POST /scrape/batch'].inResult }],
  search_deep: [
    { args: { query: 'えむ一', noCache: true, scrapeContent: false }, inResult: DEEP_PARTS },
    { args: { query: 'えむ一b', noCache: true }, inResult: { doc: ['`search_deep` の結果のページ（その項目の `scrapeError`）', DEEP_PARTS.doc], marker: new RegExp(`${DEEP_PARTS.marker.source}|"scrapeError":"[^"]*${MARK.replace(/[[\]]/g, '\\$&')}`) } },
  ],
  crawl_site: [{ args: { url: 'https://example.com/', maxPages: 2, noCache: true }, inResult: REST['POST /crawl'].inResult }, { args: { url: 'https://example.com/', listOnly: true } }],
  search_web: [{ args: { query: 'えむ二', noCache: true } }],
  search_social_posts: [{ args: { platform: 'threads', query: 'えむ' }, inResult: REST['POST /social/search'].inResult }],
  fetch_social_post: [{ args: { statusId: '1900000000000000002' } }, { args: { statusId: '1900000000000000404' }, free: { status: 'isError', why: '無い投稿（X の公式の埋め込みにも尋ねてから答える）' } }],
  browser_action: [{ args: { url: 'https://example.com/' }, free: { status: 'isError', why: NO_BROWSER.why } }],
  search_media: [{ args: { type: 'image', query: 'えむ三' } }, { args: { type: 'video', query: 'えむ四' } }, { args: { type: 'video', query: 'えむ四d', updated: 'day' }, upstream: yahooVideoPage }, { args: { type: 'news', query: 'えむ五' } }],
  search_chiebukuro: [{ args: { query: 'えむ六' } }],
  search_keywords: [{ args: { query: 'えむ七' } }, { args: {} }],
  search_realtime: [{ args: { query: 'えむ八' } }],
  search_route: [{ args: { from: '東京', to: '名古屋' } }],
  get_weather: [{ args: { city: '札幌' } }],
  get_flight_status: [{ args: { airport: '成田' } }],
  track_package: [{ args: { trackingNumber: '123456789015', carrier: 'sagawa', noCache: true } }],
  search_road_traffic: [{ args: { pref: '愛知県' } }],
  get_disaster_info: [{ args: { city: '札幌' } }, { args: { include: ['earthquake'] } }],
  get_place_info: [{ args: { lat: 35.5, lon: 139.5, noCache: true } }],
  search_poi: [{ args: { query: 'ラーメン', lat: 35.5, lon: 139.5, noCache: true } }],
  lookup_address: [{ args: { zipcode: '100-0014' }, setup: freshAddressData, inResult: ADDRESS_PARTIAL }],
  watch: [
    { args: { action: 'register', url: 'https://example.com/mw' }, inResult: REST['POST /watch/register'].inResult, dbWrite: REST['POST /watch/register'].dbWrite },
    { args: { action: 'check' }, setup: registerWatch, inResult: REST['POST /watch/check'].inResult },
  ],
  search_music: [{ args: { query: 'アイドル' } }],
  search_laws: [{ args: { keyword: '刑法' } }, { args: { lawId: '140AC0000000045' } }],
  search_diet_minutes: [{ args: { keyword: '外交' } }],
  check_regulations: [{ args: { htsCode: '9503000073', targetAge: 'child', cnCode: '44199000', agencies: ['cpsc', 'fda', 'eudr'] }, none: '同梱の CPSC・FDA・EUDR の表だけ' }],
  lookup_hs: [{ args: { hsCode: '9503000073', description: 'toy' } }, { args: { productName: 'plastic toy car' } }],
  check_product_compliance: [{ args: { productName: 'plastic toy car', htsCode: '9503000073' } }],
  generate_gcc_certificate: [{ args: REST['POST /trade/gcc-generate'].body as Record<string, unknown>, inResult: REST['POST /trade/gcc-generate'].inResult }],
  inspect_image: [{ args: { url: 'https://example.com/m.png' } }],
  research_country_context: [
    { args: { region: 'KR', noCache: true }, inResult: REST['POST /intelligence/country'].inResult },
    // SNS の提供元（social_posts）だけを流す: Threads の候補を Yahoo で探し、投稿の本文を取る
    { args: { region: 'CN', includeSocial: true, social: { platforms: ['threads'] }, noCache: true }, inResult: REST['POST /intelligence/country'].inResult },
  ],
  get_country_context: [{ args: { contextId: '00000000-0000-4000-8000-000000000000' }, none: '保存した結果を読むだけ', free: { status: 'isError', why: '保存した結果が無い（読むだけ）' } }],
  get_lyrics: [{ args: { title: 'えむの曲', noCache: true } }],
  get_youtube: [{ args: { url: 'sweepBusy01', noCache: true } }, { args: { url: `UC${'c'.repeat(22)}`, noCache: true } }],
  recognize_song: [{ args: { url: 'https://example.com/m.mp3', noCache: true }, free: { status: 'isError', why: '音声の変換はブラウザで動く（総当たりはブラウザを起動しない）' } }],
};

// ---- 流す ----
interface Outcome { status: number; retryAfter: string | null; text: string; isError?: boolean }

async function runRest(method: string, routePath: string, c: Case): Promise<Outcome> {
  const init: RequestInit = { method, headers: { 'content-type': 'application/json' } };
  if (c.body !== undefined) init.body = JSON.stringify(c.body);
  const res = await app.request(c.path ?? routePath, init);
  return { status: res.status, retryAfter: res.headers.get('retry-after'), text: await res.text() };
}

let session: Awaited<ReturnType<typeof openMcpSession>> | undefined;
async function runMcp(name: string, args: Record<string, unknown>): Promise<Outcome> {
  session ??= await openMcpSession((p, i) => app.request(p, i));
  const { message } = await session.rpc('tools/call', { name, arguments: args });
  const text = message.error ? JSON.stringify(message.error) : String(message.result?.content?.[0]?.text ?? '');
  return { status: message.error ? 0 : 200, retryAfter: null, text, isError: message.result?.isError === true };
}

/** DB の表（移行の記録のほか全部）。回ごとに、始める前の中身へ戻す（前の回の保存で、次の回の取得が変わらないように） */
const dbTables = () => (db.getDb().query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
  .map((t) => t.name).filter((name) => name !== 'schema_migrations' && !name.startsWith('sqlite_'));
type DbRows = Array<[string, Array<Record<string, unknown>>]>;
const dbSave = (): DbRows => dbTables().map((name) => [name, db.getDb().query(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>]);
function dbRestore(saved: DbRows): void {
  const database = db.getDb();
  database.transaction(() => {
    database.run('PRAGMA defer_foreign_keys = ON');
    for (const [name] of saved) database.run(`DELETE FROM "${name}"`);
    for (const [name, rows] of saved) {
      for (const row of rows) {
        const cols = Object.keys(row);
        database.query(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...(Object.values(row) as never[]));
      }
    }
  })();
}
/**
 * 比べない列。ウォッチの確認は、上流を呼ぶ前に確認の番号（check_seq）を取る（遅い確認が新しい基準を上書きしないため）。
 * 番号は試みの数で、結果の中身ではない。結果を保存したかは stored_seq と last_hash で見る（こちらは比べる）
 */
const BOOKKEEPING_COLUMNS: Readonly<Record<string, readonly string[]>> = { watch_targets: ['check_seq'] };
const withoutBookkeeping = (name: string, row: Record<string, unknown>): Record<string, unknown> => {
  const drop = BOOKKEEPING_COLUMNS[name];
  if (!drop) return row;
  return Object.fromEntries(Object.entries(row).filter(([col]) => !drop.includes(col)));
};
/** 混み合いの回に比べる表の行（キャッシュは書き込みの値で、国の情報の報告は結果の中の印で見る。数え方の表は除く） */
const dbRows = () => new Set(dbSave().filter(([name]) => !/^(cache_entries|api_usage|intel_|country_)/.test(name))
  .flatMap(([name, rows]) => rows.map((row) => `${name} ${stable(withoutBookkeeping(name, row))}`)));
let dbBaseline: DbRows = [];

/** 住所の行の、回ごとの手元の住所データ（作り物の取得元。回ごとに作り直す。前の回の構築が残ると、次の回は構築を頼まない） */
const addressDirs: string[] = [];
async function freshAddressData(): Promise<void> {
  await settleAddressData();
  for (const dir of addressDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  const dir = mkdtempSync(join(tmpdir(), 'busy-sweep-addr-'));
  addressDirs.push(dir);
  setAddressContextForTest(createAddressContext(createTestAddressData(dir).data));
}

async function once(t: Pick<Target, 'run' | 'setup' | 'upstream' | 'env'>, k: number): Promise<{ out: Outcome; events: string[]; invocations: string[]; fired: boolean; writes: Map<string, string>; dbBefore: Set<string>; dbAfter: Set<string> }> {
  const { run, setup } = t;
  const savedRowEnv = Object.fromEntries(Object.keys(t.env ?? {}).map((key) => [key, process.env[key]]));
  // 行の環境変数を入れたあとの準備（setup など）が投げても、finally で戻す
  try {
    Object.assign(process.env, t.env);
    rowUpstream = t.upstream;
    dbRestore(dbBaseline);
    cache.clearCache();
    yahooCache.clearYahooSearchCache();
    // 一度だけの用意（関税率表）も、毎回、初めから（混み合いの注入が、用意の取得にも当たる）。
    // 関税分類モデルは作り物（本物の一式は SHA-256 が固定で、作り物の上流では用意できない。用意の取得の混み合いは busy_reaudit5.test.ts）
    setHtsModelForTest(fakeHtsModel([[/./, modelAnswer(['9503000073', '9503000090'])]]));
    resetHtsDataForTest();
    // 前の回の失敗で開いた、上流ごとの遮断（Yahoo のブレーカー・Web 検索の圧力・国の情報の提供元）も閉じる
    yahoo.resetYahooCallGate();
    yahoo.resetYahooBreaker();
    yahoo.resetYahooWebPressure();
    resetProviderHttpState();
    await setup?.();
    const dbBefore = dbRows();
    events = [];
    invocations = [];
    writes = new Map();
    injectAt = k;
    firedAt = 0;
    round += 1;
    recording = true;
    // 止まったままの回の見張り。別プロセスの起動は、混んだ機械では 1 回に 15 秒かかった（2026-12-09、3 コアに 10 倍の負荷）。その 4 倍
    const out = await within(roundScope.run(round, run), 60_000).catch((e: unknown): Outcome => ({ status: -1, retryAfter: null, text: `TIMEOUT ${String(e)}` }));
    return { out, events: [...events], invocations: [...invocations], fired: firedAt > 0, writes, dbBefore, dbAfter: dbRows() };
  } finally {
    recording = false;
    rowUpstream = undefined;
    for (const [key, value] of Object.entries(savedRowEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** free は、混み合いの無い回の結果（印が、混み合いの無いときにも出るなら、印にならない） */
function surfaced(out: Outcome, mcp: boolean, inResult: Case['inResult'], free: Outcome): boolean {
  // 混み合いを受けても、混み合いの無い回と同じ結果（待たない先回りの依頼が断られ、あとの本当の依頼で揃ったなど）は、欠けていない
  if (out.status === free.status && out.isError === free.isError && stable(out.text) === stable(free.text)) return true;
  const marked = (marker: RegExp | undefined) => !!marker && marker.test(out.text) && !marker.test(free.text);
  if (inResult && (mcp ? !out.isError : out.status === 200) && (inResult.marker ? marked(inResult.marker) : out.text.includes(MARK))) return true;
  if (!out.text.includes(MARK)) return false;
  if (mcp) return out.isError === true;
  if (out.status === 429) return out.retryAfter !== null && /"code":"(RESOURCE|BROWSER)_BUSY"/.test(out.text);
  // SSE の流れ（/scrape/stream・/crawl/stream）は、200 のあとの error の事象
  return out.status === 200 && /event: error/.test(out.text) && /"code":"(RESOURCE|BROWSER)_BUSY"/.test(out.text);
}

const routeKeys = () => [...new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))];

test('表は、REST の全経路と MCP の全ツールを挙げ、余分な行が無い', () => {
  const keys = routeKeys();
  expect(keys.filter((k) => !(k in REST))).toEqual([]);
  expect(Object.keys(REST).filter((k) => !keys.includes(k))).toEqual([]);
  expect(Object.keys(REST_MORE).filter((k) => !keys.includes(k))).toEqual([]);
  const tools = [...toolCatalogOf(createMcpServer({ deferTools: false, modules: ['all', ...EXPLICIT_ONLY_MODULES] })).keys()];
  expect(tools.filter((t) => !(t in MCP))).toEqual([]);
  expect(Object.keys(MCP).filter((t) => !tools.includes(t))).toEqual([]);
});

test('結果の中で知らせる経路は、RELEASE_NOTES の例外の一覧にある', async () => {
  const notes = await Bun.file(`${import.meta.dir}/../RELEASE_NOTES.md`).text();
  const list = notes.split('\n').find((line) => line.includes('例外は、結果の中で知らせる次の経路です')) ?? '';
  const docs = [...Object.values(REST), ...Object.values(MCP).flat()].flatMap((c) => (c.inResult ? [c.inResult.doc].flat() : []));
  expect(docs.filter((doc) => !list.includes(doc))).toEqual([]);
});

interface Target extends Pick<Case, 'none' | 'inResult' | 'dbWrite' | 'setup' | 'upstream' | 'env' | 'free'> { label: string; run: () => Promise<Outcome>; mcp: boolean }
function targets(): Target[] {
  const out: Target[] = [];
  for (const key of routeKeys()) {
    const c = REST[key];
    if (!c) continue;
    const [method, path] = key.split(' ') as [string, string];
    const resolved = key === 'GET /t/:carrier/:number' ? { ...c, path: trackingPageUrl('yamato', '123456789012')!.replace('https://sora.example', '') } : c;
    out.push({ ...c, label: key, run: () => runRest(method, path, resolved), mcp: false });
  }
  // 同じ経路の、別の分岐の入力（表の行の追加分）
  for (const [key, cases] of Object.entries(REST_MORE)) {
    const [method, path] = key.split(' ') as [string, string];
    for (const c of cases) out.push({ ...c, label: `${key} ${JSON.stringify(c.body ?? c.path ?? '')}`, run: () => runRest(method, path, c), mcp: false });
  }
  for (const [name, cases] of Object.entries(MCP)) {
    for (const c of cases) out.push({ label: `mcp ${name} ${JSON.stringify(c.args)}`, run: () => runMcp(name, c.args), mcp: true, ...c });
  }
  return out;
}

// ---- 混み合いの源（コードから数える） ----
type SourceKind = 'fetch' | 'static' | 'yahoo' | 'queue' | 'wait' | 'budget' | 'body' | 'process' | 'session';
interface BusySource { kind: SourceKind; at: string; file: string; line: number; text: string; lines: [number, number]; tail?: { name: string; lines: string[] } }
/**
 * 注入できる混み合いの源の呼び出し: 大域の fetch（別名・.call も。値として渡す fetch は、その関数の中の取得）・fetchWithSafeRedirects・callYahooMcp と、
 * SimpleSemaphore の acquire・assertCanWait、TenantBudget の spend、BodyBudget の reserve、SessionRegistry の reserve、BrowserPool・BrowserHandle の get
 */
function busySources(): BusySource[] {
  const p = project();
  const out: BusySource[] = [];
  const lineOf = (n: ts.Node, end = false) => n.getSourceFile().getLineAndCharacterOfPosition(end ? n.getEnd() : n.getStart()).line + 1;
  const outermost = (n: ts.Node) => {
    let fn: ts.Node = n.getSourceFile();
    for (let q: ts.Node | undefined = n.parent; q && !ts.isSourceFile(q); q = q.parent) if (ts.isFunctionLike(q)) fn = q;
    return fn;
  };
  /**
   * 末尾の呼び出し（`return f()`・`=> f()`）は、JavaScriptCore の末尾呼び出しの最適化で、囲む関数のスタックの行が消える。
   * そのときは、同じファイルの、囲む関数の名前を呼ぶ行のスタックで見る
   */
  const tailOf = (n: ts.Node): BusySource['tail'] => {
    let e = n;
    while (ts.isParenthesizedExpression(e.parent) || ts.isAsExpression(e.parent) || ts.isNonNullExpression(e.parent)) e = e.parent;
    const fn = ts.isReturnStatement(e.parent) ? ts.findAncestor(e.parent, ts.isFunctionLike) : ts.isArrowFunction(e.parent) && e.parent.body === e ? e.parent : undefined;
    if (!fn || ts.isFunctionLike(fn) && (ts.getCombinedModifierFlags(fn as ts.Declaration) & ts.ModifierFlags.Async)) return undefined;
    let holder: ts.Node = fn;
    if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
      // const fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init)) の fetchFn
      holder = fn.parent;
      while (ts.isParenthesizedExpression(holder) || (ts.isBinaryExpression(holder) && holder.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) holder = holder.parent;
    }
    const name = (holder as ts.NamedDeclaration).name;
    return name && ts.isIdentifier(name) ? { name: name.text, lines: n.getSourceFile().text.split('\n') } : undefined;
  };
  const add = (kind: SourceKind, site: { kind: string; at: string; file: string; line: number; text: string; node: ts.Node }) => {
    const span = site.kind === 'value' ? outermost(site.node) : site.node;
    out.push({ kind, at: site.at, file: site.file, line: site.line, text: site.text, lines: [lineOf(span), lineOf(span, true)], tail: site.kind === 'value' ? undefined : tailOf(site.node) });
  };
  // 値としての globalThis.fetch・別名の受け渡し（出口のゲートウェイの差し替え）は数えない。数えるのは、取得の既定として渡す `fetch`
  for (const site of p.references({ global: 'fetch' })) if (site.kind !== 'value' || site.text === 'fetch') add('fetch', site);
  for (const site of p.references({ file: 'src/http_fetcher.ts', name: 'fetchWithSafeRedirects' })) add('static', site);
  for (const site of p.references({ file: 'src/services/yahoo.ts', name: 'callYahooMcp' })) add('yahoo', site);
  for (const site of p.methodCalls(['acquire', 'assertCanWait', 'spend', 'reserve', 'get'])) {
    const r = site.receiverType;
    const kind: SourceKind | undefined = site.property === 'acquire' && /SimpleSemaphore/.test(r) ? 'queue'
      : site.property === 'assertCanWait' && /SimpleSemaphore/.test(r) ? 'wait'
      : site.property === 'spend' && /TenantBudget/.test(r) ? 'budget'
      : site.property === 'reserve' && /^BodyBudget\b/.test(r) ? 'body'
      : site.property === 'reserve' && /^SessionRegistry\b/.test(r) ? 'session'
      : site.property === 'get' && /^Browser(Pool|Handle)</.test(r) ? 'process'
      : undefined;
    if (kind) add(kind, site);
  }
  return out;
}

/**
 * どの行も通らない混み合いの源（理由つき）。kind・at（ファイルと囲む関数）・anchor（呼び出しの字の一部）で、通らない源の 1 か所だけを指す。
 * 当たらない行・通るようになった源を指す行は落ちる
 */
const UNREACHED: Array<{ kind: SourceKind; at: string; anchor: string; why: string }> = [
  { kind: 'fetch', at: 'src/http_fetcher.ts fetch', anchor: 'fetch(url', why: '静的な取得の中身（総当たりは fetchWithSafeRedirects を作り物にする。中は http_fetcher_egress.test.ts などが見る）' },
  { kind: 'fetch', at: 'src/net/egress_fetch.ts installEgressFetch', anchor: 'original(...args)', why: '出口のゲートウェイの fetch の差し替えそのもの（SORA_EGRESS_GATEWAY=on のときだけ。egress_fetch.test.ts）' },
  { kind: 'fetch', at: 'src/services/address_http.ts request', anchor: 'fetch(target', why: '住所データの構築は別プロセスで動く（試験は作り物の取得元を渡す）' },
  { kind: 'fetch', at: 'src/services/cross_index.ts download', anchor: 'fetch(url', why: '判例の手元の索引の、待つ人のいない裏の用意（総当たりは索引の検索を写しに差し替える）' },
  { kind: 'fetch', at: 'src/services/hts_model.ts requestFile', anchor: 'fetch(url', why: '関税分類モデルの一式は SHA-256 が固定で、作り物の上流では用意できない（取得の混み合いは busy_reaudit5.test.ts）' },
  { kind: 'fetch', at: 'src/services/health.ts probeEndpoint', anchor: 'fetch(url', why: '詳細のヘルスチェック（管理者だけ）の疎通の確認。失敗は status: error で返す' },
  { kind: 'fetch', at: 'src/enrichment.ts deliverWebhook', anchor: 'fetch(webhookUrl', why: 'Webhook の送信（結果は送る前に保存済み。失敗は webhookSent: false。busy_catch_guard の許可）' },
  { kind: 'fetch', at: 'src/services/country_intel/source_registry.ts verifyCountrySource', anchor: 'fetch', why: '国の情報の出典の候補の確かめ（作り物の提供元は出典の候補を出さない）' },
  { kind: 'fetch', at: 'src/services/song_recognition.ts identify', anchor: 'fetch', why: '音声の URL からの曲の特定は、音声の変換（ブラウザ）のあと。指紋の照会・iTunes は /music/recognize/signature の行が通る' },
  { kind: 'fetch', at: 'src/services/tracking/carriers/sagawa.ts refreshActionId', anchor: 'fetch(TRACKING_PAGE', why: '佐川のアクション ID が古い（409）ときだけ。取り直した ID はモジュールに残る（あとの試験に状態を残さない）' },
  { kind: 'fetch', at: 'src/services/tracking/carriers/sagawa.ts refreshActionId', anchor: 'fetch(new URL(src', why: '同上' },
  { kind: 'static', at: 'src/services/social/transport.ts getJson', anchor: 'cookies.length', why: 'Weibo の API は、ブラウザで開いた匿名のセッションのあと（総当たりはブラウザを起動しない。混み合いは busy_reaudit5.test.ts が作り物のセッションで見る）' },
  { kind: 'static', at: 'src/services/tiktok.ts fetchCaptionText', anchor: 'fetchWithSafeRedirects(url', why: 'TikTok の字幕は、ブラウザで描画したページの字幕の URL のあと（総当たりはブラウザを起動しない）' },
  { kind: 'process', at: 'src/browser_pool.ts get', anchor: 'handle.get(arg)', why: 'strict だけの、利用者ごとのブラウザのプロセス（総当たりは standard で動き、getBrowser の BrowserHandle.get で同じ断りを注入する）' },
];

/**
 * 通ったのに、どの回も混み合いを注入しなかった源（理由つき）。注入は、同じ関数の 1 回の呼び出しの中で続く順番の確かめ・予算・順番の取得
 * （wait・budget・queue）の 2 つ目からを飛ばす（下の総当たりの skip）。飛ばした源が、呼び出し側に別の例外を届けうるなら、ここに書かずに、飛ばさないようにする。
 * kind・at（ファイルと囲む関数）・anchor（呼び出しの字の一部）で 1 か所だけを指す。当たらない行・注入するようになった源を指す行は落ちる（7 回目の再監査 E 2）
 */
const NOT_INJECTED: Array<{ kind: SourceKind; at: string; anchor: string; why: string }> = [
  { kind: 'budget', at: 'src/services/yahoo.ts admit', anchor: 'budget.spend(tenantId)', why: 'Yahoo の順番の確かめ（assertCanWait）の直後。予算の断りは、確かめの断りと同じに admit から呼び出し側へそのまま届く（間に catch が無い）' },
  { kind: 'queue', at: 'src/services/yahoo.ts admit', anchor: 'queue.acquire(tenantId)', why: '同上の続き。順番の断りは、使った予算を返して（refund）、そのまま投げ直す' },
  { kind: 'budget', at: 'src/services/country_intel/provider_http.ts admit', anchor: 'budget.spend(tenantId)', why: '国の情報の提供元の順番の確かめの直後。予算の断りは、そのまま admit の呼び出し側へ届く' },
  { kind: 'queue', at: 'src/services/country_intel/provider_http.ts admit', anchor: 'queue.acquire(tenantId', why: '同上の続き。順番の断りは、予算を返して、そのまま投げ直す' },
  { kind: 'budget', at: 'src/services/geocoding.ts viaNominatim', anchor: 'budget.spend(tenantId)', why: 'Nominatim の順番の確かめの直後。予算の断りは、そのまま viaNominatim の呼び出し側へ届く' },
  { kind: 'queue', at: 'src/services/geocoding.ts viaNominatim', anchor: 'queue.acquire(tenantId)', why: '同上の続き。順番の断りは、予算を返して、そのまま投げ直す' },
];

/** 源ごとに、通ったか（frames に、その呼び出しの行か、末尾の呼び出しなら囲む関数を呼ぶ行があるか） */
function frameIndex(byKind: Map<string, Set<string>>): (src: BusySource) => boolean {
  const frames = new Map<string, Map<string, number[]>>();
  for (const [kind, set] of byKind) {
    const byFile = new Map<string, number[]>();
    for (const frame of set) {
      const i = frame.lastIndexOf(':');
      const file = frame.slice(0, i);
      byFile.set(file, [...(byFile.get(file) ?? []), Number(frame.slice(i + 1))]);
    }
    frames.set(kind, byFile);
  }
  return (src) => (frames.get(src.kind)?.get(src.file) ?? []).some((line) => (line >= src.lines[0] && line <= src.lines[1])
    || (!!src.tail && (src.tail.lines[line - 1] ?? '').includes(`${src.tail.name}(`)));
}

/** 表（UNREACHED・NOT_INJECTED）の行が、条件に合う源の 1 か所だけを指すか。合わない行と、表に無い源を返す */
function checkTable(sources: BusySource[], table: Array<{ kind: SourceKind; at: string; anchor: string }>, isCase: (src: BusySource) => boolean): { missing: string[]; badEntries: string[] } {
  const hits = (entry: (typeof table)[number]) => sources.filter((src) => src.kind === entry.kind && src.at === entry.at && src.text.includes(entry.anchor));
  const good = (entry: (typeof table)[number]) => hits(entry).length === 1 && isCase(hits(entry)[0]!);
  const listed = new Set(table.flatMap((entry) => (good(entry) ? hits(entry) : [])));
  return {
    missing: sources.filter((src) => isCase(src) && !listed.has(src)).map((src) => `${src.kind} ${src.at} :${src.line} ${src.text.slice(0, 70)}`),
    badEntries: table.filter((entry) => !good(entry)).map((entry) => `${entry.kind} ${entry.at} 「${entry.anchor}」: ${hits(entry).length} か所${hits(entry).length === 1 ? '（条件に合わない）' : ''}`),
  };
}

/** 通らない混み合いの源（UNREACHED に無いもの）と、通ったのに注入しなかった源（NOT_INJECTED に無いもの）、正しくない表の行 */
function sourceGaps(): { unreached: { missing: string[]; badEntries: string[] }; notInjected: { missing: string[]; badEntries: string[] } } {
  const reached = frameIndex(reachedFrames);
  const injected = frameIndex(injectedFrames);
  const sources = busySources();
  return {
    unreached: checkTable(sources, UNREACHED, (src) => !reached(src)),
    notInjected: checkTable(sources, NOT_INJECTED, (src) => reached(src) && !injected(src)),
  };
}

test('どの経路も、k 番目の上流の呼び出しの混み合いを、429・isError か結果の中の印で返し、混み合いのあとにキャッシュへ書かない', async () => {
  const failures: string[] = [];
  let injected = 0;
  reachedFrames.clear();
  injectedFrames.clear();
  for (const t of targets()) {
    const free = await once(t, 0);
    // 混み合いの無い回は 2xx（MCP は isError でない）。そうでなければ、free に書いた結果（そこで止まる経路の、その先の源は、注入が届かない）
    const freeStatus = t.mcp ? (free.out.isError || free.out.status !== 200 ? 'isError' : 200) : free.out.status;
    const freeOk = t.free ? freeStatus === t.free.status : typeof freeStatus === 'number' && freeStatus >= 200 && freeStatus < 300;
    if (!freeOk) failures.push(`${t.label}: 混み合いの無い回が ${freeStatus}（${t.free ? `free は ${t.free.status}` : '2xx でない'}）: ${free.out.text.slice(0, 160)}`);
    if (t.none !== undefined) {
      if (free.events.length > 0) failures.push(`${t.label}: 上流を呼ばない（${t.none}）としたが、${free.events.length} 回呼んだ: ${free.events.slice(0, 3).join(', ')}`);
      continue;
    }
    if (free.events.length === 0) {
      failures.push(`${t.label}: 上流の呼び出しが 0 回（入力を直すか、none に理由を書く）: ${free.out.status} ${free.out.text.slice(0, 120)}`);
      continue;
    }
    const n = free.events.length;
    const gate = (event: string | undefined) => /^(wait|budget|queue) /.test(event ?? '');
    for (let k = 1; k <= n; k++) {
      // 同じ関数の 1 回の呼び出しの中で続く順番の確かめ・予算・順番の取得は、最初の 1 つにだけ注入する（飛ばした源は NOT_INJECTED に理由が要る）。
      // 上流の呼び出し（fetch・static など）は、同じ関数の中で続いても飛ばさない（呼び出しごとに catch が違いうる。天気の概況の取得など）
      if (k > 1 && free.invocations[k - 1] === free.invocations[k - 2] && gate(free.events[k - 1]) && gate(free.events[k - 2])) continue;
      injected++;
      const r = await once(t, k);
      const at = `${t.label} k=${k}/${n} (${r.events[k - 1] ?? '-'})`;
      if (!r.fired) {
        failures.push(`${at}: 注入の番まで呼ばなかった（${r.events.length} 回: ${r.events.join(', ')}。混み合いの無い回: ${free.events.join(', ')}）`);
        continue;
      }
      if (!surfaced(r.out, t.mcp, t.inResult, free.out)) failures.push(`${at}: ${r.out.status} ${r.out.text.slice(0, 160)}`);
      // 書いてよいのは、混み合いが無いときと同じ中身だけ（混み合いの前に取れた、欠けていない部分）
      const odd = [...r.writes].filter(([key, value]) => free.writes.get(key) !== value).map(([key]) => key);
      if (odd.length > 0) failures.push(`${at}: 混み合いで欠けた結果をキャッシュへ書いた: ${odd.join(', ')}`);
      // DB も同じ: 混み合いの回に書いた行は、混み合いの無い回にも同じ中身で書いた行だけ（書かないのは、よい）
      const oddRows = [...r.dbAfter].filter((row) => !r.dbBefore.has(row) && !free.dbAfter.has(row));
      if (oddRows.length > 0 && !t.dbWrite) failures.push(`${at}: 混み合いの回に、混み合いの無い回と違う中身を DB へ書いた: ${oddRows.map((row) => row.slice(0, 80)).join(', ')}`);
    }
  }
  expect(failures).toEqual([]);
  // 作り物の上流が崩れて、ほとんど注入しなくなったら気づく（2026-12-09 は 137 の経路・ツールの行に 1,027 回。飛ばした回は数えない）
  expect(injected).toBeGreaterThan(900);
  // どの行も通らない混み合いの源は、入力の行を足すか、UNREACHED に理由を書く
  const { unreached, notInjected } = sourceGaps();
  expect(unreached.missing).toEqual([]);
  expect(unreached.badEntries).toEqual([]);
  // 通ったのに、どの回も注入しなかった源は、NOT_INJECTED に理由を書く（同じ呼び出しの中の 2 つ目の源を、飛ばしたまま数えない）
  expect(notInjected.missing).toEqual([]);
  expect(notInjected.badEntries).toEqual([]);
}, 300_000);
