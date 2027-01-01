import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUNDLE } from '../scripts/build-binary.js';
import { convertPage } from './html_convert.js';
import { convertHtmlToMarkdown } from './html_parser.js';
import { parsePdfToMarkdown } from './pdf.js';
import { makePdf } from './test_fixtures/pdf.js';
import { SORA_VERSION } from './types.js';

/**
 * 本番は、scripts/build-binary.ts で作った 1 つの実行ファイル（/app/sora）が、
 * 本体も子（PDF の解析・ページの変換・住所データの構築）も兼ねる。子は、同じ実行ファイルを --sora-child=<役割> で起動する。
 * まとめたあとも動くこと（import.meta.main の守り〔子の入口が、本体の中で勝手に動かない〕・unpdf などの同梱・標準入出力の約束）を、
 * 同じまとめ方（BUNDLE）で compile して確かめる（aot は付けない。作るのが速い。aot の実物は scripts/verify-image.sh）。
 * wreq-js の native は、Containerfile と同じく埋め込まず（external）、実行ファイルの隣の node_modules に置く（patches/wreq-js@3.2.0.patch）。
 */
const NATIVE = join('node_modules', '@wreq-js', 'binding-linux-x64-gnu', 'wreq-js.linux-x64-gnu.node');
let dir: string;
let binary: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sora-compiled-'));
  binary = join(dir, 'sora');
  const built = await Bun.build({
    ...BUNDLE,
    compile: { outfile: binary },
  });
  expect(built.success, built.logs.join('\n')).toBe(true);
  // 入口が無いと、standard はこのプロセスの中で解析する代わりの経路に入り、試験が意味を失う。実在を確かめる
  expect(existsSync(binary)).toBe(true);
  mkdirSync(join(dir, 'node_modules', '@wreq-js', 'binding-linux-x64-gnu'), { recursive: true });
  cpSync(new URL(`../${NATIVE}`, import.meta.url).pathname, join(dir, NATIVE));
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

  test('--check-native: wreq-js の native を、実行ファイルの隣の node_modules から（どこから起動しても）読み、上限の版のプロファイルを確かめる。一時フォルダに書き出さない', () => {
    const check = (max: string) => {
      const run = Bun.spawnSync([binary, '--check-native'], { cwd: '/', env: { BUN_TMPDIR: '/dev/null', SORA_FETCH_MAX_CHROME_PROFILE: max } });
      return { code: run.exitCode, report: JSON.parse(run.stdout.toString()) as { profiles: number; max: string; hasMax: boolean; loaded: string[] } };
    };
    // npm の wreq-js 3.2.0 の native（このリポジトリの node_modules）は chrome_149 まで。イメージは自前の native（Containerfile の WREQ_MAX_CHROME_PROFILE まで）
    const ok = check('149');
    expect(ok.code).toBe(0);
    expect(ok.report).toMatchObject({ max: 'chrome_149', hasMax: true, loaded: [join(dir, NATIVE)] });
    expect(ok.report.profiles).toBeGreaterThanOrEqual(100);
    expect(check('999')).toMatchObject({ code: 1, report: { max: 'chrome_999', hasMax: false } });
  });

  test('--check-native: 実行ファイルの隣に native が無ければ、失敗する（実行ファイルには入っていない）', () => {
    const alone = mkdtempSync(join(tmpdir(), 'sora-compiled-alone-'));
    try {
      linkSync(binary, join(alone, 'sora'));
      const run = Bun.spawnSync([join(alone, 'sora'), '--check-native'], { cwd: dir, env: { SORA_FETCH_MAX_CHROME_PROFILE: '149' } });
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr.toString()).toContain('Failed to load native module');
    } finally {
      rmSync(alone, { recursive: true, force: true });
    }
  });

  test('住所データの構築: 引数が無ければ、構築せずに終了コード 2（引数の誤り）', () => {
    const run = Bun.spawnSync([binary, '--sora-child=address-build'], { env: {} });
    expect(run.exitCode).toBe(2);
  });
});

describe('実行ファイルから外した Bun の機能（scripts/build-binary.ts の REMOVED）を、Sora も依存も使わない', () => {
  // 外した機能は、実行時に初めて失敗する。bun test はソースを動かすので気づかない。まとめた JS に出てくる名前を、外していないものに限る。
  // ここで落ちたら: 使い始めた機能が REMOVED に無いことを確かめて、下の一覧に足す
  const ALLOWED = ['file', 'gc', 'gunzipSync', 'hash', 'isStandaloneExecutable', 'serve', 'sleepSync', 'spawn', 'stdin', 'stdout', 'version', 'write'];
  let text: string;
  beforeAll(async () => {
    const bundle = await Bun.build({ ...BUNDLE, minify: false, target: 'bun' });
    text = (await Promise.all(bundle.outputs.map((output) => output.text()))).join('\n');
  }, 120_000);
  const found = (pattern: RegExp) => [...new Set([...text.matchAll(pattern)].map((m) => m[1] ?? ''))].sort();

  test('Bun.<名前> は、外していないものだけ', () => {
    const used = found(/\bBun\??\.([A-Za-z$]+)/g);
    expect(used).toContain('serve');
    expect(used.filter((name) => !ALLOWED.includes(name))).toEqual([]);
  });

  test('組み込みのモジュールと、グローバルの名前も、外していないものだけ', () => {
    expect(found(/(?:\bfrom|\brequire\(|\bimport\()\s*["'](bun:[^"']+)["']/g)).toEqual(['bun:sqlite']);
    expect(found(/(?:\bfrom|\brequire\(|\bimport\()\s*["'](?:node:)?(inspector(?:\/promises)?|test|v8|quic)["']/g)).toEqual([]);
    expect(found(/\b(HTMLRewriter|Temporal|ShadowRealm)\b/g)).toEqual([]);
  });
});
