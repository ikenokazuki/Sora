// REST の実際の応答のキー（入れ子も含む）が、OpenAPI の 200 応答スキーマに載っているかを確かめる。
// 外部 API は固定応答（test_fixtures/external_apis.ts）、本文取得は手元のテスト用ページで動かす。
// 応答にスキーマに無い項目が増えたら（重複項目や書き忘れ）ここで落ちる。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { app } from './index.js';
import { clearCache } from './cache.js';
import { publicDataRoutes } from './routes/public_data.js';
import { trackingRoutes } from './routes/tracking.js';
import * as geocoding from './services/geocoding.js';
import * as browserTrack from './services/tracking/carriers/browser_track.js';
import { resetFedexTokenForTest } from './services/tracking/carriers/fedex.js';
import { carriers, egov, gsi, kokkai, transit } from './test_fixtures/data_upstreams.js';
import { externalApiFixtureResponse } from './test_fixtures/external_apis.js';
import { generateOpenApiDocument } from './types.js';
import { resolveChromiumPath } from './browser_engine.js';
import { installExternalApiFixtures } from './test_fixtures/external_apis.js';
import { fakeHtsModel, modelAnswer } from './test_fixtures/hts_model.js';
import { setHtsModelForTest } from './services/hts_model.js';
import { missingExampleKeys } from '../scripts/schema-notation/readme_examples.js';

const doc: any = generateOpenApiDocument();

function responseSchema(method: string, path: string): any {
  const bare = path.split('?')[0];
  const template = Object.keys(doc.paths).find((t) => new RegExp(`^${t.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(bare));
  return template ? doc.paths[template][method.toLowerCase()]?.responses?.['200']?.content?.['application/json']?.schema : undefined;
}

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
    out.push(...missingExampleKeys(await res.json(), schema).map((key) => `${call}: ${key}`));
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
  setHtsModelForTest(fakeHtsModel([
    [/mug/i, modelAnswer(['6912004400', '6912004500', '9503000073'], { six: 0.8, ask: { digits: 10, options: mugOptions } })],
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

describe('REST responses only contain keys declared in the OpenAPI 200 schema', () => {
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
    ['HTS verify', 'POST', '/trade/hts-verify', { htsCode: '9503.00.0073', productDescription: 'plastic toy car for children' }],
    ['HTS predict', 'POST', '/trade/hts-predict', { productName: 'Ceramic Coffee Mug', description: 'Stoneware coffee mug for kitchen use', material: 'ceramic', foodContact: true }],
    ['compliance', 'POST', '/trade/compliance', { productName: 'Wooden Building Blocks for Toddlers', description: 'Educational wooden puzzle block toy for children aged 3+.' }],
    ['GCC generate', 'POST', '/trade/gcc-generate', { items: [{ htsCode: '6109.90.10.07', productName: 'Adult Polyester T-Shirt', identifier: 'TEE-001', targetAge: 'adult', material: '100% polyester' }] }],
    ['health', 'GET', '/health'],
    ['detailed health', 'GET', '/health?detailed=true'],
    ['metrics', 'GET', '/metrics'],
  ];
  for (const [name, method, path, body] of cases) {
    test(name, async () => {
      expect(await undeclaredKeys(method, path, body)).toEqual([]);
    }, 30_000);
  }

  test('scrape', async () => {
    expect(await undeclaredKeys('POST', '/scrape', { url: pageUrl, mode: 'fast', noCache: true })).toEqual([]);
  }, 30_000);

  test('scrape batch', async () => {
    expect(await undeclaredKeys('POST', '/scrape/batch', { urls: [`${pageUrl}a`, `${pageUrl}b`], fastOnly: true, noCache: true })).toEqual([]);
  }, 30_000);

  test('map', async () => {
    expect(await undeclaredKeys('POST', '/map', { url: pageUrl, limit: 10 })).toEqual([]);
  }, 30_000);

  test('crawl', async () => {
    expect(await undeclaredKeys('POST', '/crawl', { url: pageUrl, maxPages: 2 })).toEqual([]);
  }, 30_000);

  test.skipIf(!resolveChromiumPath())('browser action', async () => {
    expect(await undeclaredKeys('POST', '/browser/action', { url: pageUrl, actions: [{ type: 'wait', ms: 50 }], extract: { markdown: true } })).toEqual([]);
  }, 60_000);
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
  'POST /traffic/flight': [['/traffic/flight', { airport: '羽田' }]],
  'GET /traffic/flight': [['/traffic/flight?airport=%E7%BE%BD%E7%94%B0']],
  'GET /traffic/flight/:airport': [['/traffic/flight/%E7%BE%BD%E7%94%B0']],
  'POST /tracking': [['/tracking', { trackingNumber: '123456789012' }], ['/tracking', { trackingNumber: '123456789012', carrier: 'yamato' }]],
  'GET /tracking/:carrier/:number': [['/tracking/seino/123456789012']],
  'GET /tracking/:number': [['/tracking/123456789012']],
};
const NO_FAILURE_CASE: Record<string, string> = {
  'POST /geo/poi': '施設の検索は、住所の手元のデータ（address_context）を使う。試験では作らない（住所の試験が受け持つ）',
  'GET /geo/poi': '同上',
  'POST /geo/postal-code': '郵便番号は、住所の手元のデータだけで答える（上流が無い）',
  'GET /geo/postal-code': '同上',
  'POST /geo/address/normalize': '住所の正規化は、住所の手元のデータだけで答える（上流が無い）',
  'GET /geo/address/normalize': '同上',
  'POST /geo/reverse': '逆ジオコーディングは、住所の手元のデータだけで答える（上流が無い）',
  'GET /geo/reverse': '同上',
  'GET /t/:carrier/:number': '署名つきの HTML の表示ページ（JSON の応答ではない）',
};
const dataRoutes = () => [...new Set([...publicDataRoutes.routes, ...trackingRoutes.routes].map((r) => `${r.method} ${r.path}`))];
const failureModes: Record<string, () => Response> = {
  '503': () => new Response('Service Unavailable', { status: 503 }),
  html: () => new Response('<!doctype html><html><head><title>メンテナンス中</title></head><body><p>ただいまメンテナンス中です。</p></body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  json: () => Response.json({}),
  empty: () => new Response(''),
};
const dataUpstream = (url: URL, init?: RequestInit) => externalApiFixtureResponse(url) ?? egov(url) ?? kokkai(url) ?? gsi(url) ?? transit(url) ?? carriers(url, init);

describe('上流が欠けた・失敗した形の REST の応答も、OpenAPI の 200 のスキーマに載っているキーだけを返す', () => {
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  let renderSpy: ReturnType<typeof spyOn<typeof browserTrack, 'renderTrackingPage'>>;
  let geocodeSpy: ReturnType<typeof spyOn<typeof geocoding, 'geocodeAddress'>>;
  beforeEach(() => {
    fetchSpy = spyOn(globalThis, 'fetch');
    renderSpy = spyOn(browserTrack, 'renderTrackingPage').mockResolvedValue(undefined);
    // 共有の地名検索は Nominatim の前に 1 秒待つ。同じ作り方の、待たない地名検索で呼ぶ
    geocodeSpy = spyOn(geocoding, 'geocodeAddress').mockImplementation((query, options) => geocoding.createGeocoder({ sleep: async () => {} })(query, options));
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    renderSpy.mockRestore();
    geocodeSpy.mockRestore();
    resetFedexTokenForTest();
    clearCache();
  });

  test('公共データ・追跡の REST の入口は、どれも失敗の形の依頼があるか、無い理由がある（使われない項目も落ちる）', () => {
    const routes = dataRoutes();
    expect(routes.filter((r) => !(r in FAILURE_CASES) && !(r in NO_FAILURE_CASE))).toEqual([]);
    expect([...Object.keys(FAILURE_CASES), ...Object.keys(NO_FAILURE_CASE)].filter((r) => !routes.includes(r))).toEqual([]);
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
            const key = `${(init?.method ?? 'GET').toUpperCase()} ${raw}`;
            asked.push(key);
            if (broken?.key === key) return failureModes[broken.mode]();
            return (await dataUpstream(new URL(raw), init)) ?? new Response('no fixture', { status: 599 });
          }) as never);
          clearCache();
          resetFedexTokenForTest();
          const res = await app.request(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
          return { asked, status: res.status, json: res.status === 200 ? await res.json() : undefined };
        };
        const healthy = await call();
        expect({ route, path, status: healthy.status }).toEqual({ route, path, status: 200 });
        for (const key of [...new Set(healthy.asked)]) {
          for (const mode of Object.keys(failureModes)) {
            const broken = await call({ key, mode });
            if (broken.json === undefined) continue;
            checked++;
            for (const missing of missingExampleKeys(broken.json, schema)) undeclared.push(`${route} (${mode} ${key.slice(0, 80)}): ${missing}`);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
    expect([...new Set(undeclared)]).toEqual([]);
  }, 60_000);
});
