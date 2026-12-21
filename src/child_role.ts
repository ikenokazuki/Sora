import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** 別プロセスで動かす子の役割。compile した実行ファイルでは、先頭の引数 --sora-child=<役割> で選ぶ（src/compiled_main.ts） */
export type ChildRole = 'pdf-parse' | 'html-convert' | 'address-build';

/** compile した 1 つの実行ファイル（Containerfile の bun build --compile）で動いているか。そのとき子も、同じ実行ファイルを役割の引数つきで起動する */
export const isCompiled = (): boolean => Bun.isStandaloneExecutable;

/**
 * 子の入口を探す。compile した実行ファイルなら、入口は中にあるので自分。そうでなければ、moduleDir の names を順に探す
 * （同梱のバンドル〔本番〕を先に、TypeScript の入口〔開発・試験〕をあとに並べる）。どれも無ければ undefined
 */
export function resolveChildEntry(moduleDir: string, names: readonly string[], exists: (path: string) => boolean = existsSync, compiled = isCompiled()): string | undefined {
  if (compiled) return process.execPath;
  for (const name of names) {
    const path = join(moduleDir, name);
    if (exists(path)) return path;
  }
  return undefined;
}

/**
 * 子の起動コマンドの頭。compile した実行ファイルなら [自分, --sora-child=役割]、そうでなければ [bun, …bunArgs, 入口]。
 * entry は、resolveChildEntry が見つけた入口（compile した実行ファイルでは使わない）
 */
export function childCommandHead(role: ChildRole, entry: string, bunArgs: readonly string[], compiled = isCompiled()): string[] {
  return compiled ? [process.execPath, `--sora-child=${role}`] : [process.execPath, ...bunArgs, entry];
}
