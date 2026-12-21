import { describe, expect, test } from 'bun:test';
import { SORA_VERSION } from './types.js';

const ENTRY = new URL('./compiled_main.ts', import.meta.url).pathname;

/** 入口を、compile した実行ファイルと同じ引数で動かす（ソースのまま。振り分けは同じ） */
async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, '--no-env-file', ENTRY, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

describe('compile した実行ファイルの入口の振り分け（compiled_main.ts）', () => {
  test('--version: Sora と Bun の版を 1 行ずつ出して終わる（待ち受けない）', async () => {
    const result = await run(['--version']);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`Sora ${SORA_VERSION}\nBun ${Bun.version}\n`);
  });

  test('--sora-child=<役割>: その子の入口だけを動かす（PDF の子は、頼みの引数が無いと、誤りの行を返して終わる）', async () => {
    const result = await run(['--sora-child=pdf-parse']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ t: 'error' });
  });

  test('知らない引数・知らない役割は、待ち受けずに終了コード 2（子を起動し損ねて、本体をもう 1 つ動かさない）', async () => {
    for (const arg of ['--bogus', '--sora-child=nope']) {
      const result = await run([arg]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(arg);
    }
  });
});
