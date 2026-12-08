import { afterAll, afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import * as cacheModule from './cache.js';
import { CACHE_TTL_EMPTY, clearCache } from './cache.js';
import { DATA_CACHE_SWEEP_SCOPE } from './test_fixtures/data_cache_scope.js';
import { project, type MethodSite, type Site } from './test_fixtures/ast_calls.js';
import { externalApiFixtureResponse } from './test_fixtures/external_apis.js';
import { type Answer, carriers, egov, gsi, html, json, kokkai, transit } from './test_fixtures/data_upstreams.js';
import { PROVIDER_UPSTREAMS } from './test_fixtures/country_intel_upstreams.js';
import { searchDietMinutes, getLawData, searchLaws } from './services/gov.js';
import { fetchElevationAndCoordinates, fetchRecentEarthquakes, fetchWeatherWarnings } from './services/disaster.js';
import { fetchFlightStatus, fetchRoadTraffic } from './services/traffic.js';
import { fetchWeatherForecast, searchTransitRoute } from './services/life.js';
import * as geocoding from './services/geocoding.js';
import { createGeocoder } from './services/geocoding.js';
import { ALL_CARRIER_ADAPTERS, trackPackage } from './services/tracking/index.js';
import * as browserTrack from './services/tracking/carriers/browser_track.js';
import { resetFedexTokenForTest } from './services/tracking/carriers/fedex.js';
import type { ProviderCache, ProviderResult } from './services/country_intel/provider_registry.js';
import { resetProviderHttpState } from './services/country_intel/provider_http.js';
import { researchCountryContext } from './services/country_intel/report.js';
import { publicDataRoutes } from './routes/public_data.js';

/**
 * 種類の検査「取得の失敗・欠けた結果を、完全な結果としてキャッシュに入れる」（再監査 3〜6 回目）。
 * DATA_CACHE_SWEEP_SCOPE のファイルのキャッシュの書き込み（setToCache・setToTenantCache・dbSetCache の呼び出しを、別名・名前空間の import・
 * 値として渡す形まで型検査器でたどったもの（src/test_fixtures/ast_calls.ts）と、型の名前が 〜Cache の受け手の .set）を全部数え、
 * どの書き込みも、下の SITES の項目（ファイルと囲む関数）に対応させる（項目の無い書き込み・書き込みの無い項目で落ちる）。
 * 範囲のファイル（と国の情報の提供元）の最上位の置き場（Map・let など）も全部数え、STORES に理由を書いたものだけを許す（結果をキャッシュの外に覚える形を数える）。
 * 項目の場面ごとに、公開の関数を偽の上流で呼ぶ。まず全部が正しく答える回で、尋ねる上流（メソッドと URL）を集め、
 * 上流を 1 つずつ、503・時間切れ・200 の関係ない HTML・200 の {}・200 の空の本文にして呼び、上流を直してもう一度呼ぶ。2 回目は、壊した上流にもう一度尋ねること。
 * 尋ねずにキャッシュから返すのは、壊した回の答えが全部正しい回と同じだったときか、そのキャッシュの期限が CACHE_TTL_EMPTY 以下で、
 * 壊した回の結果に欠けの印（warnings など）があるときだけ。
 * 壊した回（キャッシュは空）は、正しい回で尋ねた上流に必ず尋ねる（尋ねないなら、キャッシュの外に覚えた結果を返している）。
 * 退避先（壊した回で初めて尋ねた上流）は、ほかの上流を全部壊して、その 1 つだけが答える回も回す（2 段目より後の退避先まで届く）
 */

type Mode = '503' | 'timeout' | 'html' | 'json' | 'empty';
const MODES: Mode[] = ['503', 'timeout', 'html', 'json', 'empty'];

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

const never = () => false;
/** 比べるときに外す、呼ぶたびに変わる欄 */
const VOLATILE = new Set(['fetchedAt', 'cached', 'cachedAt', 'ageSeconds', 'startedAt', 'finishedAt', 'latencyMs', 'retrievedAt']);
const stable = (value: unknown) => JSON.stringify(value, (key, v) => (VOLATILE.has(key) ? undefined : v));
const has = (value: unknown, key: string) => Boolean((value as Record<string, unknown[] | undefined> | null)?.[key]?.length);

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
  // 共有の地名検索は Nominatim の前に 1 秒待つ。同じ作り方の、待たない地名検索を呼ぶたびに作って使う（中身は同じ道）
  setup: () => {
    const spy = spyOn(geocoding, 'geocodeAddress').mockImplementation((query, options) => createGeocoder({ sleep: async () => {} })(query, options));
    return () => spy.mockRestore();
  },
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

// ---- 型検査器: キャッシュの書き込みと、キャッシュの外の置き場を数える ----

const CACHE_WRITERS = [
  { file: 'src/cache.ts', name: 'setToCache' },
  { file: 'src/security/tenant_cache.ts', name: 'setToTenantCache' },
  { file: 'src/db.ts', name: 'dbSetCache' },
];
const inScope = (file: string, scope: readonly string[] = DATA_CACHE_SWEEP_SCOPE) => scope.some((prefix) => file.startsWith(prefix));

/** 範囲のファイルのキャッシュの書き込み（「ファイル 囲む関数」→ 数）と、書き込みの関数が値として外へ出る場所（別名に入れる・渡す） */
function cacheWriteSites(): { counts: Record<string, number>; escapes: string[] } {
  const p = project();
  const sites: Array<Site | MethodSite> = [...CACHE_WRITERS.flatMap((target) => p.references(target)), ...p.methodCalls(['set']).filter((s) => /Cache\b/.test(s.receiverType))]
    .filter((s) => inScope(s.file));
  const counts: Record<string, number> = {};
  const escapes: string[] = [];
  for (const site of sites) {
    // 書き込みの関数が値として外へ出る（別名に入れる・引数に渡す・bind）。渡した先の書き込みは数えきれないので落とす（別名の呼び出しは 'alias-call' で数える）
    if (site.kind === 'value' || site.kind === 'bind') {
      escapes.push(`${site.at} ${site.kind}: ${site.text.slice(0, 80)}`);
      continue;
    }
    counts[site.at] = (counts[site.at] ?? 0) + 1;
  }
  return { counts, escapes };
}

/** 最上位の置き場を数えるファイル（キャッシュの範囲と、提供元の場面が回す国の情報の全部） */
const STORE_SCOPE = [...DATA_CACHE_SWEEP_SCOPE, 'src/services/country_intel/'];
/** 関数の中から書き込む最上位の置き場（「ファイル 名前」→ 結果を覚えない理由。結果を覚える置き場は、キャッシュの外の覚えとして落とす） */
const STORES: Record<string, string> = {
  'src/services/tracking/carriers/fedex.ts cachedToken': 'FedEx の API のトークン（結果ではない）。掃くどの回の前にも resetFedexTokenForTest で消し、トークンの取得も上流として壊す',
  'src/services/tracking/carriers/fedex.ts tokenExpiresAt': 'トークンの期限（同上）',
  'src/services/tracking/carriers/fedex.ts cachedTokenFor': 'トークンを取った鍵（同上）',
  'src/services/tracking/carriers/fedex.ts tokenFlightPromise': '取得中のトークン（同上。取得が終われば消える）',
  'src/services/tracking/carriers/fedex.ts tokenFlightFor': '取得中のトークンの鍵（同上）',
  'src/services/tracking/carriers/fedex.ts tokenFlightSeq': '取得の番号（数だけ）',
  'src/services/tracking/carriers/fedex.ts tokenFlightOwner': '取得中のトークンを始めた呼び出し元（ほかの呼び出し元の混み合いを受けたら自分で取り直すための印。結果ではない）',
  'src/services/tracking/carriers/sagawa.ts searchActionId': '佐川の検索のアクション ID（結果ではない）。古い ID が 409 で断られたときだけページから取り直す',
};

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
  resetState();
});
// FedEx のトークンを、あとのファイルに持ち越さない
afterAll(() => resetFedexTokenForTest());

/** キャッシュと、結果ではないモジュールの覚え（STORES のうち、消せるもの）を消す */
function resetState(): void {
  clearCache();
  providerStore.clear();
  resetFedexTokenForTest();
}

function failure(mode: Mode): Promise<Response> {
  if (mode === '503') return Promise.resolve(new Response('Service Unavailable', { status: 503 }));
  if (mode === 'timeout') return Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
  if (mode === 'json') return Promise.resolve(json({}));
  if (mode === 'empty') return Promise.resolve(new Response(''));
  return Promise.resolve(html('<!doctype html><html><head><title>メンテナンス中</title></head><body><p>ただいまメンテナンス中です。しばらくお待ちください。</p></body></html>'));
}

/** 1 回呼ぶ。broken の上流だけ mode で答え、尋ねた上流（メソッドと URL）と、答えの無かった URL を返す */
async function runOnce(scenario: Scenario, broken?: { keys: ReadonlySet<string>; mode: Mode }) {
  const asked: string[] = [];
  const unknown: string[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const key = `${(init?.method ?? 'GET').toUpperCase()} ${raw}`;
    asked.push(key);
    if (broken?.keys.has(key)) return failure(broken.mode);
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
    resetState();
    const first = await runOnce(scenario);
    expect(first.unknown).toEqual([]);
    expect(first.asked.length).toBeGreaterThan(0);
    if (first.error) throw first.error;
    const upstreams = [...new Set(first.asked)];
    const primary = upstreams.length;
    const violations: string[] = [];
    /** 壊した回で初めて尋ねた上流（退避先）を足す */
    const discover = (asked: readonly string[]) => {
      for (const key of asked) if (!upstreams.includes(key) && scenario.healthy(new URL(key.slice(key.indexOf(' ') + 1)))) upstreams.push(key);
    };
    /** 壊した回のあと、直した上流で呼び直し、決まりを確かめる */
    const judge = async (label: string, broken: Awaited<ReturnType<typeof runOnce>>, brokenKeys: readonly string[]) => {
      const again = await runOnce(scenario);
      if (brokenKeys.some((key) => again.asked.includes(key))) return;
      // 壊しても答えが変わらなかった（退避先が同じ答えを返した）なら、欠けた結果ではない
      if (broken.error === undefined && stable(broken.result) === stable(first.result)) return;
      const ttls = [...again.hits].map((key) => broken.writes.get(key) ?? Infinity);
      const shortLived = ttls.every((ttl) => ttl <= CACHE_TTL_EMPTY);
      const marked = broken.error === undefined && scenario.marked(broken.result);
      if (!shortLived || !marked) violations.push(`${label}: 直ったあともキャッシュから返した（期限 ${ttls.join(',')} ms、欠けの印 ${marked}）`);
    };
    // 1. 上流を 1 つずつ壊す
    for (let i = 0; i < upstreams.length; i++) {
      for (const mode of MODES) {
        resetState();
        const broken = await runOnce(scenario, { keys: new Set([upstreams[i]]), mode });
        discover(broken.asked);
        if (!broken.asked.includes(upstreams[i])) {
          // 正しい回で尋ねた上流は、キャッシュの空いた回でも尋ねる（その前の上流は正しく答えている）。尋ねないなら、キャッシュの外の覚えから返している
          if (i < primary) violations.push(`${mode} ${upstreams[i].slice(0, 120)}: キャッシュを消した回で、正しい回に尋ねた上流に尋ねなかった（キャッシュの外に覚えた結果を返した）`);
          continue; // 退避先は、ほかが答えると尋ねない
        }
        await judge(`${mode} ${upstreams[i].slice(0, 120)}`, broken, [upstreams[i]]);
      }
    }
    // 2. 知っている上流を全部壊す（新しい退避先が出なくなるまで。2 段目より後の退避先を見つける）
    for (let known = 0; known !== upstreams.length;) {
      known = upstreams.length;
      resetState();
      const broken = await runOnce(scenario, { keys: new Set(upstreams), mode: '503' });
      discover(broken.asked);
      await judge('all 503', broken, upstreams.filter((key) => broken.asked.includes(key)));
    }
    // 3. 1 つの上流だけが答える（ほかは全部 503）。3 段目の写しなど、前の段が全部落ちたときだけの答えまで届く
    for (let i = 0; i < upstreams.length; i++) {
      resetState();
      const others = upstreams.filter((_, j) => j !== i);
      const broken = await runOnce(scenario, { keys: new Set(others), mode: '503' });
      discover(broken.asked);
      const brokenAsked = others.filter((key) => broken.asked.includes(key));
      // 前の上流の失敗でここまで来ない回と、壊した上流に尋ねなかった回（正しい回と同じ）は飛ばす
      if (!broken.asked.includes(upstreams[i]) || brokenAsked.length === 0) continue;
      await judge(`only ${upstreams[i].slice(0, 120)}`, broken, brokenAsked);
    }
    return violations;
  } finally {
    restore();
  }
}

test('範囲のキャッシュの書き込みは、どれも SITES の項目に対応する（項目の無い書き込み・書き込みの無い項目は落ちる）', () => {
  const { counts, escapes } = cacheWriteSites();
  const declared = Object.fromEntries(Object.entries(SITES).map(([key, entry]) => [key, entry.sites]));
  expect(counts).toEqual(declared);
  expect(escapes).toEqual([]);
});

test('範囲の最上位の置き場（Map・let など）は、どれも STORES に理由がある（結果をキャッシュの外に覚えない。使われない項目も落ちる）', () => {
  const p = project();
  const found = p.moduleStores(p.files.filter((file) => inScope(file, STORE_SCOPE))).map((store) => `${store.file} ${store.name}`);
  expect(found.filter((key) => !(key in STORES))).toEqual([]);
  expect(Object.keys(STORES).filter((key) => !found.includes(key))).toEqual([]);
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

test.each([
  ['/gov/laws', { keyword: '民法' }, egov],
  ['/gov/diet-minutes', { keyword: '予算' }, kokkai],
] as const)('REST %s: 一覧の欄の無い 200 の JSON（{"message": …}）は「0 件」にせず失敗にし、直ったあとは取り直す（再監査 6 回目 E M2）', async (path, body, healthy) => {
  let broken = true;
  fetchSpy.mockImplementation((async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    return broken ? json({ message: 'ただいまメンテナンス中です' }) : healthy(url) ?? new Response('no fixture', { status: 599 });
  }) as never);
  expect((await rest().request(path, post(body))).status).toBe(500);
  broken = false;
  const again = await (await rest().request(path, post(body))).json() as { count: number; cached?: boolean };
  expect(again.count).toBeGreaterThan(0);
  expect(again.cached).not.toBe(true);
});
