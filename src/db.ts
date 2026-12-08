import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, chmodSync } from 'fs';
import { dirname } from 'path';
import { randomUUID } from 'crypto';
import { envPath, envStr } from './config.js';
import { COUNTRY_INTEL_MIGRATIONS } from './services/country_intel/migrations.js';
import { type Limits, limits } from './security/limits.js';
import { incrementSecurityCounter } from './security/metrics.js';
import { SECURITY_MIGRATIONS } from './security/migrations.js';
import { PUBLIC_TENANT_ID } from './security/tenant_context.js';

let dbInstance: Database | null = null;

export interface DbMigration {
  version: number;
  name: string;
  up: (db: Database) => void;
}

function hasMigration(db: Database, version: number): boolean {
  return db.query('SELECT 1 FROM schema_migrations WHERE version = ?').get(version) !== null;
}

export function applyMigrations(db: Database, migrations: readonly DbMigration[]): void {
  db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
  // 同じ DB を別のプロセスが同時に開くと（再起動の重なりなど）、両方が「まだ当てていない」と見て同じ移行を流す。書き込みの鍵を先に取る
  // トランザクション（BEGIN IMMEDIATE。取れるまで busy_timeout だけ待つ）の中で、もう一度確かめ、先に当てたほうがあれば何もしない
  const apply = db.transaction((migration: DbMigration) => {
    if (hasMigration(db, migration.version)) return;
    migration.up(db);
    db.query('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)')
      .run(migration.version, migration.name, Date.now());
  });
  for (const migration of migrations) {
    if (!hasMigration(db, migration.version)) apply.immediate(migration);
  }
}

export function applyCountryIntelMigrations(db: Database): void {
  applyMigrations(db, COUNTRY_INTEL_MIGRATIONS.map(({ version, name, statements = [], up }) => ({
    version,
    name,
    up(database) {
      for (const statement of statements) database.run(statement);
      up?.(database);
    },
  })));
}

export function getDatabasePath(): string {
  const path = envPath('SORA_DB_PATH');
  if (envStr('NODE_ENV') === 'test' && !path) {
    return ':memory:';
  }
  return path ?? './data/sora.db';
}

/**
 * WAL に切り替える。ほかの接続（同時に起動した別のプロセスなど）が書き込みの鍵を持っていると、SQLite は、この切り替えだけは
 * busy_timeout を待たずに SQLITE_BUSY を返す（行き詰まりを避けるため）。鍵が放されるのを短く待って、waitMs まで試し直す
 */
function switchToWal(db: Database, waitMs: number): void {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      db.run('PRAGMA journal_mode = WAL;');
      return;
    } catch (err) {
      const busy = (err as { code?: string })?.code === 'SQLITE_BUSY' || /database is locked/i.test(String((err as Error)?.message ?? err));
      if (!busy || Date.now() >= deadline) throw err;
      Bun.sleepSync(20 + Math.floor(Math.random() * 30));
    }
  }
}

let openHookForTest: ((db: Database) => void) | undefined;
/** 試験だけが使う: DB を開くたび（移行のあと）に呼ぶ関数（ウォッチの試験が、順番を守らない書き込みを止める TRIGGER を置く）。undefined で外す */
export function setDbOpenHookForTest(hook: ((db: Database) => void) | undefined): void {
  openHookForTest = hook;
}

export function initDatabase(dbPath?: string): Database {
  if (dbInstance) return dbInstance;

  const targetPath = dbPath || getDatabasePath();
  if (targetPath !== ':memory:') {
    const dir = dirname(targetPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  const db = new Database(targetPath, { create: true });

  // WAL モード & パフォーマンス設定。busy_timeout は最初に（WAL への切り替えも、別のプロセスが書いている間は鍵を待つ）
  db.run('PRAGMA busy_timeout = 5000;');
  switchToWal(db, 5000);
  db.run('PRAGMA synchronous = NORMAL;');
  db.run('PRAGMA foreign_keys = ON;');
  db.run('PRAGMA temp_store = MEMORY;');

  // 1. 永続キャッシュテーブル
  db.run(`
    CREATE TABLE IF NOT EXISTS cache_entries (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  // cache_entries の索引 (expires_at, size) と size の列は、マイグレーション 103（security/migrations.ts）で作る

  // 2. API キー使用量 & レート制限テーブル
  db.run(`
    CREATE TABLE IF NOT EXISTS api_usage (
      api_key_hash TEXT NOT NULL,
      date TEXT NOT NULL,
      request_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (api_key_hash, date)
    );
  `);

  // 3. 汎用 URL 監視ターゲットテーブル
  db.run(`
    CREATE TABLE IF NOT EXISTS watch_targets (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      title TEXT,
      selector TEXT,
      last_hash TEXT,
      last_content TEXT,
      webhook_url TEXT,
      interval_seconds INTEGER DEFAULT 3600,
      last_checked_at INTEGER,
      created_at INTEGER NOT NULL
    );
  `);

  // 4. 差分検知履歴テーブル
  db.run(`
    CREATE TABLE IF NOT EXISTS watch_history (
      id TEXT PRIMARY KEY,
      watch_target_id TEXT NOT NULL,
      diff_summary TEXT,
      snapshot TEXT,
      detected_at INTEGER NOT NULL,
      FOREIGN KEY(watch_target_id) REFERENCES watch_targets(id) ON DELETE CASCADE
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_watch_history_target ON watch_history(watch_target_id, detected_at);`);

  // 5. ドメイン単位の Cookie 永続化テーブル（bot対策突破後のセッション再利用用）
  db.run(`
    CREATE TABLE IF NOT EXISTS domain_cookies (
      domain TEXT PRIMARY KEY,
      cookies_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  // 6. ドメイン単位の localStorage 永続化テーブル（Cookieだけでは引き継がれないトークン等の再利用用）
  db.run(`
    CREATE TABLE IF NOT EXISTS domain_storage (
      domain TEXT PRIMARY KEY,
      storage_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  applyMigrations(db, SECURITY_MIGRATIONS);
  applyCountryIntelMigrations(db);
  openHookForTest?.(db);

  dbInstance = db;

  // Cookie/APIキー使用量等の機微データを含むため、同一マシンの他ユーザーから
  // 読めないようオーナーのみ読み書き可能に制限する（デフォルトumaskだと644になりうる）。
  if (targetPath !== ':memory:') {
    try {
      chmodSync(targetPath, 0o600);
      if (existsSync(`${targetPath}-wal`)) chmodSync(`${targetPath}-wal`, 0o600);
      if (existsSync(`${targetPath}-shm`)) chmodSync(`${targetPath}-shm`, 0o600);
    } catch {}
  }

  return db;
}

export function getDb(): Database {
  if (!dbInstance) {
    return initDatabase();
  }
  return dbInstance;
}

export function closeDb(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {}
    dbInstance = null;
  }
}

// ==========================================
// 書き込みの失敗・入れなかった書き込みの計数
// ==========================================

/**
 * DB への書き込みは、失敗しても握りつぶして続ける（取得そのものを、保存の失敗で止めない）。そのため、数えないと、
 * DB が読み取り専用・満杯・壊れていても、静かに保存されないだけで、運用者が気づけない（設計 6。穴 24）。握りつぶす書き込みの catch で呼ぶ。
 * 読み出しの失敗は数えない。GET /metrics の sora_db_write_failures_total
 */
export function countWriteFailure(): void {
  incrementSecurityCounter('sora_db_write_failures_total');
}

/** 大きさの上限を超えるため、入れなかった書き込みを数える（失敗ではない）。GET /metrics の sora_db_write_dropped_total。DAO の外（setToCache の 1 件 2MB の上限）からも呼ぶ */
export function countWriteDropped(): void {
  incrementSecurityCounter('sora_db_write_dropped_total');
}

// ==========================================
// 永続キャッシュ DAO
// ==========================================

export function dbGetCache<T = any>(key: string): { value: T; expiresAt: number; createdAt: number; size: number } | undefined {
  try {
    const db = getDb();
    const row = db.query<{ value: string; expires_at: number; created_at: number; size: number }, [string, number]>(
      'SELECT value, expires_at, created_at, size FROM cache_entries WHERE key = ? AND expires_at > ? LIMIT 1',
    ).get(key, Date.now());

    if (!row) return undefined;
    return {
      value: JSON.parse(row.value) as T,
      expiresAt: row.expires_at,
      // created_at が無い古い行へのフォールバックは呼出側で行う
      createdAt: row.created_at,
      size: row.size,
    };
  } catch {
    return undefined;
  }
}

/** DB のキャッシュの行数と容量（size の合計）。索引 (expires_at, size) だけで数える（表の本体の大きな中身を読まない） */
export function dbCacheStats(): { rows: number; bytes: number } {
  const row = getDb().query<{ rows: number; bytes: number }, []>('SELECT COUNT(*) AS rows, COALESCE(SUM(size), 0) AS bytes FROM cache_entries').get();
  return { rows: row?.rows ?? 0, bytes: row?.bytes ?? 0 };
}

/**
 * 行数か容量が上限を超えているときだけ、消す。まず期限切れの行を全部（役に立たないので）、まだ超えていれば、書いた時刻（created_at）の古い順に、
 * 超えている分だけ消す。期限の近い順にしない: 満杯のとき、直前に書いた短い期限の行が、その場で消え、長い期限の古い行が居座るため。
 * 書き込みのたびに呼ぶので、超えていなければ、数えるだけ（行数と容量の合計は、索引だけで数える）。消すのは 1 つのトランザクションで行う
 */
function trimCacheToLimits(db: Database, lim: Pick<Limits, 'cacheDbMaxRows' | 'cacheDbMaxBytes'>): void {
  const isOver = (stats: { rows: number; bytes: number }) => stats.rows > lim.cacheDbMaxRows || stats.bytes > lim.cacheDbMaxBytes;
  if (!isOver(dbCacheStats())) return;
  db.transaction(() => {
    db.query('DELETE FROM cache_entries WHERE expires_at <= ?').run(Date.now());
    const stats = dbCacheStats();
    let overRows = stats.rows - lim.cacheDbMaxRows;
    let overBytes = stats.bytes - lim.cacheDbMaxBytes;
    const oldest = db.query<{ key: string; size: number }, []>('SELECT key, size FROM cache_entries ORDER BY created_at, rowid LIMIT 200');
    const remove = db.query('DELETE FROM cache_entries WHERE key = ?');
    while (overRows > 0 || overBytes > 0) {
      const batch = oldest.all();
      if (batch.length === 0) return;
      for (const row of batch) {
        if (overRows <= 0 && overBytes <= 0) return;
        remove.run(row.key);
        overRows--;
        overBytes -= row.size;
      }
    }
  })();
}

/**
 * キャッシュを書く。行数と容量の上限（設計 6。穴 24）を超えたら、期限切れの行、次に書いた時刻の古い行から消す。
 * 1 件がそれだけで容量の上限より大きいときは、入れない（入れると、ほかの行を全部消して、それも消える）。同じキーの古い行は消す（メモリと食い違わない）。
 * lim を省くと、SORA_ISOLATION の水準の値
 */
export function dbSetCache<T = any>(key: string, value: T, ttlSeconds: number, lim: Pick<Limits, 'cacheDbMaxRows' | 'cacheDbMaxBytes'> = limits()): void {
  try {
    const db = getDb();
    const now = Date.now();
    const expiresAt = now + ttlSeconds * 1000;
    const jsonStr = JSON.stringify(value);
    const size = Buffer.byteLength(jsonStr);
    if (size > lim.cacheDbMaxBytes) {
      db.query('DELETE FROM cache_entries WHERE key = ?').run(key);
      countWriteDropped();
      return;
    }

    db.query(`
      INSERT INTO cache_entries (key, value, expires_at, created_at, size)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        expires_at = excluded.expires_at,
        created_at = excluded.created_at,
        size = excluded.size
    `).run(key, jsonStr, expiresAt, now, size);
    trimCacheToLimits(db, lim);
  } catch (err) {
    countWriteFailure();
    console.warn('[Sora/DB] Failed to set cache entry:', err);
  }
}

export function dbDeleteCache(key: string): boolean {
  try {
    const db = getDb();
    const res = db.query('DELETE FROM cache_entries WHERE key = ?').run(key);
    return res.changes > 0;
  } catch {
    countWriteFailure();
    return false;
  }
}

export function dbClearExpiredCache(): number {
  try {
    const db = getDb();
    const res = db.query('DELETE FROM cache_entries WHERE expires_at <= ?').run(Date.now());
    return res.changes;
  } catch {
    countWriteFailure();
    return 0;
  }
}

export function dbClearAllCache(): number {
  try {
    const db = getDb();
    const res = db.query('DELETE FROM cache_entries').run();
    return res.changes;
  } catch {
    countWriteFailure();
    return 0;
  }
}

/** 主キー（key）の範囲で引く文。主キーの索引が効くので、表の全体を走査しない（管理者でない利用者が、何度呼んでも） */
export const CLEAR_CACHE_BY_PREFIX_SQL = 'DELETE FROM cache_entries WHERE key >= ? AND key < ?';

/**
 * キーが prefix で始まる行を消す。範囲 [prefix, prefix の最後の 1 文字を 1 つ進めたもの) で引く（prefix は `tenant:<ID>:` で、最後の ':' を ';' に進める）。
 * LIKE は使わない（キーの _ と % を、ワイルドカードとして読んでしまう）。空の prefix は、全消去にせず、何も消さない
 */
export function dbClearCacheByPrefix(prefix: string): number {
  if (prefix === '') return 0;
  const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  try {
    const db = getDb();
    return db.query(CLEAR_CACHE_BY_PREFIX_SQL).run(prefix, upper).changes;
  } catch {
    countWriteFailure();
    return 0;
  }
}

/** API 使用量の古い日次行を削除（レート制限は当日のみ参照するため既定 90 日保持） */
export function dbPurgeOldApiUsage(maxAgeDays = 90): number {
  try {
    const db = getDb();
    const cutoffDate = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const res = db.query('DELETE FROM api_usage WHERE date < ?').run(cutoffDate);
    return res.changes;
  } catch {
    countWriteFailure();
    return 0;
  }
}

/** 監視差分履歴の古い行を削除（既定 180 日保持） */
export function dbPurgeOldWatchHistory(maxAgeDays = 180): number {
  try {
    const db = getDb();
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const res = db.query('DELETE FROM watch_history WHERE detected_at < ?').run(cutoff);
    return res.changes;
  } catch {
    countWriteFailure();
    return 0;
  }
}

// ==========================================
// 汎用 watch/diff DAO
// ==========================================

export interface WatchTargetRecord {
  id: string;
  url: string;
  title?: string;
  selector?: string;
  last_hash?: string;
  last_content?: string;
  webhook_url?: string;
  interval_seconds: number;
  last_checked_at?: number;
  created_at: number;
}

/** 呼んだ側に返す列。tenant の ID は、呼んだ側が自分のものだと知っているので、返さない（API の形を変えない） */
const WATCH_TARGET_COLUMNS = 'id, url, title, selector, last_hash, last_content, webhook_url, interval_seconds, last_checked_at, created_at';

/**
 * 監視対象を登録（新規または更新）する。持ち主は tenantId。
 * 別の tenant が持つ id への登録は、上書きせずに断る（URL や通知先を書き換えられない）。
 */
export function dbSaveWatchTarget(target: {
  tenantId: string;
  id?: string;
  url: string;
  title?: string;
  selector?: string;
  last_hash?: string;
  last_content?: string;
  webhook_url?: string;
  interval_seconds?: number;
}): WatchTargetRecord {
  const db = getDb();
  const id = target.id || `wt_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const now = Date.now();
  const interval = target.interval_seconds || 3600;

  db.query(`
    INSERT INTO watch_targets (id, tenant_id, url, title, selector, last_hash, last_content, webhook_url, interval_seconds, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      url = excluded.url,
      title = excluded.title,
      selector = excluded.selector,
      last_hash = excluded.last_hash,
      last_content = excluded.last_content,
      webhook_url = excluded.webhook_url,
      interval_seconds = excluded.interval_seconds,
      check_seq = watch_targets.check_seq + 1,
      stored_seq = watch_targets.check_seq + 1
    WHERE watch_targets.tenant_id = excluded.tenant_id
  `).run(
    id,
    target.tenantId,
    target.url,
    target.title || null,
    target.selector || null,
    target.last_hash || null,
    target.last_content || null,
    target.webhook_url || null,
    interval,
    now,
  );

  // 別の tenant の id だったときは、上の更新が何もしていない。その行を返さずに断る
  const saved = dbGetWatchTarget(id, target.tenantId);
  if (!saved) throw new Error(`Watch target id is not available: ${id}`);
  return saved;
}

/** 監視対象を 1 件読む。tenant が違う id は、存在しない id と同じに undefined */
export function dbGetWatchTarget(id: string, tenantId: string): WatchTargetRecord | undefined {
  try {
    const db = getDb();
    const row = db.query<WatchTargetRecord, [string, string]>(`SELECT ${WATCH_TARGET_COLUMNS} FROM watch_targets WHERE id = ? AND tenant_id = ?`).get(id, tenantId);
    return row || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 確認を始める: 監視対象を読み、確認の番号（check_seq を 1 つ増やした値）を取る（1 つの UPDATE なので、同時の確認でも番号は重ならない）。
 * tenant が違う id・存在しない id は undefined。DB に書けないときは、番号なしで読む（結果は保存しない。失敗に数える）
 */
export function dbBeginWatchCheck(id: string, tenantId: string): { target: WatchTargetRecord; ticket?: number } | undefined {
  try {
    const row = getDb()
      .query<WatchTargetRecord & { check_seq: number }, [string, string]>(`UPDATE watch_targets SET check_seq = check_seq + 1 WHERE id = ? AND tenant_id = ? RETURNING ${WATCH_TARGET_COLUMNS}, check_seq`)
      .get(id, tenantId);
    if (!row) return undefined;
    const { check_seq: ticket, ...target } = row;
    return { target, ticket };
  } catch (err) {
    countWriteFailure();
    console.warn('[Sora/DB] Failed to start a watch check:', err);
    const target = dbGetWatchTarget(id, tenantId);
    return target ? { target } : undefined;
  }
}

/** その tenant の監視対象だけ */
export function dbListWatchTargets(tenantId: string): WatchTargetRecord[] {
  try {
    const db = getDb();
    return db.query<WatchTargetRecord, [string]>(`SELECT ${WATCH_TARGET_COLUMNS} FROM watch_targets WHERE tenant_id = ? ORDER BY created_at DESC`).all(tenantId);
  } catch {
    return [];
  }
}

/** その tenant の監視対象の件数（登録数の上限に使う）。DB が使えないときは 0（上限で断らない） */
export function dbCountWatchTargets(tenantId: string): number {
  try {
    const row = getDb().query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM watch_targets WHERE tenant_id = ?').get(tenantId);
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/**
 * 監視対象の確認の権利を取る（最小の間隔）。前の確認から minIntervalMs 以上たっている（または一度も確認していない）ときだけ、
 * 確認の時刻を now にして、取った時刻 at と前の時刻 previous を返す。間隔の中なら何もせず、あと何ミリ秒かを返す。
 * 権利を取るのは 1 つの UPDATE で行うので、同時の確認でも 1 つだけが取れる。tenant が違う id・存在しない id は、取れず、残りも無い（waitMs 0）。
 * DB に書けないときは投げる（確認を通さない。間隔の制限が、DB の失敗で外れない）。間隔の制限が無いとき（0）は、呼ばない
 */
export function dbClaimWatchCheck(id: string, tenantId: string, minIntervalMs: number, now = Date.now()): { claimed: true; at: number; previous: number | null } | { claimed: false; waitMs: number } {
  const db = getDb();
  const row = db.query<{ last_checked_at: number | null }, [string, string]>('SELECT last_checked_at FROM watch_targets WHERE id = ? AND tenant_id = ?').get(id, tenantId);
  if (!row) return { claimed: false, waitMs: 0 }; // その id は、この tenant には無い（呼ぶ側が、先に読んで確かめる）
  const res = db
    .query('UPDATE watch_targets SET last_checked_at = ? WHERE id = ? AND tenant_id = ? AND (last_checked_at IS NULL OR last_checked_at <= ?)')
    .run(now, id, tenantId, now - minIntervalMs);
  if (res.changes > 0) return { claimed: true, at: now, previous: row.last_checked_at };
  // 取れなかったのは、間隔の中だから（読んだあとに、ほかが先に取った場合も）。残りは 1 以上
  const latest = db.query<{ last_checked_at: number | null }, [string, string]>('SELECT last_checked_at FROM watch_targets WHERE id = ? AND tenant_id = ?').get(id, tenantId);
  return { claimed: false, waitMs: (latest?.last_checked_at ?? 0) + minIntervalMs - now };
}

/** 取った確認の権利を戻す（上流に届く前に失敗したとき）。まだ自分が取った時刻のままのときだけ、前の時刻に戻す */
export function dbReleaseWatchCheck(id: string, tenantId: string, at: number, previous: number | null): void {
  try {
    getDb().query('UPDATE watch_targets SET last_checked_at = ? WHERE id = ? AND tenant_id = ? AND last_checked_at = ?').run(previous, id, tenantId, at);
  } catch (err) {
    countWriteFailure();
    console.warn('[Sora/DB] Failed to release watch check claim:', err);
  }
}

/**
 * 確認の結果を保存する。確認の時刻は at（確認の権利を取った時刻。省くと、いま）。ticket は dbBeginWatchCheck で取った確認の番号。
 * 書くのは、確認の前に読んだ行（target）が、tenantId の行のまま残っているときだけ（作成の時刻・URL・セレクタも同じ）。
 * 確認の最中に消され、別の tenant が同じ id で登録した行や、別の URL で登録し直した行には、書かない。
 * 自分より後に始めた確認（大きい番号）が先に保存していたら、書かない（遅い確認の古いページで新しい前回値を上書きしない。再監査 4 回目 N3）。
 * 前回値が「読んだ値に戻った」とき（A→B→A）も、番号で見分ける（再監査 5 回目 M-1）。onlyIfNoBaseline のときは、前回値が無いときだけ書く。
 * 書いたら、書く直前の前回値（比べる相手。先に終わった同時の確認の値のこともある）を返す。書かなかったら 'stale'、当てはまる行が無ければ false、
 * DB に書けなければ（番号が無いときも）undefined（失敗に数える）
 */
export function dbUpdateWatchTargetCheck(
  target: Pick<WatchTargetRecord, 'id' | 'created_at' | 'url' | 'selector'>,
  tenantId: string,
  ticket: number | undefined,
  hash: string,
  content?: string,
  at?: number,
  onlyIfNoBaseline = false,
): { previousHash?: string; previousContent?: string } | 'stale' | false | undefined {
  if (ticket === undefined) return undefined; // 番号を取れなかった（DB に書けない。dbBeginWatchCheck が失敗に数えた）
  try {
    const db = getDb();
    const row = 'id = ? AND tenant_id = ? AND created_at = ? AND url = ? AND selector IS ?';
    const identity = [target.id, tenantId, target.created_at, target.url, target.selector ?? null] as const;
    // 読んで比べて書くまでを 1 つの書き込みの取引にする（同じ DB を使う別のプロセスの確認とも重ならない）
    return db.transaction(() => {
      const current = db
        .query<{ last_hash: string | null; last_content: string | null; stored_seq: number }, [string, string, number, string, string | null]>(`SELECT last_hash, last_content, stored_seq FROM watch_targets WHERE ${row}`)
        .get(...identity);
      if (!current) return false;
      if (current.stored_seq >= ticket || (onlyIfNoBaseline && current.last_hash)) return 'stale';
      db.query(`UPDATE watch_targets SET last_hash = ?, last_content = ?, last_checked_at = ?, stored_seq = ? WHERE ${row}`)
        .run(hash, content || null, at ?? Date.now(), ticket, ...identity);
      return { previousHash: current.last_hash ?? undefined, previousContent: current.last_content ?? undefined };
    }).immediate();
  } catch (err) {
    countWriteFailure();
    console.warn('[Sora/DB] Failed to update watch target check:', err);
    return undefined;
  }
}

/** その tenant の監視対象だけを消す。tenant が違う id は、存在しない id と同じに false */
export function dbDeleteWatchTarget(id: string, tenantId: string): boolean {
  try {
    const db = getDb();
    const res = db.query('DELETE FROM watch_targets WHERE id = ? AND tenant_id = ?').run(id, tenantId);
    return res.changes > 0;
  } catch {
    countWriteFailure();
    return false;
  }
}

// ==========================================
// API 使用量 & レート制限 DAO
// ==========================================

export function dbIncrementApiUsage(apiKeyHash: string, dateStr: string): number {
  try {
    const db = getDb();
    db.query(`
      INSERT INTO api_usage (api_key_hash, date, request_count)
      VALUES (?, ?, 1)
      ON CONFLICT(api_key_hash, date) DO UPDATE SET
        request_count = request_count + 1
    `).run(apiKeyHash, dateStr);

    const row = db.query<{ request_count: number }, [string, string]>(
      'SELECT request_count FROM api_usage WHERE api_key_hash = ? AND date = ?',
    ).get(apiKeyHash, dateStr);

    return row ? row.request_count : 1;
  } catch {
    countWriteFailure();
    return 1;
  }
}

/** 今日の API 使用量（回数）。行がなければ 0。DB が使えないときも 0（日次クォータは、DB の失敗では断らない） */
export function dbGetApiUsage(apiKeyHash: string, dateStr: string): number {
  try {
    const row = getDb()
      .query<{ request_count: number }, [string, string]>('SELECT request_count FROM api_usage WHERE api_key_hash = ? AND date = ?')
      .get(apiKeyHash, dateStr);
    return row ? row.request_count : 0;
  } catch {
    return 0;
  }
}

/**
 * API 使用量を units 回ぶん足して（負の数は戻して、0 で止める）、足したあとの回数を返す。一括・crawl の件数分の数え方に使う。
 * 同期で 1 つの文で行うので、同じプロセスの中では、ほかの呼び出しと混ざらない
 */
export function dbAddApiUsage(apiKeyHash: string, dateStr: string, units: number): number {
  try {
    const db = getDb();
    db.query(`
      INSERT INTO api_usage (api_key_hash, date, request_count)
      VALUES (?, ?, MAX(0, ?))
      ON CONFLICT(api_key_hash, date) DO UPDATE SET
        request_count = MAX(0, request_count + ?)
    `).run(apiKeyHash, dateStr, units, units);
    return dbGetApiUsage(apiKeyHash, dateStr);
  } catch {
    countWriteFailure();
    return 0;
  }
}

// ==========================================
// ドメイン単位 Cookie 永続化 DAO
// ==========================================

export interface PersistedCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
  expiresAtMs?: number;
}

type SavedStateTable = 'domain_cookies_v2' | 'domain_storage_v2';
const SAVED_STATE_COLUMN: Record<SavedStateTable, 'cookies_json' | 'storage_json'> = { domain_cookies_v2: 'cookies_json', domain_storage_v2: 'storage_json' };

/**
 * 保存した状態（Cookie・localStorage）を 1 行書く。public の tenant（利用者を持たない取得）は、読まず、書かない。
 * 上限（設計 6。穴 24）: JSON の UTF-8 のバイト数が 1 行の上限を超える保存はせず、同じ場所の前の保存も消す（古い状態を、新しい状態の代わりに戻さない）。
 * 書いたあと、その tenant の行数（この表の、場所 scope が違う行も別に数える）が上限を超えていれば、保存した時刻の古い行から消す。
 * いま書いた行は消さない（時計が戻って、いまの時刻が一番古くなっても）。
 * 書き込みと掃除は、別々の文（トランザクションで囲まない）: 保存が掃除の失敗に巻き込まれて落ちない（掃除は、次の保存でやり直す）。
 * 同じ接続に実行中の文が残っていると、トランザクションの COMMIT が「SQL statements in progress」で失敗し、保存が黙って落ちる
 * （全件テストで、別のテストの残した文により起きた。これまでの 1 文の書き込みは、影響を受けない）。複数のプロセスが同じ DB を使っても、
 * 行数は、数え方の差の 1 行ぶんずれるだけで、次の保存で戻る。
 */
function saveSavedState(table: SavedStateTable, tenantId: string, domain: string, scope: string, value: unknown, lim: Limits): void {
  if (tenantId === PUBLIC_TENANT_ID) return;
  try {
    const db = getDb();
    const column = SAVED_STATE_COLUMN[table];
    const json = JSON.stringify(value);
    // null は、呼び出し側が測って上限を超えていた値（ページから送らせなかった localStorage）
    if (value === null || Buffer.byteLength(json) > lim.savedStateMaxBytes) {
      db.query(`DELETE FROM ${table} WHERE tenant_id = ? AND domain = ? AND scope = ?`).run(tenantId, domain, scope);
      countWriteDropped();
      return;
    }
    db.query(`
      INSERT INTO ${table} (tenant_id, domain, scope, ${column}, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, domain, scope) DO UPDATE SET
        ${column} = excluded.${column},
        updated_at = excluded.updated_at
    `).run(tenantId, domain, scope, json, Date.now());
    const rows = db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(tenantId)?.n ?? 0;
    if (rows > lim.savedStateRowsPerTenant) {
      db.query(`
        DELETE FROM ${table} WHERE rowid IN (
          SELECT rowid FROM ${table} WHERE tenant_id = ? AND NOT (domain = ? AND scope = ?) ORDER BY updated_at, rowid LIMIT ?
        )
      `).run(tenantId, domain, scope, rows - lim.savedStateRowsPerTenant);
    }
  } catch {
    countWriteFailure();
  }
}

/** 保存した状態の JSON を読む。最後に保存してから期限（savedStateMaxAgeMs）を過ぎた行は、読まない（行は、定期の掃除が消す） */
function readSavedState(table: SavedStateTable, tenantId: string, domain: string, scope: string, lim: Limits): string | undefined {
  if (tenantId === PUBLIC_TENANT_ID) return undefined;
  const column = SAVED_STATE_COLUMN[table];
  const row = getDb()
    .query<{ json: string }, [string, string, string, number]>(`SELECT ${column} AS json FROM ${table} WHERE tenant_id = ? AND domain = ? AND scope = ? AND updated_at > ?`)
    .get(tenantId, domain, scope, Date.now() - lim.savedStateMaxAgeMs);
  return row?.json;
}

/** 期限を過ぎた保存した状態（Cookie・localStorage）を、全員ぶん消す。消した行数を返す。定期の掃除（sweepExpiredEntries）から呼ぶ */
export function dbPurgeStaleSavedState(lim: Limits = limits(), now = Date.now()): number {
  try {
    const db = getDb();
    const cutoff = now - lim.savedStateMaxAgeMs;
    let deleted = 0;
    for (const table of ['domain_cookies_v2', 'domain_storage_v2'] satisfies SavedStateTable[]) {
      deleted += db.query(`DELETE FROM ${table} WHERE updated_at <= ?`).run(cutoff).changes;
    }
    return deleted;
  } catch {
    countWriteFailure();
    return 0;
  }
}

export function dbSaveTenantCookies(tenantId: string, domain: string, cookies: PersistedCookie[], scope = 'default', lim: Limits = limits()): void {
  saveSavedState('domain_cookies_v2', tenantId, domain, scope, cookies, lim);
}

export function dbSaveDomainCookies(domain: string, cookies: PersistedCookie[]): void {
  dbSaveTenantCookies('legacy', domain, cookies);
}

/** そのサイトの保存した Cookie（ホスト名ごと）と localStorage（オリジンごと）を消す（エラーの画面から保存した札を、次に戻さないため）。 */
export function dbDeleteTenantSession(tenantId: string, domain: string, origin: string, scope = 'default'): void {
  try {
    const db = getDb();
    for (const [table, key] of [['domain_cookies_v2', domain], ['domain_storage_v2', origin]]) {
      db.query(`DELETE FROM ${table} WHERE tenant_id = ? AND domain = ? AND scope = ?`).run(tenantId, key, scope);
    }
  } catch {
    countWriteFailure();
  }
}

export function dbGetTenantCookies(tenantId: string, domain: string, scope = 'default', lim: Limits = limits()): PersistedCookie[] | undefined {
  try {
    const json = readSavedState('domain_cookies_v2', tenantId, domain, scope, lim);
    if (json === undefined) return undefined;
    const cookies: PersistedCookie[] = JSON.parse(json);
    const now = Date.now();
    return cookies.filter((c) => c.expiresAtMs === undefined || c.expiresAtMs > now);
  } catch {
    return undefined;
  }
}

export function dbGetDomainCookies(domain: string): PersistedCookie[] | undefined {
  return dbGetTenantCookies('legacy', domain);
}

// localStorage の鍵（表の domain の列）は、オリジン（例 https://example.com・http://127.0.0.1:8080）。localStorage は、オリジンごとのもの。
// 以前のホスト名だけの鍵の行は読まない（期限が来たら、定期の掃除が消す）
/** storage が null なら、上限を超えた値として扱う（保存せず、同じ場所の前の保存も消す） */
export function dbSaveTenantStorage(tenantId: string, origin: string, storage: Record<string, string> | null, scope = 'default', lim: Limits = limits()): void {
  saveSavedState('domain_storage_v2', tenantId, origin, scope, storage, lim);
}

export function dbSaveDomainStorage(origin: string, storage: Record<string, string>): void {
  dbSaveTenantStorage('legacy', origin, storage);
}

export function dbGetTenantStorage(tenantId: string, origin: string, scope = 'default', lim: Limits = limits()): Record<string, string> | undefined {
  try {
    const json = readSavedState('domain_storage_v2', tenantId, origin, scope, lim);
    return json === undefined ? undefined : JSON.parse(json);
  } catch {
    return undefined;
  }
}

export function dbGetDomainStorage(origin: string): Record<string, string> | undefined {
  return dbGetTenantStorage('legacy', origin);
}

/** サーバー終了時の SQLite データベース安全クローズ */
export function closeDatabase(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {}
    dbInstance = null;
  }
}
