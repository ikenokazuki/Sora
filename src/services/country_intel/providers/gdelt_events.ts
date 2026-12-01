import { normalizeProviderCountryCode } from '../geo_codes.js';
import { normalizeEvidence } from '../evidence.js';
import type { ProviderInput, AcquisitionItem, CountryIntelProvider } from '../provider_registry.js';
import { ProviderHttpError, ProviderNetworkError } from '../provider_registry.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit } from '../../../net/safe_transport.js';
import { PROVIDER_BODY_TIMEOUT_MS } from '../provider_http.js';
import type { ProviderFetch } from '../provider_http.js';
import type { EvidenceDetail } from '../detail.js';

export interface GdeltEventRow { GLOBALEVENTID?: string; SQLDATE?: string; Actor1CountryCode?: string; ActionGeo_CountryCode?: string; EventCode?: string; NumArticles?: number; AvgTone?: number; SOURCEURL?: string; }
export interface GdeltEventsFixture { events?: GdeltEventRow[]; }

export function buildGdeltEventsUrl(query: string, maxRecords = 50): string {
  const params = new URLSearchParams({ query, format: 'json', maxrecords: String(maxRecords) });
  return `https://api.gdeltproject.org/api/v2/events/events?${params.toString()}`;
}

function parseSqlDate(value?: string): string | undefined {
  if (!value) return undefined;
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  return m ? `${m[1]}-${m[2]}-${m[3]}T00:00:00Z` : undefined;
}

export function parseGdeltEventsResponse(fixture: GdeltEventsFixture, input: ProviderInput, now = new Date()): AcquisitionItem[] {
  return (fixture.events ?? []).filter((e) => e.SOURCEURL).map((row) => {
    const eventCountry = normalizeProviderCountryCode('gdelt_geo', row.ActionGeo_CountryCode);
    const mentionedCountries = [row.Actor1CountryCode, row.ActionGeo_CountryCode]
      .map((code) => normalizeProviderCountryCode('gdelt_geo', code))
      .filter((code): code is string => Boolean(code));
    const evidence = normalizeEvidence({
      url: row.SOURCEURL!, title: `GDELT event ${row.GLOBALEVENTID ?? 'unknown'}`,
      eventCountry,
      mentionedCountries: mentionedCountries.length ? mentionedCountries : undefined,
      sourceType: 'structured_dataset', publishedAt: parseSqlDate(row.SQLDATE),
      excerpt: `EventCode ${row.EventCode ?? 'unknown'} articles ${row.NumArticles ?? 0}`,
      primarySource: false, latencyClass: 'delayed',
    }, input.region, now);
    // 記事URLを保持する。本文補完の対象にする（見出しなしレコードの解消）。
    const detail: EvidenceDetail = {
      evidenceId: evidence.id,
      providerId: 'gdelt_export',
      providerItemId: row.GLOBALEVENTID ?? row.SOURCEURL!,
      sourceRecordUrl: row.SOURCEURL!,
      contentKind: 'title_only',
      blocks: [],
      structuredData: { eventCode: row.EventCode, numArticles: row.NumArticles },
      publishedAt: parseSqlDate(row.SQLDATE),
      retrievedAt: now.toISOString(),
      timeBasis: 'provider_event_date',
      geographyBasis: 'provider_action_geo',
      sourceStatus: 'unverified',
      contentTruncated: false,
    };
    return { evidence, detail };
  });
}

export function createGdeltEventsProvider(fetchFn?: ProviderFetch): CountryIntelProvider {
  const runFetch: ProviderFetch = fetchFn ?? ((async (url: string, init?: RequestInit) => fetch(url, init)) as ProviderFetch);
  return {
    id: 'gdelt_events', areas: ['current_events', 'historical_context'], latencyClass: 'delayed', defaultTtlSeconds: 21600,
    async run(input: ProviderInput, signal: AbortSignal) {
      const query = input.queries.find((q) => q.providerId === 'gdelt_events')?.query ?? input.region.name;
      const url = buildGdeltEventsUrl(query);
      let res: Response;
      try { res = await runFetch(url, { signal }); }
      catch (e) { if (signal.aborted) throw e; throw new ProviderNetworkError(String(e)); }
      if (!res.ok) throw new ProviderHttpError(res.status);
      if (!(res.headers.get('content-type') ?? '').includes('json')) throw new ProviderHttpError(502, undefined, 'GDELT events unexpected content type');
      const data = (await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: PROVIDER_BODY_TIMEOUT_MS, signal })) as GdeltEventsFixture;
      if (!Array.isArray(data.events)) throw new ProviderHttpError(502, undefined, 'GDELT events envelope missing events');
      return { items: parseGdeltEventsResponse(data, input, new Date()), coverage: ['current_events'] };
    },
  };
}
