/**
 * イメージの中で動かす確認（scripts/verify-image.sh の 1）。
 * - Sora の実行ファイル（/app/sora。公開のイメージそのもの）: 版を出し（Bun は、確認に使う bun〔Containerfile の prod-deps〕と同じ版）、
 *   中の wreq-js の native（Containerfile の Stage 1b で作ったもの）を読めて、上限の版のプロファイルを持つ（--check-native。src/native_check.ts）。
 *   読み込みは、ファイルに書き出さずに memfd から（イメージの BUN_TMPDIR=/dev/null）。/tmp に .bun-*.node を残さない
 * - 確認用に足した node_modules（prod-deps）の native も、Stage 1b で作って置き換えたもの（ほかの確認のスクリプトは、ソースから、こちらを読む）
 * 使い方: docker run --rm -v "$PWD/scripts/image-smoke.ts:/app/image-smoke.ts:ro" --entrypoint /usr/local/bin/bun <確認用のイメージ> /app/image-smoke.ts
 * /app に置くのは、bare の wreq-js を /app/node_modules から解決させるため。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { getProfiles } from 'wreq-js';

const SORA = '/app/sora';
const NATIVE = '/app/node_modules/@wreq-js/binding-linux-x64-gnu/wreq-js.linux-x64-gnu.node';
const failures: string[] = [];
// イメージが上限に決めた版（ENV の SORA_FETCH_MAX_CHROME_PROFILE。Containerfile の WREQ_MAX_CHROME_PROFILE）
const max = process.env.SORA_FETCH_MAX_CHROME_PROFILE;
if (!max || !/^\d{3}$/.test(max)) failures.push(`SORA_FETCH_MAX_CHROME_PROFILE が、3 桁の Chrome の版ではない（${JSON.stringify(max)}）`);
if (process.env.BUN_TMPDIR !== '/dev/null') failures.push(`イメージの BUN_TMPDIR が /dev/null ではない（${JSON.stringify(process.env.BUN_TMPDIR)}。中の native を /tmp に書き出して読む）`);

// 1. Sora の実行ファイル
const version = Bun.spawnSync([SORA, '--version']);
const versionText = version.stdout.toString();
if (version.exitCode !== 0 || !/^Sora \d+\.\d+\.\d+\S*\n/.test(versionText) || !versionText.endsWith(`\nBun ${Bun.version}\n`)) {
  failures.push(`${SORA} --version が想定と違う（終了コード ${version.exitCode}・Bun ${Bun.version} が要る）: ${JSON.stringify(versionText)} ${version.stderr.toString()}`);
}
const checked = Bun.spawnSync([SORA, '--check-native']);
try {
  const report = JSON.parse(checked.stdout.toString()) as { profiles: number; max: string; hasMax: boolean; loaded: string[] };
  if (checked.exitCode !== 0 || !report.hasMax) failures.push(`実行ファイルの中の native に、chrome_${max} のプロファイルが無い: ${JSON.stringify(report)}`);
  if (report.loaded.length === 0 || report.loaded.some((path) => !path.startsWith('/memfd:'))) failures.push(`実行ファイルの中の native を、memfd から読んでいない: ${JSON.stringify(report.loaded)}`);
} catch {
  failures.push(`${SORA} --check-native が、結果の JSON を出さない（終了コード ${checked.exitCode}）: ${checked.stdout.toString()} ${checked.stderr.toString()}`);
}
const leftovers = readdirSync('/tmp').filter((name) => name.startsWith('.bun-'));
if (leftovers.length > 0) failures.push(`/tmp に、書き出した native が残っている: ${leftovers.join(', ')}`);

// 2. 確認用の node_modules の native
if (!existsSync(NATIVE)) failures.push(`native が無い（${NATIVE}）`);
const profiles: readonly string[] = getProfiles();
if (profiles.length < 100 || !profiles.includes(`chrome_${max}`)) failures.push(`node_modules の native のプロファイルが想定と違う（${profiles.length} 件。chrome_${max} が要る）`);
const loaded = readFileSync('/proc/self/maps', 'utf8')
  .split('\n')
  .filter((line) => line.includes('.node'))
  .map((line) => line.trim().split(/\s+/).pop());
if (!loaded.includes(NATIVE)) failures.push(`node_modules から読み込まれた native が想定の場所ではない: ${JSON.stringify([...new Set(loaded)])}`);

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`ok: ${versionText.trim().replace('\n', '・')}・実行ファイルの中の native（memfd）と ${NATIVE}、chrome_${max} まで`);
