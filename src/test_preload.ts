import { plugin } from 'bun';
import { afterAll } from 'bun:test';
import { closeSharedBrowser } from './browser_engine.js';

// テストから外部ネットワークへ出さない（SORA_LIVE_TESTS=1 の実 API テストは除く）。
// fetch・wreq・Chromium・同梱の Yahoo 検索バイナリはどれもプロキシの環境変数に従うため、閉じたポートを
// プロキシに指定して、外部への接続をすぐ失敗させる。手元のテスト用サーバーは NO_PROXY で除外する。
if (!process.env.SORA_LIVE_TESTS) {
  const blackhole = 'http://127.0.0.1:9';
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    process.env[key] = blackhole;
  }
  // Bun 標準の fetch は CIDR（127.0.0.0/8）を解釈しないため、テストで使うループバックのアドレスは個別にも書く
  const loopback = 'localhost,127.0.0.1,127.0.0.2,::1,127.0.0.0/8';
  process.env.NO_PROXY = loopback;
  process.env.no_proxy = loopback;
}

// bun test は終了時に puppeteer の終了処理を回避するため、共有 Chromium を閉じないテストファイルが
// 孤児プロセスを残す（1ファイルにつき約 150〜700MB）。ファイルごとに閉じて、次のファイルが必要なら再起動する。
// browser_action のセッション（登録簿と期限のタイマー）も、前のファイルのものを次のファイルに残さない（セッションの数を確かめる試験が、ファイルの順で落ちる）。
// セッションの部品は、読み込まれていれば閉じる（読み込まれていなければ、セッションは無い。ここで読み込んで、モジュールを読む順を変えない）。
// Bun 1.4.4 では、preload の afterAll は全部のファイルのあとに 1 回だけ動く（ファイルごとではない）。テストファイルは 1 つずつ
// 読み込んで動かすので、次のテストファイルを読み込むとき（前のファイルの afterAll のあと）に閉じ、最後のファイルの分は afterAll で閉じる
const sessionModule = require.resolve('./browser_session.ts');
async function closeBrowsers(): Promise<void> {
  if (sessionModule in require.cache) await (await import('./browser_session.js')).closeAllBrowserSessions();
  await closeSharedBrowser();
}
plugin({
  name: 'sora-close-browser-per-test-file',
  setup(build) {
    build.onLoad({ filter: /\.test\.ts$/ }, async ({ path }) => {
      await closeBrowsers();
      return { contents: await Bun.file(path).text(), loader: 'ts' };
    });
  },
});
afterAll(async () => {
  await closeBrowsers();
});
