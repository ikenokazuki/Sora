import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

/** 入口から、静的な import だけをたどって読み込むファイル（src からの相対パス）。await import(…) の先は含まない */
function loadedAtStart(entry: string): string[] {
  const seen = new Set<string>();
  const scanner = new Bun.Transpiler({ loader: 'ts' });
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const { kind, path } of scanner.scanImports(readFileSync(file, 'utf8'))) {
      if (kind === 'import-statement' && path.startsWith('.')) visit(Bun.resolveSync(path, dirname(file)));
    }
  };
  visit(join(import.meta.dir, entry));
  return [...seen].map((file) => relative(import.meta.dir, file));
}

describe('起動のたびに読み込むファイル（読み込んだ定義は、使わなくても、プロセスが終わるまでメモリに残る）', () => {
  test('本体は、OpenAPI の文書のための定義（約 100 個の応答の形）を、求められるまで読み込まない', () => {
    const files = loadedAtStart('index.ts');
    expect(files).toContain('routes/system.ts');
    expect(files).toContain('types.ts');
    expect(files).not.toContain('openapi.ts');
  });

  test('ページの変換と PDF の解析の子（strict では、ページごとに起動する）は、要求と応答の型のファイルも、MCP も読み込まない', () => {
    const convert = loadedAtStart('html_convert_child_main.ts');
    expect(convert).toContain('html_parser.ts');
    for (const files of [convert, loadedAtStart('pdf_child_main.ts')]) {
      expect(files.filter((file) => /^(types|openapi|index|scraper|mcp)\.ts$|^(mcp|routes)\//.test(file))).toEqual([]);
    }
  });
});
