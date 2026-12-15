import * as cheerio from 'cheerio';
import { JMA_CLASS10, JMA_OFFICES } from '../jma_areas.js';
import { getFromCache, setToCache, CACHE_TTL_DEFAULT, CACHE_TTL_EMPTY, CACHE_TTL_WEATHER } from '../cache.js';
import type { TransitSearchOptions, WeatherForecastOptions } from '../types.js';
import { ResourceBusyError } from '../errors.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit, readTextWithLimit } from '../net/safe_transport.js';
import { AreaInputError, resolveCityId } from './jma_area.js';

/** 乗換案内のページの、ヘッダーまでと、本文の読み込みの、それぞれの時間の上限（ミリ秒） */
const TRANSIT_TIMEOUT_MS = 15_000;
/** 気象庁の予報・概況の JSON の、同じ上限（ミリ秒） */
const JMA_TIMEOUT_MS = 10_000;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

function tokyoNow(now: Date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute) };
}

/** date(YYYYMMDD)/time(HHMM) と year..minute を統合し、省略分は東京の現在時刻で埋める。 */
export function resolveTransitDateTime(opts: TransitSearchOptions, now = new Date()) {
  const base = tokyoNow(now);
  const date = opts.date?.match(/^(\d{4})(\d{2})(\d{2})$/);
  const time = opts.time?.match(/^(\d{2})(\d{2})$/);
  return {
    year: opts.year ?? (date ? Number(date[1]) : base.year),
    month: opts.month ?? (date ? Number(date[2]) : base.month),
    day: opts.day ?? (date ? Number(date[3]) : base.day),
    hour: opts.hour ?? (time ? Number(time[1]) : base.hour),
    minute: opts.minute ?? (time ? Number(time[2]) : base.minute),
  };
}

export function transitCacheKey(opts: TransitSearchOptions): string {
  const dt = resolveTransitDateTime(opts);
  return `transit:v2:${JSON.stringify([
    opts.from, opts.to, opts.via ?? [], dt.year, dt.month, dt.day, dt.hour, dt.minute,
    opts.timeType ?? 'departure', opts.ticket ?? 'ic', opts.seatPreference ?? '', opts.walkSpeed ?? '', opts.sortBy ?? 'time',
    opts.useAirline !== false, opts.useShinkansen !== false, opts.useExpress !== false,
    opts.useHighwayBus !== false, opts.useLocalBus !== false, opts.useFerry !== false,
  ])}`;
}

/** 乗換案内の URL パラメータを組み立てる */
export function buildTransitUrl(opts: TransitSearchOptions): string {
  const base = 'https://transit.yahoo.co.jp/search/result';
  const params = new URLSearchParams();

  params.set('from', opts.from);
  params.set('to', opts.to);
  params.set('flatlon', '');
  params.set('tlatlon', '');

  // 経由駅（最大3駅）
  const via = opts.via || [];
  for (let i = 0; i < 3; i++) {
    params.set(`via${i + 1}`, via[i] || '');
    params.set(`viacode${i + 1}`, '');
  }

  // 日時
  const dt = resolveTransitDateTime(opts);
  params.set('y', String(dt.year));
  params.set('m', String(dt.month).padStart(2, '0'));
  params.set('d', String(dt.day).padStart(2, '0'));
  params.set('hh', String(dt.hour).padStart(2, '0'));
  params.set('m1', String(Math.floor(dt.minute / 10)));
  params.set('m2', String(dt.minute % 10));

  // 時刻タイプ
  const timeTypeMap: Record<string, string> = {
    departure: '1',
    arrival: '4',
    first_train: '3',
    last_train: '2',
    unspecified: '1',
  };
  params.set('type', timeTypeMap[opts.timeType || 'departure'] || '1');

  // 運賃タイプ
  params.set('ticket', opts.ticket === 'cash' ? 'normal' : 'ic');

  // 座席指定（expkind。shin は新幹線を使うかどうかのフラグ）
  const seatMap: Record<string, string> = { non_reserved: '1', reserved: '2', green: '3' };
  params.set('expkind', seatMap[opts.seatPreference || 'non_reserved'] || '1');

  // 歩く速度
  const walkMap: Record<string, string> = { fast: '1', slightly_fast: '2', slightly_slow: '3', slow: '4' };
  params.set('ws', walkMap[opts.walkSpeed || 'slightly_slow'] || '3');

  // 並び順（0: 到着が早い順、1: 料金が安い順、2: 乗り換え回数順）
  const sortMap: Record<string, string> = { time: '0', fare: '1', transfer: '2' };
  params.set('s', sortMap[opts.sortBy || 'time'] || '0');

  // 交通手段フラグ
  params.set('al', opts.useAirline !== false ? '1' : '0');
  params.set('shin', opts.useShinkansen !== false ? '1' : '0');
  params.set('ex', opts.useExpress !== false ? '1' : '0');
  params.set('hb', opts.useHighwayBus !== false ? '1' : '0');
  params.set('lb', opts.useLocalBus !== false ? '1' : '0');
  params.set('sr', opts.useFerry !== false ? '1' : '0');

  params.set('kw', opts.from);

  return `${base}?${params.toString()}`;
}

/** HTML からルート情報をパースする */
function parseTransitHtml(html: string, opts: TransitSearchOptions): any {
  const $ = cheerio.load(html);
  const routes: any[] = [];

  // 各ルートブロックを解析
  $('.routeList .route, .routeDetail, #route01, #route02, #route03, #route04, #route05, .routeCand').each((i, el) => {
    const routeEl = $(el);

    // ルートサマリー情報
    const summary = routeEl.find('.summary, .routeSummary').first();
    const timeText = summary.find('.time, .reqTime').text().trim() || routeEl.find('.time').first().text().trim();
    const transferText = summary.find('.transfer, .transfer-num').text().trim() || routeEl.find('.transfer').first().text().trim();
    const fareText = summary.find('.fare, .fare-num').text().trim() || routeEl.find('.fare').first().text().trim();

    // 区間詳細
    const sections: any[] = [];
    routeEl.find('.section, li.routeDetail, .access, .routeStep').each((j, sec) => {
      const secEl = $(sec);
      const lineName = secEl.find('.lineName, .transport, .name').text().trim();
      const fromStation = secEl.find('.staName .from, .dep .name, .startName').text().trim();
      const toStation = secEl.find('.staName .to, .arr .name, .endName').text().trim();
      const depTime = secEl.find('.dep .time, .depTime, .startTime').text().trim();
      const arrTime = secEl.find('.arr .time, .arrTime, .endTime').text().trim();

      if (lineName || fromStation || toStation) {
        sections.push({
          line: lineName || undefined,
          from: fromStation || undefined,
          to: toStation || undefined,
          departureTime: depTime || undefined,
          arrivalTime: arrTime || undefined,
        });
      }
    });

    if (timeText || fareText || sections.length > 0) {
      routes.push({
        index: i + 1,
        totalTime: timeText || undefined,
        transfers: transferText || undefined,
        fare: fareText || undefined,
        sections: sections.length > 0 ? sections : undefined,
      });
    }
  });

  // フォールバック: routeList 形式でなかった場合、より汎用的にパース
  if (routes.length === 0) {
    const resultSummaries: any[] = [];
    $('#srline, .elmRouteDetail, #rsltlst li').each((i, el) => {
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      if (text.length > 10) {
        resultSummaries.push({
          index: i + 1,
          summary: text.substring(0, 500),
        });
      }
    });
    if (resultSummaries.length > 0) {
      return {
        source: 'transit',
        from: opts.from,
        to: opts.to,
        via: opts.via,
        routes: resultSummaries,
        note: 'Summary mode: structured parsing did not match, providing raw summaries.',
      };
    }

    const bodyText = $('body').text().replace(/\s+/g, ' ').trim();
    const transitSection = bodyText.substring(0, 2000);
    return {
      source: 'transit',
      from: opts.from,
      to: opts.to,
      via: opts.via,
      rawText: transitSection,
      note: 'Could not parse structured route data. Providing raw text.',
    };
  }

  return {
    source: 'transit',
    from: opts.from,
    to: opts.to,
    via: opts.via,
    routeCount: routes.length,
    routes,
  };
}

/** 乗換案内のメイン関数 */
export async function searchTransitRoute(input: TransitSearchOptions): Promise<any> {
  const opts = { ...input, ...resolveTransitDateTime(input) };
  const cacheKey = transitCacheKey(opts);
  const cached = getFromCache<any>(cacheKey);
  if (cached) return cached;

  const url = buildTransitUrl(opts);

  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'ja,en;q=0.5',
    },
    signal: AbortSignal.timeout(TRANSIT_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`Yahoo Transit returned HTTP ${res.status}`);
  }

  const html = await readTextWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: TRANSIT_TIMEOUT_MS });
  const result = parseTransitHtml(html, opts);

  // ルートを読めなかった結果（note つきの要約・本文の写し。保守のページもこれになる）は、短くだけキャッシュする
  setToCache(cacheKey, result, result.note ? CACHE_TTL_EMPTY : CACHE_TTL_DEFAULT);
  return result;
}

/**
 * 予報区（または気象台）の番号から、予報の JSON を出す気象台の番号。北海道・鹿児島・沖縄は XX0000 ではなく、
 * 十勝・奄美の予報は別の気象台（014100・460100）の JSON に入る
 */
function weatherOfficeOf(cityId: string): string {
  const area = JMA_CLASS10[cityId];
  const office = area ? (area.forecastOffice ?? area.office) : JMA_OFFICES[cityId] ? cityId : undefined;
  if (!office) throw new AreaInputError(`地点ID「${cityId}」が見つかりません`);
  return office;
}

const WEATHER_CODE_TELOP: Record<string, string> = {
  '100': '晴れ', '101': '晴時々曇', '102': '晴一時雨', '103': '晴時々雨', '104': '晴一時雪', '105': '晴時々雪',
  '110': '晴のち時々曇', '111': '晴のち曇', '112': '晴のち一時雨', '113': '晴のち時々雨', '114': '晴のち雨',
  '200': '曇り', '201': '曇時々晴', '202': '曇一時雨', '203': '曇時々雨', '204': '曇一時雪', '205': '曇時々雪',
  '210': '曇のち時々晴', '211': '曇のち晴', '212': '曇のち一時雨', '213': '曇のち時々雨', '214': '曇のち雨',
  '300': '雨', '301': '雨時々晴', '302': '雨時々止む', '303': '雨時々雪', '304': '雨一時雪',
  '311': '雨のち晴', '313': '雨のち曇', '314': '雨のち時々雪', '315': '雨のち雪',
  '400': '雪', '401': '雪時々晴', '402': '雪時々止む', '403': '雪時々雨',
  '411': '雪のち晴', '413': '雪のち曇', '414': '雪のち雨',
};

/** 気象庁の天気の符号の頭の数字（1 晴・2 曇・3 雨・4 雪）の天気 */
const WEATHER_CODE_FAMILY: Record<string, string> = { '1': '晴れ', '2': '曇り', '3': '雨', '4': '雪' };

/**
 * 天気の符号の文。表に無い符号（週間予報の 260 など）は、天気の文の頭から、文が無ければ符号の頭の数字から決める。
 * どちらでも決まらない（符号が無い・頭が 1〜4 でない）ときだけ「不明」（晴れにしない）
 */
function getTelopFromCode(code: string | undefined, weatherText?: string): string {
  if (code && WEATHER_CODE_TELOP[code]) return WEATHER_CODE_TELOP[code];
  if (weatherText) {
    if (weatherText.startsWith('晴')) return '晴れ';
    if (weatherText.startsWith('くもり') || weatherText.startsWith('曇')) return '曇り';
    if (weatherText.startsWith('雨')) return '雨';
    if (weatherText.startsWith('雪')) return '雪';
  }
  return (code && WEATHER_CODE_FAMILY[code[0]]) || '不明';
}

const DATE_LABELS = ['今日', '明日', '明後日'];
/** YYYY-MM-DD の日の名前。today（日本時間の今日）からの日数で、3 日目からは「n日後」 */
function dateLabelOf(date: string, today: string): string {
  const diff = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  return DATE_LABELS[diff] ?? `${diff}日後`;
}

/** 天気予報を取得 (気象庁公式オープンデータ API 直接通信 / 完全自律型) */
export async function fetchWeatherForecast(options: WeatherForecastOptions): Promise<any> {
  const cityId = resolveCityId(options.city);
  const officeCode = weatherOfficeOf(cityId);
  const days = Math.min(Math.max(options.days ?? 7, 1), 8);
  // 日本時間の今日。日の名前（今日・明日…）はこの日から数え、これより前の日（0〜5 時に最新の、前の日の 17 時の発表の「今日」）は返さない
  const { year, month, day } = tokyoNow(new Date());
  const today = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const cacheKey = `weather:v3:${cityId}:${days}:${today}`;
  // キャッシュには入力に依らない中身だけを入れ、返すときに今の入力の地名を付ける
  const withCity = (result: any) => ({ ...result, location: { ...result.location, city: options.city } });

  if (!options.noCache) {
    const cached = getFromCache<any>(cacheKey);
    if (cached) return withCity(cached);
  }

  // 概況の失敗は null（下で warnings）。Sora の側の混み合いは、概況の欠けた予報にせず投げる（共有のキャッシュに入れない）
  const nullUnlessBusy = (error: unknown): null => {
    if (error instanceof ResourceBusyError) throw error;
    return null;
  };
  // 気象庁（JMA）公式 API 直接通信（一次ソース一本化）
  const [forecastRes, overviewRes] = await Promise.all([
    fetch(`https://www.jma.go.jp/bosai/forecast/data/forecast/${officeCode}.json`, {
      headers: { 'User-Agent': 'Sora/2.0' },
      signal: AbortSignal.timeout(JMA_TIMEOUT_MS),
    }),
    fetch(`https://www.jma.go.jp/bosai/forecast/data/overview_forecast/${officeCode}.json`, {
      headers: { 'User-Agent': 'Sora/2.0' },
      signal: AbortSignal.timeout(JMA_TIMEOUT_MS),
    }).catch(nullUnlessBusy),
  ]);

  if (!forecastRes.ok) {
    throw new Error(`JMA Weather API returned HTTP ${forecastRes.status}`);
  }

  const forecastData: any = await readJsonWithLimit(forecastRes, DEFAULT_MAX_BODY_BYTES, { timeoutMs: JMA_TIMEOUT_MS });
  // 概況は添え物。取れない（つながらない・HTTP の誤り・JSON でない・本文の欄が無い）ときは、どれも予報だけを返して warnings で知らせる
  const overviewJson: any = overviewRes?.ok
    ? await readJsonWithLimit(overviewRes, DEFAULT_MAX_BODY_BYTES, { timeoutMs: JMA_TIMEOUT_MS }).catch(nullUnlessBusy)
    : null;
  const overviewData: any = typeof overviewJson?.text === 'string' || typeof overviewJson?.headlineText === 'string' ? overviewJson : null;
  // 予報の欄（短期予報の timeSeries）の無い 200 の JSON と、時刻の並びか天気の符号のある地域を読めない答えは、上流の失敗（予報の 0 日・「不明」の天気を 1 時間キャッシュしない）
  const weatherSeries = Array.isArray(forecastData) && Array.isArray(forecastData[0]?.timeSeries) ? forecastData[0].timeSeries[0] : undefined;
  if (!Array.isArray(weatherSeries?.timeDefines) || !Array.isArray(weatherSeries.areas) || !weatherSeries.areas.some((a: any) => Array.isArray(a?.weatherCodes))) {
    throw new Error('JMA Weather API returned an unexpected forecast shape');
  }

  const shortForecast = forecastData[0];
  const weeklyForecast = forecastData[1];

  const timeDefines: string[] = shortForecast?.timeSeries?.[0]?.timeDefines || [];
  const weatherAreas: any[] = shortForecast?.timeSeries?.[0]?.areas || [];
  const popAreas: any[] = shortForecast?.timeSeries?.[1]?.areas || [];
  const tempAreas: any[] = shortForecast?.timeSeries?.[2]?.areas || [];
  // 降水確率と気温は天気と別の時刻の並び（17 時の発表なら降水確率は今日 18 時から、気温は明日の分だけ）。日と時間帯で引く
  const popTimes: string[] = shortForecast?.timeSeries?.[1]?.timeDefines || [];
  const tempTimes: string[] = shortForecast?.timeSeries?.[2]?.timeDefines || [];

  const targetArea = weatherAreas.find((a: any) => a.area?.code === cityId) || weatherAreas[0];
  const targetPop = popAreas.find((a: any) => a.area?.code === cityId) || popAreas[0];
  // 気温の地点は予報区の表の先頭の地点の名前で選ぶ（JSON の地点の並びは予報区の並びと同じとは限らない）。無ければ最初の地点
  const targetTemp = tempAreas.find((a: any) => a.area?.name === JMA_CLASS10[cityId]?.points[0]) ?? tempAreas[0];
  /** その日のその時刻（"00" など）の値。無い・空なら undefined */
  const valueAt = (times: string[], values: string[] | undefined, date: string, hour: string): string | undefined => {
    const v = values?.[times.findIndex((t) => t.startsWith(`${date}T${hour}:`))];
    return v === undefined || v === '' ? undefined : v;
  };
  const pop = (date: string, hour: string) => {
    const v = valueAt(popTimes, targetPop?.pops, date, hour);
    return v === undefined ? '--%' : `${v}%`;
  };
  const temp = (date: string, hour: string) => {
    const v = valueAt(tempTimes, targetTemp?.temps, date, hour);
    return v === undefined ? null : `${v}℃`;
  };

  const forecasts = [];
  const seenDates = new Set<string>();

  // 1. 短期予報 (今日・明日・明後日)
  for (let i = 0; i < timeDefines.length; i++) {
    const rawDate = timeDefines[i];
    const dateStr = rawDate ? rawDate.split('T')[0] : '';
    if (!dateStr || dateStr < today || seenDates.has(dateStr)) continue;
    seenDates.add(dateStr);

    const wCode: string | undefined = targetArea?.weatherCodes?.[i] || undefined;
    const wDetail = targetArea?.weathers?.[i] || '';
    const wind = targetArea?.winds?.[i] || null;
    const wave = targetArea?.waves?.[i] || null;

    forecasts.push({
      date: dateStr,
      dateLabel: dateLabelOf(dateStr, today),
      telop: getTelopFromCode(wCode, wDetail),
      detail: {
        weather: wDetail,
        wind,
        wave,
      },
      // 気温は 0 時が朝の最低、9 時が日中の最高
      temperature: { min: temp(dateStr, '00'), max: temp(dateStr, '09') },
      chanceOfRain: {
        T00_06: pop(dateStr, '00'),
        T06_12: pop(dateStr, '06'),
        T12_18: pop(dateStr, '12'),
        T18_24: pop(dateStr, '18'),
      },
      ...(wCode ? { image: `https://www.jma.go.jp/bosai/forecast/img/${wCode}.svg` } : {}),
    });
  }

  // 2. 週間予報 (3日目以降〜最大7日先) をマージ
  if (weeklyForecast) {
    const weeklyTimeDefines: string[] = weeklyForecast.timeSeries?.[0]?.timeDefines || [];
    const weeklyWeatherAreas: any[] = weeklyForecast.timeSeries?.[0]?.areas || [];
    const weeklyTempAreas: any[] = weeklyForecast.timeSeries?.[1]?.areas || [];

    // 週間予報の地域は予報区をまとめたもの（"中部・南部"・"下北・三八上北"）や気象台の範囲（"鹿児島県（奄美地方除く）"）。
    // 予報区の番号、気象台の番号、名前（"中部" は "中部・南部"、"沿岸北部" は "沿岸"）の順で選ぶ
    const areaName: string = JMA_CLASS10[cityId]?.name ?? '';
    const targetWeeklyWeather =
      weeklyWeatherAreas.find((a: any) => a.area?.code === cityId) ??
      weeklyWeatherAreas.find((a: any) => a.area?.code === officeCode) ??
      weeklyWeatherAreas.find((a: any) => areaName && a.area?.name && (a.area.name.split('・').includes(areaName) || areaName.startsWith(a.area.name))) ??
      weeklyWeatherAreas[0];
    // 気温の地点は、短期予報と同じく予報区の表の先頭の地点の名前で選ぶ。週間予報に無い地点（飯田・むつなど）は、
    // 選んだ地域と同じ位置の地点（気温の地点は地域と同じ並び）
    const targetWeeklyTemp =
      weeklyTempAreas.find((a: any) => a.area?.name === JMA_CLASS10[cityId]?.points[0]) ??
      weeklyTempAreas[weeklyWeatherAreas.indexOf(targetWeeklyWeather)] ??
      weeklyTempAreas[0];

    for (let j = 0; j < weeklyTimeDefines.length; j++) {
      const rawDate = weeklyTimeDefines[j];
      const dateStr = rawDate ? rawDate.split('T')[0] : '';
      if (!dateStr || dateStr < today || seenDates.has(dateStr)) continue;
      seenDates.add(dateStr);

      const wCode: string | undefined = targetWeeklyWeather?.weatherCodes?.[j] || undefined;
      const popVal = targetWeeklyWeather?.pops?.[j];
      const popStr = popVal !== undefined && popVal !== '' ? `${popVal}%` : '--%';
      const reliability = targetWeeklyWeather?.reliabilities?.[j] || undefined;
      const minTemp = targetWeeklyTemp?.tempsMin?.[j];
      const maxTemp = targetWeeklyTemp?.tempsMax?.[j];

      forecasts.push({
        date: dateStr,
        dateLabel: dateLabelOf(dateStr, today),
        telop: getTelopFromCode(wCode),
        reliability,
        temperature: {
          min: minTemp && minTemp !== '' ? `${minTemp}℃` : null,
          max: maxTemp && maxTemp !== '' ? `${maxTemp}℃` : null,
        },
        chanceOfRain: {
          allDay: popStr,
          T00_06: popStr,
          T06_12: popStr,
          T12_18: popStr,
          T18_24: popStr,
        },
        ...(wCode ? { image: `https://www.jma.go.jp/bosai/forecast/img/${wCode}.svg` } : {}),
      });
    }
  }

  const resultForecasts = forecasts.slice(0, days);

  const formatted = {
    source: 'weather',
    cityId,
    title: `${targetArea?.area?.name || JMA_CLASS10[cityId]?.name || cityId} の天気`,
    publishedTime: shortForecast?.reportDatetime,
    publicTime: shortForecast?.reportDatetime,
    publishingOffice: shortForecast?.publishingOffice || '気象庁',
    location: {
      area: targetArea?.area?.name,
      prefecture: targetArea?.area?.name,
    },
    temperatureArea: targetTemp?.area?.name,
    overview: overviewData?.text || overviewData?.headlineText || '',
    description: {
      headline: overviewData?.headlineText || '',
      body: overviewData?.text || '',
      text: overviewData?.text || '',
      publicTime: overviewData?.reportDatetime || '',
    },
    forecasts: resultForecasts,
    link: `https://www.jma.go.jp/bosai/forecast/#area_type=class20&area_code=${cityId}`,
    ...(overviewData ? {} : { warnings: ['気象庁の概況（overview_forecast）を取得できなかったため、overview と description は空です'] }),
    cached: false,
  };

  // 概況の欠けた結果は、一時的な不調を長く残さないよう短くだけキャッシュする
  if (!options.noCache) setToCache(cacheKey, formatted, overviewData ? CACHE_TTL_WEATHER : CACHE_TTL_EMPTY);
  return withCity(formatted);
}
