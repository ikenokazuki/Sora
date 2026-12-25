/**
 * compile した実行ファイル（Containerfile の bun build --compile --aot）の入口。子（PDF の解析・ページの変換・住所データの構築）も同じ実行ファイルを起動し、
 * 先頭の引数 --sora-child=<役割>（src/child_role.ts）で、その子の入口だけを読み込む（本体は読み込まない）。引数が無ければ本体（index.ts）。
 * 運用者が使う引数: --version（Sora と Bun の版）・--check-native（中の wreq-js の native を確かめる。src/native_check.ts）・
 * --reassign-legacy-watches <持ち主>（docs/reference.md §3.12。イメージに bun も sqlite3 も無いため）。
 * 入口ごとに import するので、トップレベルの await は使わず、Promise をそのまま返す
 */
import type { ChildRole } from './child_role.js';

const children: Record<ChildRole, (argv: readonly string[]) => Promise<unknown>> = {
  'pdf-parse': (argv) => import('./pdf_child_main.js').then((child) => child.main(argv)),
  'html-convert': () => import('./html_convert_child_main.js').then((child) => child.main()),
  'address-build': (argv) => import('./services/address_build_main.js').then((child) => child.main(argv)),
};

const CHILD_PREFIX = '--sora-child=';

function start(args: readonly string[]): Promise<unknown> {
  const [first, ...rest] = args;
  if (first === undefined) return import('./index.js').then((server) => server.startServer());
  if (first === '--version') return import('./types.js').then(({ SORA_VERSION }) => console.log(`Sora ${SORA_VERSION}\nBun ${Bun.version}`));
  if (first === '--check-native') return import('./native_check.js').then(({ checkNative }) => checkNative()).then((code) => process.exit(code));
  if (first === '--reassign-legacy-watches') return import('./watch_owner_migration.js').then(({ reassignLegacyWatches }) => process.exit(reassignLegacyWatches(rest)));
  const role = first.startsWith(CHILD_PREFIX) ? first.slice(CHILD_PREFIX.length) : undefined;
  if (role !== undefined && Object.hasOwn(children, role)) return children[role as ChildRole](rest);
  // 知らない引数では待ち受けない（子の役割の書き間違いで、本体をもう 1 つ動かさない）
  console.error(`知らない引数です: ${first}（使えるのは、引数なし〔待ち受ける〕・--version・--check-native・--reassign-legacy-watches <持ち主>）`);
  process.exit(2);
}

start(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
