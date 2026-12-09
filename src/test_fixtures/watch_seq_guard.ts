// 試験の DB に置く TRIGGER（src/services/watch_order.test.ts ほか、ウォッチの試験が使う）。
// ウォッチの前回値（watch_targets.last_hash）を変える書き込みは、確認の順番（stored_seq）を進める。stored_seq は戻らない。
// UPDATE のどの書き方（行の値の SET・表の名前の差し込み・文の連結）でも、INSERT OR REPLACE（生きている行の置き換え。REPLACE の消去は
// DELETE の TRIGGER を起こさないので、前の行の値を別の表に覚えて比べる）でも、文ごと取り消す（RAISE(ABORT)）
import type { Database } from 'bun:sqlite';

export const WATCH_SEQ_GUARD_MESSAGE = 'watch_targets.last_hash changed without advancing stored_seq';

export function installWatchSeqGuard(db: Database): void {
  // TRIGGER の中の INSERT OR REPLACE は、外の文の衝突の扱い（ABORT）に置き換わるので、消してから入れる
  const remember = 'DELETE FROM test_watch_seen WHERE id = NEW.id; INSERT INTO test_watch_seen (id, last_hash, stored_seq) VALUES (NEW.id, NEW.last_hash, NEW.stored_seq);';
  const bad = (row: string) => `NEW.stored_seq < ${row}.stored_seq OR (NEW.last_hash IS NOT ${row}.last_hash AND NEW.stored_seq <= ${row}.stored_seq)`;
  db.run('CREATE TABLE IF NOT EXISTS test_watch_seen (id TEXT PRIMARY KEY, last_hash TEXT, stored_seq INTEGER NOT NULL)');
  db.run('INSERT OR REPLACE INTO test_watch_seen (id, last_hash, stored_seq) SELECT id, last_hash, stored_seq FROM watch_targets');
  db.run(`CREATE TRIGGER IF NOT EXISTS test_watch_seq_update BEFORE UPDATE ON watch_targets WHEN ${bad('OLD')}
    BEGIN SELECT RAISE(ABORT, '${WATCH_SEQ_GUARD_MESSAGE}'); END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS test_watch_seq_insert AFTER INSERT ON watch_targets BEGIN
    SELECT RAISE(ABORT, '${WATCH_SEQ_GUARD_MESSAGE}') FROM test_watch_seen s WHERE s.id = NEW.id AND (${bad('s')});
    ${remember}
  END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS test_watch_seq_seen AFTER UPDATE ON watch_targets BEGIN ${remember} END`);
  db.run('CREATE TRIGGER IF NOT EXISTS test_watch_seq_delete AFTER DELETE ON watch_targets BEGIN DELETE FROM test_watch_seen WHERE id = OLD.id; END');
}
