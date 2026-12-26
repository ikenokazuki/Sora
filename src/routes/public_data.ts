import { Hono, type Context } from 'hono';
import {
  fetchWeatherForecast,
  fetchWeatherWarnings,
  fetchRecentEarthquakes,
  fetchRoadTraffic,
  searchLaws,
  getLawData,
  searchDietMinutes,
  GovInputError,
  fetchElevationAndCoordinates,
  fetchFlightStatus,
} from '../scraper.js';
import { searchOpenPoi } from '../services/poi.js';
import { AreaInputError } from '../services/jma_area.js';
import { TrafficInputError } from '../services/traffic.js';
import {
  WeatherRequestSchema,
  DisasterWarningsRequestSchema,
  EarthquakeRequestSchema,
  RoadTrafficRequestSchema,
  LawSearchRequestSchema,
  LawDataRequestSchema,
  DietMinutesSearchRequestSchema,
  ElevationRequestSchema,
  FlightStatusRequestSchema,
  PoiSearchRequestSchema,
  PostalCodeRequestSchema,
  NormalizeAddressRequestSchema,
  ReverseGeocodeRequestSchema,
} from '../types.js';
import { dropNullFields, failureResponse, formatError } from './utils.js';
import { elevationWhereError } from '../services/disaster.js';
import { errorMessage } from '../errors.js';

export const publicDataRoutes = new Hono();

/** クエリの数。空なら省略。数でないものは、strict なら NaN にしてスキーマで 400 にし、そうでなければ省略にする */
const queryNumber = (c: Context, key: string, { strict = false } = {}): number | undefined => {
  const v = c.req.query(key);
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return strict || Number.isFinite(n) ? n : undefined;
};

// 天気予報。POST・GET とも MCP と同じスキーマで確かめる
async function weatherResponse(c: Context, input: unknown) {
  const parsed = WeatherRequestSchema.safeParse(input);
  if (!parsed.success) {
    return formatError(c, 'Invalid weather parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }
  try {
    return c.json(await fetchWeatherForecast(parsed.data));
  } catch (err) {
    if (err instanceof AreaInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Weather forecast failed', 'WEATHER_ERROR', 500);
  }
}

const weatherQuery = (c: Context, city: string | undefined) => ({
  city,
  days: queryNumber(c, 'days', { strict: true }),
  noCache: c.req.query('noCache') === 'true',
});

// 天気予報 (POST /weather)
publicDataRoutes.post('/weather', async (c) => weatherResponse(c, dropNullFields(await readJsonBody(c))));

// 天気予報 (GET /weather & GET /weather/:city)
publicDataRoutes.get('/weather/:city', (c) => weatherResponse(c, weatherQuery(c, c.req.param('city'))));

publicDataRoutes.get('/weather', (c) => weatherResponse(c, weatherQuery(c, c.req.query('city') || '東京')));

// 気象警報・注意報 (POST /disaster/warnings)
publicDataRoutes.post('/disaster/warnings', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = DisasterWarningsRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid disaster warnings parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await fetchWeatherWarnings(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof AreaInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Disaster warnings fetch failed', 'DISASTER_ERROR', 500);
  }
});

// 地震速報・履歴 (POST /disaster/earthquake)
publicDataRoutes.post('/disaster/earthquake', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = EarthquakeRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid earthquake parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await fetchRecentEarthquakes(parsed.data);
    return c.json(result);
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Earthquake search failed', 'EARTHQUAKE_ERROR', 500);
  }
});

// 道路交通情報 (POST /traffic/road)
publicDataRoutes.post('/traffic/road', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = RoadTrafficRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid road traffic parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await fetchRoadTraffic(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TrafficInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Road traffic fetch failed', 'TRAFFIC_ERROR', 500);
  }
});

// 道路交通情報 GET (GET /traffic/road & GET /traffic/road/:pref)
publicDataRoutes.get('/traffic/road', async (c) => {
  const parsed = RoadTrafficRequestSchema.safeParse({ pref: c.req.query('pref'), road: c.req.query('road'), noCache: c.req.query('noCache') === 'true' || c.req.query('noCache') === '1' });
  if (!parsed.success) return formatError(c, 'Invalid road traffic parameters', 'INVALID_INPUT', 400, false, parsed.error.format());

  try {
    const result = await fetchRoadTraffic(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TrafficInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Road traffic fetch failed', 'TRAFFIC_ERROR', 500);
  }
});

publicDataRoutes.get('/traffic/road/:pref', async (c) => {
  const parsed = RoadTrafficRequestSchema.safeParse({ pref: c.req.param('pref'), road: c.req.query('road'), noCache: c.req.query('noCache') === 'true' || c.req.query('noCache') === '1' });
  if (!parsed.success) return formatError(c, 'Invalid road traffic parameters', 'INVALID_INPUT', 400, false, parsed.error.format());

  try {
    const result = await fetchRoadTraffic(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TrafficInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Road traffic fetch failed', 'TRAFFIC_ERROR', 500);
  }
});

// e-Gov キーワード法令検索 (POST /gov/laws)
publicDataRoutes.post('/gov/laws', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }

  const parsed = LawSearchRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'keyword is required for law search', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await searchLaws(parsed.data);
    return c.json(result);
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Law search failed', 'GOV_ERROR', 500);
  }
});

// e-Gov 法令条文・本文詳細取得 (POST /gov/law-text)
publicDataRoutes.post('/gov/law-text', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }

  const parsed = LawDataRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'lawId is required for law text retrieval', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await getLawData(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof GovInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Law text retrieval failed', 'GOV_ERROR', 500);
  }
});

// 国会会議録検索 (POST /gov/diet-minutes & GET /gov/diet-minutes)
publicDataRoutes.post('/gov/diet-minutes', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = DietMinutesSearchRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid diet minutes search parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await searchDietMinutes(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof GovInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Diet minutes search failed', 'GOV_ERROR', 500);
  }
});

publicDataRoutes.get('/gov/diet-minutes', async (c) => {
  const parsed = DietMinutesSearchRequestSchema.safeParse({
    keyword: c.req.query('keyword') || c.req.query('query') || c.req.query('any'),
    speaker: c.req.query('speaker'),
    nameOfHouse: c.req.query('nameOfHouse') || undefined,
    nameOfMeeting: c.req.query('nameOfMeeting') || c.req.query('meeting'),
    from: c.req.query('from'),
    until: c.req.query('until'),
    limit: queryNumber(c, 'limit', { strict: true }),
    noCache: c.req.query('noCache') === 'true' || c.req.query('noCache') === '1',
  });
  if (!parsed.success) return formatError(c, 'Invalid diet minutes search parameters', 'INVALID_INPUT', 400, false, parsed.error.format());

  try {
    const result = await searchDietMinutes(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof GovInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Diet minutes search failed', 'GOV_ERROR', 500);
  }
});

// Nominatim 座標解決 & 国土地理院 標高取得 (POST /geo/elevation & GET /geo/elevation)
publicDataRoutes.post('/geo/elevation', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = ElevationRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid elevation parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }
  const badWhere = elevationWhereError(parsed.data);
  if (badWhere) return formatError(c, badWhere, 'INVALID_INPUT', 400, false);

  try {
    const result = await fetchElevationAndCoordinates(parsed.data);
    return c.json(result);
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Elevation fetch failed', 'GEO_ERROR', 500);
  }
});

publicDataRoutes.get('/geo/elevation', async (c) => {
  const parsed = ElevationRequestSchema.safeParse({
    address: c.req.query('address') || c.req.query('q'),
    lat: queryNumber(c, 'lat', { strict: true }),
    lon: queryNumber(c, 'lon', { strict: true }),
    noCache: c.req.query('noCache') === 'true' || c.req.query('noCache') === '1',
  });
  if (!parsed.success) {
    return formatError(c, 'Invalid elevation parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }
  const badWhere = elevationWhereError(parsed.data);
  if (badWhere) return formatError(c, badWhere, 'INVALID_INPUT', 400, false);

  try {
    const result = await fetchElevationAndCoordinates(parsed.data);
    return c.json(result);
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Elevation fetch failed', 'GEO_ERROR', 500);
  }
});

// OpenPOI 全国施設POI検索 (POST /geo/poi, GET /geo/poi)
publicDataRoutes.post('/geo/poi', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = PoiSearchRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid POI search parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await searchOpenPoi(parsed.data);
    return c.json(result);
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'POI search failed', 'GEO_ERROR', 500);
  }
});

publicDataRoutes.get('/geo/poi', async (c) => {
  const parsed = PoiSearchRequestSchema.safeParse({
    query: c.req.query('query') ?? c.req.query('q'),
    lat: queryNumber(c, 'lat'),
    lon: queryNumber(c, 'lon'),
    radiusMeters: queryNumber(c, 'radiusMeters') ?? queryNumber(c, 'radius'),
    center: c.req.query('center'),
    bbox: c.req.query('bbox'),
    limit: queryNumber(c, 'limit'),
    noCache: c.req.query('noCache') === 'true',
    withAddress: c.req.query('withAddress') === 'true' ? true : undefined,
  });
  if (!parsed.success) {
    return formatError(c, 'Invalid POI search parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await searchOpenPoi(parsed.data);
    return c.json(result);
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'POI search failed', 'GEO_ERROR', 500);
  }
});

// ABR 住所データ: 郵便番号・正規化・逆ジオコーディング。住所モジュールは呼ばれたときだけ読み込む。
async function addressErrorResponse(c: Context, err: unknown) {
  const { AddressDisabledError, AddressInputError, AddressPendingError, AddressUnavailableError, addressErrorMessage } = await import('../services/address_errors.js');
  const message = addressErrorMessage(err) || errorMessage(err) || 'Address lookup failed';
  // Sora の構築の順番・予算で断った（AddressBusyError。取得の失敗ではない）: 429 と Retry-After。断った宛先・時間切れは 403・408
  const failed = failureResponse(c, err);
  if (failed) return failed;
  if (err instanceof AddressInputError) return formatError(c, message, 'INVALID_INPUT', 400);
  if (err instanceof AddressDisabledError) return formatError(c, message, 'ADDRESS_DISABLED', 404);
  // 待ち時間までにデータが揃わなかった。構築は裏で続くので、しばらくして再実行すれば答えられる。
  if (err instanceof AddressPendingError) return formatError(c, message, 'ADDRESS_DATA_PENDING', 502, true);
  if (err instanceof AddressUnavailableError) return formatError(c, message, 'ADDRESS_DATA_UNAVAILABLE', 502, !err.blocked);
  return formatError(c, message, 'GEO_ERROR', 500);
}

async function readJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

publicDataRoutes.post('/geo/postal-code', async (c) => {
  const parsed = PostalCodeRequestSchema.safeParse(await readJsonBody(c));
  if (!parsed.success) return formatError(c, 'Invalid postal code parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  try {
    const { searchPostalCode } = await import('../services/address_tools.js');
    return c.json(await searchPostalCode(parsed.data));
  } catch (err) {
    return addressErrorResponse(c, err);
  }
});

publicDataRoutes.get('/geo/postal-code', async (c) => {
  const parsed = PostalCodeRequestSchema.safeParse({ zipcode: c.req.query('zipcode'), address: c.req.query('address') });
  if (!parsed.success) return formatError(c, 'Invalid postal code parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  try {
    const { searchPostalCode } = await import('../services/address_tools.js');
    return c.json(await searchPostalCode(parsed.data));
  } catch (err) {
    return addressErrorResponse(c, err);
  }
});

publicDataRoutes.post('/geo/address/normalize', async (c) => {
  const parsed = NormalizeAddressRequestSchema.safeParse(await readJsonBody(c));
  if (!parsed.success) return formatError(c, 'Invalid address parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  try {
    const { normalizeAddressTool } = await import('../services/address_tools.js');
    return c.json(await normalizeAddressTool(parsed.data));
  } catch (err) {
    return addressErrorResponse(c, err);
  }
});

publicDataRoutes.get('/geo/address/normalize', async (c) => {
  const parsed = NormalizeAddressRequestSchema.safeParse({
    address: c.req.query('address'),
    level: queryNumber(c, 'level'),
    zipcode: c.req.query('zipcode'),
    lat: queryNumber(c, 'lat'),
    lon: queryNumber(c, 'lon'),
    compareAddress: c.req.query('compareAddress'),
  });
  if (!parsed.success) return formatError(c, 'Invalid address parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  try {
    const { normalizeAddressTool } = await import('../services/address_tools.js');
    return c.json(await normalizeAddressTool(parsed.data));
  } catch (err) {
    return addressErrorResponse(c, err);
  }
});

publicDataRoutes.post('/geo/reverse', async (c) => {
  const parsed = ReverseGeocodeRequestSchema.safeParse(await readJsonBody(c));
  if (!parsed.success) return formatError(c, 'Invalid reverse geocode parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  try {
    const { reverseGeocodeTool } = await import('../services/address_tools.js');
    return c.json(await reverseGeocodeTool(parsed.data));
  } catch (err) {
    return addressErrorResponse(c, err);
  }
});

publicDataRoutes.get('/geo/reverse', async (c) => {
  const parsed = ReverseGeocodeRequestSchema.safeParse({
    lat: queryNumber(c, 'lat'), lon: queryNumber(c, 'lon'), maxDistanceMeters: queryNumber(c, 'maxDistanceMeters'),
  });
  if (!parsed.success) return formatError(c, 'Invalid reverse geocode parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  try {
    const { reverseGeocodeTool } = await import('../services/address_tools.js');
    return c.json(await reverseGeocodeTool(parsed.data));
  } catch (err) {
    return addressErrorResponse(c, err);
  }
});

// 5 空港フライト運航状況検索 (POST /traffic/flight, GET /traffic/flight, GET /traffic/flight/:airport)
publicDataRoutes.post('/traffic/flight', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = FlightStatusRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid flight status parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await fetchFlightStatus(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TrafficInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Flight status fetch failed', 'TRAFFIC_ERROR', 500);
  }
});

/** GET の /traffic/flight の入力を、POST と同じスキーマで読む */
const flightQuery = (c: Context, airport: string | undefined) => FlightStatusRequestSchema.safeParse({
  airport,
  type: c.req.query('type') || undefined,
  category: c.req.query('category') || undefined,
  flightNumber: c.req.query('flightNumber') || c.req.query('flight'),
  keyword: c.req.query('keyword') || c.req.query('query'),
  noCache: c.req.query('noCache') === 'true' || c.req.query('noCache') === '1',
});

publicDataRoutes.get('/traffic/flight', async (c) => {
  const parsed = flightQuery(c, c.req.query('airport'));
  if (!parsed.success) return formatError(c, 'Invalid flight status parameters', 'INVALID_INPUT', 400, false, parsed.error.format());

  try {
    const result = await fetchFlightStatus(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TrafficInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Flight status fetch failed', 'TRAFFIC_ERROR', 500);
  }
});

publicDataRoutes.get('/traffic/flight/:airport', async (c) => {
  const parsed = flightQuery(c, c.req.param('airport'));
  if (!parsed.success) return formatError(c, 'Invalid flight status parameters', 'INVALID_INPUT', 400, false, parsed.error.format());

  try {
    const result = await fetchFlightStatus(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof TrafficInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Flight status fetch failed', 'TRAFFIC_ERROR', 500);
  }
});
