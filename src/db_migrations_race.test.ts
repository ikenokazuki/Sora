import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, initDatabase } from './db.js';

/**
 * 同じ DB を 2 つのプロセスが同時に開くと（再起動の重なり・複数の作業者）、両方が「まだ当てていない」と見て同じ移行を流し、片方が
 * duplicate column name や database is locked で起動に失敗していた。どちらの起動も成功し、データは消えない
 */
const CHILD = join(import.meta.dir, 'test_fixtures/db_open_child.ts');
const ROUNDS = 6;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sora-mig-race-'));
});
afterEach(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

/** 2 つのプロセスで同時に開き、それぞれの終了コードと、失敗の文 */
async function openTwice(path: string): Promise<Array<[number, string]>> {
  const env = { ...process.env, NODE_ENV: 'test' };
  const children = [0, 1].map(() => Bun.spawn([process.execPath, CHILD, path], { env, stdout: 'ignore', stderr: 'pipe' }));
  return Promise.all(children.map(async (child) => [await child.exited, (await new Response(child.stderr).text()).trim()] as [number, string]));
}

/** v4.2.0 の形の DB（移行 5・102〜105 の前）を作る: いまの形で作ってから、それらの移行の列・索引・記録を外す */
function makeV420Shape(path: string): void {
  initDatabase(path);
  closeDb();
  const db = new Database(path);
  for (const statement of [
    'DROP INDEX idx_watch_targets_tenant',
    'ALTER TABLE watch_targets DROP COLUMN tenant_id',
    'ALTER TABLE watch_targets DROP COLUMN check_seq',
    'ALTER TABLE watch_targets DROP COLUMN stored_seq',
    'DROP INDEX idx_cache_expires_size',
    'DROP INDEX idx_cache_created',
    'ALTER TABLE cache_entries DROP COLUMN size',
    'CREATE INDEX idx_cache_expires ON cache_entries(expires_at)',
    'DROP INDEX idx_reports_created_size',
    'DROP INDEX idx_reports_tenant_created_size',
    'ALTER TABLE intel_reports DROP COLUMN tenant_id',
    'ALTER TABLE intel_reports DROP COLUMN size',
    'DROP INDEX idx_domain_cookies_tenant_updated',
    'DROP INDEX idx_domain_cookies_updated',
    'DROP INDEX idx_domain_storage_tenant_updated',
    'DROP INDEX idx_domain_storage_updated',
    'DELETE FROM schema_migrations WHERE version IN (5, 102, 103, 104, 105)',
    "INSERT INTO watch_targets (id, url, title, created_at) VALUES ('wt_old', 'https://example.com/', 'old', 1)",
    'PRAGMA wal_checkpoint(TRUNCATE)',
  ]) db.run(statement);
  db.close();
}

const versions = (path: string) => {
  const db = new Database(path, { readonly: true });
  try {
    return (db.query('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map((r) => r.version);
  } finally {
    db.close();
  }
};

describe('同じ DB を 2 つのプロセスが同時に開いても、移行で落ちない', () => {
  test('新しい DB', async () => {
    const results: Array<Array<[number, string]>> = [];
    for (let i = 0; i < ROUNDS; i++) results.push(await openTwice(join(dir, `fresh-${i}.db`)));
    expect(results.flat().filter(([code]) => code !== 0)).toEqual([]);
    expect(versions(join(dir, 'fresh-0.db'))).toEqual([1, 2, 3, 4, 5, 100, 101, 102, 103, 104, 105]);
  }, 60000);

  test('v4.2.0 の DB を v5 で初めて開く（列を足す移行 102・103・105・intel 5）。古い行は残る', async () => {
    const template = join(dir, 'v420.db');
    makeV420Shape(template);
    const results: Array<Array<[number, string]>> = [];
    for (let i = 0; i < ROUNDS; i++) {
      const path = join(dir, `up-${i}.db`);
      copyFileSync(template, path);
      results.push(await openTwice(path));
    }
    expect(results.flat().filter(([code]) => code !== 0)).toEqual([]);
    const path = join(dir, 'up-0.db');
    expect(versions(path)).toEqual([1, 2, 3, 4, 5, 100, 101, 102, 103, 104, 105]);
    const db = new Database(path, { readonly: true });
    try {
      expect(db.query('SELECT id, tenant_id FROM watch_targets').all()).toEqual([{ id: 'wt_old', tenant_id: 'legacy' }]);
    } finally {
      db.close();
    }
  }, 60000);

  // WAL への切り替え（PRAGMA journal_mode = WAL）は、ほかの接続が書き込みの鍵を持っていると、SQLite が busy_timeout を待たずに
  // SQLITE_BUSY を返す。同時に起動した 2 つのプロセスでは、それがまれに起きる（CI の 2 コアの機械で、新しい DB の試験が落ちた）
  test('ほかの接続が書き込みの鍵を持っているあいだに開いても、鍵が放されるのを待って WAL に切り替える', async () => {
    const path = join(dir, 'held.db');
    const holder = new Database(path, { create: true });
    // 子が開き直すたびに一瞬取る読み込みの鍵と COMMIT が重なると、待ち時間が無い接続は SQLITE_BUSY で落ちる（CI でまれに落ちた）
    holder.run('PRAGMA busy_timeout = 5000');
    holder.run('CREATE TABLE held (x INTEGER)');
    holder.run('BEGIN IMMEDIATE');
    const child = Bun.spawn([process.execPath, CHILD, path], { env: { ...process.env, NODE_ENV: 'test' }, stdout: 'ignore', stderr: 'pipe' });
    await Bun.sleep(400);
    holder.run('COMMIT');
    holder.close();
    const [code, stderr] = [await child.exited, (await new Response(child.stderr).text()).trim()];
    expect([code, stderr]).toEqual([0, '']);
    const db = new Database(path, { readonly: true });
    try {
      expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    } finally {
      db.close();
    }
  }, 30000);
});
