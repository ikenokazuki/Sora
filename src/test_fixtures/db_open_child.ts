// 別のプロセスとして、DB を開く（移行を当てる）だけ。同じ DB を 2 つのプロセスが同時に開くテスト（src/db_migrations_race.test.ts）が使う
import { closeDb, initDatabase } from '../db.js';

try {
  initDatabase(process.argv[2]);
  closeDb();
} catch (err) {
  console.error(String((err as Error)?.message ?? err));
  process.exit(1);
}
