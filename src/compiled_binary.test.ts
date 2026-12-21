import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertPage } from './html_convert.js';
import { convertHtmlToMarkdown } from './html_parser.js';
import { parsePdfToMarkdown } from './pdf.js';
import { makePdf } from './test_fixtures/pdf.js';
import { SORA_VERSION } from './types.js';

/**
 * 本番は、Containerfile の `bun build ./src/compiled_main.ts --compile --aot` で作った 1 つの実行ファイル（/app/sora）が、
 * 本体も子（PDF の解析・ページの変換・住所データの構築）も兼ねる。子は、同じ実行ファイルを --sora-child=<役割> で起動する。
 * まとめたあとも動くこと（import.meta.main の守り〔子の入口が、本体の中で勝手に動かない〕・unpdf などの同梱・標準入出力の約束）を、
 * 同じ方法で compile して確かめる（--aot は付けない。振り分けとまとめ方は同じで、作るのが速い。--aot の実物は scripts/verify-image.sh）。
 */
let dir: string;
let binary: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sora-compiled-'));
  binary = join(dir, 'sora');
  const built = await Bun.build({ entrypoints: [new URL('./compiled_main.ts', import.meta.url).pathname], compile: { outfile: binary } });
  expect(built.success, built.logs.join('\n')).toBe(true);
  // 入口が無いと、standard はこのプロセスの中で解析する代わりの経路に入り、試験が意味を失う。実在を確かめる
  expect(existsSync(binary)).toBe(true);
}, 120_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const URL_PDF = 'https://x.example/a.pdf';

describe('compile した Sora の実行ファイル（本番と同じ形）', () => {
  test('--version: Sora と Bun の版を出して終わる', () => {
    const run = Bun.spawnSync([binary, '--version'], { env: {} });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toBe(`Sora ${SORA_VERSION}\nBun ${Bun.version}\n`);
  });

  test('PDF: 実行ファイルを入口にして読める（結果は、TypeScript の入口と同じ）', async () => {
    const make = () => makePdf([['Hello compiled child'], ['second page']], { title: 'Compiled Title', author: 'Compiled Author' });
    const compiled = await parsePdfToMarkdown(make(), URL_PDF, 30_000, { child: { entryDir: dir } });
    const source = await parsePdfToMarkdown(make(), URL_PDF, 30_000);
    expect(compiled.content).toContain('Hello compiled child');
    expect(compiled).toEqual(source);
  });

  test('PDF: 壊れた PDF は、pdf.js の例外のまま失敗する', async () => {
    const error = await parsePdfToMarkdown(new TextEncoder().encode('not a pdf'), URL_PDF, 30_000, { child: { entryDir: dir } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).not.toBe('PdfParseLimitError');
    expect((error as Error).message.length).toBeGreaterThan(0);
  });

  test('ページの変換: 実行ファイルを入口にして変換できる（結果は、本体の中で変換したのと同じ）', async () => {
    const html = `<html><head><title>題名</title></head><body><main>${'<p>これは本文の段落です。<a href="/next">次の記事</a>への案内が続きます。</p>'.repeat(10)}</main></body></html>`;
    const pids: number[] = [];
    const { parsed } = await convertPage({ html, url: 'https://example.com/a', maxChars: 10_000 }, { child: { level: 'strict', entryDir: dir, onSpawn: (pid) => void pids.push(pid) } });
    expect(pids).toHaveLength(1);
    expect(parsed.markdown).toBe(convertHtmlToMarkdown(html, 'https://example.com/a', 10_000, false, true).markdown);
  });

  test('住所データの構築: 引数が無ければ、構築せずに終了コード 2（引数の誤り）', () => {
    const run = Bun.spawnSync([binary, '--sora-child=address-build'], { env: {} });
    expect(run.exitCode).toBe(2);
  });
});
