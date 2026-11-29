import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applyMigrations, closeDb, getDb, initDatabase } from '../../db.js';
import {
  checkpointCountryIntel,
  getCountryContext,
  getCountryIntelDbMetrics,
  pruneCountryIntel,
  runMigrations,
  saveCountryContext,
  getEvidenceDetails,
} from './db.js';
import { makeDetail } from '../../test_fixtures/country_report.js';
import type {
  CalendarEvent,
  CountryContextReport,
  CountryEvidence,
  IntelEvent,
  PollObservation,
  TemporalMetric,
} from './types.js';

const DAY = 86_400_000;
let directory: string;
let databasePath: string;
let previousDatabasePath: string | undefined;

function createLegacyDatabase(path: string): void {
  const db = new Database(path, { create: true });
  db.run('PRAGMA foreign_keys = ON');
  db.run(`CREATE TABLE watch_targets (
    id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT, selector TEXT,
    last_hash TEXT, last_content TEXT, webhook_url TEXT,
    interval_seconds INTEGER DEFAULT 3600, last_checked_at INTEGER,
    created_at INTEGER NOT NULL
  )`);
  db.run(`CREATE TABLE cache_entries (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  db.run(`CREATE TABLE domain_cookies (
    domain TEXT PRIMARY KEY, cookies_json TEXT NOT NULL, updated_at INTEGER NOT NULL
  )`);
  db.run(`CREATE TABLE domain_storage (
    domain TEXT PRIMARY KEY, storage_json TEXT NOT NULL, updated_at INTEGER NOT NULL
  )`);
  db.query('INSERT INTO watch_targets(id, url, created_at) VALUES (?, ?, ?)')
    .run('watch-existing', 'https://example.com', 1);
  db.query('INSERT INTO cache_entries(key, value, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run('cache-existing', '{}', Number.MAX_SAFE_INTEGER, 1);
  db.query('INSERT INTO domain_cookies(domain, cookies_json, updated_at) VALUES (?, ?, ?)')
    .run('cookie.example', '[]', 1);
  db.query('INSERT INTO domain_storage(domain, storage_json, updated_at) VALUES (?, ?, ?)')
    .run('storage.example', '{}', 1);
  db.close();
}

function evidence(id: string, retrievedAt: number): CountryEvidence {
  return {
    id,
    regionId: 'country:KR',
    url: `https://news.example/${id}`,
    title: `Evidence ${id}`,
    publisher: 'Example News',
    publisherCountry: 'US',
    eventCountry: 'KR',
    mentionedCountries: ['JP'],
    sourceType: 'international_media',
    language: 'en',
    publishedAt: new Date(retrievedAt - 1_000).toISOString(),
    retrievedAt: new Date(retrievedAt).toISOString(),
    excerpt: 'A factual excerpt.',
    contentHash: `hash-${id}`,
    primarySource: false,
    latencyClass: 'near_realtime',
    eventClusterId: `event-${id}`,
  };
}

function event(id: string, evidenceId: string, lastSeenAt: number): IntelEvent {
  return {
    id,
    regionId: 'country:KR',
    type: 'statement',
    title: `Event ${id}`,
    occurredAt: new Date(lastSeenAt - 1_000).toISOString(),
    location: { name: 'Seoul', countryCode: 'KR' },
    actors: [{ name: 'Example Ministry', type: 'government', countryCode: 'KR' }],
    targets: [{ name: 'Japan', type: 'country', countryCode: 'JP' }],
    evidenceIds: [evidenceId],
    evidenceCount: 1,
    independentSourceCount: 1,
    primarySourceCount: 0,
    firstSeenAt: new Date(lastSeenAt - 2_000).toISOString(),
    lastSeenAt: new Date(lastSeenAt).toISOString(),
    confidence: 'medium',
  };
}

function poll(id: string, evidenceId: string, timestamp: number): PollObservation {
  return {
    id,
    regionId: 'country:KR',
    pollster: 'Example Polling',
    fieldStart: new Date(timestamp - DAY).toISOString(),
    fieldEnd: new Date(timestamp).toISOString(),
    sampleSize: 1_000,
    population: 'adults',
    mode: 'online',
    question: 'Example question?',
    responses: [{ label: 'yes', value: 50 }],
    sourceUrl: 'https://poll.example/result',
    evidenceId,
  };
}

function calendar(id: string, evidenceId: string, timestamp: number): CalendarEvent {
  return {
    id,
    date: new Date(timestamp).toISOString().slice(0, 10),
    title: 'Example observance',
    type: 'official_observance',
    official: true,
    relatedCountries: ['KR', 'JP'],
    sourceUrl: 'https://calendar.example/event',
    evidenceId,
  };
}

function metric(key = 'media_cluster_count'): TemporalMetric {
  return {
    key,
    current: 2,
    window: '24h',
    baseline: { median: 1, mad: 0.5, sampleCount: 5, origin: 'local_observed' },
    anomalyZ: 1.349,
    direction: 'rising',
  };
}

function report(contextId: string, asOf: number, itemEvidence: CountryEvidence, itemEvent: IntelEvent): CountryContextReport {
  const section = { summaryFacts: [], eventIds: [], metrics: [], evidenceIds: [] };
  const domains = {
    content: { regionId: 'country:KR', attention: [], disaster: [], socialActivity: [], calendar: [], coverage: 'limited' as const },
    marketing: { regionId: 'country:KR', attention: [], businessActivity: [], calendar: [], socialActivity: [], disruption: [], coverage: 'limited' as const },
    travel: { regionId: 'country:KR', disruptionSignals: [], disasterSignals: [], healthSignals: [], calendarSignals: [], coverage: 'limited' as const },
    finance: { regionId: 'country:KR', economy: [], trade: [], businessAction: [], policyActivity: [], coverage: 'limited' as const },
  };
  const coverageByArea = {
    politics: 'partial', economy: 'limited', security: 'limited', disaster: 'limited',
    health: 'limited', polls: 'partial', media: 'partial', social: 'limited',
    calendar: 'partial', foreignRelations: 'partial',
  } as const;
  return {
    contextId,
    region: {
      id: 'country:KR', name: 'South Korea', nativeName: '한국', countryCode: 'KR',
      languages: ['ko'], aliases: ['Korea'], timezone: 'Asia/Seoul', confidence: 'high',
    },
    asOf: new Date(asOf).toISOString(),
    situation: {
      politics: section, economy: section, security: section, disasters: section,
      health: section, humanitarian: section, social: section,
    },
    elections: [],
    calendar: [calendar(`calendar-${contextId}`, itemEvidence.id, asOf)],
    foreignRelations: [],
    polls: [poll(`poll-${contextId}`, itemEvidence.id, asOf)],
    keyEvents: [itemEvent],
    temporalMetrics: [metric()],
    signals: [],
    domains,
    providerCoverage: [{
      provider: 'fixture', startedAt: new Date(asOf - 100).toISOString(),
      finishedAt: new Date(asOf).toISOString(), status: 'success', itemCount: 1,
      coverage: ['politics'], latencyMs: 100,
    }],
    coverage: {
      overall: 'partial', byArea: coverageByArea,
      missingEvidence: ['economy'], unavailableProviders: [],
    },
    evidence: [itemEvidence],
  };
}

beforeEach(() => {
  closeDb();
  previousDatabasePath = process.env.SORA_DB_PATH;
  directory = mkdtempSync(join(tmpdir(), 'sora-country-intel-db-'));
  databasePath = join(directory, 'sora.db');
  process.env.SORA_DB_PATH = databasePath;
  createLegacyDatabase(databasePath);
});

afterEach(() => {
  closeDb();
  if (previousDatabasePath === undefined) delete process.env.SORA_DB_PATH;
  else process.env.SORA_DB_PATH = previousDatabasePath;
  rmSync(directory, { recursive: true, force: true });
});

test('migrates a legacy file idempotently with foreign keys and required indexes', () => {
  const db = initDatabase();
  const tableNames = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).all().map(({ name }) => name);
  expect(tableNames).toEqual(expect.arrayContaining([
    'schema_migrations', 'country_sources', 'intel_provider_runs', 'intel_evidence',
    'intel_events', 'intel_event_evidence', 'intel_poll_observations',
    'intel_daily_metrics', 'intel_reports', 'intel_calendar_events',
  ]));
  expect(db.query('SELECT id FROM watch_targets').get()).toEqual({ id: 'watch-existing' });
  expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  expect(db.query<{ table: string }, []>("PRAGMA foreign_key_list('intel_provider_runs')").all())
    .toContainEqual(expect.objectContaining({ table: 'intel_reports' }));
  expect(db.query<{ table: string }, []>("PRAGMA foreign_key_list('intel_event_evidence')").all())
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ table: 'intel_events' }),
      expect.objectContaining({ table: 'intel_evidence' }),
    ]));
  expect(db.query<{ table: string; on_delete: string }, []>("PRAGMA foreign_key_list('intel_events')").all())
    .toContainEqual(expect.objectContaining({ table: 'intel_reports', on_delete: 'SET NULL' }));
  expect(db.query<{ table: string; on_delete: string }, []>("PRAGMA foreign_key_list('intel_poll_observations')").all())
    .toContainEqual(expect.objectContaining({ table: 'intel_evidence', on_delete: 'SET NULL' }));
  expect(db.query<{ table: string; on_delete: string }, []>("PRAGMA foreign_key_list('intel_calendar_events')").all())
    .toContainEqual(expect.objectContaining({ table: 'intel_evidence', on_delete: 'SET NULL' }));

  const migrationCount = db.query<{ count: number }, []>('SELECT count(*) AS count FROM schema_migrations').get()!.count;
  runMigrations(db);
  expect(db.query<{ count: number }, []>('SELECT count(*) AS count FROM schema_migrations').get()!.count)
    .toBe(migrationCount);

  const indexes = [
    ...db.query<{ name: string }, []>("PRAGMA index_list('country_sources')").all(),
    ...db.query<{ name: string }, []>("PRAGMA index_list('intel_provider_runs')").all(),
    ...db.query<{ name: string }, []>("PRAGMA index_list('intel_evidence')").all(),
    ...db.query<{ name: string }, []>("PRAGMA index_list('intel_events')").all(),
    ...db.query<{ name: string }, []>("PRAGMA index_list('intel_event_evidence')").all(),
    ...db.query<{ name: string }, []>("PRAGMA index_list('intel_poll_observations')").all(),
    ...db.query<{ name: string }, []>("PRAGMA index_list('intel_daily_metrics')").all(),
    ...db.query<{ name: string }, []>("PRAGMA index_list('intel_reports')").all(),
    ...db.query<{ name: string }, []>("PRAGMA index_list('intel_calendar_events')").all(),
  ].map(({ name }) => name);
  expect(indexes).toEqual(expect.arrayContaining([
    'idx_country_sources_region', 'idx_country_sources_domain',
    'idx_provider_runs_report', 'idx_provider_runs_provider_started',
    'idx_evidence_region_published', 'idx_evidence_retrieved', 'idx_evidence_excerpt_expires',
    'idx_events_region_occurred', 'idx_events_report', 'idx_events_expires',
    'idx_event_evidence_evidence', 'idx_polls_region_observed',
    'idx_daily_metrics_region_observed', 'idx_daily_metrics_expires',
    'idx_reports_region_as_of', 'idx_reports_expires', 'idx_calendar_region_event',
  ]));

  for (const [table, columns] of [
    ['intel_reports', ['as_of', 'created_at', 'expires_at']],
    ['intel_evidence', ['published_at', 'retrieved_at', 'excerpt_expires_at']],
    ['intel_events', ['occurred_at', 'first_seen_at', 'last_seen_at', 'expires_at']],
    ['intel_provider_runs', ['started_at', 'finished_at']],
    ['country_sources', ['discovered_at', 'verified_at']],
    ['intel_poll_observations', ['field_start', 'field_end', 'observed_at']],
    ['intel_daily_metrics', ['observed_at', 'expires_at']],
    ['intel_calendar_events', ['event_at']],
  ] as const) {
    const info = db.query<{ name: string; type: string }, []>(`PRAGMA table_info('${table}')`).all();
    for (const column of columns) expect(info.find(({ name }) => name === column)?.type).toBe('INTEGER');
  }
});

test('rolls back both schema and migration record when a migration fails', () => {
  const db = new Database(':memory:');
  expect(() => applyMigrations(db, [{
    version: 999,
    name: 'fails atomically',
    up(database) {
      database.run('CREATE TABLE must_rollback (id INTEGER PRIMARY KEY)');
      throw new Error('migration failure');
    },
  }])).toThrow('migration failure');
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'must_rollback'").get()).toBeNull();
  expect(db.query('SELECT version FROM schema_migrations WHERE version = 999').get()).toBeNull();
  db.close();
});

const UNREAD_TABLES = [
  'country_sources', 'intel_provider_runs', 'intel_evidence', 'intel_events',
  'intel_event_evidence', 'intel_poll_observations', 'intel_daily_metrics', 'intel_calendar_events',
];

test('persists the report with its evidence details atomically, survives reopen, and writes no unread table', () => {
  initDatabase();
  const now = Date.now();
  const itemEvidence = evidence('evidence-persisted', now);
  const itemReport = report('ctx_test', now, itemEvidence, event('event-persisted', itemEvidence.id, now));
  saveCountryContext(itemReport, [makeDetail(1)]);

  closeDb();
  const reopened = initDatabase();
  expect(reopened.query('SELECT id FROM watch_targets').get()).toEqual({ id: 'watch-existing' });
  expect(getCountryContext('ctx_test', 'legacy')).toEqual(itemReport);
  expect(getEvidenceDetails('ctx_test', 'legacy', ['e-001'])).toHaveLength(1);
  for (const table of UNREAD_TABLES) {
    expect([table, reopened.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()!.count]).toEqual([table, 0]);
  }

  const brokenReport = { ...report('ctx_rollback', now, itemEvidence, event('event-rollback', itemEvidence.id, now)), asOf: 'not-a-date' };
  expect(() => saveCountryContext(brokenReport, [makeDetail(2)])).toThrow();
  expect(getCountryContext('ctx_rollback', 'legacy')).toBeUndefined();
  expect(reopened.query('SELECT evidence_id FROM intel_evidence_details WHERE evidence_id = ?').get('e-002')).toBeNull();
  expect(reopened.query('SELECT context_id FROM intel_context_evidence WHERE context_id = ?').get('ctx_rollback')).toBeNull();
});

test('prunes only expired reports with their evidence and leaves the other tables alone', () => {
  const db = initDatabase();
  const now = Date.UTC(2026, 8, 21);
  const itemEvidence = evidence('evidence-expired', now);
  const itemEvent = event('event-recent', itemEvidence.id, now);
  saveCountryContext(report('ctx_expired', now, itemEvidence, itemEvent), [makeDetail(1)], { savedAt: now - 91 * DAY });
  saveCountryContext(report('ctx_recent', now, itemEvidence, itemEvent), [makeDetail(2)], { savedAt: now - DAY });

  // 2 件目の保存の掃除は、その時刻（now - DAY）で動くので、ctx_expired はもう消えている
  expect(db.query('SELECT context_id FROM intel_reports ORDER BY context_id').all()).toEqual([{ context_id: 'ctx_recent' }]);
  expect(pruneCountryIntel(now + 89 * DAY)).toEqual({ reports: 1, details: 1 });
  expect(db.query('SELECT context_id FROM intel_reports').all()).toEqual([]);
  expect(db.query('SELECT key FROM cache_entries').get()).toEqual({ key: 'cache-existing' });
  expect(db.query('SELECT domain FROM domain_cookies').get()).toEqual({ domain: 'cookie.example' });
  expect(db.query('SELECT domain FROM domain_storage').get()).toEqual({ domain: 'storage.example' });

  closeDb();
  const reopened = initDatabase();
  expect(reopened.query('SELECT id FROM watch_targets').get()).toEqual({ id: 'watch-existing' });
  expect(reopened.query('SELECT key FROM cache_entries').get()).toEqual({ key: 'cache-existing' });
  expect(pruneCountryIntel(now + 89 * DAY)).toEqual({ reports: 0, details: 0 });
});

test('passively checkpoints WAL and reports main WAL and SHM sizes', () => {
  initDatabase();
  getDb().query('INSERT INTO cache_entries(key, value, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run('wal-write', '{}', Date.now() + DAY, Date.now());
  expect(checkpointCountryIntel()).toBeGreaterThanOrEqual(0);
  const metrics = getCountryIntelDbMetrics();
  expect(metrics.path).toBe(databasePath);
  expect(metrics.mainBytes).toBeGreaterThan(0);
  expect(metrics.walBytes).toBeGreaterThanOrEqual(0);
  expect(metrics.shmBytes).toBeGreaterThanOrEqual(0);
  expect(metrics.totalBytes).toBe(metrics.mainBytes + metrics.walBytes + metrics.shmBytes);
});

test('persists evidence details with context links and survives reopen', () => {
  const details = [{
    evidenceId: 'evd-test-1',
    providerId: 'gdacs',
    providerItemId: 'FL-1104081-19',
    sourceRecordUrl: 'https://www.gdacs.org/report.aspx?eventid=1104081&episodeid=19&eventtype=FL',
    contentKind: 'structured_record' as const,
    blocks: [{ index: 0, text: 'Flood affecting Myanmar and China' }],
    structuredData: { affectedCountryCodes: ['MM', 'CN'] },
    retrievedAt: '2026-09-22T00:00:00.000Z',
    timeBasis: 'retrieved',
    geographyBasis: 'provider_affected_countries',
    sourceStatus: 'unverified' as const,
    contentTruncated: false,
  }];
  const now = Date.now();
  const itemEvidence = evidence('evidence-detail', now);
  saveCountryContext(report('ctx-detail-1', now, itemEvidence, event('event-detail', itemEvidence.id, now)), details);
  closeDb();
  expect(getEvidenceDetails('ctx-detail-1', 'legacy', ['evd-test-1'])).toEqual(details);
  expect(getEvidenceDetails('ctx-other', 'legacy', ['evd-test-1'])).toEqual([]);
});
