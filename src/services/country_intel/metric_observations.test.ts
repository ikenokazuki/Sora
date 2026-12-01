import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { closeDb, getDb, initDatabase } from '../../db.js';
import { runMigrations } from './db.js';

let directory: string;
let previousDatabasePath: string | undefined;

beforeEach(() => {
  closeDb();
  previousDatabasePath = process.env.SORA_DB_PATH;
  directory = mkdtempSync(join(tmpdir(), 'intel-obs-'));
  process.env.SORA_DB_PATH = join(directory, 'test.db');
  const legacy = new Database(join(directory, 'test.db'), { create: true });
  legacy.run(`CREATE TABLE watch_targets (
    id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT, selector TEXT,
    last_hash TEXT, last_content TEXT, webhook_url TEXT,
    interval_seconds INTEGER DEFAULT 3600, last_checked_at INTEGER,
    created_at INTEGER NOT NULL
  )`);
  legacy.query('INSERT INTO watch_targets(id, url, created_at) VALUES (?, ?, ?)').run('watch-existing', 'https://example.com', 1);
  legacy.close();
  initDatabase();
});

afterEach(() => {
  closeDb();
  if (previousDatabasePath === undefined) delete process.env.SORA_DB_PATH;
  else process.env.SORA_DB_PATH = previousDatabasePath;
  rmSync(directory, { recursive: true, force: true });
});

test('migration preserves existing watch and country intelligence rows', () => {
  // 前の版が書いた、基準に使える観測の行（いまの版は書きも読みもしない。期限の過ぎた行は、報告の保存のたびの掃除で消える）
  getDb().query(`INSERT INTO intel_metric_observations
    (region_id, metric_key, metric_kind, window, bucket_end, observed_at, current_value, origin, baseline_eligible, provider_ids_json, evidence_ids_json, expires_at)
    VALUES ('country:KR', 'protest_event_count', 'count', '7d', ?, ?, 3, 'scheduled_local', 1, '["gdelt"]', '["ev-1"]', ?)`)
    .run(Date.parse('2026-09-19'), Date.parse('2026-09-19T00:00:00Z'), Date.now() + 86_400_000);
  runMigrations(getDb());
  const watch = getDb().query<{ id: string }, []>('SELECT id FROM watch_targets').all();
  expect(watch).toEqual([{ id: 'watch-existing' }]);
  expect(getDb().query('SELECT COUNT(*) AS n FROM intel_metric_observations').get()).toEqual({ n: 1 });
});
