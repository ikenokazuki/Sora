import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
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
import { trackingPageUrl } from './services/tracking/page.js';
import { DATA_URI_PREFIX, signatureUri } from './services/shazam_signature.js';
import { toneBursts } from './test_fixtures/audio.js';
import { within } from './test_fixtures/browser_slots.js';
import { externalApiFixtureResponse } from './test_fixtures/external_apis.js';
import { fakeHtsModel, modelAnswer } from './test_fixtures/hts_model.js';
import { openMcpSession } from './test_fixtures/mcp_http.js';

/**
 * 混み合いの注入の総当たり（v5 の前の 5 回目の再監査。型「Sora の側の混み合いを握りつぶす・欠けた結果にする」を閉じる）。
 * REST の全経路（app.routes）と MCP の全ツール（ツールの登録）を、下の表の入力で、作り物の上流に対して 1 回流し、上流の呼び出し
 * （静的な取得 fetchWithSafeRedirects・Bun の fetch・Yahoo のバイナリ・本文の予算・順番の枠（ブラウザ・PDF・変換・Yahoo ほか）・
 * 利用者ごとの予算）の列を記録する。次に、k 番目の呼び出しだけを Sora の側の混み合い（ResourceBusyError）にして流し直し（k は全部）、
 * 429 と Retry-After（MCP は isError、SSE は error の事象の RESOURCE_BUSY）になるか、RELEASE_NOTES の例外の一覧の経路なら
 * 結果の中の印があるかを確かめる。混み合いの回に、混み合いの無い回と違う中身をキャッシュ・DB へ書いたら落とす。
 * 経路・ツールを足したら、表にも足す（表に無いと落ちる）。見ないもの: ブラウザを起動したあとの経路（枠を取ったところで止める）、
 * 関税分類モデルの取得（作り物のモデルを使う。busy_reaudit5.test.ts）、子プロセスの中の取得。
 */

const MARK = '[busy-sweep]';

// ---- 上流の作り物 ----
const html = (body: string) => new Response(`<html><head><title>t</title></head><body>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
function upstream(href: string): Response {
  const url = new URL(href);
  const fixture = externalApiFixtureResponse(url);
  if (fixture) return fixture;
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

// ---- 呼び出しの記録と注入 ----
let events: string[] = [];
let injectAt = 0;
let firedAt = 0;
/** この回にキャッシュへ書いた値（キー → 時刻などを除いた JSON） */
let writes = new Map<string, string>();
let recording = false;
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
/** 呼び出しを 1 つ数え、注入の番なら混み合いを返す */
function step(kind: string, make: () => ResourceBusyError): ResourceBusyError | undefined {
  if (!recording) return undefined;
  events.push(kind);
  if (events.length !== injectAt) return undefined;
  firedAt = events.length;
  return make();
}

const hrefOf = (input: unknown) => (typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);
const realDbSetCache = db.dbSetCache;
const realSetYahooSearchCache = yahooCache.setYahooSearchCache;
const realReserve = BodyBudget.prototype.reserve;
const realAcquire = SimpleSemaphore.prototype.acquire;
const realSpend = TenantBudget.prototype.spend;
const restore: Array<() => void> = [];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const [key, value] of Object.entries({
    SORA_MODULES: 'all,lyrics,shazam,hts-archive',
    SORA_MCP_DEFER_TOOLS: 'false',
    SORA_TRACKING_PAGE_SECRET: 'a'.repeat(64),
    SORA_PUBLIC_URL: 'https://sora.example',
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
    spyOn(yahoo, 'callYahooMcp').mockImplementation((async (tool: string) => {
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
      // ブラウザは起動しない（混み合いの注入はできる。起動のあとの経路は、ここでは見ない）
      if (recording && resource === 'browser') return Promise.reject(new Error('busy-sweep: no browser'));
      return realAcquire.apply(this, args);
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

afterEach(() => {
  for (const undo of restore.splice(0).reverse()) undo();
  // once() が置いた作り物の関税分類モデル・関税率表を、あとのファイルに残さない
  setHtsModelForTest(undefined);
  resetHtsDataForTest();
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
}

const sig = signatureUri(toneBursts(1000, 5));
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
  'POST /browser/action': { body: { url: 'https://example.com/' } },
  'POST /action': { body: { url: 'https://example.com/' } },
  'POST /trade/cpsc-check': { body: { htsCode: '9503000073', targetAge: 'child' }, none: '同梱の CPSC の表だけ' },
  'POST /trade/fda-check': { body: { htsCode: '3004900000' }, none: '同梱の FDA の表だけ' },
  'POST /trade/hts-verify': { body: { htsCode: '9503000073', productDescription: 'toy' } },
  'POST /trade/hts-predict': { body: { productName: 'wooden toy blocks' } },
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
  'POST /geo/postal-code': { body: { zipcode: '100-0014' }, none: '手元の住所データだけ' },
  'GET /geo/postal-code': { path: '/geo/postal-code?zipcode=100-0014', none: '手元の住所データだけ' },
  'POST /geo/address/normalize': { body: { address: '東京都千代田区永田町1-7-1' }, none: '手元の住所データだけ' },
  'GET /geo/address/normalize': { path: `/geo/address/normalize?address=${encodeURIComponent('東京都千代田区永田町1-7-1')}`, none: '手元の住所データだけ' },
  'POST /geo/reverse': { body: { lat: 35.6758, lon: 139.7448 }, none: '手元の住所データだけ' },
  'GET /geo/reverse': { path: '/geo/reverse?lat=35.6758&lon=139.7448', none: '手元の住所データだけ' },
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
  'GET /tracking/:number': { path: '/tracking/123456789014?noCache=true', inResult: { doc: '荷物追跡の自動判別（その候補を `status: "error"`）' } },
  'POST /intelligence/country': { body: { region: 'JP', noCache: true }, inResult: { doc: '国の情報（その提供元を `PROVIDER_BUSY`。記事の本文の補いは `limitations` の `article_enrichment_busy`）', marker: /PROVIDER_BUSY|article_enrichment_busy/ } },
  'GET /intelligence/context/:contextId': { path: '/intelligence/context/00000000-0000-4000-8000-000000000000', none: '保存した結果を読むだけ' },
  'GET /intelligence/context/:contextId/evidence': { path: '/intelligence/context/00000000-0000-4000-8000-000000000000/evidence', none: '保存した結果を読むだけ' },
  'POST /social/search': { body: { platform: 'threads', query: 'すいーぷ' }, inResult: { doc: '`/social/*`（`status: "unavailable"`）' } },
  'POST /social/fetch': { body: { url: 'https://www.threads.com/@sweep/post/ABC' }, inResult: { doc: '`/social/*`（`status: "unavailable"`）' } },
  'POST /lyrics': { body: { title: 'すいーぷの曲', noCache: true } },
  'POST /youtube/transcript': { body: { url: 'sweepBusy01', noCache: true } },
  'POST /youtube/channel': { body: { url: `UC${'b'.repeat(22)}`, noCache: true } },
  'POST /music/recognize': { body: { url: 'https://example.com/a.mp3', noCache: true } },
  'POST /music/recognize/signature': { body: { signature: sig.uri.slice(DATA_URI_PREFIX.length), sampleMs: sig.sampleMs } },
  'GET /trade/hts/releases': { none: '保存した版の一覧を読むだけ（取得は起動時の裏の確認）' },
  'GET /trade/hts/releases/:id': { path: '/trade/hts/releases/2026HTSA', none: '保存した版を読むだけ' },
  'GET /tools': { none: 'ツールの一覧だけ' },
  'GET /tools/:name': { path: '/tools/scrape', none: 'ツールの説明だけ' },
};

type McpCase = Pick<Case, 'none' | 'inResult' | 'dbWrite' | 'setup'> & { args: Record<string, unknown> };
const MCP: Record<string, McpCase[]> = {
  scrape: [{ args: { url: 'https://example.com/m1', mode: 'fast' } }, { args: { urls: ['https://example.com/m2', 'https://example.com/m3'], mode: 'fast' }, inResult: REST['POST /scrape/batch'].inResult }],
  search_deep: [
    { args: { query: 'えむ一', noCache: true, scrapeContent: false }, inResult: DEEP_PARTS },
    { args: { query: 'えむ一b', noCache: true }, inResult: { doc: ['`search_deep` の結果のページ（その項目の `scrapeError`）', DEEP_PARTS.doc], marker: new RegExp(`${DEEP_PARTS.marker.source}|"scrapeError":"[^"]*${MARK.replace(/[[\]]/g, '\\$&')}`) } },
  ],
  crawl_site: [{ args: { url: 'https://example.com/', maxPages: 2, noCache: true }, inResult: REST['POST /crawl'].inResult }, { args: { url: 'https://example.com/', listOnly: true } }],
  search_web: [{ args: { query: 'えむ二', noCache: true } }],
  search_social_posts: [{ args: { platform: 'threads', query: 'えむ' }, inResult: REST['POST /social/search'].inResult }],
  fetch_social_post: [{ args: { statusId: '1900000000000000002' } }],
  browser_action: [{ args: { url: 'https://example.com/' } }],
  search_media: [{ args: { type: 'image', query: 'えむ三' } }, { args: { type: 'video', query: 'えむ四' } }, { args: { type: 'news', query: 'えむ五' } }],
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
  lookup_address: [{ args: { zipcode: '100-0014' }, none: '手元の住所データだけ' }],
  watch: [
    { args: { action: 'register', url: 'https://example.com/mw' }, inResult: REST['POST /watch/register'].inResult, dbWrite: REST['POST /watch/register'].dbWrite },
    { args: { action: 'check' }, setup: registerWatch, inResult: REST['POST /watch/check'].inResult },
  ],
  search_music: [{ args: { query: 'アイドル' } }],
  search_laws: [{ args: { keyword: '刑法' } }, { args: { lawId: '140AC0000000045' } }],
  search_diet_minutes: [{ args: { keyword: '外交' } }],
  check_regulations: [{ args: { htsCode: '9503000073', targetAge: 'child' }, none: '同梱の CPSC・FDA の表だけ' }],
  lookup_hts: [{ args: { htsCode: '9503000073', description: 'toy' } }, { args: { productName: 'plastic toy car' } }],
  check_product_compliance: [{ args: { productName: 'plastic toy car', htsCode: '9503000073' } }],
  generate_gcc_certificate: [{ args: REST['POST /trade/gcc-generate'].body as Record<string, unknown>, inResult: REST['POST /trade/gcc-generate'].inResult }],
  inspect_image: [{ args: { url: 'https://example.com/m.png' } }],
  research_country_context: [
    { args: { region: 'KR', noCache: true }, inResult: REST['POST /intelligence/country'].inResult },
    // SNS の提供元（social_posts）だけを流す: Threads の候補を Yahoo で探し、投稿の本文を取る
    { args: { region: 'CN', includeSocial: true, social: { platforms: ['threads'] }, noCache: true }, inResult: REST['POST /intelligence/country'].inResult },
  ],
  get_country_context: [{ args: { contextId: '00000000-0000-4000-8000-000000000000' }, none: '保存した結果を読むだけ' }],
  get_lyrics: [{ args: { title: 'えむの曲', noCache: true } }],
  get_youtube: [{ args: { url: 'sweepBusy02', noCache: true } }, { args: { url: `UC${'c'.repeat(22)}`, noCache: true } }],
  recognize_song: [{ args: { url: 'https://example.com/m.mp3', noCache: true } }],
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

async function once(run: () => Promise<Outcome>, k: number, setup?: () => Promise<unknown>): Promise<{ out: Outcome; events: string[]; fired: boolean; writes: Map<string, string>; dbBefore: Set<string>; dbAfter: Set<string> }> {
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
  writes = new Map();
  injectAt = k;
  firedAt = 0;
  recording = true;
  try {
    const out = await within(run(), 10_000).catch((e: unknown): Outcome => ({ status: -1, retryAfter: null, text: `TIMEOUT ${String(e)}` }));
    return { out, events: [...events], fired: firedAt > 0, writes, dbBefore, dbAfter: dbRows() };
  } finally {
    recording = false;
  }
}

/** free は、混み合いの無い回の結果（印が、混み合いの無いときにも出るなら、印にならない） */
function surfaced(out: Outcome, mcp: boolean, inResult: Case['inResult'], free: Outcome): boolean {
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

interface Target { label: string; run: () => Promise<Outcome>; mcp: boolean; none?: string; inResult?: Case['inResult']; dbWrite?: string; setup?: () => Promise<unknown> }
function targets(): Target[] {
  const out: Target[] = [];
  for (const key of routeKeys()) {
    const c = REST[key];
    if (!c) continue;
    const [method, path] = key.split(' ') as [string, string];
    const resolved = key === 'GET /t/:carrier/:number' ? { ...c, path: trackingPageUrl('yamato', '123456789012')!.replace('https://sora.example', '') } : c;
    out.push({ label: key, run: () => runRest(method, path, resolved), mcp: false, none: c.none, inResult: c.inResult, dbWrite: c.dbWrite, setup: c.setup });
  }
  for (const [name, cases] of Object.entries(MCP)) {
    for (const c of cases) out.push({ label: `mcp ${name} ${JSON.stringify(c.args)}`, run: () => runMcp(name, c.args), mcp: true, ...c });
  }
  return out;
}

test('どの経路も、k 番目の上流の呼び出しの混み合いを、429・isError か結果の中の印で返し、混み合いのあとにキャッシュへ書かない', async () => {
  const failures: string[] = [];
  let injected = 0;
  for (const t of targets()) {
    const free = await once(t.run, 0, t.setup);
    if (t.none !== undefined) {
      if (free.events.length > 0) failures.push(`${t.label}: 上流を呼ばない（${t.none}）としたが、${free.events.length} 回呼んだ: ${free.events.slice(0, 3).join(', ')}`);
      continue;
    }
    if (free.events.length === 0) {
      failures.push(`${t.label}: 上流の呼び出しが 0 回（入力を直すか、none に理由を書く）: ${free.out.status} ${free.out.text.slice(0, 120)}`);
      continue;
    }
    const n = free.events.length;
    for (let k = 1; k <= n; k++) {
      const r = await once(t.run, k, t.setup);
      const at = `${t.label} k=${k}/${n} (${r.events[k - 1] ?? '-'})`;
      if (!r.fired) {
        failures.push(`${at}: 注入の番まで呼ばなかった（${r.events.length} 回）`);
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
    injected += n;
  }
  expect(failures).toEqual([]);
  // 作り物の上流が崩れて、ほとんど注入しなくなったら気づく（2026-12-06 は 109 の経路・ツールに 962 回）
  expect(injected).toBeGreaterThan(800);
}, 300_000);
