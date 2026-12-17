import type { ProviderInput, AcquisitionItem, CountryIntelProvider } from '../provider_registry.js';
import { ProviderHttpError, ProviderNetworkError } from '../provider_registry.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit } from '../../../net/safe_transport.js';
import { cutoffGap, PROVIDER_BODY_TIMEOUT_MS, providerCutoff, rethrowIfBusy } from '../provider_http.js';
import type { ProviderFetch } from '../provider_http.js';
import type { EvidenceDetail } from '../detail.js';
import type { CalendarEvent } from '../types.js';

export interface NagerHoliday { date?: string; localName?: string; name?: string; countryCode?: string; fixed?: boolean; global?: boolean; counties?: string[] | null; launchYear?: number | null; types?: string[]; }
export function buildNagerUrl(year: number, countryCode: string): string {
  return 'https://date.nager.at/api/v3/publicholidays/' + String(year) + '/' + encodeURIComponent(countryCode);
}
export interface NagerParsed { calendar: CalendarEvent; detail: EvidenceDetail; }
export function parseNagerDetails(fixture: NagerHoliday[], input: ProviderInput, now = new Date()): NagerParsed[] {
  // 祝日はあるのに、日付と名前（localName か name）の欄を持つ祝日が 1 つも無い答えは、形の変化（0 件にしない）
  if (fixture?.length > 0 && !fixture.some((h) => typeof h?.date === 'string' && (typeof h.localName === 'string' || typeof h.name === 'string'))) {
    throw new ProviderHttpError(502, undefined, 'Nager holidays unreadable');
  }
  return (fixture ?? []).flatMap((h, index) => {
    if (!h.date) return [];
    const id = 'nager:' + (h.countryCode ?? input.region.countryCode ?? 'unknown') + ':' + h.date;
    const title = h.localName ?? h.name ?? 'Public holiday';
    const calendar: CalendarEvent = {
      id, date: h.date, title, type: 'public_holiday', official: true,
      relatedCountries: input.region.countryCode ? [input.region.countryCode] : undefined,
      sourceUrl: 'https://date.nager.at/',
    };
    const detail: EvidenceDetail = {
      evidenceId: id, providerId: 'nager', providerItemId: id, sourceRecordUrl: 'https://date.nager.at/',
      contentKind: 'structured_record',
      blocks: [{ index, text: title + ' (' + h.date + ')' }],
      structuredData: { localName: h.localName, name: h.name, types: h.types, global: h.global, counties: h.counties, countryCode: h.countryCode ?? input.region.countryCode },
      publishedAt: h.date, retrievedAt: now.toISOString(),
      timeBasis: 'provider_calendar', geographyBasis: 'request_region',
      sourceStatus: 'unverified', contentTruncated: false,
    };
    return [{ calendar, detail }];
  });
}
export function parseNagerResponse(fixture: NagerHoliday[], input: ProviderInput): AcquisitionItem[] {
  return parseNagerDetails(fixture, input).map(({ calendar, detail }) => ({ calendar, detail }));
}
export function createNagerProvider(fetchFn?: ProviderFetch): CountryIntelProvider {
  const runFetch: ProviderFetch = fetchFn ?? ((async (url: string, init?: RequestInit) => fetch(url, init)) as ProviderFetch);
  return {
    id: 'nager', areas: ['calendar', 'holidays'], latencyClass: 'delayed', defaultTtlSeconds: 86400,
    collectionWindowDays: 365,
    async run(input: ProviderInput, signal: AbortSignal) {
      const cc = input.region.countryCode;
      if (!cc) {
        return { items: [], coverage: ['calendar'], status: 'unavailable' as const, errorCode: 'PROVIDER_REGION_UNSUPPORTED' };
      }
      // 報告の期間（今から period 日前まで。report.ts）が去年に掛かるときは、去年の祝日も読む（年が明けてすぐの期間で、年末の祝日を落とさない）
      const now = Date.now();
      const periodDays = input.request.period === '7d' ? 7 : input.request.period === '90d' ? 90 : 30;
      const years = [...new Set([new Date(now - periodDays * 86_400_000).getUTCFullYear(), new Date(now).getUTCFullYear()])];
      const items: AcquisitionItem[] = [];
      // 年は順に取るので、実行の時間の上限より前に切り上げ、止まった年を待って、取れた年の祝日まで捨てない
      const { cutoff, signal: fetchSignal } = providerCutoff(input, signal);
      for (const year of years) {
        try {
          let res: Response;
          try { res = await runFetch(buildNagerUrl(year, cc), { signal: fetchSignal }); }
          catch (e) {
            if (fetchSignal.aborted) throw e;
            rethrowIfBusy(e); // 外への接続の上限（Sora の側の混み合い）は、通信の失敗に包まない（PROVIDER_BUSY。再試行しない）
            throw new ProviderNetworkError(String(e));
          }
          if (!res.ok) throw new ProviderHttpError(res.status);
          if (!(res.headers.get('content-type') ?? '').includes('json')) throw new ProviderHttpError(502, undefined, 'Nager unexpected content type');
          const holidays = (await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: PROVIDER_BODY_TIMEOUT_MS, signal: fetchSignal })) as NagerHoliday[];
          if (!Array.isArray(holidays)) throw new ProviderHttpError(502, undefined, 'Nager envelope missing holidays');
          items.push(...parseNagerResponse(holidays, input)); // 年ごとに読む（読めない年を、読めた年の祝日に紛れさせない）
        } catch (e) {
          rethrowIfBusy(e); // 切り上げと重なっても、Sora の側の混み合いは欠けた結果にしない
          if (signal.aborted || !cutoff.aborted) throw e;
          if (items.length === 0) throw cutoff.reason;
          return { items, coverage: ['calendar'], status: 'partial' as const, gaps: [cutoffGap('calendar', String(year))], cacheable: false };
        }
      }
      return { items, coverage: ['calendar'] };
    },
  };
}
