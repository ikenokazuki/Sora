// 国の情報の保存の期限と容量の上限（保存した報告と、その根拠の詳細）
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, getDb, initDatabase } from '../../db.js';
import { runAsCaller } from '../../security/caller.js';
import { STANDARD_LIMITS, STRICT_LIMITS } from '../../security/limits.js';
import { getSecurityMetrics, resetSecurityMetrics } from '../../security/metrics.js';
import { makeDetail, minimalReport } from '../../test_fixtures/country_report.js';
import { getCountryContext, getEvidencePage, pruneCountryIntel, saveCountryContext } from './db.js';
import { COUNTRY_INTEL_MIGRATIONS } from './migrations.js';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1);
const BIG = { countryIntelStoreMaxBytes: 1 << 30, countryIntelStoreTenantSharePercent: 100 };

let directory: string;
let previousPath: string | undefined;

beforeEach(() => {
  closeDb();
  previousPath = process.env.SORA_DB_PATH;
  directory = mkdtempSync(join(tmpdir(), 'intel-retention-'));
  process.env.SORA_DB_PATH = join(directory, 'test.db');
});
afterEach(() => {
  closeDb();
  if (previousPath === undefined) delete process.env.SORA_DB_PATH;
  else process.env.SORA_DB_PATH = previousPath;
  rmSync(directory, { recursive: true, force: true });
});

const ids = (sql: string) => (getDb().query(sql).all() as Array<Record<string, string>>).map((row) => Object.values(row)[0]);
const reportIds = () => ids('SELECT context_id FROM intel_reports ORDER BY context_id');
const detailIds = () => ids('SELECT evidence_id FROM intel_evidence_details ORDER BY evidence_id');
const linkContexts = () => ids('SELECT DISTINCT context_id FROM intel_context_evidence ORDER BY context_id');
const sizeOf = (contextId: string) => (getDb().query('SELECT size FROM intel_reports WHERE context_id = ?').get(contextId) as { size: number }).size;

describe('期限（保存から 90 日）', () => {
  test('報告と根拠は、保存から 90 日まで読め、過ぎたら読めない', () => {
    saveCountryContext(minimalReport('ctx-a'), [makeDetail(1)], { savedAt: T0, limits: BIG });
    const last = T0 + 90 * DAY - 1;
    expect(getCountryContext('ctx-a', 'legacy', last)?.contextId).toBe('ctx-a');
    expect(getEvidencePage('ctx-a', 'legacy', { ids: ['e-001'], now: last }).items).toHaveLength(1);
    expect(getEvidencePage('ctx-a', 'legacy', { now: last }).items).toHaveLength(1);

    const expired = T0 + 90 * DAY;
    expect(getCountryContext('ctx-a', 'legacy', expired)).toBeUndefined();
    expect(getEvidencePage('ctx-a', 'legacy', { ids: ['e-001'], now: expired }).items).toEqual([]);
    expect(getEvidencePage('ctx-a', 'legacy', { now: expired })).toEqual({ contextId: 'ctx-a', items: [], totalStored: 0 });
    expect(getEvidencePage('ctx-a', 'legacy', { ids: ['e-001'], now: expired })).toEqual({ contextId: 'ctx-a', items: [], totalStored: 0, missingIds: ['e-001'] });
  });

  test('期限は保存した時刻から数える（報告の asOf が古くても、保存した直後は読める）', () => {
    saveCountryContext(minimalReport('ctx-old-asof', '2020-01-01T00:00:00.000Z'), [], { savedAt: T0, limits: BIG });
    expect(getCountryContext('ctx-old-asof', 'legacy', T0 + DAY)?.contextId).toBe('ctx-old-asof');
  });

  test('保存のたびに、期限切れの報告を、その根拠ごと消す。ほかの生きた報告が使う根拠は残す', () => {
    saveCountryContext(minimalReport('ctx-old'), [makeDetail(1), makeDetail(2)], { savedAt: T0, limits: BIG });
    saveCountryContext(minimalReport('ctx-new'), [makeDetail(2), makeDetail(3)], { savedAt: T0 + 90 * DAY, limits: BIG });
    expect(reportIds()).toEqual(['ctx-new']);
    expect(linkContexts()).toEqual(['ctx-new']);
    expect(detailIds()).toEqual(['e-002', 'e-003']);
    expect(getEvidencePage('ctx-new', 'legacy', { ids: ['e-002', 'e-003'], now: T0 + 90 * DAY }).items).toHaveLength(2);
  });

  test('期限の直前の報告は、保存のたびの掃除で消さない', () => {
    saveCountryContext(minimalReport('ctx-old'), [makeDetail(1)], { savedAt: T0, limits: BIG });
    saveCountryContext(minimalReport('ctx-new'), [], { savedAt: T0 + 90 * DAY - 1, limits: BIG });
    expect(reportIds()).toEqual(['ctx-new', 'ctx-old']);
    expect(detailIds()).toEqual(['e-001']);
  });

  test('pruneCountryIntel は、消した報告と根拠の詳細の数を返す', () => {
    saveCountryContext(minimalReport('ctx-old'), [makeDetail(1), makeDetail(2)], { savedAt: T0, limits: BIG });
    saveCountryContext(minimalReport('ctx-live'), [makeDetail(2)], { savedAt: T0 + DAY, limits: BIG });
    expect(pruneCountryIntel(T0 + 90 * DAY)).toEqual({ reports: 1, details: 1 });
    expect(pruneCountryIntel(T0 + 90 * DAY)).toEqual({ reports: 0, details: 0 });
    expect(detailIds()).toEqual(['e-002']);
  });
});

describe('容量の上限', () => {
  test('大きさは、報告の JSON と根拠の詳細（blocks・structuredData）の UTF-8 のバイト数の合計', () => {
    const report = minimalReport('ctx-size');
    const detail = { ...makeDetail(1, '日本語の本文'), structuredData: { rank: 1 } };
    saveCountryContext(report, [detail], { savedAt: T0, limits: BIG });
    expect(sizeOf('ctx-size')).toBe(Buffer.byteLength(JSON.stringify(report)) + Buffer.byteLength(JSON.stringify(detail.blocks)) + Buffer.byteLength(JSON.stringify(detail.structuredData)));
  });

  test('全体の上限を超えたら、作った時刻の古い報告から、その根拠ごと消す', () => {
    saveCountryContext(minimalReport('ctx-1'), [makeDetail(1)], { savedAt: T0, limits: BIG });
    const one = sizeOf('ctx-1');
    const lim = { countryIntelStoreMaxBytes: Math.floor(one * 2.5), countryIntelStoreTenantSharePercent: 100 };
    saveCountryContext(minimalReport('ctx-2'), [makeDetail(2)], { savedAt: T0 + 1, limits: lim });
    expect(reportIds()).toEqual(['ctx-1', 'ctx-2']);
    saveCountryContext(minimalReport('ctx-3'), [makeDetail(3)], { savedAt: T0 + 2, limits: lim });
    expect(reportIds()).toEqual(['ctx-2', 'ctx-3']);
    expect(detailIds()).toEqual(['e-002', 'e-003']);
    expect(linkContexts()).toEqual(['ctx-2', 'ctx-3']);
  });

  test('超えた分が 1 件より大きければ、上限に収まるまで、古い順に何件でも消す', () => {
    saveCountryContext(minimalReport('ctx-1'), [], { savedAt: T0, limits: BIG });
    saveCountryContext(minimalReport('ctx-2'), [], { savedAt: T0 + 1, limits: BIG });
    const lim = { countryIntelStoreMaxBytes: Math.floor(sizeOf('ctx-1') * 1.5), countryIntelStoreTenantSharePercent: 100 };
    saveCountryContext(minimalReport('ctx-3'), [], { savedAt: T0 + 2, limits: lim });
    expect(reportIds()).toEqual(['ctx-3']);
  });

  test('いま保存した報告は、それだけで上限を超えても消さない', () => {
    const lim = { countryIntelStoreMaxBytes: 10, countryIntelStoreTenantSharePercent: 100 };
    saveCountryContext(minimalReport('ctx-1'), [], { savedAt: T0, limits: lim });
    expect(reportIds()).toEqual(['ctx-1']);
    saveCountryContext(minimalReport('ctx-2'), [], { savedAt: T0 + 1, limits: lim });
    expect(reportIds()).toEqual(['ctx-2']);
  });

  test('1 人の割合を超えたら、その人の古い報告だけを消す（ほかの人の報告は残す）', () => {
    saveCountryContext(minimalReport('ctx-b1'), [], { savedAt: T0, limits: BIG, tenantId: 'b' });
    const one = sizeOf('ctx-b1');
    // 1 人あたり 2 件分（全体 10 件分の 20%）
    const lim = { countryIntelStoreMaxBytes: one * 10, countryIntelStoreTenantSharePercent: 20 };
    for (const [i, id] of ['ctx-a1', 'ctx-a2', 'ctx-a3'].entries()) {
      saveCountryContext(minimalReport(id), [], { savedAt: T0 + 1 + i, limits: lim, tenantId: 'a' });
    }
    expect(reportIds()).toEqual(['ctx-a2', 'ctx-a3', 'ctx-b1']);
  });

  test('割合が 100 のときは、1 人でも全体の上限まで持てる', () => {
    saveCountryContext(minimalReport('ctx-a1'), [], { savedAt: T0, limits: BIG, tenantId: 'a' });
    const one = sizeOf('ctx-a1');
    const lim = { countryIntelStoreMaxBytes: one * 3, countryIntelStoreTenantSharePercent: 100 };
    saveCountryContext(minimalReport('ctx-a2'), [], { savedAt: T0 + 1, limits: lim, tenantId: 'a' });
    saveCountryContext(minimalReport('ctx-a3'), [], { savedAt: T0 + 2, limits: lim, tenantId: 'a' });
    expect(reportIds()).toEqual(['ctx-a1', 'ctx-a2', 'ctx-a3']);
  });

  test('持ち主は、既定で、いま呼んでいる利用者', () => {
    runAsCaller('tenant-x', () => saveCountryContext(minimalReport('ctx-x'), [], { savedAt: T0, limits: BIG }));
    saveCountryContext(minimalReport('ctx-legacy'), [], { savedAt: T0, limits: BIG });
    expect(getDb().query('SELECT context_id, tenant_id FROM intel_reports ORDER BY context_id').all())
      .toEqual([{ context_id: 'ctx-legacy', tenant_id: 'legacy' }, { context_id: 'ctx-x', tenant_id: 'tenant-x' }]);
  });

  test('値の表: standard は 512 MiB・割合 100、strict は 128 MiB・1 人 10%', () => {
    expect(STANDARD_LIMITS).toMatchObject({ countryIntelStoreMaxBytes: 512 * 1024 * 1024, countryIntelStoreTenantSharePercent: 100 });
    expect(STRICT_LIMITS).toMatchObject({ countryIntelStoreMaxBytes: 128 * 1024 * 1024, countryIntelStoreTenantSharePercent: 10 });
  });

  test('合計と古い順は、索引だけで読む（報告の JSON の行を読まない・並べ替えない）', () => {
    initDatabase();
    const plan = (sql: string) => (getDb().query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((p) => p.detail).join(' ');
    expect(plan('SELECT COALESCE(SUM(size), 0) AS bytes FROM intel_reports')).toContain('COVERING INDEX');
    expect(plan("SELECT COALESCE(SUM(size), 0) AS bytes FROM intel_reports WHERE tenant_id = 'a'")).toContain('COVERING INDEX idx_reports_tenant_created_size');
    const oldest = plan("SELECT context_id, size FROM intel_reports WHERE context_id <> 'x' ORDER BY created_at LIMIT 100");
    expect(oldest).toContain('idx_reports_created_size');
    expect(oldest).not.toContain('TEMP B-TREE');
    const tenantOldest = plan("SELECT context_id, size FROM intel_reports WHERE tenant_id = 'a' AND context_id <> 'x' ORDER BY created_at LIMIT 100");
    expect(tenantOldest).toContain('idx_reports_tenant_created_size');
    expect(tenantOldest).not.toContain('TEMP B-TREE');
    expect(plan('SELECT context_id FROM intel_reports WHERE expires_at <= 1')).toContain('idx_reports_expires');
  });
});

describe('読まない表', () => {
  test('前の版が書いた行は、保存のたびの掃除で消す（基準に使う指標の観測は、期限までは残す）', () => {
    const db = initDatabase();
    db.run(`INSERT INTO intel_reports(context_id, region_id, as_of, report_json, created_at, expires_at) VALUES ('ctx-prev', 'KOR', ${T0}, '{}', ${T0}, ${T0 + 90 * DAY})`);
    db.run(`INSERT INTO intel_provider_runs(id, report_id, provider, started_at, status, item_count) VALUES ('run-1', 'ctx-prev', 'p', ${T0}, 'success', 1)`);
    db.run(`INSERT INTO intel_evidence(id, region_id, url, source_type, retrieved_at, primary_source, latency_class, excerpt_expires_at) VALUES ('ev-1', 'KOR', 'https://example.org/', 'news', ${T0}, 0, 'delayed', ${T0 + 180 * DAY})`);
    db.run(`INSERT INTO intel_events(id, report_id, region_id, type, title, actors_json, targets_json, evidence_count, independent_source_count, primary_source_count, first_seen_at, last_seen_at, confidence, expires_at) VALUES ('event-1', 'ctx-prev', 'KOR', 'statement', 't', '[]', '[]', 1, 1, 0, ${T0}, ${T0}, 'low', ${T0 + 365 * DAY})`);
    db.run("INSERT INTO intel_event_evidence(event_id, evidence_id) VALUES ('event-1', 'ev-1')");
    db.run(`INSERT INTO intel_poll_observations(id, region_id, pollster, observed_at, question, responses_json, source_url, evidence_id) VALUES ('poll-1', 'KOR', 'p', ${T0}, 'q', '[]', 'https://example.org/', 'ev-1')`);
    db.run(`INSERT INTO intel_calendar_events(id, region_id, event_at, date, title, type, official, source_url, evidence_id) VALUES ('cal-1', 'KOR', ${T0}, '2026-11-01', 't', 'holiday', 1, 'https://example.org/', 'ev-1')`);
    db.run(`INSERT INTO intel_daily_metrics(region_id, observed_at, metric_key, current_value, window, direction, expires_at) VALUES ('KOR', ${T0}, 'm', 1, '24h', 'flat', ${T0 + 730 * DAY})`);
    db.run(`INSERT INTO country_sources(id, region_id, domain, source_type, discovered_at, verification_status, discovery_method) VALUES ('wikidata:Q1', 'KOR', 'example.org', 'other', ${T0}, 'candidate', 'wikidata')`);
    const observation = `INSERT INTO intel_metric_observations(region_id, metric_key, metric_kind, window, bucket_end, observed_at, current_value, origin, baseline_eligible, expires_at) VALUES ('KOR', 'm', 'count', '7d', ?, ${T0}, 1, ?, ?, ?)`;
    db.query(observation).run(1, 'ad_hoc', 0, T0 + 730 * DAY);
    db.query(observation).run(2, 'scheduled_local', 1, T0 + 730 * DAY);
    db.query(observation).run(3, 'scheduled_local', 1, T0 + DAY);

    saveCountryContext(minimalReport('ctx-new'), [], { savedAt: T0 + 2 * DAY, limits: BIG });

    for (const table of ['intel_provider_runs', 'intel_evidence', 'intel_events', 'intel_event_evidence', 'intel_poll_observations', 'intel_calendar_events', 'intel_daily_metrics', 'country_sources']) {
      expect([table, (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n]).toEqual([table, 0]);
    }
    expect(db.query('SELECT bucket_end FROM intel_metric_observations').all()).toEqual([{ bucket_end: 2 }]);
    // 報告そのものは、前の版の行も期限まで残す
    expect(reportIds()).toEqual(['ctx-new', 'ctx-prev']);
  });
});

describe('掃除の失敗', () => {
  test('保存のあとの掃除が失敗しても、報告と根拠は保存され、DB の書き込みの失敗に数える', () => {
    resetSecurityMetrics();
    const db = initDatabase();
    db.run(`INSERT INTO intel_evidence(id, region_id, url, source_type, retrieved_at, primary_source, latency_class, excerpt_expires_at) VALUES ('ev-1', 'KOR', 'https://example.org/', 'news', ${T0}, 0, 'delayed', ${T0})`);
    db.run("CREATE TRIGGER fail_cleanup BEFORE DELETE ON intel_evidence BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    saveCountryContext(minimalReport('ctx-a'), [makeDetail(1)], { savedAt: T0, limits: BIG });
    expect(getCountryContext('ctx-a', 'legacy', T0)?.contextId).toBe('ctx-a');
    expect(getEvidencePage('ctx-a', 'legacy', { ids: ['e-001'], now: T0 }).items).toHaveLength(1);
    expect(getSecurityMetrics()['sora_db_write_failures_total']).toBe(1);
    resetSecurityMetrics();
  });
});

describe('マイグレーション 5（報告の持ち主と大きさ）', () => {
  test('前の版の DB の報告を消さずに、持ち主（legacy）と大きさ（0）の列と索引を足す。2 回流しても失敗しない', () => {
    const path = join(directory, 'test.db');
    const old = new Database(path, { create: true });
    old.run('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
    for (const migration of COUNTRY_INTEL_MIGRATIONS.filter((m) => m.version <= 4)) {
      for (const statement of migration.statements ?? []) old.run(statement);
      old.query('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, 1)').run(migration.version, migration.name);
    }
    old.run(`INSERT INTO intel_reports(context_id, region_id, as_of, report_json, created_at, expires_at) VALUES ('ctx-prev', 'KOR', 1, '{"contextId":"ctx-prev"}', 1, ${T0 + DAY})`);
    old.close();

    const db = initDatabase();
    expect(db.query('SELECT context_id, tenant_id, size FROM intel_reports').all()).toEqual([{ context_id: 'ctx-prev', tenant_id: 'legacy', size: 0 }]);
    const indexes = (db.query("PRAGMA index_list('intel_reports')").all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes).toEqual(expect.arrayContaining(['idx_reports_created_size', 'idx_reports_tenant_created_size']));
    const v5 = COUNTRY_INTEL_MIGRATIONS.find((m) => m.version === 5)!;
    expect(() => v5.up!(db)).not.toThrow();
    expect(getCountryContext('ctx-prev', 'legacy', T0)).toEqual({ contextId: 'ctx-prev' } as never);
  });
});
