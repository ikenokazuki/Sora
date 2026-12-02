import { normalizeProviderCountryCode } from '../geo_codes.js';
import { normalizeEvidence } from '../evidence.js';
import type { ProviderInput, AcquisitionItem } from '../provider_registry.js';
import type { EvidenceDetail } from '../detail.js';

export interface GdeltEventRow { GLOBALEVENTID?: string; SQLDATE?: string; Actor1CountryCode?: string; ActionGeo_CountryCode?: string; EventCode?: string; NumArticles?: number; AvgTone?: number; SOURCEURL?: string; }
export interface GdeltEventsFixture { events?: GdeltEventRow[]; }

function parseSqlDate(value?: string): string | undefined {
  if (!value) return undefined;
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  return m ? `${m[1]}-${m[2]}-${m[3]}T00:00:00Z` : undefined;
}

export function parseGdeltEventsResponse(fixture: GdeltEventsFixture, input: ProviderInput, now = new Date()): AcquisitionItem[] {
  // SOURCEURL が URL でない行（GDELT の codebook の "BBC Monitoring" など）は飛ばす
  return (fixture.events ?? []).filter((e) => /^https?:\/\//i.test(e.SOURCEURL ?? '') && URL.canParse(e.SOURCEURL!)).map((row) => {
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
