import { expect, test } from 'bun:test';
import { compactCountryReport } from './response.js';
import type { CountryContextReport, Fact } from './types.js';

test('initial response samples every subject while preserving references to saved full context', () => {
  const facts: Fact[] = Array.from({ length: 50 }, (_, index) => ({
    id: `fact-${index}`, topic: index < 25 ? 'economy' : 'disasters', text: `Fact ${index}`,
    basis: 'source_excerpt', evidenceIds: [`id-${index}`],
  }));
  const report = {
    contextId: 'context-1',
    evidence: [...facts.map((fact, index) => ({
      id: fact.evidenceIds[0], publishedAt: new Date(1_800_000_000_000 + index * 1000).toISOString(),
      primarySource: false,
    })), { id: 'social-1', sourceType: 'social', regionLink: 'related', acquisition: { providerId: 'yahoo_realtime' }, publishedAt: new Date(1_800_000_100_000).toISOString() }],
    evidenceDetails: facts.map((fact) => ({ evidenceId: fact.evidenceIds[0], contentKind: 'title_only' })),
    keyEvents: [{ evidenceIds: ['id-0'] }],
    recentContext: { reports: [{ evidenceId: 'id-49' }], topics: [] },
    domainContext: { general: { domain: 'general', factors: facts, candidateFactors: [], missingInformation: [] }, finance: { domain: 'finance', factors: facts, missingInformation: [] } },
    enrichment: { attempted: 0, upgraded: 0, failed: 0, skippedBudget: 0, unavailable: true, truncatedDetails: 0, omittedDetails: 0 },
    limitations: [],
  } as unknown as CountryContextReport;
  const compact = compactCountryReport(report);
  expect(compact.domainContext?.general?.factors.length).toBe(24);
  expect(compact.domainContext?.general?.factors.some((fact) => fact.topic === 'economy')).toBe(true);
  expect(compact.domainContext?.general?.factors.some((fact) => fact.topic === 'disasters')).toBe(true);
  expect(compact.domainContext?.finance?.factors.every((fact) => fact.topic === 'economy')).toBe(true);
  expect(compact.evidence.some((item) => item.id === 'id-0')).toBe(true);
  expect(compact.evidence.some((item) => item.id === 'id-49')).toBe(true);
  expect(compact.evidence.some((item) => item.id === 'social-1')).toBe(true);
  const ids = new Set(compact.evidence.map((item) => item.id));
  for (const domain of Object.values(compact.domainContext ?? {})) {
    for (const fact of domain?.factors ?? []) expect(fact.evidenceIds.every((id) => ids.has(id))).toBe(true);
  }
  expect(compact.limitations?.some((item) => item.code === 'response_sampled')).toBe(true);
  expect(report.evidence.length).toBe(51);
});

test('短い応答の SNS の根拠は、時差の違う時刻が混ざっても、新しい順に選ぶ（文字列の順でない。再監査 N5）', () => {
  // 12 件の上限。いちばん新しいのは 14:30Z（-05:00 の 09:30）だが、文字列では最も小さい
  const social = (id: string, publishedAt: string) => ({ id, sourceType: 'social', regionLink: 'related', acquisition: { providerId: `p-${id}` }, publishedAt });
  const evidence = [
    ...Array.from({ length: 12 }, (_, i) => social(`z${i}`, `2026-12-01T10:${String(i).padStart(2, '0')}:00.000Z`)),
    social('newest', '2026-12-01T09:30:00-05:00'),
  ];
  const report = {
    contextId: 'c', evidence, evidenceDetails: [], keyEvents: [], recentContext: { reports: [], topics: [] },
    enrichment: { attempted: 0, upgraded: 0, failed: 0, skippedBudget: 0, unavailable: true, truncatedDetails: 0, omittedDetails: 0 }, limitations: [],
  } as unknown as CountryContextReport;
  const ids = compactCountryReport(report).evidence.map((item) => item.id);
  expect(ids).toHaveLength(12);
  expect(ids).toContain('newest');
  expect(ids).not.toContain('z0');
});
