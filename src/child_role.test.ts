import { describe, expect, test } from 'bun:test';
import { childCommandHead, isCompiled, resolveChildEntry } from './child_role.js';

describe('子の起動コマンドの頭（childCommandHead）', () => {
  test('入口がスクリプト（ソースの TypeScript など）なら: bun に、bun の引数と入口を渡す', () => {
    expect(childCommandHead('pdf-parse', '/repo/src/pdf_child_main.ts', ['--no-env-file'])).toEqual([process.execPath, '--no-env-file', '/repo/src/pdf_child_main.ts']);
    expect(childCommandHead('address-build', '/repo/src/services/address_build_main.ts', [])).toEqual([process.execPath, '/repo/src/services/address_build_main.ts']);
  });

  test('入口が Sora の実行ファイル（compile したもの）なら: それを、役割の引数つきで起動する（bun の引数は使わない）', () => {
    expect(childCommandHead('pdf-parse', '/app/sora', ['--no-env-file'])).toEqual(['/app/sora', '--sora-child=pdf-parse']);
    expect(childCommandHead('html-convert', '/app/sora', ['--no-env-file'])).toEqual(['/app/sora', '--sora-child=html-convert']);
  });

  test('bun test で動いているのは、compile した実行ファイルではない', () => {
    expect(isCompiled()).toBe(false);
  });
});

describe('子の入口の探し方（resolveChildEntry）', () => {
  const names = ['sora', 'pdf_child_main.ts'];

  test('名前の順に探し、最初に見つかった入口（イメージの /app は実行ファイル、ソースは TypeScript）。どれも無ければ undefined', () => {
    expect(resolveChildEntry('/app', names, () => true, false)).toBe('/app/sora');
    expect(resolveChildEntry('/repo/src', names, (path) => path === '/repo/src/pdf_child_main.ts', false)).toBe('/repo/src/pdf_child_main.ts');
    expect(resolveChildEntry('/nowhere', names, () => false, false)).toBeUndefined();
  });

  test('compile した実行ファイルで動くとき: 入口は実行ファイルの中にあるので、ディスクを探さずに自分を返す', () => {
    expect(resolveChildEntry('/$bunfs/root', names, () => false, true)).toBe(process.execPath);
  });
});
