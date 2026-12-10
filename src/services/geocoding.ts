import { ADDRESS_ATTRIBUTION } from './address_attribution.js';
import { CACHE_TTL_EMPTY, getFromCache, runWithSingleFlight, setToCache } from '../cache.js';
import { ResourceBusyError } from '../errors.js';
import { currentCaller } from '../security/caller.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit } from '../net/safe_transport.js';
import { type QueuePolicy, SimpleSemaphore } from '../security/fair_queue.js';
import { limits } from '../security/limits.js';
import { TenantBudget } from '../security/tenant_budget.js';

export const CACHE_TTL_GEOCODING = 24 * 60 * 60 * 1000;
// Nominatim 利用規約: 最大1リクエスト/秒。余裕を持たせる。
const MIN_INTERVAL_MS = 1100;

export interface GeocodingResult {
  address: string;
  lat: number;
  lon: number;
  source: 'nominatim' | 'gsi' | 'abr';
  needsVerification: boolean;
  /** この結果に固有の出典表示。省略時は source の既定（GEOCODING_ATTRIBUTIONS）。 */
  attribution?: string;
  /** 国土地理院が答えず、番地まである住所を Nominatim で解決した（番地に弱い。needsVerification も true）。短くだけキャッシュする */
  degraded?: true;
}

// 座標解決結果を表示・公開する際に必要な出典表示（OSM は ODbL）。
export const GEOCODING_ATTRIBUTIONS: Record<GeocodingResult['source'], string> = {
  nominatim: '出典: © OpenStreetMap contributors (ODbL) https://www.openstreetmap.org/copyright',
  gsi: '出典: 国土地理院 (https://msearch.gsi.go.jp/address-search/AddressSearch)',
  abr: ADDRESS_ATTRIBUTION,
};

/** 結果を表示・公開する際に併記する出典。地番を使った住所の結果のように、取得元の既定より多く必要な結果は attribution を持つ。 */
export function geocodingAttribution(result: Pick<GeocodingResult, 'source' | 'attribution'>): string {
  return result.attribution ?? GEOCODING_ATTRIBUTIONS[result.source];
}

interface GeocoderOptions {
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 住所・郵便番号をローカルデータで解決する。解決しなければ null。既定は住所モジュール。 */
  local?: (query: string) => Promise<GeocodingResult | null>;
  /** Nominatim の順番を待つ方針（待てる数・待ち時間）。呼ぶたびに読む。既定は水準（SORA_ISOLATION）の値 */
  queuePolicy?: () => QueuePolicy;
  /** 利用者ごとの予算（Nominatim へ出す回数）。既定は水準の値（strict は 1 分に 20 回、standard は制限なし） */
  budget?: TenantBudget;
}

/** Nominatim の順番を待つ方針。水準（SORA_ISOLATION）の値を、呼ぶたびに読む（設計 6。穴 25） */
export function nominatimQueuePolicy(): QueuePolicy {
  const lim = limits();
  return { perTenant: lim.geocodeQueuePerTenant, total: lim.geocodeQueueTotal, waitMs: lim.geocodeQueueWaitMs, sharePercent: 100 };
}

// 住所モジュールは最初に使われるまで読み込まない。待たず、失敗は「解決しない」として扱う。
async function defaultLocal(query: string): Promise<GeocodingResult | null> {
  try {
    const { addressEnabled } = await import('./address_config.js');
    if (!addressEnabled()) return null;
    const { getAddressContext } = await import('./address_context.js');
    const { localGeocode } = await import('./address_local_geocoder.js');
    return await localGeocode(getAddressContext(), query);
  } catch {
    return null;
  }
}

interface NominatimHit { display_name?: unknown; lat?: unknown; lon?: unknown; address?: Record<string, unknown> }

function validCoordinates(lat: number, lon: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

// 該当なしは null を返し、呼び出し側で国土地理院へフォールバックする。
function parseLocation(data: unknown, query: string): GeocodingResult | null {
  if (!Array.isArray(data)) throw new Error('nominatim returned an unexpected response');
  const hits = data as NominatimHit[];
  if (hits.length === 0) return null;
  const coordinate = (value: unknown): number =>
    typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  const top = hits[0];
  const lat = coordinate(top?.lat);
  const lon = coordinate(top?.lon);
  if (!validCoordinates(lat, lon)) {
    throw new Error('nominatim returned missing or invalid coordinates');
  }
  // 上位候補が複数の都道府県にまたがる場合だけ、意図した場所か確認を求める。
  const prefectures = new Set(hits.map((h) => h?.address?.['ISO3166-2-lvl4']).filter((v) => typeof v === 'string'));
  return {
    address: typeof top.display_name === 'string' && top.display_name ? top.display_name : query,
    lat, lon, source: 'nominatim', needsVerification: prefectures.size > 1,
  };
}

// 番地まである住所（「1-5-1」「3丁目4番」）。ハイフン類は ASCII・全角・長音・各種ダッシュを許す。「国道246号」のような道路は含めない。
const BLOCK_NUMBER = /[0-9０-９]+\s*[-‐‑‒–—―−ー－]\s*[0-9０-９]+|[0-9０-９一二三四五六七八九十]+\s*(?:丁目|番)/;

/** 番地まである住所か。OSM は番地レベルの住所に弱く、国土地理院の住所検索のほうが当たるので、これに当たる問い合わせは国土地理院を先に引く。 */
export function looksLikeStreetAddress(query: string): boolean {
  return BLOCK_NUMBER.test(query);
}

// 国土地理院の住所検索。施設名や駅名は当たらず、部分一致で別の地名を返すので、番地まである住所か、Nominatim が該当なしのときに使う。該当なしは null。
function parseGsiLocation(data: unknown, query: string): GeocodingResult | null {
  if (!Array.isArray(data)) throw new Error('gsi address search returned an unexpected response');
  if (data.length === 0) return null;
  const top = data[0] as { geometry?: { coordinates?: unknown }; properties?: { title?: unknown } };
  const coords = Array.isArray(top?.geometry?.coordinates) ? top.geometry.coordinates : [];
  const lon = typeof coords[0] === 'number' ? coords[0] : NaN;
  const lat = typeof coords[1] === 'number' ? coords[1] : NaN;
  if (!validCoordinates(lat, lon)) throw new Error('gsi address search returned missing or invalid coordinates');
  const title = top.properties?.title;
  return {
    address: typeof title === 'string' && title ? title : query,
    lat, lon, source: 'gsi', needsVerification: data.length > 1,
  };
}

/** 地名の検索の、ヘッダーまでと、本文の読み込みの、それぞれの時間の上限（ミリ秒） */
const GEOCODE_TIMEOUT_MS = 10_000;

async function fetchJson(fetchFn: NonNullable<GeocoderOptions['fetchFn']>, url: string, name: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetchFn(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(GEOCODE_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${name} HTTP ${res.status}`);
  try {
    return await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: GEOCODE_TIMEOUT_MS });
  } catch (error) {
    // 大きすぎる・時間切れ・本文の予算の断りは、そのまま投げる（JSON でないことにしない）
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`${name} returned unparseable JSON`);
  }
}

export function createGeocoder(options: GeocoderOptions = {}) {
  const fetchFn = options.fetchFn ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const local = options.local ?? defaultLocal;
  // 外へ出す順番は 1 つ（Nominatim は 1 秒に 1 回）。利用者ごとに公平に回し、待つ数・待ち時間に上限を置く。1 人の予算（回数）は、順番を待つ前に見る
  const queue = new SimpleSemaphore(1, { resource: 'geocoding', policy: options.queuePolicy ?? nominatimQueuePolicy });
  const budget = options.budget ?? new TenantBudget({ resource: 'geocoding', policy: () => ({ perWindow: limits().geocodeBudgetPerMinute, windowMs: 60_000 }) });
  let lastStart = Number.NEGATIVE_INFINITY;

  // 1 秒に 1 回の決まりがあるのは Nominatim だけなので、順番待ちと間隔はその問い合わせにだけかける。該当なしは null。
  async function viaNominatim(query: string): Promise<GeocodingResult | null> {
    const tenantId = currentCaller();
    queue.assertCanWait(tenantId); // 待てる数の上限なら、予算を使う前に、すぐ断る（429）
    const refund = budget.spend(tenantId); // 予算を使い切った利用者は、順番に並べず、すぐ断る（429）
    let release: () => void;
    try {
      release = await queue.acquire(tenantId); // 待ち時間の上限を超えたら、断る（429）
    } catch (error) {
      refund(); // 待ちきれなかった回は、提供元へ出していない。予算を使わなかったことにする（再試行で、自分を締め出さない）
      throw error;
    }
    try {
      let remaining = lastStart + MIN_INTERVAL_MS - now();
      while (remaining > 0) {
        await sleep(remaining);
        remaining = lastStart + MIN_INTERVAL_MS - now();
      }
      lastStart = now();
      const url = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({
        q: query, format: 'jsonv2', countrycodes: 'jp', limit: '3', addressdetails: '1', 'accept-language': 'ja',
      });
      const data = await fetchJson(fetchFn, url, 'nominatim', { 'User-Agent': 'Sora-Geocoding-Fetcher/1.0 (https://github.com/ikenokazuki/Sora)' });
      return parseLocation(data, query);
    } finally {
      release();
    }
  }

  async function viaGsi(query: string): Promise<GeocodingResult | null> {
    const url = 'https://msearch.gsi.go.jp/address-search/AddressSearch?' + new URLSearchParams({ q: query });
    return parseGsiLocation(await fetchJson(fetchFn, url, 'gsi address search'), query);
  }

  async function requestLocation(query: string): Promise<GeocodingResult> {
    if (looksLikeStreetAddress(query)) {
      // 番地まである住所は、公的な索引（国土地理院）を先に引く。使えない間は、従来どおり Nominatim で探す。
      let gsiFailed = false;
      try {
        const found = await viaGsi(query);
        if (found) return found;
      } catch (error) {
        // Sora の側の混み合いは、Nominatim の答えにしない（24 時間、共有のキャッシュに入れない）
        if (error instanceof ResourceBusyError) throw error;
        // 国土地理院の不調のあいだは、Nominatim の答えを、確認を求める印（needsVerification）を付けて返す
        gsiFailed = true;
      }
      const found = await viaNominatim(query);
      if (found) return gsiFailed ? { ...found, needsVerification: true, degraded: true } : found;
    } else {
      // 施設名・駅名・地名は Nominatim が当たる。該当なしのときだけ国土地理院へ。Nominatim が使えない間は、部分一致の別の地名を返さずエラーにする。
      const found = (await viaNominatim(query)) ?? (await viaGsi(query));
      if (found) return found;
    }
    throw new Error(`nominatim and gsi found no match: ${query}`);
  }

  return async (rawQuery: string, request: { noCache?: boolean } = {}): Promise<GeocodingResult> => {
    const query = rawQuery.trim();
    if (!query) throw new Error('nominatim requires a non-empty place or address');
    // ローカルで解決できれば、外部問い合わせの 1.1 秒間隔にも、キャッシュにも関わらない。
    const resolvedLocally = await local(query);
    if (resolvedLocally) return resolvedLocally;
    const key = `geo:nominatim:v1:${query}`;
    if (!request.noCache) {
      const cached = getFromCache<GeocodingResult>(key);
      if (cached) return cached;
    }
    // 取得をまとめるのは、利用者ごと（同じ語でも、別の利用者の取得とは、まとめない）。まとめると、先頭の利用者の予算・順番で動くので、
    // 先頭の利用者の断りが別の利用者に返り、別の利用者が先頭の利用者の列の末尾に並ぶ。結果のキャッシュ（key）は、利用者をまたいで共有する
    // noCache の呼び出しは、キャッシュを読み直す取得とまとめない
    return runWithSingleFlight(`${key}:${currentCaller()}${request.noCache ? ':nocache' : ''}`, async () => {
      if (!request.noCache) {
        const cached = getFromCache<GeocodingResult>(key);
        if (cached) return cached;
      }
      const result = await requestLocation(query);
      // 国土地理院が答えなかったときの Nominatim の答えは、直ったあとに国土地理院で引き直せるよう、短くだけキャッシュする
      if (!request.noCache) setToCache(key, result, result.degraded ? CACHE_TTL_EMPTY : CACHE_TTL_GEOCODING);
      return result;
    });
  };
}

// MCP・REST・標高取得はこのインスタンスを共有し、外部問い合わせを1.1秒間隔に制限する。
export const geocodeAddress = createGeocoder();
