import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveChromiumPath } from './browser_engine.js';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// bun test は終了時に puppeteer の終了処理を回避するため、共有 Chromium を閉じないテストファイルがあると
// 孤児プロセスが残りホストのメモリを圧迫する。bunfig.toml の preload（src/test_preload.ts）が、ファイルごとに閉じることを固定する
// （Bun 1.4.4 の preload の afterAll は、全部のファイルのあとに 1 回だけ動くので、次のファイルを読み込むときに閉じる）。
// browser_action のセッションも、次のファイルに残さない。
// 時間: 子の bun test は、単独で約 3 秒。負荷の高い全件の試験では、Chromium の起動が 30 秒を超えたことがある（子の a_leak が時間切れ）。
// 子の 1 つの試験は 120 秒、全体は 240 秒まで待つ（負荷の下の起動の 3 倍を超える）。失敗したら、子の出力を失敗の文に入れる
describe.skipIf(!resolveChromiumPath())('bun test preload', () => {
  test('a test file that opens the shared browser and a browser session and never closes them leaves neither behind, even for the next file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sora-preload-'));
    const pidFile = join(dir, 'pid');
    const engine = join(import.meta.dir, 'browser_engine.ts');
    const sessions = join(import.meta.dir, 'browser_session.ts');
    writeFileSync(join(dir, 'a_leak.test.ts'), `
      import { test, expect } from 'bun:test';
      import { writeFileSync } from 'node:fs';
      import { getBrowser } from ${JSON.stringify(engine)};
      import { getActiveSessionCount, handleBrowserSessionAction } from ${JSON.stringify(sessions)};
      test('opens the shared browser and a browser session without closing them', async () => {
        const { browser } = await getBrowser();
        writeFileSync(${JSON.stringify(pidFile)}, String(browser.process()?.pid));
        await handleBrowserSessionAction({ createSession: true, extract: { markdown: false } });
        expect([browser.connected, getActiveSessionCount()]).toEqual([true, 1]);
      }, 120000);
    `);
    // 次のファイルが動くときには、前のファイルの Chromium とセッションは閉じている
    writeFileSync(join(dir, 'b_next.test.ts'), `
      import { test, expect } from 'bun:test';
      import { existsSync, readFileSync } from 'node:fs';
      import { isSharedBrowserConnected } from ${JSON.stringify(engine)};
      import { getActiveSessionCount } from ${JSON.stringify(sessions)};
      test('the previous file left no browser and no session running', () => {
        if (!existsSync(${JSON.stringify(pidFile)})) throw new Error('a_leak がブラウザを開けなかった（pid の印が無い）ので、閉じたかを確かめられません。a_leak の失敗を見てください');
        const pid = Number(readFileSync(${JSON.stringify(pidFile)}, 'utf8'));
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        expect([isSharedBrowserConnected(), alive, getActiveSessionCount()]).toEqual([false, false, 0]);
      });
    `);
    let pid = 0;
    try {
      const proc = Bun.spawn([process.execPath, 'test', join(dir, 'a_leak.test.ts'), join(dir, 'b_next.test.ts'), '--timeout', '120000'], { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NODE_ENV: 'test', SORA_DB_PATH: ':memory:' } });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(code, `子の bun test が ${code} で終わりました:\n${out}\n${err}`.slice(-8000)).toBe(0);
      pid = Number(readFileSync(pidFile, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      await Bun.sleep(1500);
      expect(alive(pid)).toBe(false);
    } finally {
      try { pid ||= Number(readFileSync(pidFile, 'utf8')); } catch {}
      if (pid && alive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch {} try { process.kill(pid, 'SIGKILL'); } catch {} }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});
