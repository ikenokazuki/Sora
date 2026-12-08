import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import ts from 'typescript';
import * as cacheModule from './cache.js';
import { CACHE_TTL_EMPTY, clearCache } from './cache.js';
import { DATA_CACHE_SWEEP_SCOPE } from './test_fixtures/data_cache_scope.js';
import { externalApiFixtureResponse } from './test_fixtures/external_apis.js';
import { PROVIDER_UPSTREAMS } from './test_fixtures/country_intel_upstreams.js';
import { searchDietMinutes, getLawData, searchLaws } from './services/gov.js';
import { fetchElevationAndCoordinates, fetchRecentEarthquakes, fetchWeatherWarnings } from './services/disaster.js';
import { fetchFlightStatus, fetchRoadTraffic } from './services/traffic.js';
import { fetchWeatherForecast, searchTransitRoute } from './services/life.js';
import { createGeocoder } from './services/geocoding.js';
import { ALL_CARRIER_ADAPTERS, trackPackage } from './services/tracking/index.js';
import * as browserTrack from './services/tracking/carriers/browser_track.js';
import type { ProviderCache, ProviderResult } from './services/country_intel/provider_registry.js';
import { resetProviderHttpState } from './services/country_intel/provider_http.js';
import { researchCountryContext } from './services/country_intel/report.js';
import lawDataFixture from './test_fixtures/egov_law_data_synthetic.json';
import { publicDataRoutes } from './routes/public_data.js';

/**
 * 種類の検査「取得の失敗・欠けた結果を、完全な結果としてキャッシュに入れる」（再監査 3〜5 回目）。
 * DATA_CACHE_SWEEP_SCOPE のファイルのキャッシュの書き込み（setToCache・setToTenantCache・dbSetCache・〜cache.set）を構文木で全部数え、
 * どの書き込みも、下の SITES の項目（ファイルと囲む関数）に対応させる（項目の無い書き込み・書き込みの無い項目で落ちる）。
 * 項目の場面ごとに、公開の関数を偽の上流で呼ぶ。まず全部が正しく答える回で、尋ねる上流（メソッドと URL）を集め、
 * 上流を 1 つずつ、503・時間切れ・200 の関係ない HTML にして呼び、上流を直してもう一度呼ぶ。2 回目は、壊した上流にもう一度尋ねること。
 * 尋ねずにキャッシュから返すのは、壊した回の答えが全部正しい回と同じだったときか、そのキャッシュの期限が CACHE_TTL_EMPTY 以下で、
 * 壊した回の結果に欠けの印（warnings など）があるときだけ
 */

type Mode = '503' | 'timeout' | 'html';
const MODES: Mode[] = ['503', 'timeout', 'html'];
type Answer = Response | Promise<Response> | undefined;

interface Scenario {
  name: string;
  /** 公開の関数を 1 回呼ぶ（上流は globalThis.fetch か、渡す fetch を通る） */
  call(fetch: (url: string, init?: RequestInit) => Promise<Response>): Promise<unknown>;
  /** 上流の正しい答え（無い URL は undefined） */
  healthy(url: URL, init?: RequestInit): Answer;
  /** 欠けの印（結果を見て、欠けていると呼び出し元に分かるか） */
  marked(result: unknown): boolean;
  /** 場面の前に設定し、戻す関数を返す（資格情報の環境変数など） */
  setup?(): () => void;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const never = () => false;
/** 比べるときに外す、呼ぶたびに変わる欄 */
const VOLATILE = new Set(['fetchedAt', 'cached', 'cachedAt', 'ageSeconds', 'startedAt', 'finishedAt', 'latencyMs', 'retrievedAt']);
const stable = (value: unknown) => JSON.stringify(value, (key, v) => (VOLATILE.has(key) ? undefined : v));
const has = (value: unknown, key: string) => Boolean((value as Record<string, unknown[] | undefined> | null)?.[key]?.length);

// ---- 上流の正しい答え（形は各 API の実際の応答に合わせ、中身は最小限） ----

const lawItem = (id: string, title: string) => ({ law_info: { law_id: id, law_num: '明治二十九年法律第八十九号', promulgation_date: '1896-04-27', law_type: 'Act' }, revision_info: { law_title: title, category: '民事' } });

function egov(url: URL): Answer {
  if (url.hostname !== 'laws.e-gov.go.jp') return undefined;
  if (url.pathname.startsWith('/api/2/law_data/')) return json(lawDataFixture);
  const keyword = url.searchParams.get('keyword') ?? url.searchParams.get('law_title') ?? '';
  // e-Gov は 0 件のとき 404 を返す。正規化した条数（第十四条）は 0 件にして、元の語の検索まで進める
  if (keyword === '第十四条' || url.searchParams.has('law_title') && keyword !== '民法') return json({ code: '404001', message: '取得結果が０件です。' }, 404);
  if (url.pathname === '/api/2/keyword') return json({ total_count: 1, items: [lawItem('129AC0000000089', '民法施行法')] });
  if (url.pathname === '/api/2/laws') return json({ total_count: 1, laws: [lawItem('129AC0000000089X', '民法')] });
  return undefined;
}

function kokkai(url: URL): Answer {
  if (url.hostname !== 'kokkai.ndl.go.jp') return undefined;
  return json({ numberOfRecords: 1, speechRecord: [{ speechID: 's1', nameOfHouse: '衆議院', nameOfMeeting: '予算委員会', date: '2026-11-01', speaker: '議員', speech: '予算について', speechURL: 'https://kokkai.ndl.go.jp/txt/s1' }] });
}

function gsi(url: URL): Answer {
  if (url.hostname === 'cyberjapandata2.gsi.go.jp') return json({ elevation: 12.3, hsrc: '5m（レーザ）' });
  if (url.hostname === 'msearch.gsi.go.jp') {
    // 「架空」の地名は国土地理院にだけある（Nominatim は該当なし）
    return json([{ geometry: { coordinates: [139.745, 35.676] }, properties: { title: '東京都千代田区永田町一丁目' } }]);
  }
  if (url.hostname === 'nominatim.openstreetmap.org') {
    return json(url.searchParams.get('q')?.includes('架空') ? [] : [{ display_name: '原宿, 渋谷区, 東京都', lat: '35.670', lon: '139.702', address: { 'ISO3166-2-lvl4': 'JP-13' } }]);
  }
  return undefined;
}

function transit(url: URL): Answer {
  if (url.hostname !== 'transit.yahoo.co.jp') return undefined;
  if (url.pathname.startsWith('/diainfo/flight/')) {
    const nextData = { props: { pageProps: { updateTimeText: '12月6日 10時00分 時点', diainfoAirportParam: { domesticDepature: { diainfo: [{ diaTime: '10:00', changeTime: '10:00', letterCode: 'JL', flightNumber: '101', airlineName: '日本航空', depatureName: '大阪(伊丹)', displayStatus: '出発済み' }] } } } } };
    return html(`<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`);
  }
  return html('<html><body><div class="routeList"><div class="route"><div class="summary"><span class="time">10:00→10:30 30分</span><span class="transfer">乗換 0回</span><span class="fare">200円</span></div><div class="section"><span class="lineName">JR山手線</span></div></div></div></body></html>');
}

const SAGAWA_FLIGHT = `0:{"a":"$@1","q":"","i":false,"b":"build"}\n1:${JSON.stringify({ ok: true, results: [{ trackingNumber: '123456789012', status: '輸送中', messageLines: [], dateLines: [], shippedDate: '2026年12月01日', pickupOffice: null, deliveryOffice: null, packageCount: '1個', history: [{ status: '↓集荷', date: '12/01 16:37', office: '渋谷営業所' }] }] })}\n`;

function carriers(url: URL, init?: RequestInit): Answer {
  switch (url.hostname) {
    case 'toi.kuronekoyamato.co.jp':
      // ヤマトは「該当なし」、佐川は荷物あり（自動判別は佐川に決まる）
      return html('<div class="tracking-invoice-block-state-title">伝票番号誤り</div><div class="tracking-invoice-block-state-summary">お問い合わせ番号が誤っています</div>');
    case 'e-customer.sagawa-exp.co.jp':
      return new Response(SAGAWA_FLIGHT, { headers: { 'content-type': 'text/x-component' } });
    case 'trackings.post.japanpost.jp':
      return html('<table summary="照会結果"><tr><td>x</td></tr></table><table summary="履歴情報"><tr><th>状態発生日</th><th>配送履歴</th></tr><tr><td>2026/12/01 10:00</td><td>引受</td><td></td><td>東京中央郵便局</td><td>東京都</td></tr></table>');
    case 'track.seino.co.jp':
    case 'corp.fukutsu.co.jp':
      return html('<table><tr><td>2026/12/01</td><td>発送</td><td>東京支店</td></tr></table>');
    case 'api-eu.dhl.com':
      return json({ shipments: [{ id: '1234567890', status: { statusCode: 'transit', description: 'In transit' }, events: [{ timestamp: '2026-12-01T10:00:00', description: 'Processed', location: { address: { addressLocality: 'Leipzig' } } }] }] });
    case 'apis.fedex.com':
      if (url.pathname === '/oauth/token') return json({ access_token: 'fixture-token', expires_in: 3600 });
      return json({ output: { completeTrackResults: [{ trackResults: [{ latestStatusDetail: { description: 'In transit' }, scanEvents: [{ date: '2026-12-01T10:00:00Z', eventDescription: 'Departed', scanLocation: { city: 'Memphis' } }] }] }] } });
    case 'onlinetools.ups.com':
      if (url.pathname.startsWith('/security/')) return json({ access_token: 'fixture-token' });
      return json({ trackResponse: { shipment: [{ package: [{ currentStatus: { description: 'In Transit' }, activity: [{ date: '20261201', time: '100000', status: { description: 'Departed' }, location: { address: { city: 'Louisville' } } }] }] }] } });
  }
  void init;
  return undefined;
}

/** 環境変数を入れ、戻す関数を返す */
function withEnv(values: Record<string, string>): () => void {
  const before = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  return () => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

const CARRIER_ENV: Record<string, Record<string, string>> = {
  ups: { SORA_TRACKING_UPS_CLIENT_ID: 'id', SORA_TRACKING_UPS_CLIENT_SECRET: 'secret' },
  fedex: { SORA_TRACKING_FEDEX_CLIENT_ID: 'id', SORA_TRACKING_FEDEX_CLIENT_SECRET: 'secret' },
  dhl: { SORA_TRACKING_DHL_API_KEY: 'key' },
};
const TRACKING_NUMBER: Record<string, string> = { ups: '1Z999AA10123456784', dhl: '1234567890' };

// ---- 場面 ----

const lawSearch = (keyword: string): Scenario => ({
  name: `searchLaws ${keyword}`, call: () => searchLaws({ keyword }), healthy: egov, marked: (r) => has(r, 'warnings'),
});
const quakes: Scenario = {
  name: 'fetchRecentEarthquakes', call: () => fetchRecentEarthquakes({ limit: 2 }), healthy: (url) => externalApiFixtureResponse(url),
  // 気象庁が使えないときの P2P 地震情報（source: p2pquake）と、詳細の取れない地震（津波の有無は不明）は、1 分だけ残す
  marked: (r) => (r as { earthquakes: Array<{ source: string; tsunami: string }> }).earthquakes.some((e) => e.source === 'p2pquake' || e.tsunami.includes('詳細を取得できませんでした')),
};
const elevation = (where: { address?: string; lat?: number; lon?: number }): Scenario => ({
  name: `fetchElevationAndCoordinates ${where.address ?? 'lat/lon'}`, call: () => fetchElevationAndCoordinates(where), healthy: gsi,
  marked: (r) => (r as { needsVerification?: boolean }).needsVerification === true,
});
const geocode = (query: string): Scenario => ({
  name: `createGeocoder ${query}`, call: () => createGeocoder({ sleep: async () => {}, local: async () => null })(query), healthy: gsi,
  marked: (r) => (r as { needsVerification?: boolean }).needsVerification === true,
});
const tracking = (carrier: string): Scenario => ({
  name: `trackPackage ${carrier}`,
  call: () => trackPackage({ trackingNumber: TRACKING_NUMBER[carrier] ?? '123456789012', carrier: carrier as never }),
  healthy: carriers,
  // 荷物の証拠（strong）の無い結果（not_found・unknown・weak）は verification で、照会できなかった候補が残る自動判別は resolvedCarrier.confidence で返す
  marked: (r) => {
    const { verification, resolvedCarrier } = r as { verification?: { level?: string }; resolvedCarrier?: { confidence?: string } };
    return verification?.level !== 'strong' || resolvedCarrier?.confidence === 'weak';
  },
  setup: () => withEnv(CARRIER_ENV[carrier] ?? {}),
});

/** 提供元の共有キャッシュ（DB の代わり）。書き込みの期限と、読み出しで当たったキーを記録に残す */
const providerStore = new Map<string, { value: ProviderResult; expiresAt: number }>();
const providerCache: ProviderCache = {
  get(key) {
    const entry = providerStore.get(key);
    if (!entry || entry.expiresAt <= Date.now()) return undefined;
    record.hits.add(key);
    return entry;
  },
  set(key, value, ttlSeconds) {
    providerStore.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    record.writes.set(key, ttlSeconds * 1000);
  },
};
const provider = (id: string): Scenario => {
  const fixture = PROVIDER_UPSTREAMS[id];
  return {
    name: `provider ${id}`,
    async call(fetch) {
      if (fixture.systemTime) setSystemTime(new Date(fixture.systemTime));
      try {
        resetProviderHttpState();
        // 提供元が返した結果（項目まで）も残す（退避先の答えが、正しい回と同じかを比べる）
        const base = fixture.create(fetch);
        let result: ProviderResult | undefined;
        const report = await researchCountryContext(fixture.request as never, {
          providers: [{ ...base, run: async (input, signal) => (result = await base.run(input, signal)) }],
          cache: providerCache, tenantId: 'legacy', ...(fixture.sources ? { sources: fixture.sources } : {}),
        });
        return { run: report.providerCoverage.find((run) => run.provider === id), result };
      } finally {
        setSystemTime();
      }
    },
    healthy: (url, init) => fixture.healthy(url.protocol === 'http:' || url.protocol === 'https:' ? url.href : decodeURIComponent(url.href), init),
    marked: (r) => {
      const run = (r as { run?: { status?: string } }).run;
      return run?.status !== 'success' || has(run, 'gaps');
    },
  };
};

/** 「ファイル 囲む関数」→ その関数のキャッシュの書き込みの数と、書き込みを通る場面（または、書き込みが決めごとを持たない理由） */
const SITES: Record<string, { sites: number; scenarios: Scenario[] } | { sites: number; adapter: string }> = {
  'src/services/gov.ts searchLaws': { sites: 1, scenarios: [lawSearch('民法'), lawSearch('第14条')] },
  'src/services/gov.ts getLawData': { sites: 1, scenarios: [{ name: 'getLawData', call: () => getLawData({ lawId: '129AC0000000089' }), healthy: egov, marked: never }] },
  'src/services/gov.ts searchDietMinutes': { sites: 1, scenarios: [{ name: 'searchDietMinutes', call: () => searchDietMinutes({ keyword: '予算' }), healthy: kokkai, marked: never }] },
  'src/services/disaster.ts fetchWeatherWarnings': { sites: 1, scenarios: [{ name: 'fetchWeatherWarnings', call: () => fetchWeatherWarnings({ city: '東京' }), healthy: (url) => externalApiFixtureResponse(url), marked: never }] },
  'src/services/disaster.ts fetchQuakeDetail': { sites: 1, scenarios: [quakes] },
  'src/services/disaster.ts fetchRecentEarthquakes': { sites: 1, scenarios: [quakes] },
  'src/services/disaster.ts fetchElevationAndCoordinates': { sites: 1, scenarios: [elevation({ lat: 35.676, lon: 139.745 }), elevation({ address: '東京都千代田区永田町1-7-1' })] },
  'src/services/traffic.ts fetchRoadTraffic': {
    sites: 2,
    scenarios: [
      { name: 'fetchRoadTraffic road', call: () => fetchRoadTraffic({ road: '東名' }), healthy: (url) => externalApiFixtureResponse(url), marked: never },
      { name: 'fetchRoadTraffic pref', call: () => fetchRoadTraffic({ pref: '東京' }), healthy: (url) => externalApiFixtureResponse(url), marked: never },
    ],
  },
  'src/services/traffic.ts fetchFlightStatus': { sites: 1, scenarios: [{ name: 'fetchFlightStatus', call: () => fetchFlightStatus({ airport: '羽田' }), healthy: transit, marked: never }] },
  'src/services/life.ts searchTransitRoute': {
    sites: 1,
    // ルートを読めなかった結果（note つきの要約・本文の写し）は、1 分だけ残す
    scenarios: [{ name: 'searchTransitRoute', call: () => searchTransitRoute({ from: '渋谷', to: '新宿', date: '20261206', time: '1000' }), healthy: transit, marked: (r) => Boolean((r as { note?: string }).note) }],
  },
  'src/services/life.ts fetchWeatherForecast': { sites: 1, scenarios: [{ name: 'fetchWeatherForecast', call: () => fetchWeatherForecast({ city: '東京' }), healthy: (url) => externalApiFixtureResponse(url), marked: (r) => has(r, 'warnings') }] },
  'src/services/geocoding.ts createGeocoder': { sites: 1, scenarios: [geocode('東京都千代田区永田町1-7-1'), geocode('原宿'), geocode('架空の丘')] },
  'src/services/tracking/index.ts trackPackage': { sites: 1, scenarios: [...ALL_CARRIER_ADAPTERS.map((a) => tracking(a.code)), tracking('auto')] },
  'src/services/country_intel/provider_registry.ts runOne': { sites: 1, scenarios: Object.keys(PROVIDER_UPSTREAMS).map(provider) },
  'src/services/country_intel/provider_registry.ts set': { sites: 1, adapter: '既定の共有キャッシュ（DB）の set。書き込むかと期限は、呼ぶ側の runOne が決める（runOne の項目で確かめる）' },
};

// ---- 構文木: キャッシュの書き込みを数える ----

const WRITE_FUNCTIONS = new Set(['setToCache', 'setToTenantCache', 'dbSetCache']);

function enclosingName(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && (ts.isVariableDeclaration(n.parent) || ts.isPropertyAssignment(n.parent))) return n.parent.name.getText();
  }
  return '(top level)';
}

/** 範囲のファイルのキャッシュの書き込み。「ファイル 囲む関数」→ 数 */
async function cacheWriteSites(): Promise<Map<string, number>> {
  const sites = new Map<string, number>();
  for await (const file of new Bun.Glob('src/**/*.ts').scan({ cwd: `${import.meta.dir}/..` })) {
    if (/\.test\.ts$/.test(file) || !DATA_CACHE_SWEEP_SCOPE.some((prefix) => file.startsWith(prefix))) continue;
    const source = ts.createSourceFile(file, await Bun.file(`${import.meta.dir}/../${file}`).text(), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const write = ts.isIdentifier(callee) ? WRITE_FUNCTIONS.has(callee.text)
          : ts.isPropertyAccessExpression(callee) && callee.name.text === 'set' && /cache$/i.test(callee.expression.getText());
        if (write) {
          const key = `${file} ${enclosingName(node)}`;
          sites.set(key, (sites.get(key) ?? 0) + 1);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

// ---- 掃く ----

/** 書き込み（キー → 期限ミリ秒）と、読み出しで当たったキー */
const record = { writes: new Map<string, number>(), hits: new Set<string>() };
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
let setSpy: ReturnType<typeof spyOn<typeof cacheModule, 'setToCache'>>;
let getSpy: ReturnType<typeof spyOn<typeof cacheModule, 'getFromCache'>>;
let renderSpy: ReturnType<typeof spyOn<typeof browserTrack, 'renderTrackingPage'>>;

beforeEach(() => {
  setSpy = spyOn(cacheModule, 'setToCache');
  getSpy = spyOn(cacheModule, 'getFromCache');
  // 運送会社の公式ページのブラウザ（Chromium）は使えないことにする（API が答えないときの案内まで進む）
  renderSpy = spyOn(browserTrack, 'renderTrackingPage').mockResolvedValue(undefined);
  fetchSpy = spyOn(globalThis, 'fetch');
});
afterEach(() => {
  setSpy.mockRestore();
  getSpy.mockRestore();
  renderSpy.mockRestore();
  fetchSpy.mockRestore();
  clearCache();
  providerStore.clear();
});

function failure(mode: Mode): Promise<Response> {
  if (mode === '503') return Promise.resolve(new Response('Service Unavailable', { status: 503 }));
  if (mode === 'timeout') return Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
  return Promise.resolve(html('<!doctype html><html><head><title>メンテナンス中</title></head><body><p>ただいまメンテナンス中です。しばらくお待ちください。</p></body></html>'));
}

/** 1 回呼ぶ。broken の上流だけ mode で答え、尋ねた上流（メソッドと URL）と、答えの無かった URL を返す */
async function runOnce(scenario: Scenario, broken?: { key: string; mode: Mode }) {
  const asked: string[] = [];
  const unknown: string[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const key = `${(init?.method ?? 'GET').toUpperCase()} ${raw}`;
    asked.push(key);
    if (broken?.key === key) return failure(broken.mode);
    const answer = await scenario.healthy(new URL(raw), init);
    if (!answer) unknown.push(key);
    return answer ?? new Response('no fixture', { status: 599 });
  };
  fetchSpy.mockImplementation(fake as never);
  setSpy.mockClear();
  getSpy.mockClear();
  record.writes.clear();
  record.hits.clear();
  let result: unknown;
  let error: unknown;
  try {
    result = await scenario.call(fake as never);
  } catch (e) {
    error = e;
  }
  for (const call of setSpy.mock.calls) record.writes.set(String(call[0]), (call[2] as number | undefined) ?? cacheModule.CACHE_TTL_DEFAULT);
  getSpy.mock.calls.forEach((call, i) => {
    if (getSpy.mock.results[i]?.value) record.hits.add(String(call[0]));
  });
  return { asked, unknown, result, error, writes: new Map(record.writes), hits: new Set(record.hits) };
}

/** 場面を掃き、決まりを破った組（上流・壊し方）を返す */
async function sweep(scenario: Scenario): Promise<string[]> {
  const restore = scenario.setup?.() ?? (() => {});
  try {
    clearCache();
    providerStore.clear();
    const first = await runOnce(scenario);
    expect(first.unknown).toEqual([]);
    expect(first.asked.length).toBeGreaterThan(0);
    if (first.error) throw first.error;
    const upstreams = [...new Set(first.asked)];
    const violations: string[] = [];
    for (let i = 0; i < upstreams.length; i++) {
      for (const mode of MODES) {
        clearCache();
        providerStore.clear();
        const broken = await runOnce(scenario, { key: upstreams[i], mode });
        // 壊した回で初めて尋ねた上流（退避先）も、1 つずつ壊す
        for (const key of broken.asked) if (!upstreams.includes(key) && scenario.healthy(new URL(key.slice(key.indexOf(' ') + 1)))) upstreams.push(key);
        if (!broken.asked.includes(upstreams[i])) continue; // 退避先は、ほかが答えると尋ねない
        const again = await runOnce(scenario);
        if (again.asked.includes(upstreams[i])) continue;
        // 壊しても答えが変わらなかった（退避先が同じ答えを返した）なら、欠けた結果ではない
        if (broken.error === undefined && stable(broken.result) === stable(first.result)) continue;
        const ttls = [...again.hits].map((key) => broken.writes.get(key) ?? Infinity);
        const shortLived = ttls.every((ttl) => ttl <= CACHE_TTL_EMPTY);
        const marked = broken.error === undefined && scenario.marked(broken.result);
        if (!shortLived || !marked) violations.push(`${mode} ${upstreams[i].slice(0, 120)}: 直ったあともキャッシュから返した（期限 ${ttls.join(',')} ms、欠けの印 ${marked}）`);
      }
    }
    return violations;
  } finally {
    restore();
  }
}

test('範囲のキャッシュの書き込みは、どれも SITES の項目に対応する（項目の無い書き込み・書き込みの無い項目は落ちる）', async () => {
  const found = Object.fromEntries(await cacheWriteSites());
  const declared = Object.fromEntries(Object.entries(SITES).map(([key, entry]) => [key, entry.sites]));
  expect(found).toEqual(declared);
});

const scenarios = [...new Set(Object.values(SITES).flatMap((entry) => ('scenarios' in entry ? entry.scenarios : [])))];
for (const scenario of scenarios) {
  test(`${scenario.name}: 上流の失敗の結果を、直ったあとまでキャッシュから返さない`, async () => {
    expect(await sweep(scenario)).toEqual([]);
  });
}

// ---- 報告された場所（REST の入口から）----

const rest = () => new Hono().route('/', publicDataRoutes);
const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('REST /gov/laws: 法令名の検索が落ちた一覧は warnings を付けて短くだけ残し、直ったあとの次の呼び出しは「民法」を含む（再監査 5 回目 I-1(a)）', async () => {
  let titleDown = true;
  fetchSpy.mockImplementation((async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (titleDown && url.searchParams.has('law_title')) return new Response('Service Unavailable', { status: 503 });
    return egov(url) ?? new Response('no fixture', { status: 599 });
  }) as never);
  const first = await (await rest().request('/gov/laws', post({ keyword: '民法' }))).json() as { items: Array<{ title: string }>; warnings?: string[] };
  expect(first.items.map((i) => i.title)).not.toContain('民法');
  expect(first.warnings?.[0]).toContain('law_title');
  titleDown = false;
  setSystemTime(new Date(Date.now() + CACHE_TTL_EMPTY + 1000));
  try {
    const again = await (await rest().request('/gov/laws', post({ keyword: '民法' }))).json() as { items: Array<{ title: string }>; warnings?: string[] };
    expect(again.items[0].title).toBe('民法');
    expect(again.warnings).toBeUndefined();
  } finally {
    setSystemTime();
  }
});

test('REST /gov/laws: 保守の HTML（200）は「0 件」にせず失敗にし、キャッシュしない（再監査 5 回目 I-1(b)）', async () => {
  let maintenance = true;
  fetchSpy.mockImplementation((async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    return maintenance ? failure('html') : egov(url) ?? new Response('no fixture', { status: 599 });
  }) as never);
  expect((await rest().request('/gov/laws', post({ keyword: '民法' }))).status).toBe(500);
  maintenance = false;
  const again = await (await rest().request('/gov/laws', post({ keyword: '民法' }))).json() as { count: number };
  expect(again.count).toBeGreaterThan(0);
});

test('REST /geo/elevation: 標高 API の 503 は「測定不能」の結果にせず失敗にし、直ったあとは標高を返す（再監査 5 回目 I-2）', async () => {
  let down = true;
  fetchSpy.mockImplementation((async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    return down ? new Response('Service Unavailable', { status: 503 }) : gsi(url) ?? new Response('no fixture', { status: 599 });
  }) as never);
  const failed = await rest().request('/geo/elevation', post({ lat: 35.676, lon: 139.745 }));
  expect(failed.status).toBeGreaterThanOrEqual(500);
  down = false;
  const again = await (await rest().request('/geo/elevation', post({ lat: 35.676, lon: 139.745 }))).json() as { elevationMeters: number; cached?: boolean };
  expect(again.elevationMeters).toBe(12.3);
  expect(again.cached).not.toBe(true);
});
