// 別のプロセスとして、同じウォッチの確認を続けて走らせる（src/services/watch_order.test.ts の 2 つのプロセスの並び）。
// 引数: DB のパス・ウォッチの id・利用者・ページの名前・回数。出力: 保存できなかった書き込み（DB の失敗。TRIGGER の取り消しも）の数
import { closeDb, initDatabase } from '../db.js';
import { getSecurityMetrics } from '../security/metrics.js';
import { checkWatchTarget } from '../services/watch.js';

const [path, id, tenant, label, rounds] = process.argv.slice(2);
initDatabase(path);
console.warn = () => {};
for (let i = 0; i < Number(rounds); i++) {
  const content = `${label} page version ${i % 3}. `.repeat(4);
  await checkWatchTarget(id, tenant, (async () => ({ url: 'https://example.com/p', content, contentStatus: 'ok' })) as never);
}
closeDb();
console.log(JSON.stringify({ writeFailures: getSecurityMetrics().sora_db_write_failures_total ?? 0 }));
