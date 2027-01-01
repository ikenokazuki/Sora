// REST の実際の応答のキー（入れ子も含む）が、OpenAPI の 200 応答スキーマに載っているか、値（型・列挙・必須の欄）がスキーマに合うかを確かめる。
// 外部 API は固定応答（test_fixtures/external_apis.ts）、本文取得は手元のテスト用ページで動かす。
// 応答にスキーマに無い項目が増えたら（重複項目や書き忘れ）、値がスキーマと違ったら（列挙に無い値・null・欠けた必須の欄）ここで落ちる。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import Ajv, { type ValidateFunction } from 'ajv';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from './index.js';
import { clearCache } from './cache.js';
import * as httpFetcher from './http_fetcher.js';
import { mediaRoutes } from './routes/media.js';
import { publicDataRoutes } from './routes/public_data.js';
import { searchRoutes } from './routes/search.js';
import { trackingRoutes } from './routes/tracking.js';
import { clearYahooSearchCache } from './retrieval/yahoo_cache.js';
import * as yahoo from './services/yahoo.js';
import * as geocoding from './services/geocoding.js';
import * as browserTrack from './services/tracking/carriers/browser_track.js';
import { resetFedexTokenForTest } from './services/tracking/carriers/fedex.js';
import { type Answer, carriers, egov, gsi, kokkai, transit } from './test_fixtures/data_upstreams.js';
import { externalApiFixtureResponse } from './test_fixtures/external_apis.js';
import { generateOpenApiDocument } from './openapi.js';
import { deleteWatchTarget } from './services/watch.js';
import { resolveChromiumPath } from './browser_engine.js';
import { installExternalApiFixtures } from './test_fixtures/external_apis.js';
import { byTariff, fakeHtsModel, modelAnswer } from './test_fixtures/hts_model.js';
import { setHtsModelForTest } from './services/hts_model.js';
import { missingExampleKeys } from '../scripts/schema-notation/readme_examples.js';
import { createAddressContext, setAddressContextForTest } from './services/address_context.js';
import type { AddressBuilder } from './services/address_data.js';
import { createTestAddressData, settleAddressData } from './test_fixtures/address/builders.js';
import { FakeUpstream, sampleUpstream } from './test_fixtures/address/harness.js';

const doc: any = generateOpenApiDocument();

/** 依頼の URL（クエリつき）の、OpenAPI のパス（/tools/{name} の形） */
const templateOf = (path: string) => Object.keys(doc.paths).find((t) => new RegExp(`^${t.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(path.split('?')[0]!));

function responseSchema(method: string, path: string): any {
  const template = templateOf(path);
  return template ? doc.paths[template][method.toLowerCase()]?.responses?.['200']?.content?.['application/json']?.schema : undefined;
}

/** 値の検査（ajv。OpenAPI 3.0 の nullable も解する。format は見ない） */
const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
const validators = new WeakMap<object, ValidateFunction>();
/** 応答の値が 200 のスキーマに合わない場所（型・列挙・必須の欄など） */
function valueErrors(json: unknown, schema: object): string[] {
  let validate = validators.get(schema);
  if (!validate) validators.set(schema, (validate = ajv.compile(schema)));
  return validate(json) ? [] : (validate.errors ?? []).map((e) => `value ${e.instancePath || '/'} ${e.message} ${JSON.stringify(e.params)}`);
}
/** スキーマに無いキーと、スキーマに合わない値 */
const schemaMismatches = (json: unknown, schema: object) => [...missingExampleKeys(json, schema), ...valueErrors(json, schema)];

/**
 * 同じ問い合わせを2回送り、両方の応答を照合する。2回目はキャッシュから返る応答（cached・cachedAt・ageSeconds が付く）を確かめる。
 * どちらにも無いキーを、呼び出しの区別つきで返す。
 */
async function undeclaredKeys(method: 'GET' | 'POST', path: string, body?: unknown): Promise<string[]> {
  const schema = responseSchema(method, path);
  expect(schema).toBeDefined();
  const out: string[] = [];
  for (const call of ['first', 'repeat']) {
    const res = await app.request(path, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    expect(res.status).toBe(200);
    out.push(...schemaMismatches(await res.json(), schema).map((key) => `${call}: ${key}`));
  }
  return [...new Set(out)];
}

let restoreFetch: (() => void) | undefined;
let page: ReturnType<typeof Bun.serve> | undefined;
let pageUrl = '';
let prevAllowLocal: string | undefined;

beforeAll(() => {
  restoreFetch = installExternalApiFixtures();
  // HTS の推測のモデルは読まず、質問つき・判例つきの応答（項目がいちばん多い形）を返す差し替えにする
  const mugOptions = [{ prefix: '6912004400', label: 'Mugs and other steins', code: '6912004400' }, { prefix: '6912004500', label: 'Cups valued over $5.25 per dozen', code: '6912004500' }];
  const euMug = modelAnswer(['6912002990', '6912002390'], { tariff: 'eu', six: 0.6, ask: { digits: 8, options: [{ prefix: '69120029', label: 'Other', code: '6912002990' }, { prefix: '69120023', label: 'Stoneware', code: '6912002390' }] } });
  euMug.hsCode = { code: '6912002990', description: 'CERAMIC PRODUCTS > Other', descriptionJa: '陶磁製品' };
  setHtsModelForTest(fakeHtsModel([
    [/mug/i, byTariff(modelAnswer(['6912004400', '6912004500', '9503000073'], { six: 0.8, ask: { digits: 10, options: mugOptions } }), euMug)],
    [/block|toy/i, modelAnswer(['9503000073', '9503000071'])],
  ]));
  const html = '<!doctype html><html><head><title>Contract Page</title><meta name="description" content="Contract test page"></head>'
    + '<body><h1>Contract Page</h1><p>本文のテスト用ページです。リンクと本文を含みます。</p>'
    + '<p><a href="/next">次のページ</a></p></body></html>';
  page = Bun.serve({ port: 0, fetch: () => new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) });
  pageUrl = `http://127.0.0.1:${page.port}/`;
  prevAllowLocal = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
});

afterAll(() => {
  restoreFetch?.();
  setHtsModelForTest(undefined);
  page?.stop(true);
  if (prevAllowLocal === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllowLocal;
});

/** 手元のテスト用ページを読む依頼（名前・パス・本文・時間の上限） */
const PAGE_CASES: Array<[string, string, () => unknown, number]> = [
  ['scrape', '/scrape', () => ({ url: pageUrl, mode: 'fast', noCache: true }), 30_000],
  ['scrape batch', '/scrape/batch', () => ({ urls: [`${pageUrl}a`, `${pageUrl}b`], fastOnly: true, noCache: true }), 30_000],
  ['map', '/map', () => ({ url: pageUrl, limit: 10 }), 30_000],
  ['crawl', '/crawl', () => ({ url: pageUrl, maxPages: 2 }), 30_000],
  ['browser action', '/browser/action', () => ({ url: pageUrl, actions: [{ type: 'wait', ms: 50 }], extract: { markdown: true } }), 60_000],
];

const cases: Array<[string, 'GET' | 'POST', string, unknown?]> = [
  ['weather (GET)', 'GET', '/weather?city=%E5%B1%B1%E4%B8%AD%E6%B9%96&days=7'],
  ['weather (POST)', 'POST', '/weather', { city: '東京', days: 2 }],
  ['disaster warnings', 'POST', '/disaster/warnings', { city: '東京' }],
  ['earthquake', 'POST', '/disaster/earthquake', { limit: 2 }],
  ['road traffic by prefecture', 'POST', '/traffic/road', { pref: '東京都' }],
  ['road traffic by road', 'GET', '/traffic/road?road=%E6%9D%B1%E5%90%8D%E9%AB%98%E9%80%9F'],
  ['song search', 'POST', '/search/song', { query: 'アイドル', limit: 2 }],
  ['artist search', 'POST', '/search/artist', { query: 'YOASOBI', limit: 2 }],
  ['music search', 'POST', '/search/music', { query: 'YOASOBI', limit: 2 }],
  ['HTS verify', 'POST', '/trade/hs-verify', { hsCode: '9503.00.0073', productDescription: 'plastic toy car for children' }],
  ['HTS verify (EU)', 'POST', '/trade/hs-verify', { hsCode: '6912.00.29', productDescription: 'Stoneware coffee mug', tariff: 'eu' }],
  ['HTS predict', 'POST', '/trade/hs-predict', { productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', material: 'ceramic', foodContact: true }],
  ['HTS predict (EU)', 'POST', '/trade/hs-predict', { productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', tariff: 'eu' }],
  ['HTS predict (both)', 'POST', '/trade/hs-predict', { productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', material: 'ceramic', tariff: 'both' }],
  ['compliance', 'POST', '/trade/compliance', { productName: 'Wooden Building Blocks for Toddlers', description: 'Educational wooden puzzle block toy for children aged 3+.' }],
  ['compliance (EU)', 'POST', '/trade/compliance', { productName: 'Ceramic Coffee Mug', tariff: 'eu' }],
  ['compliance (both)', 'POST', '/trade/compliance', { productName: 'Ceramic Coffee Mug', tariff: 'both' }],
  ['EUDR check', 'POST', '/trade/eudr-check', { cnCode: '4419.90.00' }],
  ['EUDR check (coarse code)', 'POST', '/trade/eudr-check', { cnCode: '4012.90' }],
  ['GCC generate', 'POST', '/trade/gcc-generate', { items: [{ htsCode: '6109.90.10.07', productName: 'Adult Polyester T-Shirt', identifier: 'TEE-001', targetAge: 'adult', material: '100% polyester' }] }],
  ['health', 'GET', '/health'],
  ['detailed health', 'GET', '/health?detailed=true'],
  ['metrics', 'GET', '/metrics'],
];

describe('REST responses only contain keys declared in the OpenAPI 200 schema', () => {
  for (const [name, method, path, body] of cases) {
    test(name, async () => {
      expect(await undeclaredKeys(method, path, body)).toEqual([]);
    }, 30_000);
  }

  for (const [name, path, body, timeout] of PAGE_CASES) {
    test.skipIf(path === '/browser/action' && !resolveChromiumPath())(name, async () => {
      expect(await undeclaredKeys('POST', path, body())).toEqual([]);
    }, timeout);
  }
});

// ---- 上流が欠けた・失敗した形の応答（warnings・partial・needsVerification など）も、スキーマに載っている ----

/**
 * 公共データ・追跡の REST の入口（publicDataRoutes・trackingRoutes の表から数える）を、偽の上流で 1 回呼んで尋ねた上流を集め、
 * 上流を 1 つずつ、503・200 の関係ない HTML・200 の {}・200 の空の本文にして呼ぶ。200 で返った応答のキーが、OpenAPI の 200 の応答のスキーマに
 * 載っていること（欠けの知らせの欄を、スキーマに書き忘れない）。入口ごとに、下の FAILURE_CASES に依頼を書くか、NO_FAILURE_CASE に理由を書く
 */
const FAILURE_CASES: Record<string, Array<[string, unknown?]>> = {
  'POST /weather': [['/weather', { city: '東京', days: 2 }]],
  'GET /weather': [['/weather?city=%E6%9D%B1%E4%BA%AC&days=2']],
  'GET /weather/:city': [['/weather/%E6%9D%B1%E4%BA%AC']],
  'POST /disaster/warnings': [['/disaster/warnings', { city: '東京' }]],
  'POST /disaster/earthquake': [['/disaster/earthquake', { limit: 2 }]],
  'POST /traffic/road': [['/traffic/road', { pref: '東京都' }]],
  'GET /traffic/road': [['/traffic/road?road=%E6%9D%B1%E5%90%8D%E9%AB%98%E9%80%9F']],
  'GET /traffic/road/:pref': [['/traffic/road/%E6%9D%B1%E4%BA%AC%E9%83%BD']],
  'POST /gov/laws': [['/gov/laws', { keyword: '民法' }]],
  'POST /gov/law-text': [['/gov/law-text', { lawId: '129AC0000000089' }]],
  'POST /gov/diet-minutes': [['/gov/diet-minutes', { keyword: '予算' }]],
  'GET /gov/diet-minutes': [['/gov/diet-minutes?keyword=%E4%BA%88%E7%AE%97']],
  'POST /geo/elevation': [['/geo/elevation', { lat: 35.676, lon: 139.745 }], ['/geo/elevation', { address: '東京都千代田区永田町1-7-1' }]],
  'GET /geo/elevation': [['/geo/elevation?lat=35.676&lon=139.745']],
  // 施設の検索: 地名の座標化（Nominatim）・OpenPOI・住所の付与（住所の手元のデータの構築。POST だけ。GET は同じ処理で、構築が重い）
  'POST /geo/poi': [['/geo/poi', { query: 'カフェ', center: '原宿', withAddress: true, noCache: true }]],
  'GET /geo/poi': [['/geo/poi?query=%E3%82%AB%E3%83%95%E3%82%A7&lat=35.676&lon=139.745&noCache=true']],
  // 住所の 3 つは、呼ばれたときに住所の手元のデータを作る（アドレス・ベース・レジストリ・郵便番号・国土数値情報の取得）
  'POST /geo/postal-code': [['/geo/postal-code', { zipcode: '100-0014' }], ['/geo/postal-code', { address: '東京都千代田区永田町1-7-1' }]],
  'GET /geo/postal-code': [['/geo/postal-code?zipcode=1000014']],
  'POST /geo/address/normalize': [['/geo/address/normalize', { address: '東京都千代田区永田町1-7-1', compareAddress: '千代田区永田町一丁目7番1号' }]],
  'GET /geo/address/normalize': [['/geo/address/normalize?address=%E5%8C%97%E6%B5%B7%E9%81%93%E6%9C%AD%E5%B9%8C%E5%B8%82%E4%B8%AD%E5%A4%AE%E5%8C%BA%E5%8C%971%E6%9D%A1%E8%A5%BF2%E4%B8%81%E7%9B%AE']],
  'POST /geo/reverse': [['/geo/reverse', { lat: 35.676, lon: 139.745 }]],
  'GET /geo/reverse': [['/geo/reverse?lat=43.0614&lon=141.3539']],
  'POST /traffic/flight': [['/traffic/flight', { airport: '羽田' }]],
  'GET /traffic/flight': [['/traffic/flight?airport=%E7%BE%BD%E7%94%B0']],
  'GET /traffic/flight/:airport': [['/traffic/flight/%E7%BE%BD%E7%94%B0']],
  'POST /tracking': [['/tracking', { trackingNumber: '123456789012' }], ['/tracking', { trackingNumber: '123456789012', carrier: 'yamato' }]],
  'GET /tracking/:carrier/:number': [['/tracking/seino/123456789012']],
  'GET /tracking/:number': [['/tracking/123456789012']],
};
/** 失敗の形を確かめない入口: 200 の JSON の応答スキーマが無いもの（下の試験が確かめる）。上流を呼ばない入口も、FAILURE_CASES に挙げる */
const NO_FAILURE_CASE: Record<string, { path: string; why: string }> = {
  'GET /t/:carrier/:number': { path: '/t/sagawa/123456789012', why: '署名つきの HTML の表示ページ（JSON の応答ではない）' },
};
const dataRoutes = () => [...new Set([...publicDataRoutes.routes, ...trackingRoutes.routes].map((r) => `${r.method} ${r.path}`))];
const failureModes: Record<string, () => Response> = {
  '503': () => new Response('Service Unavailable', { status: 503 }),
  html: () => new Response('<!doctype html><html><head><title>メンテナンス中</title></head><body><p>ただいまメンテナンス中です。</p></body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  json: () => Response.json({}),
  empty: () => new Response(''),
};
/** 住所の手元のデータの作り物の取得元（千代田区・札幌市中央区。番地・地番・国土数値情報まで） */
const addressUp = sampleUpstream({ numbers: true, mlit: true });
/** OpenPOI の作り物（永田町の施設 1 件） */
const openPoi = (url: URL) => (url.hostname === 'api.openpoiapi.com' ? Response.json({ count: 1, results: [{ name: '作り物のカフェ', address: '東京都千代田区永田町1-7-1', lat: 35.676, lng: 139.745, category: 'cafe', licenses: ['ODbL'], attributions: ['作り物'] }] }) : undefined);
/** いま構築している住所のデータの一式（構築は 1 つずつ。その間の取得は、一式ごとにまとめて壊す） */
let buildingJob = '';
const dataUpstream = async (url: URL, init?: RequestInit) => externalApiFixtureResponse(url) ?? egov(url) ?? kokkai(url) ?? gsi(url) ?? transit(url) ?? openPoi(url)
  ?? (addressUp.routes.has(url.href) ? addressUp.fetchFn(url.href, init) : undefined) ?? carriers(url, init);

describe('上流が欠けた・失敗した形の REST の応答も、OpenAPI の 200 のスキーマに載っているキーだけを返す', () => {
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  let renderSpy: ReturnType<typeof spyOn<typeof browserTrack, 'renderTrackingPage'>>;
  let geocodeSpy: ReturnType<typeof spyOn<typeof geocoding, 'geocodeAddress'>>;
  let addressRoot = '';
  beforeEach(() => {
    addressRoot = mkdtempSync(join(tmpdir(), 'contract-address-'));
    fetchSpy = spyOn(globalThis, 'fetch');
    renderSpy = spyOn(browserTrack, 'renderTrackingPage').mockResolvedValue(undefined);
    // 共有の地名検索は Nominatim の前に 1 秒待つ。同じ作り方の、待たない地名検索で呼ぶ
    geocodeSpy = spyOn(geocoding, 'geocodeAddress').mockImplementation((query, options) => geocoding.createGeocoder({ sleep: async () => {} })(query, options));
  });
  afterEach(async () => {
    fetchSpy.mockRestore();
    renderSpy.mockRestore();
    geocodeSpy.mockRestore();
    resetFedexTokenForTest();
    clearCache();
    setAddressContextForTest(null);
    await settleAddressData();
    rmSync(addressRoot, { recursive: true, force: true });
  });

  test('公共データ・追跡の REST の入口は、どれも失敗の形の依頼があるか、無い理由がある（使われない項目も落ちる）', () => {
    const routes = dataRoutes();
    expect(routes.filter((r) => !(r in FAILURE_CASES) && !(r in NO_FAILURE_CASE))).toEqual([]);
    expect([...Object.keys(FAILURE_CASES), ...Object.keys(NO_FAILURE_CASE)].filter((r) => !routes.includes(r))).toEqual([]);
    // 確かめない理由（JSON でない）が本当か: OpenAPI に 200 の JSON の応答スキーマが無い
    expect(Object.entries(NO_FAILURE_CASE).filter(([route, { path }]) => responseSchema(route.split(' ')[0]!, path) !== undefined).map(([route]) => route)).toEqual([]);
  });

  test('上流を 1 つずつ壊した応答（200 のもの）のキーが、200 のスキーマに載っている', async () => {
    const undeclared: string[] = [];
    let checked = 0;
    for (const [route, requests] of Object.entries(FAILURE_CASES)) {
      const method = route.split(' ')[0] as 'GET' | 'POST';
      for (const [path, body] of requests) {
        const schema = responseSchema(method, path);
        expect({ route, schema: Boolean(schema) }).toEqual({ route, schema: true });
        const call = async (broken?: { key: string; mode: string }) => {
          const asked: string[] = [];
          fetchSpy.mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
            const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const key = buildingJob ? `address ${buildingJob}` : `${(init?.method ?? 'GET').toUpperCase()} ${raw}`;
            asked.push(key);
            if (broken?.key === key) return failureModes[broken.mode]();
            return (await dataUpstream(new URL(raw), init)) ?? new Response('no fixture', { status: 599 });
          }) as never);
          clearCache();
          resetFedexTokenForTest();
          // 住所の手元のデータは、回ごとに空から作る（取得元を壊した回の構築を、次の回に持ち越さない）。取得は、上の fetch を通す
          const viaFetch = Object.assign(new FakeUpstream(), { fetchFn: (url: string, init?: RequestInit) => globalThis.fetch(url, init) });
          const wrap = (inner: AddressBuilder): AddressBuilder => ({
            run: async (job) => {
              buildingJob = JSON.stringify(job);
              try {
                await inner.run(job);
              } finally {
                buildingJob = '';
              }
            },
          });
          setAddressContextForTest(createAddressContext(createTestAddressData(mkdtempSync(join(addressRoot, 'a-')), { up: viaFetch, wrap }).data));
          const res = await app.request(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
          const json = res.status === 200 ? await res.json() : undefined;
          await settleAddressData();
          return { asked, status: res.status, json };
        };
        const healthy = await call();
        expect({ route, path, status: healthy.status }).toEqual({ route, path, status: 200 });
        for (const missing of schemaMismatches(healthy.json, schema)) undeclared.push(`${route} (healthy): ${missing}`);
        // 住所の手元のデータは、構築の一式（job）ごとに、その取得をまとめて 503 で壊す。どの壊れ方も、その一式の構築の失敗（unavailable）になり、
        // 回ごとに空から作って重いため
        const keys = [...new Set(healthy.asked)];
        for (const key of keys) {
          const modes = key.startsWith('address ') ? ['503'] : Object.keys(failureModes);
          for (const mode of modes) {
            const broken = await call({ key, mode });
            if (broken.json === undefined) continue;
            checked++;
            for (const missing of schemaMismatches(broken.json, schema)) undeclared.push(`${route} (${mode} ${key.slice(0, 80)}): ${missing}`);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
    expect([...new Set(undeclared)]).toEqual([]);
  }, 60_000);
});

// ---- 検索・メディアの REST（7 回目の再監査 C N2・E 7）: ふつうの形と、欠けた形（partial）・失敗の形（throttled・failed）の応答のキー ----

/** 作り物の上流の、Yahoo の Web 検索の結果のページ（sw-Card の形） */
const serp = (items: Array<{ url: string; title: string }>) => `<html><head><title>検索結果 - Yahoo!検索</title></head><body>${items
  .map((i) => `<a href="${i.url}" class="sw-Card__titleInner"><br/><h3 class="t"><span>${i.title}</span></h3></a><p class="sw-Card__summary">${i.title} の概要です。</p>`).join('')}</body></html>`;
/** 日付の入った検索語（緩めた検索語の候補ができる。主の検索が失敗すると、緩めた検索語の答えが partial になる） */
const DATED = '作り物の話題 12月8日';
/** 同梱のバイナリの答え（ツールごと。欄の名前はバイナリの出す名前） */
const BINARY: Record<string, unknown> = {
  yahoo_image_search: { ok: true, provider: 'yahoo', vertical: 'image', query: 'q', page: 1, count: 1, next_page: 2, related_queries: [], items: [{ id: 'i1', title: '画像', source_url: 'https://example.com/p', source_site: 'example.com', file_format: 'jpeg', original: { url: 'https://example.com/o.jpg', width: 10, height: 10 }, thumbnail: { url: 'https://example.com/t.jpg' }, cached: { url: 'https://example.com/c.jpg' }, platform: 'web' }] },
  yahoo_video_search: { ok: true, provider: 'yahoo', vertical: 'video', query: 'q', page: 1, count: 1, items: [{ id: 'v1', title: '動画', url: 'https://www.example.com/v1', duration: '1:00', summary: '概要', thumbnail: 'https://example.com/t.jpg', upload_date: '1日前', uploader: '投稿者', platform: 'Example' }] },
  yahoo_news_search: { items: [{ title: 'ニュース', url: 'https://news.example.com/a', publisher: '作り物新聞', published_at: '2026-12-08T10:00:00+09:00', snippet: 'リード文' }] },
  yahoo_chiebukuro_search: { items: [{ title: '質問', url: 'https://chiebukuro.example.com/q', status: '解決済み', answer_count: 2, posted_at: '2026-12-01 10:00', updated_at: '2026-12-02 10:00', snippet: '回答の抜粋' }] },
  yahoo_suggest_keywords: { ok: true, provider: 'yahoo', vertical: 'suggest', query: 'q', count: 1, suggestions: [{ keyword: '作り物 候補', search_url: 'https://search.yahoo.co.jp/search?p=x' }] },
};
const REALTIME_ENTRY = { id: '1900000000000000001', screenName: 'someone', name: 'Someone', displayText: '作り物の話題の投稿', url: 'https://x.com/someone/status/1900000000000000001', createdAt: 1765180800, replyCount: 1, rtCount: 2, likesCount: 3, userUrl: 'https://x.com/someone', hashtags: ['作り物'] };
const png = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0]);

/** Web 検索の結果のページの答え方（何回目の問い合わせを失敗にするか） */
let serpMode: 'ok' | 'first-fails' | 'all-fail' | 'limited' = 'ok';
let serpCalls = 0;
function searchUpstream(url: URL): Answer {
  const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  if (url.hostname === 'search.yahoo.co.jp' && url.pathname === '/search') {
    serpCalls++;
    if (serpMode === 'limited') return new Response('Too Many Requests', { status: 429 });
    if (serpMode === 'all-fail' || (serpMode === 'first-fails' && serpCalls === 1)) return new Response('Service Unavailable', { status: 503 });
    return html(serp([1, 2, 3, 4].map((n) => ({ url: `https://site${n}.example/d${n}`, title: `作り物の話題 12月8日 その ${n}` }))));
  }
  if (url.hostname === 'search.yahoo.co.jp' && url.pathname.startsWith('/realtime/api/')) return Response.json({ timeline: { head: { totalResultsAvailable: 1 }, entry: [REALTIME_ENTRY] } });
  if (url.hostname === 'search.yahoo.co.jp' && url.pathname === '/realtime') return html('<div id="atkey"><a href="/realtime/search?p=x"><span>1</span><h1>作り物のトレンド</h1></a></div>');
  if (url.hostname === 'api.fxtwitter.com') return Response.json({ tweet: { id: url.pathname.split('/').at(-1), text: '作り物の投稿', author: { name: 'Someone', screen_name: 'someone' } } });
  if (/\.png$/.test(url.pathname)) return new Response(png(), { headers: { 'content-type': 'image/png' } });
  if (/\.example$/.test(url.hostname) || url.hostname.endsWith('example.com')) return html(`<html><head><title>結果のページ</title></head><body><p>${'作り物の話題の本文です。'.repeat(20)}</p></body></html>`);
  return transit(url) ?? externalApiFixtureResponse(url);
}

/** 経路ごとの依頼（同じ処理の別名の経路も、それぞれ挙げる）。setup は、その依頼の上流の答え方 */
type SearchCase = { name: string; body: unknown; setup?: () => void };
const web = (name: string, mode: typeof serpMode, body: Record<string, unknown> = {}): SearchCase => ({ name, body: { query: DATED, noCache: true, ...body }, setup: () => { serpMode = mode; } });
const deep: SearchCase[] = [{ name: 'deep', body: { query: DATED, noCache: true, scrapeContent: false } }];
const SEARCH_CASES: Record<string, SearchCase[]> = {
  'POST /search/web': [web('ふつう', 'ok'), web('主の検索が失敗して緩めた検索語の答え（partial）', 'first-fails'), web('どの経路も答えない（failed）', 'all-fail'), web('制限（throttled）', 'limited'), web('結果のページも読む（formats）', 'ok', { formats: ['markdown'], limit: 2 })],
  'POST /search/realtime': [{ name: 'realtime', body: { query: '作り物の話題', noCache: true } }],
  'POST /realtime': [{ name: 'realtime', body: { query: '作り物の話題', noCache: true } }],
  'POST /realtime/post': [{ name: 'post', body: { statusId: '1900000000000000002' } }],
  'POST /search/trend': [{ name: 'trend', body: {} }],
  'POST /search': deep,
  'POST /search/deep': deep,
  'POST /search/integrated': deep,
  'POST /deep-search': deep,
  'POST /search/image': [{ name: 'image', body: { query: '作り物' } }],
  'POST /search/video': [{ name: 'video', body: { query: '作り物' } }],
  'POST /search/news': [{ name: 'news', body: { query: '作り物' } }],
  'POST /search/chiebukuro': [{ name: 'chiebukuro', body: { query: '作り物' } }],
  'POST /search/suggest': [{ name: 'suggest', body: { query: '作り物' } }],
  'POST /transit/route': [{ name: 'transit', body: { from: '東京', to: '品川' } }],
  'POST /search/song': [{ name: 'song', body: { query: 'アイドル', limit: 2 } }],
  'POST /search/music/song': [{ name: 'song', body: { query: 'アイドル', limit: 2 } }],
  'POST /search/artist': [{ name: 'artist', body: { query: 'YOASOBI', limit: 2 } }],
  'POST /search/music/artist': [{ name: 'artist', body: { query: 'YOASOBI', limit: 2 } }],
  'POST /search/music': [{ name: 'music', body: { query: 'YOASOBI', limit: 2 } }],
  'POST /media/inspect-image': [{ name: 'image', body: { url: 'https://example.com/a.png' } }],
};

describe('検索・メディアの REST の応答（ふつう・欠けた形・失敗の形）も、OpenAPI の 200 のスキーマに載っているキーだけを返す', () => {
  const spies: Array<{ mockRestore(): void }> = [];
  beforeEach(() => {
    serpMode = 'ok';
    serpCalls = 0;
    clearCache();
    clearYahooSearchCache();
    yahoo.resetYahooBreaker();
    yahoo.resetYahooCallGate();
    yahoo.resetYahooWebPressure();
    const realStatic = httpFetcher.fetchWithSafeRedirects;
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string, ...rest: unknown[]) => {
      const answer = await searchUpstream(new URL(url));
      return answer ? { finalUrl: url, response: answer } : (realStatic as (...a: unknown[]) => unknown)(url, ...rest);
    }) as never));
    const realFetch = globalThis.fetch;
    spies.push(spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return (await searchUpstream(new URL(raw))) ?? realFetch(input, init);
    }) as never));
    spies.push(spyOn(yahoo, 'callYahooMcp').mockImplementation((async (tool: string) => {
      const answer = BINARY[tool];
      if (!answer) throw new Error(`作り物のバイナリに無いツール: ${tool}`);
      return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
    }) as never));
    // 検索語の間の待ち（混み具合の間隔）を 0 にする
    const snapshot = yahoo.yahooWebPressure.snapshot.bind(yahoo.yahooWebPressure);
    spies.push(spyOn(yahoo.yahooWebPressure, 'snapshot').mockImplementation(() => ({ ...snapshot(), spacingMs: 0 })));
  });
  afterEach(() => {
    for (const spy of spies.splice(0).reverse()) spy.mockRestore();
    clearCache();
    clearYahooSearchCache();
    yahoo.resetYahooBreaker();
    yahoo.resetYahooCallGate();
    yahoo.resetYahooWebPressure();
  });

  const searchMediaRoutes = () => [...new Set([...searchRoutes.routes, ...mediaRoutes.routes].map((r) => `${r.method} ${r.path}`))];

  test('検索・メディアの REST の入口のうち 200 の応答のスキーマがあるものは、どれも依頼を挙げている（使われない項目も落ちる）', () => {
    const routes = searchMediaRoutes().filter((r) => responseSchema(r.split(' ')[0]!, r.split(' ')[1]!) !== undefined);
    expect(routes.length).toBeGreaterThan(15);
    expect(routes.filter((r) => !(r in SEARCH_CASES))).toEqual([]);
    expect(Object.keys(SEARCH_CASES).filter((r) => !routes.includes(r))).toEqual([]);
  });

  test('応答のキーが、200 のスキーマに載っている（欠けた形・失敗の形も）', async () => {
    const undeclared: string[] = [];
    const shapes: string[] = [];
    for (const [route, cases] of Object.entries(SEARCH_CASES)) {
      const [method, path] = route.split(' ') as ['POST', string];
      const schema = responseSchema(method, path);
      for (const c of cases) {
        serpMode = 'ok';
        serpCalls = 0;
        clearCache();
        clearYahooSearchCache();
        yahoo.resetYahooBreaker();
        yahoo.resetYahooWebPressure();
        // Web 検索の代わりのバイナリは使わない（結果のページの答え方だけで、形を決める）
        if (path === '/search/web') yahoo.tripYahooBreaker();
        c.setup?.();
        const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c.body) });
        const json = (await res.json()) as Record<string, any>;
        expect({ route, name: c.name, status: res.status }).toEqual({ route, name: c.name, status: 200 });
        if (path === '/search/web') shapes.push(`${c.name}: ${['partial', 'failed', 'throttled'].filter((k) => json.data?.[k] === true).join(',') || '-'}`);
        for (const missing of schemaMismatches(json, schema)) undeclared.push(`${route} ${c.name}: ${missing}`);
      }
    }
    // 欠けた形・失敗の形が、本当にその形で返った（作り物の上流が崩れて、ふつうの形だけを確かめていないこと）
    expect(shapes).toEqual(['ふつう: -', '主の検索が失敗して緩めた検索語の答え（partial）: partial', 'どの経路も答えない（failed）: failed', '制限（throttled）: throttled', '結果のページも読む（formats）: -']);
    expect([...new Set(undeclared)]).toEqual([]);
  }, 60_000);
});

// ---- 上の表に無い入口（8 回目の再監査 E3）: システム・ツールの一覧・ウォッチ・CPSC と FDA・YouTube・SNS・国の情報 ----

/** 作り物の YouTube の動画（字幕つき）とチャンネル */
const YT_VIDEO = {
  playabilityStatus: { status: 'OK' },
  videoDetails: { videoId: 'schemaVid01', title: '作り物の動画', lengthSeconds: '60', author: '作り物の局', shortDescription: '説明' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=schemaVid01&lang=ja', languageCode: 'ja' }] } },
};
const YT_CHANNEL = `UC${'d'.repeat(22)}`;
const YT_FEED = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">'
  + '<title>作り物の局</title><entry><yt:videoId>schemaVid01</yt:videoId><title>作り物の動画</title><published>2026-01-01T00:00:00+00:00</published>'
  + '<media:group><media:description>説明</media:description></media:group></entry></feed>';
const THREADS_POST = 'https://www.threads.com/@someone/post/ABC';
function otherUpstream(url: URL): Answer {
  const html = (body: string, head = '') => new Response(`<html><head><title>作り物</title>${head}</head><body>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  if (url.hostname === 'www.youtube.com') {
    if (url.pathname === '/youtubei/v1/player') return Response.json(YT_VIDEO);
    if (url.pathname === '/watch') return html(`<script>var ytInitialPlayerResponse = ${JSON.stringify({ ...YT_VIDEO, microformat: { playerMicroformatRenderer: { publishDate: '2026-01-01' } } })};</script>`);
    if (url.pathname === '/api/timedtext') return Response.json({ events: [{ tStartMs: 0, segs: [{ utf8: '字幕の文です' }] }] });
    if (url.pathname === '/feeds/videos.xml') return new Response(YT_FEED, { headers: { 'content-type': 'application/atom+xml' } });
  }
  if (url.hostname === 'search.yahoo.co.jp' && url.pathname === '/search') return html(serp([{ url: THREADS_POST, title: '作り物の投稿' }]));
  // 投稿の本文は og の欄から読む（静的な取得で読めると、ブラウザを開かない）
  if (url.hostname === 'www.threads.com') return html('<p>投稿</p>', `<meta property="og:title" content="someone (@someone) on Threads"><meta property="og:description" content="作り物の投稿の本文です"><meta property="og:url" content="${THREADS_POST}">`);
  return externalApiFixtureResponse(url);
}

/** 前の行の答え（キーは OTHER_CASES の入口。ウォッチ・国の情報の id を、あとの行が使う） */
type Got = Record<string, any>;
/**
 * 上の表（cases・PAGE_CASES・FAILURE_CASES・SEARCH_CASES）に無い入口の依頼。上から順に呼ぶ。入口は OpenAPI の書き方（{id} の形）。
 * ウォッチは手元のテスト用ページを見張る（取得は本物の経路）
 */
const OTHER_CASES: Array<[op: string, path: (got: Got) => string, body?: (got: Got) => unknown]> = [
  ['GET /', () => '/'],
  ['POST /cache/clear', () => '/cache/clear', () => ({})],
  ['GET /tools', () => '/tools'],
  ['GET /tools/{name}', () => '/tools/scrape'],
  ['POST /watch/register', () => '/watch/register', () => ({ url: pageUrl, title: '作り物のウォッチ' })],
  ['POST /watch/check', () => '/watch/check', (got) => ({ id: got['POST /watch/register'].target.id })],
  ['POST /watch/check', () => '/watch/check', () => ({})],
  ['GET /watch/list', () => '/watch/list'],
  ['DELETE /watch/{id}', (got) => `/watch/${got['POST /watch/register'].target.id}`],
  ['POST /trade/cpsc-check', () => '/trade/cpsc-check', () => ({ htsCode: '9503000073', targetAge: 'child' })],
  ['POST /trade/fda-check', () => '/trade/fda-check', () => ({ htsCode: '3004900000' })],
  ['POST /trade/eudr-check', () => '/trade/eudr-check', () => ({ cnCode: '4419.90.00' })],
  ['POST /trade/eudr-check', () => '/trade/eudr-check', () => ({ cnCode: '4012.90' })],
  ['POST /trade/eudr-check', () => '/trade/eudr-check', () => ({ cnCode: '2101.11.00' })],
  ['POST /trade/eudr-check', () => '/trade/eudr-check', () => ({ cnCode: '6912.00.29' })],
  ['POST /youtube/transcript', () => '/youtube/transcript', () => ({ url: 'schemaVid01', noCache: true })],
  ['POST /youtube/channel', () => '/youtube/channel', () => ({ url: YT_CHANNEL, noCache: true })],
  ['POST /social/search', () => '/social/search', () => ({ platform: 'threads', query: '作り物' })],
  ['POST /social/fetch', () => '/social/fetch', () => ({ url: THREADS_POST })],
  ['POST /intelligence/country', () => '/intelligence/country', () => ({ region: 'JP', noCache: true })],
  ['GET /intelligence/context/{contextId}', (got) => `/intelligence/context/${got['POST /intelligence/country'].contextId}`],
  ['GET /intelligence/context/{contextId}/evidence', (got) => `/intelligence/context/${got['POST /intelligence/country'].contextId}/evidence`],
];
/** どの表からも呼ばない入口（200 の JSON のスキーマがあるもの）と、その理由 */
const NOT_CALLED: Record<string, string> = {
  'POST /action': '/browser/action と同じ処理（handleBrowserAction）の別名。ブラウザをもう一度開かない',
};

describe('ほかの REST の入口の応答も、OpenAPI の 200 のスキーマに合う', () => {
  const spies: Array<{ mockRestore(): void }> = [];
  let watchId: string | undefined;
  const resetYahoo = () => {
    clearCache();
    clearYahooSearchCache();
    yahoo.resetYahooBreaker();
    yahoo.resetYahooCallGate();
    yahoo.resetYahooWebPressure();
  };
  beforeEach(() => {
    resetYahoo();
    const realStatic = httpFetcher.fetchWithSafeRedirects;
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string, ...rest: unknown[]) => {
      const answer = await otherUpstream(new URL(url));
      return answer ? { finalUrl: url, response: answer } : (realStatic as (...a: unknown[]) => unknown)(url, ...rest);
    }) as never));
    const realFetch = globalThis.fetch;
    spies.push(spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return (await otherUpstream(new URL(raw))) ?? realFetch(input, init);
    }) as never));
    const snapshot = yahoo.yahooWebPressure.snapshot.bind(yahoo.yahooWebPressure);
    spies.push(spyOn(yahoo.yahooWebPressure, 'snapshot').mockImplementation(() => ({ ...snapshot(), spacingMs: 0 })));
  });
  afterEach(() => {
    for (const spy of spies.splice(0).reverse()) spy.mockRestore();
    // 途中で落ちても、登録したウォッチを残さない
    if (watchId) deleteWatchTarget(watchId, 'legacy');
    watchId = undefined;
    resetYahoo();
  });

  test('200 の JSON のスキーマがある入口は、どれもどこかの表で呼ぶか、呼ばない理由がある（使われない項目も落ちる）', () => {
    const ops = Object.entries<any>(doc.paths).flatMap(([template, item]) => Object.entries<any>(item)
      .filter(([, op]) => op?.responses?.['200']?.content?.['application/json']?.schema)
      .map(([method]) => `${method.toUpperCase()} ${template}`));
    const called = new Set([
      ...cases.map(([, method, path]) => `${method} ${templateOf(path)}`),
      ...PAGE_CASES.map(([, path]) => `POST ${templateOf(path)}`),
      ...Object.entries(FAILURE_CASES).flatMap(([route, requests]) => requests.map(([path]) => `${route.split(' ')[0]} ${templateOf(path)}`)),
      ...Object.keys(SEARCH_CASES).map((route) => `POST ${templateOf(route.split(' ')[1]!)}`),
      ...OTHER_CASES.map(([op]) => op),
    ]);
    expect(ops.length).toBeGreaterThan(70);
    expect(ops.filter((op) => !called.has(op) && !(op in NOT_CALLED))).toEqual([]);
    expect([...called, ...Object.keys(NOT_CALLED)].filter((op) => !ops.includes(op))).toEqual([]);
    expect(Object.keys(NOT_CALLED).filter((op) => called.has(op))).toEqual([]);
  });

  test('応答の値とキーが、200 のスキーマに合う', async () => {
    const got: Got = {};
    const mismatches: string[] = [];
    for (const [op, pathOf, bodyOf] of OTHER_CASES) {
      const [method, template] = op.split(' ') as ['GET' | 'POST' | 'DELETE', string];
      const path = pathOf(got);
      const body = bodyOf?.(got);
      expect({ op, template: templateOf(path) }).toEqual({ op, template });
      const res = await app.request(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      const json = await res.json();
      expect({ op, status: res.status }).toEqual({ op, status: 200 });
      got[op] = json;
      if (op === 'POST /watch/register') watchId = (json as Got).target?.id;
      if (op === 'DELETE /watch/{id}') watchId = undefined;
      for (const m of schemaMismatches(json, responseSchema(method, path))) mismatches.push(`${op}: ${m}`);
    }
    expect([...new Set(mismatches)]).toEqual([]);
  }, 60_000);
});
