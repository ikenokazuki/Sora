/**
 * docs/reference.md §3.12 の「v4 のウォッチの付け替え」。止めた Sora の DB を開き（開くときに、持ち主の列を足す移行も当てる）、
 * 持ち主が legacy の行を、渡した tenant に移す。イメージには bun も sqlite3 も無いので、Sora の実行ファイルの
 * `--reassign-legacy-watches <tenant>` で動かす（src/compiled_main.ts）。
 */
import { existsSync } from 'node:fs';
import { closeDb, getDatabasePath, getDb } from './db.js';
import { KEY_NAME } from './security/api_keys.js';

/** 付け替え先の tenant の形。SORA_API_KEY の利用者は key: と鍵の SHA-256 の先頭 16 桁（src/security/tenant_context.ts）、鍵ファイルの利用者は name:<名前> */
const isTenant = (value: string): boolean => /^key:[0-9a-f]{16}$/.test(value) || (value.startsWith('name:') && KEY_NAME.test(value.slice('name:'.length)));

/** 終了コードを返す。0 = 付け替えた（数を標準出力に出す）・1 = DB が無い・2 = 持ち主の形が違う */
export function reassignLegacyWatches(argv: readonly string[]): number {
  const [tenant, ...rest] = argv;
  if (tenant === undefined || rest.length > 0 || !isTenant(tenant)) {
    console.error(`付け替え先の持ち主の形が違います: ${JSON.stringify(argv)}（key: と鍵の SHA-256 の先頭 16 桁、または name:<名前> を 1 つ渡します）`);
    return 2;
  }
  // 無い場所で開くと、空の DB を作って 0 件と答えてしまう（ボリュームや SORA_DB_PATH の誤りに気づけない）
  const path = getDatabasePath();
  if (!existsSync(path)) {
    console.error(`DB がありません: ${path}`);
    return 1;
  }
  try {
    console.log(getDb().run('UPDATE watch_targets SET tenant_id = ? WHERE tenant_id = ?', [tenant, 'legacy']).changes);
  } finally {
    closeDb();
  }
  return 0;
}
