/**
 * Sora を 1 つの実行ファイルにする（Bun の AOT。JavaScript と TypeScript を、ビルドの時点で機械語にする。Bun の実験的な機能）。
 *
 * 使い方: bun scripts/build-binary.ts <出力のファイル>
 *
 * 2 回作る。1 回目は、動いた関数の順を記録する実行ファイルで、起動・MCP の接続・ページ 1 枚の取得・子（ページの変換と PDF の解析）を実際に動かす。
 * 2 回目は、その順に機械語を並べる（動かすときに読み込むファイルの範囲が減り、常駐メモリが減る）。記録できなければ、ビルドを失敗させる。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeConvertRequest } from '../src/html_convert_protocol.js';
import { makePdf } from '../src/test_fixtures/pdf.js';

/** まとめ方。src/compiled_binary.test.ts も、同じものを使う */
export const BUNDLE = {
  entrypoints: [fileURLToPath(new URL('../src/compiled_main.ts', import.meta.url))],
  // 中に入れないもの: wreq-js の native（patches/wreq-js@3.2.0.patch が、実行ファイルの隣の node_modules から読む）と、
  // puppeteer の WebDriver BiDi（Firefox を動かすときだけ読み込む。Sora は Chromium だけ）
  external: ['@wreq-js/binding-*', '*/bidi.js'],
  // 変数の名前は変えない（puppeteer は、関数をソースの文字列にして、ページの中で動かす）
  minify: { whitespace: true, syntax: true },
  plugins: [
    {
      // proxy-agent は、puppeteer がブラウザをダウンロードするときだけ使う（FTP・PAC・QuickJS まで引き込み、6 MB になる）。Sora はダウンロードしない
      name: 'no-browser-download',
      setup(build) {
        build.onResolve({ filter: /^proxy-agent$/ }, () => ({ path: 'proxy-agent', namespace: 'unused' }));
        build.onLoad({ filter: /./, namespace: 'unused' }, () => ({ contents: 'export class ProxyAgent {}', loader: 'js' }));
      },
    },
  ],
} satisfies Bun.BuildConfig;

/** 実行ファイルから外す、Sora も依存も使わない Bun の機能（12.5 MB）。使い始めたら、src/compiled_binary.test.ts が落ちる */
const REMOVED = [
  'bundler', 'test', 'image', 'ffi', 'http3', 'inspector', 'temporal', 'shell', 'profiler', 'sql', 'redis', 's3', 'html-rewriter', 'webview',
  'macros', 'repl', 'archive', 'password', 'csrf', 'markdown', 'yaml', 'toml', 'json5', 'jsonc', 'jsonl', 'xml', 'color', 'cookie', 'fs-router',
  'terminal', 'cron', 'secrets', 'open-in-editor', 'semver', 'diff', 'shadow-realm', 'module-graph', 'mmap', 'bun-info',
] as const;

/** 記録のときに読ませるページ（見出し・段落・箇条書き・表・コード・画像・リンク・JSON-LD） */
const PAGE = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>記録のためのページ</title><meta name="description" content="説明">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"見出し","datePublished":"2027-01-01"}</script></head><body>
<nav><a href="/">ホーム</a></nav><main><article><h1>料金と手順</h1>${Array.from({ length: 12 }, (_, i) => `<h2>第 ${i + 1} 節</h2>
<p>この節の料金は ${i + 1},200 円です。<a href="/p/${i}">くわしい条件</a>は、<strong>申し込みの前に</strong>確かめてください。Each plan renews every ${i + 1} months, unless you cancel it first.</p>
<ul><li>受付は 9 時から</li><li>休みは月曜日</li></ul><ol><li>申し込む</li><li>支払う</li></ol><blockquote>引用の文です。</blockquote><img src="/i/${i}.png" alt="図 ${i}">
<table><tr><th>区分</th><th>料金</th></tr><tr><td>大人</td><td>${i + 1},200 円</td></tr><tr><td>子ども</td><td>600 円</td></tr></table>
<pre><code class="language-js">const price = ${i} * 1200;\nconsole.log(price);</code></pre>`).join('\n')}</article></main><footer>運営者</footer></body></html>`;

/** 記録する版を、本体・ページの変換の子・PDF の解析の子として動かし、関数の順のファイル（大事な順）を返す */
async function recordOrder(binary: string, dir: string): Promise<string[]> {
  const order = (name: string) => join(dir, `${name}.order`);
  // 下の要求の宛先はこの機械だけ。プロキシの指定があると、Bun の fetch は 127.0.0.1 もプロキシへ送る
  for (const name of Object.keys(process.env)) if (/^https?_proxy$/i.test(name)) delete process.env[name];
  const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }) });
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const base = `http://127.0.0.1:${free.port}`;
  await free.stop(true);
  // Sora は全部の宛先で待ち受けるので、ほかの機械から使われないように、この 1 回だけの鍵を付ける
  const key = crypto.randomUUID();
  const server = Bun.spawn([binary], {
    // 内部の宛先の許可は、上のページ（このビルドの中だけ）を読むため
    env: { PORT: new URL(base).port, NODE_ENV: 'production', SORA_API_KEY: key, SORA_DB_PATH: join(dir, 'sora.db'), SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true', BUN_AOT_ORDER_OUT: order('server') },
    stdout: 'ignore',
    stderr: 'inherit',
  });
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> => {
    const res = await fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`記録する版の ${path} が失敗しました: HTTP ${res.status} ${text.slice(0, 300)}`);
    return res;
  };
  try {
    for (let i = 0; ; i++) {
      if (server.exitCode !== null) throw new Error(`記録する版が起動しません（終了コード ${server.exitCode}）`);
      const up = await call('/health').catch((error: unknown) => error);
      if (up instanceof Response) break;
      if (i > 600) throw up;
      await Bun.sleep(100);
    }
    const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'build', version: '1' } };
    const session = (await call('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize })).headers.get('mcp-session-id') ?? '';
    await call('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { 'mcp-session-id': session });
    await call('/scrape', { url: `http://127.0.0.1:${site.port}/`, query: '大人の料金と申し込みの手順', formats: ['markdown'] });
  } finally {
    server.kill();
    await server.exited;
    await site.stop(true);
  }

  const request = { v: 1, url: 'https://example.com/', maxChars: 100_000, isRendered: false, onlyMainContent: true, want: { links: true, images: true, jsonLd: true, tables: true, html: false } } as const;
  const pdf = makePdf(Array.from({ length: 5 }, (_, i) => [`Page ${i + 1}`, 'The quick brown fox jumps over the lazy dog.']), { title: 'Title', author: 'Author' });
  for (const [name, args, input] of [
    ['html-convert', [], encodeConvertRequest(request, PAGE)],
    ['pdf-parse', ['--params', JSON.stringify({ pageLimit: 50, needed: 100_000, budgetMs: 20_000 })], new Blob([new Uint8Array(pdf)])],
  ] as const) {
    const child = Bun.spawn([binary, `--sora-child=${name}`, ...args], { env: { BUN_AOT_ORDER_OUT: order(name) }, stdin: input, stdout: 'pipe', stderr: 'inherit' });
    const out = await new Response(child.stdout).text();
    if ((await child.exited) !== 0 || !out.includes('"t":"done"')) throw new Error(`記録する版の子（${name}）が失敗しました: ${out.slice(0, 300)}`);
  }

  const files = ['server', 'html-convert', 'pdf-parse'].map(order);
  for (const file of files) if (!Bun.file(file).size) throw new Error(`関数の順が記録されていません: ${file}`);
  return files;
}

if (import.meta.main) {
  const outfile = process.argv[2];
  if (!outfile) {
    console.error('usage: bun scripts/build-binary.ts <output file>');
    process.exit(2);
  }
  const compile = (options: Partial<Bun.CompileBuildOptions>) => Bun.build({ ...BUNDLE, compile: { aot: true, trim: { remove: [...REMOVED] }, ...options } });
  const dir = mkdtempSync(join(tmpdir(), 'sora-build-'));
  // 記録する版も、隣の node_modules から wreq-js の native を読むので、出力のファイルと同じ場所に置く
  const recorder = resolve(`${outfile}.record`);
  try {
    await compile({ outfile: recorder, aotRecordOrder: true });
    await compile({ outfile: resolve(outfile), aotOrder: await recordOrder(recorder, dir) });
  } finally {
    rmSync(recorder, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`${outfile}: ${(Bun.file(outfile).size / 1e6).toFixed(1)} MB`);
}
