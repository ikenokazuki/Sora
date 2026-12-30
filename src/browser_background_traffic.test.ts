import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import puppeteer, { type LaunchOptions } from 'puppeteer-core';
import { CHROME_EXECUTABLE_PATH, closeSharedBrowser, getBrowser, resolveChromiumPath } from './browser_engine.js';
import { withEnv } from './test_fixtures/env.js';

/**
 * Sora が起動する Chromium は、ページと関係なく自分から Google へ通信しない（時刻・GCM の登録・自動入力の予測・検索の事前接続・
 * AI モードの判定・コンポーネントの更新など）。使わない利用者に負担をかけず、strict では、どの利用者も頼んでいない通信になるため。
 * 1. 起動引数（puppeteer の既定と合わせた、実際に Chromium に渡る並び）に、止める指定が入っていて、--disable-features は 1 つにまとまっている
 * 2. 本物の Chromium を、手元の記録用のプロキシ（宛先には繋がない）越しに起動して、手元のページだけを開いても、プロキシに何も届かない
 *    （止められない accounts.google.com の 1 つを除く）
 */

const QUIET_SWITCHES = ['--disable-background-networking', '--disable-component-update', '--disable-domain-reliability', '--disable-sync', '--disable-breakpad', '--disable-client-side-phishing-detection', '--metrics-recording-only', '--no-first-run', '--gcm-checkin-url=invalid:'];
/** 人が見ない、アドレスバーの候補の画面（タブを作るたびに、描画のプロセスを 1 つ使って読み込む） */
const HIDDEN_UI_FEATURES = ['WebUIOmniboxPopup', 'WebUIOmniboxAimPopup'];
const QUIET_FEATURES = ['NetworkTimeServiceQuerying', 'AutofillServerCommunication', 'PreconnectToSearch', 'AimServerRequestOnStartupEnabled', 'OptimizationHints', 'MediaRouter'];

/** puppeteer が Chromium に渡す並び（computeLaunchArguments と同じ: 既定から ignoreDefaultArgs を外し、Sora の args を足す。--disable-features はまとめられる） */
function finalArgs(options: LaunchOptions): string[] {
  const ignored = Array.isArray(options.ignoreDefaultArgs) ? options.ignoreDefaultArgs : [];
  return puppeteer.defaultArgs({ ...options, args: [...(options.args ?? [])] }).filter((arg) => !ignored.includes(arg));
}

describe('起動引数', () => {
  let launches: LaunchOptions[];
  let spy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    launches = [];
    spy = spyOn(puppeteer, 'launch').mockImplementation((async (options: LaunchOptions) => {
      launches.push(options);
      // 閉じたら子プロセスも終わる（終わらないと、strict の番号が手放されず、ほかの試験の番号がずれる）
      const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, signalCode: null, pid: 4_100_000, kill: () => true });
      const exit = () => {
        child.exitCode = 0;
        queueMicrotask(() => child.emit('exit', 0, null));
      };
      return { connected: true, version: async () => 'fake', close: async () => exit(), process: () => child, browserContexts: () => [{}], pages: async () => [{}] };
    }) as never);
  });
  afterEach(async () => {
    await closeSharedBrowser();
    spy.mockRestore();
  });

  test.skipIf(CHROME_EXECUTABLE_PATH === undefined)('standard と strict のどちらも、自分から出す通信を止める指定を渡し、--disable-features は 1 つ', async () => {
    for (const level of ['standard', 'strict']) {
      launches = [];
      await withEnv({ SORA_ISOLATION: level, SORA_BROWSER_IDLE_TTL_MS: '0' }, () => getBrowser('name:quiet'));
      expect(launches, level).toHaveLength(1);
      const args = finalArgs(launches[0]);
      for (const flag of QUIET_SWITCHES) expect(args, `${level} ${flag}`).toContain(flag);
      const disabled = args.filter((arg) => arg.startsWith('--disable-features='));
      expect(disabled, level).toHaveLength(1);
      const features = disabled[0].slice('--disable-features='.length).split(',');
      for (const feature of [...QUIET_FEATURES, ...HIDDEN_UI_FEATURES, 'TLSTrustAnchorIDs', 'JXLImageFormat']) expect(features, `${level} ${feature}`).toContain(feature);
      // ページから見える指定は、そのまま
      for (const flag of ['--window-size=1920,1080', '--accept-lang=ja-JP,ja,en-US,en', '--disable-blink-features=AutomationControlled']) expect(args, level).toContain(flag);
      expect(args.some((arg) => arg.startsWith('--user-agent='))).toBe(true);
      expect(args).not.toContain('--no-pings');
      expect(args).not.toContain('--disable-default-apps');
      await closeSharedBrowser();
    }
  });
});

describe.skipIf(!resolveChromiumPath())('本物の Chromium', () => {
  test('手元のページだけを開いても、Chromium が自分から外へ通信しない（記録用のプロキシに何も届かない）', async () => {
    // 記録用のプロキシ。宛先には繋がず、要求の 1 行目（CONNECT host:port・GET URL）だけを記録して 502 を返す
    const seen: string[] = [];
    const proxy = Bun.listen<{ logged: boolean }>({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.data = { logged: false };
        },
        data(socket, data) {
          if (!socket.data.logged) {
            socket.data.logged = true;
            seen.push(Buffer.from(data).toString('latin1').split('\r\n')[0]);
          }
          socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          socket.end();
        },
      },
    });
    // 自動入力の予測（content-autofill）は、フォームのあるページで出る
    const html = '<!doctype html><html><head><title>t</title></head><body><main><p>手元のページです。</p><form><input name="name" autocomplete="name"><input name="email" type="email" autocomplete="email"><button>送る</button></form></main></body></html>';
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }) });
    try {
      await closeSharedBrowser();
      await withEnv({ SORA_PROXY_URL: `http://127.0.0.1:${proxy.port}`, SORA_ISOLATION: 'standard', SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true' }, async () => {
        const { browser } = await getBrowser();
        const context = await browser.createBrowserContext();
        try {
          const page = await context.newPage();
          for (let i = 0; i < 3; i++) {
            await page.goto(`http://127.0.0.1:${server.port}/p${i}`, { waitUntil: 'load' });
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
          // 起動直後の通信（時刻・GCM の登録・事前接続など）が出そろう時間を置く
          await new Promise((resolve) => setTimeout(resolve, 2000));
        } finally {
          await context.close();
        }
        await closeSharedBrowser();
      });
      // 残るのは、Google のアカウントの Cookie の一覧（accounts.google.com/ListAccounts。起動のたびに 1 回、失敗したら数回）だけ。
      // Chromium 148 には、ページから見える違いを作らずにこれを止める指定が無い（QUIET_SWITCHES の説明）
      expect(seen.filter((line) => !line.startsWith('CONNECT accounts.google.com:443 '))).toEqual([]);
    } finally {
      server.stop(true);
      proxy.stop(true);
    }
  }, 60_000);
});
