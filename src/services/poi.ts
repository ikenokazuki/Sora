import type { z } from 'zod';
import { envUrl } from '../config.js';
import { ResourceBusyError } from '../errors.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit } from '../net/safe_transport.js';
import { PoiSearchRequestSchema } from '../types.js';
import { addressAttribution } from './address_attribution.js';
import type { UnavailableItem } from './address_gaps.js';
import { distanceMeters } from './address_geo_index.js';
import type { PoiAddressAnnotation, PoiAddressInfo } from './address_poi.js';
import { geocodeAddress, geocodingAttribution, type GeocodingResult } from './geocoding.js';

export interface PoiItem {
  name: string;
  nameKana?: string;
  prefecture?: string;
  city?: string;
  address?: string;
  category?: string;
  lat?: number;
  lng?: number;
  level?: number | null;
  source?: string;
  licenses: string[];
  attributions: string[];
  addressInfo?: PoiAddressInfo;
  /** withAddress 指定時だけ。住所データが揃う前に調べた（addressInfo が無い、または町字止まりなど暫定）。 */
  addressIncomplete?: true;
}

export interface PoiSearchResult {
  query?: string;
  centerResolved?: PoiCenterResolved;
  count: number;
  pois: PoiItem[];
  source: 'openpoi';
  attribution: string;
  /** withAddress 指定時だけ。addressInfo を付けた施設があるときの、住所データの出典・加工の明記。 */
  addressAttribution?: string;
  /** withAddress 指定時だけ。待ち時間までに住所データが揃わなかった、または取得に失敗した施設がある。 */
  addressIncomplete?: true;
  addressPending?: string[];
  addressUnavailable?: UnavailableItem[];
}

export const OPENPOI_ATTRIBUTION = '出典: OpenPOI API (https://openpoiapi.com/attribution.html)';

export type PoiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export function openPoiBaseUrl(): string {
  return envUrl('SORA_OPENPOI_BASE_URL');
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

export function normalizePoiItem(raw: Record<string, unknown>): PoiItem | undefined {
  if (typeof raw?.name !== 'string' || !raw.name.trim()) return undefined;
  const str = (key: string): string | undefined => {
    const v = raw[key];
    return typeof v === 'string' && v.trim() !== '' ? v : undefined;
  };
  const levelRaw = raw.level;
  const level = typeof levelRaw === 'number' && Number.isInteger(levelRaw) ? levelRaw : null;
  return {
    name: raw.name.trim(),
    ...(str('name_kana') ? { nameKana: str('name_kana') } : {}),
    ...(str('prefecture') ? { prefecture: str('prefecture') } : {}),
    ...(str('city') ? { city: str('city') } : {}),
    ...(str('address') ? { address: str('address') } : {}),
    ...(str('category') ? { category: str('category') } : {}),
    ...(toNumber(raw.lat) !== undefined ? { lat: toNumber(raw.lat) } : {}),
    ...(toNumber(raw.lng) !== undefined ? { lng: toNumber(raw.lng) } : {}),
    ...(level !== null ? { level } : {}),
    ...(str('source') ? { source: str('source') } : {}),
    licenses: toStringArray(raw.licenses),
    attributions: toStringArray(raw.attributions),
  };
}

export interface PoiCenterResolved {
  input: string;
  address?: string;
  lat: number;
  lon: number;
  source?: GeocodingResult['source'];
  attribution?: string;
  needsVerification: boolean;
}
export type PoiGeocode = (center: string, options?: { noCache?: boolean }) => Promise<Partial<GeocodingResult>>;
export type PoiAddressAnnotator = (pois: readonly PoiItem[]) => Promise<PoiAddressAnnotation>;

// 住所モジュールは withAddress を指定されたときだけ読み込む。
const defaultAnnotator: PoiAddressAnnotator = async (pois) => {
  const { getAddressContext } = await import('./address_context.js');
  const { annotatePoiAddresses } = await import('./address_poi.js');
  return annotatePoiAddresses(getAddressContext(), pois);
};

/**
 * 範囲を指定した検索で、上流に頼む件数。上流は、名前が検索語とちょうど同じ施設を、範囲に関係なく先頭に 20 件ほど並べ、
 * 半径も正方形で見る（2026-12-24 に実測。東京駅から 2km の「図書館」は、先頭の 20 件が範囲の外）。多めに取り、こちらで絞る
 */
const RANGED_FETCH_LIMIT = 100;

/** 施設が指定の範囲（bbox を優先し、無ければ中心からの半径）に入るかを見る関数。範囲の指定が無ければ undefined。座標の無い施設は入れない */
function rangeFilter(bbox: string | undefined, lat: number | undefined, lon: number | undefined, radiusMeters: number): ((poi: PoiItem) => boolean) | undefined {
  if (bbox) {
    const [minLng, minLat, maxLng, maxLat] = bbox.split(',').map(Number);
    return (poi) => poi.lat !== undefined && poi.lng !== undefined && poi.lng >= minLng && poi.lng <= maxLng && poi.lat >= minLat && poi.lat <= maxLat;
  }
  if (lat === undefined || lon === undefined) return undefined;
  return (poi) => poi.lat !== undefined && poi.lng !== undefined && distanceMeters({ lat, lon }, { lat: poi.lat, lon: poi.lng }) <= radiusMeters;
}

export async function searchOpenPoi(
  rawInput: z.input<typeof PoiSearchRequestSchema>,
  fetchFn: PoiFetch = fetch,
  timeoutMs = 10000,
  geocode: PoiGeocode = geocodeAddress,
  annotate: PoiAddressAnnotator = defaultAnnotator,
): Promise<PoiSearchResult> {
  const input = PoiSearchRequestSchema.parse(rawInput);
  let lat = input.lat;
  let lon = input.lon;
  let centerResolved: PoiCenterResolved | undefined;
  // bboxを優先し、地名centerを使う場合は共有ジオコーダーで座標化する。
  if (input.center !== undefined && !input.bbox) {
    let coords: Partial<GeocodingResult>;
    try {
      coords = await geocode(input.center, { noCache: input.noCache });
    } catch (e) {
      // 順番・予算で断られたのは、利用者が待って再試行できる 429。包んで、ただの失敗にしない
      if (e instanceof ResourceBusyError) throw e;
      throw new Error('POI center geocoding failed: ' + String((e as Error)?.message ?? e).slice(0, 160));
    }
    if (typeof coords.lat !== 'number' || typeof coords.lon !== 'number' ||
        !Number.isFinite(coords.lat) || !Number.isFinite(coords.lon) || Math.abs(coords.lat) > 90 || Math.abs(coords.lon) > 180) {
      throw new Error('POI center could not be resolved: ' + input.center);
    }
    lat = coords.lat;
    lon = coords.lon;
    centerResolved = {
      input: input.center, ...(coords.address ? { address: coords.address } : {}),
      lat: coords.lat, lon: coords.lon, source: coords.source,
      ...(coords.source ? { attribution: geocodingAttribution({ source: coords.source, attribution: coords.attribution }) } : {}),
      needsVerification: coords.needsVerification ?? false,
    };
  }
  const params = new URLSearchParams();
  if (input.query) params.set('q', input.query);
  if (input.bbox) params.set('bbox', input.bbox);
  else if (lat !== undefined && lon !== undefined) {
    params.set('center', `${lon},${lat}`);
    params.set('radius', String(input.radiusMeters ?? 5000));
  }
  const inRange = rangeFilter(input.bbox, lat, lon, input.radiusMeters ?? 5000);
  params.set('limit', String(inRange ? RANGED_FETCH_LIMIT : input.limit));
  const url = openPoiBaseUrl() + '/v1/search?' + params.toString();
  let res: Response;
  try {
    res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e instanceof ResourceBusyError) throw e; // 外への接続の上限（Sora の側の混み合い）は、包まずに 429
    throw new Error('OpenPOI request failed: ' + String((e as Error)?.message ?? e).slice(0, 160));
  }
  if (!res.ok) throw new Error(`OpenPOI HTTP ${res.status}`);
  let data: unknown;
  try {
    data = await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs });
  } catch (error) {
    // 大きすぎる・時間切れ・本文の予算の断りは、そのまま投げる（JSON でないことにしない）
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('OpenPOI returned unparseable JSON');
  }
  const record = data as Record<string, unknown>;
  if (!record || typeof record.count !== 'number' || !Array.isArray(record.results)) {
    throw new Error('OpenPOI envelope missing count/results');
  }
  const readable = (record.results as unknown[])
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
    .flatMap((r) => {
      const item = normalizePoiItem(r);
      return item ? [item] : [];
    });
  // 一覧はあるのに、名前の欄のある施設が 1 つも無い答えは、形の変化（件数だけの空の答えにしない）
  if ((record.results as unknown[]).length > 0 && !(record.results as Array<{ name?: unknown } | null>).some((r) => typeof r?.name === 'string')) throw new Error('OpenPOI results have no readable item');
  if (inRange && readable.length > 0 && readable.every((poi) => poi.lat === undefined || poi.lng === undefined)) throw new Error('OpenPOI results have no readable coordinates');
  const pois = inRange ? readable.filter(inRange).slice(0, input.limit) : readable;
  const addressNotes = input.withAddress && pois.length > 0 ? await attachAddresses(pois, annotate) : {};
  return { ...(input.query ? { query: input.query } : {}), ...(centerResolved ? { centerResolved } : {}), count: pois.length, pois, source: 'openpoi', attribution: OPENPOI_ATTRIBUTION, ...addressNotes };
}

type AddressNotes = Pick<PoiSearchResult, 'addressAttribution' | 'addressIncomplete' | 'addressPending' | 'addressUnavailable'>;

/** 施設に addressInfo と incomplete を付け、結果全体に出典とデータの不足を返す。失敗しても検索結果は返す。 */
async function attachAddresses(pois: PoiItem[], annotate: PoiAddressAnnotator): Promise<AddressNotes> {
  let annotation: PoiAddressAnnotation;
  try {
    annotation = await annotate(pois);
  } catch (error) {
    return { addressIncomplete: true, addressUnavailable: [{ artifact: 'address', message: String((error as Error)?.message ?? error).slice(0, 160) }] };
  }
  let attached = false;
  let usesParcel = false;
  let usesMlit = false;
  pois.forEach((poi, index) => {
    const result = annotation.results[index];
    if (result?.info) {
      poi.addressInfo = result.info;
      attached = true;
      usesParcel = usesParcel || result.info.numberSource === 'chiban';
      usesMlit = usesMlit || result.info.numberSource === 'mlit';
    }
    if (result?.incomplete) poi.addressIncomplete = true;
  });
  const { incomplete, pending, unavailable } = annotation.gaps;
  return {
    ...(attached ? { addressAttribution: addressAttribution(usesParcel, usesMlit) } : {}),
    ...(incomplete ? { addressIncomplete: true as const } : {}),
    ...(pending ? { addressPending: pending } : {}),
    ...(unavailable ? { addressUnavailable: unavailable } : {}),
  };
}
