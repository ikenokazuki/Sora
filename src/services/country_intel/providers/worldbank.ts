import { iso2ToIso3 } from '../geo_codes.js';
import type { ProviderInput, AcquisitionItem, CountryIntelProvider } from '../provider_registry.js';
import { ProviderHttpError, ProviderNetworkError } from '../provider_registry.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit } from '../../../net/safe_transport.js';
import { cutoffGap, PROVIDER_BODY_TIMEOUT_MS, providerCutoff, rethrowIfBusy } from '../provider_http.js';
import type { ProviderFetch } from '../provider_http.js';
import type { EvidenceDetail } from '../detail.js';
import type { TemporalMetric } from '../types.js';

export interface WorldBankIndicator { id: string; label: string; unit: string; }

export const WORLD_BANK_INDICATORS: readonly WorldBankIndicator[] = [
  { id: 'NY.GDP.MKTP.CD', label: 'GDP nominal', unit: 'USD' },
  { id: 'NY.GDP.MKTP.KD.ZG', label: 'GDP growth', unit: '%' },
  { id: 'FP.CPI.TOTL.ZG', label: 'Inflation CPI', unit: '%' },
  { id: 'SL.UEM.TOTL.ZS', label: 'Unemployment', unit: '%' },
  { id: 'SP.POP.TOTL', label: 'Population', unit: 'persons' },
  { id: 'NE.TRD.GNFS.ZS', label: 'Trade share of GDP', unit: '%' },
];

export type WorldBankFixture = [unknown, { indicator?: { id?: string }; countryiso3code?: string; date?: string; value?: number | null }[]];

export function buildWorldBankUrl(countryCode: string, indicator = 'NY.GDP.MKTP.CD', fromYear?: number, toYear?: number): string {
  const to = toYear ?? new Date().getUTCFullYear();
  const from = fromYear ?? to - 10;
  const params = new URLSearchParams({ format: 'json', per_page: '20', date: from + ':' + to });
  return 'https://api.worldbank.org/v2/country/' + encodeURIComponent(countryCode) + '/indicator/' + encodeURIComponent(indicator) + '?' + params.toString();
}

export interface WorldBankSeriesPoint { date: string; value: number; }

export function parseWorldBankResponse(fixture: WorldBankFixture, input: ProviderInput): AcquisitionItem[] {
  const parsed = parseWorldBankIndicator(fixture, WORLD_BANK_INDICATORS[0], buildWorldBankUrl('XXX'), input);
  return parsed ? [{ metric: parsed.metric }] : [];
}

export function parseWorldBankIndicator(fixture: WorldBankFixture, indicator: WorldBankIndicator, sourceUrl: string, input: ProviderInput, now = new Date()): { metric: TemporalMetric; detail: EvidenceDetail } | undefined {
  if (!Array.isArray(fixture) || !Array.isArray(fixture[1])) throw new ProviderHttpError(502, undefined, 'WorldBank envelope missing observations');
  const rows = fixture[1];
  // 観測の行はあるのに、年（date）と値（value。値の無い年は null）の欄を持つ行が 1 つも無い答えは、形の変化（「データなし」にしない）。値が全部 null の系列は、本当にデータの無い指標
  if (rows.length > 0 && !rows.some((r) => typeof r?.date === 'string' && 'value' in r)) throw new ProviderHttpError(502, undefined, 'WorldBank observations unreadable');
  const points: WorldBankSeriesPoint[] = rows
    .filter((r) => r.date && typeof r.value === 'number')
    .map((r) => ({ date: r.date as string, value: r.value as number }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  const latest = points[0];
  if (!latest) return undefined;
  const previous = points[1];
  const metric: TemporalMetric = {
    key: 'worldbank:' + indicator.id, current: latest.value, window: 'yearly',
    direction: previous ? (latest.value > previous.value ? 'rising' : latest.value < previous.value ? 'falling' : 'stable') : 'unknown',
  };
  const evidenceId = 'wb:' + (input.region.countryCode ?? 'unknown') + ':' + indicator.id;
  const detail: EvidenceDetail = {
    evidenceId, providerId: 'worldbank', providerItemId: indicator.id, sourceRecordUrl: sourceUrl,
    contentKind: 'structured_record',
    blocks: [{ index: 0, text: indicator.label + ' ' + String(latest.value) + ' ' + indicator.unit + ' (' + latest.date + ')' }],
    structuredData: { indicator: indicator.id, label: indicator.label, unit: indicator.unit, sourceUrl, observations: points },
    publishedAt: latest.date, retrievedAt: now.toISOString(),
    timeBasis: 'provider_statistical_year', geographyBasis: 'request_region',
    sourceStatus: 'unverified', contentTruncated: false,
  };
  return { metric, detail };
}

export function createWorldBankProvider(fetchFn?: ProviderFetch, indicators: readonly WorldBankIndicator[] = WORLD_BANK_INDICATORS): CountryIntelProvider {
  const runFetch: ProviderFetch = fetchFn ?? ((async (url: string, init?: RequestInit) => fetch(url, init)) as ProviderFetch);
  return {
    id: 'worldbank', areas: ['economy', 'historical_context'], latencyClass: 'historical', defaultTtlSeconds: 86400,
    collectionWindowDays: 3650,
    async run(input: ProviderInput, signal: AbortSignal) {
      const iso3 = input.region.countryCode ? iso2ToIso3(input.region.countryCode) : undefined;
      if (!iso3) {
        return { items: [], coverage: ['economy'], status: 'unavailable' as const, errorCode: 'PROVIDER_REGION_UNSUPPORTED' };
      }
      const items: AcquisitionItem[] = [];
      /** 取れなかった指標（切り上げのほか） */
      const failed: { area: string; reason: string }[] = [];
      let lastError: unknown;
      // 取得は順に出すので、実行の時間の上限より前に切り上げ、止まった指標を待って、取れた指標まで捨てない
      const { cutoff, signal: fetchSignal } = providerCutoff(input, signal);
      let cutAt: string | undefined;
      for (const indicator of indicators) {
        if (signal.aborted) throw signal.reason;
        const url = buildWorldBankUrl(iso3, indicator.id);
        try {
          const res = await runFetch(url, { signal: fetchSignal });
          if (!res.ok) throw new ProviderHttpError(res.status);
          if (!(res.headers.get('content-type') ?? '').includes('json')) throw new ProviderHttpError(502, undefined, 'WorldBank unexpected content type');
          const data = (await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: PROVIDER_BODY_TIMEOUT_MS, signal: fetchSignal })) as WorldBankFixture;
          const parsed = parseWorldBankIndicator(data, indicator, url, input, new Date());
          if (parsed) items.push({ metric: parsed.metric, detail: parsed.detail });
        } catch (e) {
          if (signal.aborted) throw e;
          rethrowIfBusy(e); // 本文の予算の断りは、失敗に数えずに投げる（部分的な結果を、共有のキャッシュに入れない）
          if (cutoff.aborted) {
            if (items.length === 0) throw cutoff.reason;
            cutAt = indicator.id;
            break;
          }
          failed.push({ area: 'economy', reason: indicator.id + ': ' + String((e as Error)?.message ?? e).slice(0, 160) });
          lastError = e;
        }
      }
      if (items.length === 0 && failed.length > 0) {
        if (lastError instanceof ProviderHttpError || lastError instanceof ProviderNetworkError) throw lastError;
        throw new ProviderNetworkError(String(lastError));
      }
      const gaps = cutAt ? [...failed, cutoffGap('economy', cutAt + ' 以降')] : failed;
      // 指標の欠けた結果は、欠けた指標を gaps に書き、共有のキャッシュ（24 時間）に入れない（一時的な失敗の欠けを、全員に 1 日返さない）
      if (gaps.length > 0) return { items, coverage: ['economy'], status: 'partial' as const, gaps, cacheable: false };
      return { items, coverage: ['economy'] };
    },
  };
}
