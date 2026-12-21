/**
 * Sora の実行ファイルの `--check-native`（src/compiled_main.ts）。中の wreq-js の native（静的取得の TLS・HTTP の実装）を読めて、
 * 上限に決めた版（SORA_FETCH_MAX_CHROME_PROFILE）のプロファイルを持つかを確かめる。Containerfile のビルドの時点の確認（node_modules から読む）と
 * 同じことを、公開イメージの実行ファイルで行う（scripts/image-smoke.ts）。読めなければ、静的取得は黙って Bun の fetch に戻り、Chrome の姿を失う。
 * 読み込んだ場所（/proc/self/maps）も出す。イメージは BUN_TMPDIR=/dev/null で、ファイルに書き出さずに memfd から読む（Containerfile）。
 */
import { readFileSync } from 'node:fs';

export interface NativeReport {
  profiles: number;
  max: string;
  hasMax: boolean;
  /** 埋め込みの native を読み込んだ場所（memfd なら /memfd:…。書き出したなら、そのファイル） */
  loaded: string[];
}

/** 結果を 1 行の JSON で出し、終了コードを返す（0 = 上限の版のプロファイルを持つ・1 = 持たない） */
export async function checkNative(): Promise<number> {
  const { getProfiles } = await import('wreq-js');
  const profiles: readonly string[] = getProfiles();
  const max = `chrome_${process.env.SORA_FETCH_MAX_CHROME_PROFILE ?? ''}`;
  const loaded = readFileSync('/proc/self/maps', 'utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/).slice(5).join(' '))
    // 書き出したファイルなら …/.bun-<uid>-<hash>.node、memfd なら /memfd:bun-embedded-library。Bun の実行系そのものなどは除く
    .filter((path) => /\.node\b|bun-embedded-library/.test(path));
  const report: NativeReport = { profiles: profiles.length, max, hasMax: profiles.includes(max), loaded: [...new Set(loaded)] };
  console.log(JSON.stringify(report));
  return report.hasMax && report.profiles >= 100 ? 0 : 1;
}
