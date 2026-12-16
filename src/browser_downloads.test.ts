import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { closeSharedBrowser, resolveChromiumPath } from './browser_engine.js';
import * as stealth from './browser_stealth.js';
import { browserRoutes } from './routes/browser.js';
import { scrapeUrl } from './scraper.js';
import { project } from './test_fixtures/ast_calls.js';

/**
 * ページが始めたダウンロードを、Sora の機械のディスクに書かない（8 回目の再監査）。Chromium は、断るダウンロードも、HOME の Downloads に
 * 一時のファイル（.org.chromium.Chromium.*）として受けてから消し、文脈を閉じる途中だと残していた。どの文脈でも、ダウンロードを断る
 */
describe.skipIf(!resolveChromiumPath())('ページが始めたダウンロードを、HOME に書かない', () => {
  const keys = ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'SORA_FETCH_ALLOW_PRIVATE_NETWORK'];
  let saved: Record<string, string | undefined> = {};
  let home = '';
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [relative(home, join(dir, e.name))]));

  beforeAll(async () => {
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    home = mkdtempSync(join(tmpdir(), 'sora-download-home-'));
    for (const key of keys) delete process.env[key];
    process.env.HOME = home;
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    await closeSharedBrowser(); // 上の HOME で起動し直す
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        const attachment = (name: string) => ({ 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` });
        // 終わるダウンロードと、終わらないダウンロード（最初の 64KB のあと、呼び出しの間は送らない）
        if (pathname === '/small.bin') return new Response('x'.repeat(10_000), { headers: attachment('small.bin') });
        if (pathname === '/slow.bin') return new Response(new ReadableStream({ async start(c) { c.enqueue(new Uint8Array(64 * 1024)); await Bun.sleep(10_000); c.close(); } }), { headers: attachment('slow.bin') });
        const start = pathname === '/warm' ? '' : pathname === '/link' ? `<a id="a" href="/small.bin" download>dl</a><script>document.getElementById('a').click()</script>` : `<script>setTimeout(() => { location.href = '${pathname === '/slow' ? '/slow.bin' : '/small.bin'}'; }, 50)</script>`;
        return new Response(`<!doctype html><html><body><main><h1>ダウンロードのページ</h1><p>${'本文です。'.repeat(60)}</p></main>${start}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    server.stop(true);
    await closeSharedBrowser();
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(home, { recursive: true, force: true });
  });

  test('scrape・browser_action（1 回きり・セッション）で、ダウンロードのファイルが HOME に一度も現れない', async () => {
    const turnstile = spyOn(stealth, 'bypassCloudflareTurnstile').mockResolvedValue(false);
    let poll: ReturnType<typeof setInterval> | undefined;
    try {
      // 起動と最初の描画で Chromium が HOME に作るもの（フォントの控え・クラッシュの設定）は、先に作らせて除く
      await scrapeUrl({ tenantId: 'name:dl-warm', url: `${base}/warm`, mode: 'browser', formats: ['markdown'] });
      const before = new Set(files(home));
      // 一時のファイルは、断られると消える。呼び出しの間、数 ms ごとに見る
      const appeared = new Set<string>();
      poll = setInterval(() => {
        try {
          for (const f of files(home)) if (!before.has(f)) appeared.add(f);
        } catch {}
      }, 3);
      const post = async (body: unknown) => browserRoutes.request('/browser/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const results = await Promise.all([
        ...['/link', '/small', '/slow'].map((p) => scrapeUrl({ tenantId: `name:dl${p}`, url: `${base}${p}?r=${p.slice(1)}`, mode: 'browser', formats: ['markdown'] }).then((r) => `${p} ${r.contentStatus}`)),
        post({ url: `${base}/slow?r=action`, actions: [{ type: 'wait', ms: 500 }] }).then((r) => `action ${r.status}`),
        (async () => {
          const sessionId = 'sess_download';
          try {
            return `session ${(await post({ url: `${base}/link?r=session`, sessionId, createSession: true, actions: [{ type: 'wait', ms: 500 }] })).status}`;
          } finally {
            await post({ sessionId, closeSession: true });
          }
        })(),
      ]);
      await Bun.sleep(300); // 閉じたあとに残るものも見る
      // ページは元のまま（ダウンロードは移動にならない）
      expect(results).toEqual(['/link body', '/small body', '/slow body', 'action 200', 'session 200']);
      expect([...appeared]).toEqual([]);
    } finally {
      clearInterval(poll);
      turnstile.mockRestore();
    }
    // 単独で約 5 秒（並べて回す）。負荷の下の 3 倍を超える
  }, 90_000);
});

test('ブラウザの文脈は、どれもダウンロードを断る newBrowserContext で作り、起動もダウンロードを断る', () => {
  const p = project();
  // 文脈を作る呼び出し（puppeteer の createBrowserContext）は、newBrowserContext の中だけ
  expect(p.methodCalls(['createBrowserContext']).filter((s) => s.at !== 'src/browser_engine.ts newBrowserContext').map((s) => `${s.file}:${s.line} ${s.text.slice(0, 80)}`)).toEqual([]);
  // ブラウザを起動する・つなぐ呼び出し（puppeteer の launch・connect）は、既定の文脈のダウンロードを断る
  const starts = p.methodCalls(['launch', 'connect']).filter((s) => s.receiverType === 'PuppeteerNode');
  expect(starts.length).toBeGreaterThan(0);
  expect(starts.filter((s) => !s.text.includes('downloadBehavior: DENY_DOWNLOADS')).map((s) => `${s.file}:${s.line} ${s.text.slice(0, 80)}`)).toEqual([]);
  // 型の検査器は、ほかの検査と共有する。単独で約 10 秒（組み立て）。負荷の下の 3 倍を超える
}, 300_000);
