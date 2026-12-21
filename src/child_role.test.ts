import { describe, expect, test } from 'bun:test';
import { childCommandHead, isCompiled, resolveChildEntry } from './child_role.js';

describe('子の起動コマンドの頭（childCommandHead）', () => {
  test('ソースやバンドルの JS で動くとき: bun に、bun の引数と入口を渡す', () => {
    expect(childCommandHead('pdf-parse', '/app/pdf-parse.js', ['--no-env-file'], false)).toEqual([process.execPath, '--no-env-file', '/app/pdf-parse.js']);
    expect(childCommandHead('address-build', '/src/services/address_build_main.ts', [], false)).toEqual([process.execPath, '/src/services/address_build_main.ts']);
  });

  test('compile した実行ファイルで動くとき: 同じ実行ファイルを、役割の引数つきで起動する（入口と bun の引数は使わない）', () => {
    expect(childCommandHead('pdf-parse', '/app/sora', ['--no-env-file'], true)).toEqual([process.execPath, '--sora-child=pdf-parse']);
    expect(childCommandHead('html-convert', '/app/sora', ['--no-env-file'], true)).toEqual([process.execPath, '--sora-child=html-convert']);
  });

  test('bun test で動いているのは、compile した実行ファイルではない', () => {
    expect(isCompiled()).toBe(false);
  });
});

describe('子の入口の探し方（resolveChildEntry）', () => {
  const names = ['pdf-parse.js', 'pdf_child_main.ts'];

  test('ソースやバンドルの JS で動くとき: 名前の順に探し、最初に見つかった入口。どれも無ければ undefined', () => {
    expect(resolveChildEntry('/app', names, () => true, false)).toBe('/app/pdf-parse.js');
    expect(resolveChildEntry('/src', names, (path) => path === '/src/pdf_child_main.ts', false)).toBe('/src/pdf_child_main.ts');
    expect(resolveChildEntry('/nowhere', names, () => false, false)).toBeUndefined();
  });

  test('compile した実行ファイルで動くとき: 入口は実行ファイルの中にあるので、ディスクを探さずに自分を返す', () => {
    expect(resolveChildEntry('/$bunfs/root', names, () => false, true)).toBe(process.execPath);
  });
});
