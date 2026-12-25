/**
 * docs/reference.md §3.12 の「v4 のウォッチの付け替え」を、v4.2.0 の形の DB（持ち主の列 tenant_id が無い）に流す。
 * v5 を一度も起動していない（移行 102 がまだ）DB でも、付け替えられることを確かめる。イメージには bun も sqlite3 も無いので、
 * Sora の実行ファイルの --reassign-legacy-watches で流す（ここでは、実行ファイルと同じ入口 src/compiled_main.ts を、ソースのまま動かす）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const readme = readFileSync(new URL('../docs/reference.md', import.meta.url), 'utf8');
const ENTRY = fileURLToPath(new URL('./compiled_main.ts', import.meta.url));
const TENANT = 'key:0123456789abcdef';

/** 付け替えの項（次の --- まで） */
function section(): string {
  const start = readme.slice(readme.indexOf('<a name="watch-owner-migration">'));
  return start.slice(0, start.indexOf('\n---'));
}

/** 付け替えの項の bash の例の、docker run の行 */
function documentedRun(): string {
  const line = section()
    .split('\n')
    .find((l) => l.includes('docker run'));
  if (!line) throw new Error('docs/reference.md §3.12 の付け替えの例に docker run が無い');
  return line;
}

/** 実行ファイルと同じ入口で、付け替えを流す */
function reassign(args: string[], dbPath: string) {
  return Bun.spawnSync([process.execPath, '--no-env-file', ENTRY, '--reassign-legacy-watches', ...args], {
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production', SORA_DB_PATH: dbPath },
    timeout: 30_000,
  });
}

describe('docs/reference.md §3.12 のウォッチの付け替え', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sora-watch-owner-'));
    dbPath = join(dir, 'sora.db');
    // v4.2.0 の watch_targets（src/db.ts の v4.2.0 の形）。tenant_id は無い
    const v4 = new Database(dbPath, { create: true });
    v4.run(`CREATE TABLE watch_targets (id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT, selector TEXT, last_hash TEXT,
      last_content TEXT, webhook_url TEXT, interval_seconds INTEGER DEFAULT 3600, last_checked_at INTEGER, created_at INTEGER NOT NULL)`);
    v4.run(`INSERT INTO watch_targets (id, url, created_at) VALUES ('wt_v4', 'https://example.invalid/', 1)`);
    v4.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('イメージの Sora の実行ファイルに --reassign-legacy-watches と持ち主を渡す（入口を差し替えない。イメージに bun は無い）', () => {
    expect(documentedRun()).toContain('ghcr.io/ikenokazuki/sora:latest --reassign-legacy-watches "$TENANT"');
    expect(documentedRun()).not.toContain('--entrypoint');
  });

  test('v5 を起動する前の v4.2.0 の DB でも、移行を当ててから legacy の行を付け替え、付け替えた数を出す', () => {
    const run = reassign([TENANT], dbPath);
    expect(run.stderr.toString()).not.toContain('Error');
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString().trim().split('\n').at(-1)).toBe('1');
    const db = new Database(dbPath, { readonly: true });
    expect(db.query('SELECT tenant_id FROM watch_targets WHERE id = ?').get('wt_v4')).toEqual({ tenant_id: TENANT });
    db.close();
  });

  test('鍵ファイルの利用者（name:<名前>）にも付け替えられる', () => {
    const run = reassign(['name:alice'], dbPath);
    expect(run.exitCode).toBe(0);
    const db = new Database(dbPath, { readonly: true });
    expect(db.query('SELECT tenant_id FROM watch_targets WHERE id = ?').get('wt_v4')).toEqual({ tenant_id: 'name:alice' });
    db.close();
  });

  test('持ち主の形が違う（空・鍵の頭が 16 桁でない・名前に使えない字・引数が多い）ときは、DB に触れずに終了コード 2', () => {
    for (const args of [[], [''], ['key:0123'], ['name:Alice'], ['legacy'], [TENANT, 'extra']]) {
      const run = reassign(args, dbPath);
      expect(run.exitCode).toBe(2);
      expect(run.stderr.toString()).toContain('持ち主');
    }
    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT name FROM pragma_table_info('watch_targets') WHERE name = 'tenant_id'").get()).toBeNull();
    db.close();
  });

  test('SORA_DB_PATH に DB が無い（v4 のコンテナの DB は /app/data にある）ときは、空の DB を作らずに、パスを出して 1 で終わる', () => {
    // v5 のイメージの SORA_DB_PATH=/data/sora.db を、v4 の DB の無い場所として、空のディレクトリの中に置く
    const missing = join(dir, 'data', 'sora.db');
    const run = reassign([TENANT], missing);
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain(`DB がありません: ${missing}`);
    expect(existsSync(missing)).toBe(false);
  });

  test('止めたのがまだ v4 のコンテナのときの SORA_DB_PATH（/app/data/sora.db）を docs/reference.md に書く', () => {
    expect(section()).toContain('-e SORA_DB_PATH=/app/data/sora.db');
  });
});
