import { expect, test } from 'bun:test';
import { buildCoverage, buildForeignRelations, buildJapanView } from './context.js';
import type { CountryEvidence, IntelEvent, PollObservation, ProviderRun, TemporalMetric } from './types.js';

const basePoll: PollObservation = {
  id: 'poll-1', regionId: 'country:KR', pollster: 'Example Polling',
  population: 'adults', mode: 'phone', question: 'What is your view of Japan?',
  responses: [{ label: 'positive', value: 40 }], sourceUrl: 'https://poll.example.test/1', evidenceId: 'evidence-1',
};

function event(id: string, type: IntelEvent['type'], countryCode?: string, evidenceIds: string[] = []): IntelEvent {
  return {
    id, regionId: 'country:KR', type, title: id,
    actors: [], targets: countryCode ? [{ name: countryCode, type: 'country', countryCode }] : [], evidenceIds,
    evidenceCount: 0, independentSourceCount: 0, primarySourceCount: 0,
    firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z', confidence: 'low',
  };
}

const evidence: CountryEvidence = {
  id: 'evidence-1', regionId: 'country:KR', url: 'https://news.example.test/1',
  sourceType: 'major_local_media', retrievedAt: '2026-01-01T00:00:00.000Z',
  primarySource: false, latencyClass: 'near_realtime',
};

test('groups relation events by every explicit counterpart without Japan special cases', () => {
  const metrics: TemporalMetric[] = [{ key: 'media_cluster_count', current: 3, window: '7d', direction: 'rising' }];
  const relations = buildForeignRelations(
    [event('jp-protest', 'protest', 'JP'), event('jp-boycott', 'boycott', 'JP'), event('us-trade', 'trade_restriction', 'US')],
    [basePoll], metrics, [{ ...evidence, mentionedCountries: ['JP', 'US'] }],
  );

  expect(relations).toEqual(expect.arrayContaining([
    expect.objectContaining({ counterpartCountryCode: 'JP', recentEventIds: ['jp-protest', 'jp-boycott'], relevantPolls: [basePoll], mediaMetrics: metrics }),
    expect.objectContaining({ counterpartCountryCode: 'US', recentEventIds: ['us-trade'], relevantPolls: [basePoll], mediaMetrics: metrics }),
  ]));
});

test('builds a counterpart relation from event evidence mentions alone', () => {
  const relations = buildForeignRelations(
    [event('mentioned-event', 'statement', undefined, ['mentioned-evidence'])], [], [],
    [{ ...evidence, id: 'mentioned-evidence', mentionedCountries: ['CA'] }],
  );

  expect(relations).toEqual([expect.objectContaining({
    counterpartCountryCode: 'CA',
    officialEvents: [expect.objectContaining({ id: 'mentioned-event' })],
  })]);
});

test('attaches a poll only to counterparts mentioned by its evidence', () => {
  const jpPoll = { ...basePoll, evidenceId: 'poll-jp' };
  const relations = buildForeignRelations(
    [event('jp-event', 'statement', 'JP'), event('us-event', 'statement', 'US')], [jpPoll], [],
    [{ ...evidence, id: 'poll-jp', mentionedCountries: ['JP'] }],
  );

  expect(relations.find(({ counterpartCountryCode }) => counterpartCountryCode === 'JP')?.relevantPolls).toEqual([jpPoll]);
  expect(relations.find(({ counterpartCountryCode }) => counterpartCountryCode === 'US')?.relevantPolls).toEqual([]);
});

test('builds a counterpart relation from poll evidence without an event', () => {
  const jpPoll = { ...basePoll, evidenceId: 'poll-jp-only' };
  const relations = buildForeignRelations(
    [], [jpPoll], [], [{ ...evidence, id: 'poll-jp-only', mentionedCountries: ['JP'] }],
  );

  expect(relations).toEqual([expect.objectContaining({
    counterpartCountryCode: 'JP',
    recentEventIds: [],
    relevantPolls: [jpPoll],
  })]);
});

test('projects Japan fields only from the JP relation', () => {
  const relations = buildForeignRelations(
    [event('jp-protest', 'protest', 'JP'), event('jp-boycott', 'boycott', 'JP'), event('jp-trade', 'trade_restriction', 'JP'), event('us-protest', 'protest', 'US')],
    [basePoll], [],
  );

  expect(buildJapanView(relations)).toMatchObject({
    countryCode: 'JP', protests: [expect.objectContaining({ id: 'jp-protest' })],
    boycotts: [expect.objectContaining({ id: 'jp-boycott' })],
    tradeRestrictions: [expect.objectContaining({ id: 'jp-trade' })],
  });
  expect(buildJapanView(relations)?.protests).not.toContainEqual(expect.objectContaining({ id: 'us-protest' }));
  expect(buildJapanView([])).toBeUndefined();
});

test('reports collection gaps when covered providers yield no evidence', () => {
  const runs: ProviderRun[] = [
    { provider: 'news', startedAt: '2026-01-01T00:00:00.000Z', status: 'success', itemCount: 0, coverage: ['politics'] },
    { provider: 'polls', startedAt: '2026-01-01T00:00:00.000Z', status: 'unavailable', itemCount: 0, coverage: ['polls'] },
  ];

  const coverage = buildCoverage(runs, []);

  expect(coverage.byArea.politics).toBe('limited');
  expect(coverage.byArea.polls).toBe('limited');
  expect(coverage.overall).toBe('limited');
  expect(coverage.missingEvidence).toEqual(expect.arrayContaining(['politics', 'polls']));
  expect(coverage.unavailableProviders).toEqual(['polls']);
});

test('keeps successful covered collection distinct from unavailable areas', () => {
  const coverage = buildCoverage([
    { provider: 'news', startedAt: '2026-01-01T00:00:00.000Z', status: 'success', itemCount: 1, coverage: ['politics'] },
    { provider: 'social', startedAt: '2026-01-01T00:00:00.000Z', status: 'partial', itemCount: 1, coverage: ['social'] },
  ], [evidence], { 'news:politics': ['evidence-1'], 'social:social': ['evidence-1'] });

  expect(coverage.byArea.politics).toBe('good');
  expect(coverage.byArea.social).toBe('partial');
  expect(coverage.byArea.health).toBe('limited');
  expect(coverage.missingEvidence).toContain('health');
  expect(coverage.unavailableProviders).toEqual([]);
});

test('keeps an uncovered provider area limited when another area has evidence', () => {
  const coverage = buildCoverage([
    { provider: 'news', startedAt: '2026-01-01T00:00:00.000Z', status: 'success', itemCount: 1, coverage: ['politics', 'economy'] },
  ], [evidence], { 'news:politics': ['evidence-1'] });

  expect(coverage.byArea.politics).toBe('good');
  expect(coverage.byArea.economy).toBe('limited');
  expect(coverage.missingEvidence).toContain('economy');
});

test('keeps mapped evidence limited when its successful provider returned no items', () => {
  const coverage = buildCoverage([
    { provider: 'news', startedAt: '2026-01-01T00:00:00.000Z', status: 'success', itemCount: 0, coverage: ['politics'] },
  ], [evidence], { 'news:politics': ['evidence-1'] });

  expect(coverage.byArea.politics).toBe('limited');
  expect(coverage.missingEvidence).toContain('politics');
});

test('a single observation line shows the date and puts the newest first, whatever the date format (audit fork C #4)', async () => {
  const { promoteSingleObservations } = await import('./context.js');
  const empty = () => ({ eventIds: [], evidenceIds: [], summaryFacts: [] });
  const situation = { politics: empty(), economy: empty(), security: empty(), disasters: empty(), health: empty(), humanitarian: empty(), social: empty() } as never as Parameters<typeof promoteSingleObservations>[0];
  const ev = (id: string, publishedAt: string) => ({ id, url: 'https://feeds.example/' + id, title: 'Korea exports ' + id, publisher: 'BBC News', publishedAt, primarySource: false }) as CountryEvidence;
  const byId = new Map([ev('e1', 'Wed, 25 Nov 2026 09:00:00 GMT'), ev('e2', '2026-11-26T08:00:00+09:00')].map((e) => [e.id, e]));
  promoteSingleObservations(situation, [{ topic: 'economy', evidenceIds: ['e2', 'e1'] } as never], byId, new Map([['e1', 'direct'], ['e2', 'direct']]), new Set());
  // e1（11-25 09:00Z）が e2（11-25 23:00Z）より古い
  expect(situation.economy.evidenceIds).toEqual(['e2', 'e1']);
  expect(situation.economy.summaryFacts[2]).toBe('Korea exports e1 — BBC News, 2026-11-25');
});
