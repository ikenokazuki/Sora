/**
 * README §3.12 の「v4 のウォッチの付け替え」の bun の 1 行を、v4.2.0 の形の DB（持ち主の列 tenant_id が無い）に流す。
 * v5 を一度も起動していない（移行 102 がまだ）DB でも、付け替えられることを確かめる（イメージの /app/server.js は、このリポジトリの src/index.ts に置き換える）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const containerfile = readFileSync(new URL('../Containerfile', import.meta.url), 'utf8');

/** 付け替えの項の bash の例から、`--entrypoint /usr/local/bin/bun` に渡す `-e '…'` の中身 */
function documentedScript(): string {
  const section = readme.slice(readme.indexOf('<a name="watch-owner-migration">'));
  const block = section.slice(section.indexOf('```bash'), section.indexOf('```', section.indexOf('```bash') + 7));
  const match = /-e '([^']+)'/.exec(block);
  if (!match?.[1]) throw new Error('README §3.12 の付け替えの例に bun -e が無い');
  return match[1];
}

describe('README §3.12 のウォッチの付け替え', () => {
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

  test('イメージの中の /app/server.js を読み込む（Containerfile の最終段にある）', () => {
    expect(documentedScript()).toContain('"/app/server.js"');
    expect(containerfile).toContain('COPY --from=builder /app/server.js /app/server.js');
  });

  test('v5 を起動する前の v4.2.0 の DB でも、移行を当ててから legacy の行を付け替え、付け替えた数を出す', () => {
    const script = documentedScript().replace('"/app/server.js"', JSON.stringify(fileURLToPath(new URL('./index.ts', import.meta.url))));
    const run = Bun.spawnSync([process.execPath, '-e', script], {
      env: { ...process.env, NODE_ENV: 'production', SORA_DB_PATH: dbPath, TENANT: 'key:0123456789abcdef' },
      timeout: 30_000,
    });
    expect(run.stderr.toString()).not.toContain('Error');
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString().trim().split('\n').at(-1)).toBe('1');
    const db = new Database(dbPath, { readonly: true });
    expect(db.query('SELECT tenant_id FROM watch_targets WHERE id = ?').get('wt_v4')).toEqual({ tenant_id: 'key:0123456789abcdef' });
    db.close();
  });

  test('SORA_DB_PATH に DB が無い（v4 のコンテナの DB は /app/data にある）ときは、空の DB を作らずに、パスを出して 1 で終わる', () => {
    // v5 のイメージの SORA_DB_PATH=/data/sora.db を、v4 の DB の無い場所として、空のディレクトリの中に置く
    const missing = join(dir, 'data', 'sora.db');
    const script = documentedScript().replace('"/app/server.js"', JSON.stringify(fileURLToPath(new URL('./index.ts', import.meta.url))));
    const run = Bun.spawnSync([process.execPath, '-e', script], {
      env: { ...process.env, NODE_ENV: 'production', SORA_DB_PATH: missing, TENANT: 'key:0123456789abcdef' },
      timeout: 30_000,
    });
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain(`DB がありません: ${missing}`);
    expect(existsSync(missing)).toBe(false);
  });

  test('止めたのがまだ v4 のコンテナのときの SORA_DB_PATH（/app/data/sora.db）を README に書く', () => {
    const section = readme.slice(readme.indexOf('<a name="watch-owner-migration">'));
    expect(section.slice(0, section.indexOf('---'))).toContain('-e SORA_DB_PATH=/app/data/sora.db');
  });
});
