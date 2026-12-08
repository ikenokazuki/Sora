// 別のプロセスとして、同じウォッチの確認の番号を取って結果を保存する（dbBeginWatchCheck → dbUpdateWatchTargetCheck）を続けて走らせる
// （src/services/watch_order.test.ts の 2 つのプロセスの並び。読んで比べて書くまでが、別のプロセスの書き込みと重ならないか）。
// 引数: DB のパス・ウォッチの id・利用者・ページの名前・回数・始める時刻（Date.now() の値。2 つのプロセスが同時に走り出す）。
// 出力: 保存できなかった書き込み（DB の失敗。TRIGGER の取り消しも）の数と、保存した数
import { closeDb, dbBeginWatchCheck, dbUpdateWatchTargetCheck, initDatabase } from '../db.js';
import { getSecurityMetrics } from '../security/metrics.js';

const [path, id, tenant, label, rounds, startAt] = process.argv.slice(2);
initDatabase(path);
console.warn = () => {};
await Bun.sleep(Math.max(0, Number(startAt) - Date.now()));
let stored = 0;
for (let i = 0; i < Number(rounds); i++) {
  const begun = dbBeginWatchCheck(id, tenant);
  if (!begun) throw new Error('watch target not found');
  const result = dbUpdateWatchTargetCheck(begun.target, tenant, begun.ticket, `${label}-${i % 3}`);
  if (typeof result === 'object') stored++;
}
closeDb();
console.log(JSON.stringify({ writeFailures: getSecurityMetrics().sora_db_write_failures_total ?? 0, stored: stored > 0 }));
