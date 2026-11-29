// 国の情報の保存の試験で使う、最小の報告と根拠の詳細（中身は空。保存・期限・容量の試験用）
import type { EvidenceDetail } from '../services/country_intel/detail.js';
import type { CountryContextReport } from '../services/country_intel/types.js';

export function minimalReport(contextId: string, asOf = '2026-09-19T00:00:00.000Z'): CountryContextReport {
  const section = { summaryFacts: [], eventIds: [], metrics: [], evidenceIds: [] };
  const domains = {
    content: { regionId: 'KOR', attention: [], disaster: [], socialActivity: [], calendar: [], coverage: 'limited' as const },
    marketing: { regionId: 'KOR', attention: [], businessActivity: [], calendar: [], socialActivity: [], disruption: [], coverage: 'limited' as const },
    travel: { regionId: 'KOR', disruptionSignals: [], disasterSignals: [], healthSignals: [], calendarSignals: [], coverage: 'limited' as const },
    finance: { regionId: 'KOR', economy: [], trade: [], businessAction: [], policyActivity: [], coverage: 'limited' as const },
  };
  return {
    contextId, region: { id: 'KOR', name: 'South Korea', countryCode: 'KR', languages: ['ko'], aliases: [], confidence: 'high' },
    asOf,
    situation: { politics: section, economy: section, security: section, disasters: section, health: section, humanitarian: section, social: section },
    elections: [], calendar: [], foreignRelations: [], polls: [], keyEvents: [], temporalMetrics: [], providerCoverage: [],
    signals: [],
    domains,
    coverage: { overall: 'limited', byArea: { politics: 'limited', economy: 'limited', security: 'limited', disaster: 'limited', health: 'limited', polls: 'limited', media: 'limited', social: 'limited', calendar: 'limited', foreignRelations: 'limited' }, missingEvidence: [], unavailableProviders: [] },
    evidence: [],
  };
}

export function makeDetail(i: number, text = 'Notice number ' + String(i)): EvidenceDetail {
  return {
    evidenceId: 'e-' + String(i).padStart(3, '0'),
    providerId: 'fixture',
    providerItemId: String(i),
    sourceRecordUrl: 'https://example.org/' + String(i),
    contentKind: 'excerpt',
    blocks: [{ index: 0, text }],
    retrievedAt: '2026-09-22T00:00:00.000Z',
    timeBasis: 'retrieved',
    geographyBasis: 'unknown',
    sourceStatus: 'unverified',
    contentTruncated: false,
  };
}
