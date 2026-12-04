import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { browserProcessUsage, browserSemaphore, closeSharedBrowser, getBrowser, isSharedBrowserConnected, maybeRotateSharedBrowser, perTenantBrowsersEnabled, recordBrowserUsage, resolveChromiumPath } from './browser_engine.js';
import { MAX_BROWSER_USES } from './browser_pool.js';
import { ResourceBusyError } from './errors.js';
import { scrapeUrl } from './scraper.js';
import { runAsCaller } from './security/caller.js';
import { STRICT_LIMITS } from './security/limits.js';
import { PUBLIC_TENANT_ID } from './security/tenant_context.js';
import { withEnv } from './test_fixtures/env.js';
import { installFakePdfLauncher } from './test_fixtures/pdf_launcher.js';

/**
 * tenant ごとのブラウザのプロセス（`strict`。設計 2。段階 6）を、実際の Chromium で確かめる。
 * 番号・uid の割り当てと、寿命の細かい挙動は、browser_slots.test.ts・browser_pool.test.ts（偽のブラウザ）・browser_launch_plan.test.ts にある。
 */

function isAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pids: Array<number | undefined>, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return pids.every((pid) => !isAlive(pid));
}

const strict = <T>(fn: () => Promise<T>) => withEnv({ SORA_ISOLATION: 'strict', SORA_BROWSER_IDLE_TTL_MS: '0' }, fn);

describe.skipIf(!resolveChromiumPath())('tenant ごとのブラウザのプロセス（strict）', () => {
  beforeEach(async () => {
    await closeSharedBrowser();
  });
  afterEach(async () => {
    await closeSharedBrowser();
  });

  test('水準 standard は、tenant が違っても、同じ共有ブラウザを受け取る（今までどおり）', async () => {
    await withEnv({ SORA_ISOLATION: 'standard', SORA_BROWSER_IDLE_TTL_MS: '0' }, async () => {
      expect(perTenantBrowsersEnabled()).toBe(false);
      const a = await getBrowser('name:A');
      const b = await getBrowser('name:B');
      expect(b.browser).toBe(a.browser);
    });
  }, 60000);

  test('水準 strict は、tenant ごとに別の Chromium のプロセスで起動し、同じ tenant には同じブラウザを返す', async () => {
    await strict(async () => {
      expect(perTenantBrowsersEnabled()).toBe(true);
      const a = await getBrowser('name:A');
      const b = await getBrowser('name:B');
      expect(a.browser).not.toBe(b.browser);
      expect(a.browser.process()?.pid).not.toBe(b.browser.process()?.pid);
      expect((await getBrowser('name:A')).browser).toBe(a.browser);
      expect(isSharedBrowserConnected()).toBe(true);
    });
  }, 90000);

  test('利用者の要求の中の public の取得は、その利用者のプロセスで開く（全員で 1 つの public のプロセスに、別の利用者のページを並べない）。利用者がいなければ、public のプロセス', async () => {
    await strict(async () => {
      const a = await runAsCaller('name:A', () => getBrowser('name:A'));
      expect((await runAsCaller('name:A', () => getBrowser(PUBLIC_TENANT_ID))).browser).toBe(a.browser);
      const b = await runAsCaller('name:B', () => getBrowser(PUBLIC_TENANT_ID));
      expect(b.browser).not.toBe(a.browser);
      expect(b.browser).toBe((await getBrowser('name:B')).browser);
      const background = await getBrowser(PUBLIC_TENANT_ID);
      expect([a.browser, b.browser]).not.toContain(background.browser);
    });
  }, 60000);

  test('tenant が違えば、Cookie も別のプロセスに入る（ページの描画を破られても、ほかの tenant のプロセスに届かない）', async () => {
    await strict(async () => {
      const a = (await getBrowser('name:A')).browser;
      const b = (await getBrowser('name:B')).browser;
      const contextA = await a.createBrowserContext();
      const pageA = await contextA.newPage();
      await pageA.setCookie({ name: 'secret', value: 'a-only', url: 'https://example.com/' });
      // B のブラウザの全コンテキストに、A の Cookie は無い（別のプロセスなので、見る手段もない）
      const cookiesOfB = (await Promise.all([b.defaultBrowserContext(), ...b.browserContexts()].map((context) => context.cookies?.() ?? []))).flat();
      expect(JSON.stringify(cookiesOfB)).not.toContain('a-only');
      await contextA.close();
    });
  }, 90000);

  test('閉じると、すべての tenant のプロセスが終わる（残らない）。閉じたあとも、起動し直せる', async () => {
    await strict(async () => {
      const browsers = await Promise.all(['name:A', 'name:B', 'name:C'].map((tenant) => getBrowser(tenant)));
      const pids = browsers.map((entry) => entry.browser.process()?.pid);
      expect(new Set(pids).size).toBe(3);
      await closeSharedBrowser();
      expect(isSharedBrowserConnected()).toBe(false);
      expect(await waitUntilDead(pids)).toBe(true);
      const again = await getBrowser('name:A');
      expect(again.browser.connected).toBe(true);
    });
  }, 120000);

  test(`プロセスの上限（${STRICT_LIMITS.browserProcessMax} 個）に達し、すべてが使用中（開いたコンテキストがある）なら、ResourceBusyError（process_limit）で断る。1 つが空けば、その分を閉じて渡す`, async () => {
    await strict(async () => {
      const tenants = Array.from({ length: STRICT_LIMITS.browserProcessMax }, (_, i) => `name:T${i}`);
      const entries = [];
      for (const tenant of tenants) {
        const { browser } = await getBrowser(tenant);
        entries.push({ browser, context: await browser.createBrowserContext(), pid: browser.process()?.pid });
      }
      const startedAt = Date.now();
      const error = await getBrowser('name:extra').then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(ResourceBusyError);
      expect(error).toMatchObject({ reason: 'process_limit', resource: 'browser' });
      // すぐ断らず、strict の待ち（browserProcessWaitMs = 5 秒）まで、空くのを待った
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(STRICT_LIMITS.browserProcessWaitMs - 500);
      // 1 つのコンテキストを閉じると、そのプロセスは使用中でなくなり、閉じて、新しい tenant に渡す
      const freed = entries[0];
      await freed.context.close();
      const extra = await getBrowser('name:extra');
      expect(extra.browser.connected).toBe(true);
      expect(await waitUntilDead([freed.pid])).toBe(true);
      for (const entry of entries.slice(1)) expect(entry.browser.connected).toBe(true);
      for (const entry of entries.slice(1)) await entry.context.close();
    });
  }, 180000);

  test('SORA_BROWSER_MAX_PROCESSES で上限を変えられる(2 にすると、3 人目が ResourceBusyError(process_limit)で断られる。表の値は変わらない)', async () => {
    await withEnv({ SORA_ISOLATION: 'strict', SORA_BROWSER_IDLE_TTL_MS: '0', SORA_BROWSER_MAX_PROCESSES: '2' }, async () => {
      expect(STRICT_LIMITS.browserProcessMax).toBe(4);
      const held = [];
      for (const tenant of ['name:M0', 'name:M1']) {
        const { browser } = await getBrowser(tenant);
        held.push({ browser, context: await browser.createBrowserContext() });
      }
      expect(held[0].browser.process()?.pid).not.toBe(held[1].browser.process()?.pid);
      const error = await getBrowser('name:M2').then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(ResourceBusyError);
      expect(error).toMatchObject({ reason: 'process_limit', resource: 'browser' });
      for (const entry of held) await entry.context.close();
      // 空けば、渡る(使っていないものを閉じて)
      const third = await getBrowser('name:M2');
      expect(third.browser.connected).toBe(true);
    });
  }, 120000);

  test('ブラウザの枠を持っている tenant のプロセスは、開いたコンテキストが無くても、閉じない（枠を取ってから、ページを開くまでの間に、閉じない）', async () => {
    await strict(async () => {
      const tenants = Array.from({ length: STRICT_LIMITS.browserProcessMax }, (_, i) => `name:H${i}`);
      const entries = [];
      for (const tenant of tenants) entries.push({ browser: (await getBrowser(tenant)).browser });
      const lease = await browserSemaphore.acquire(tenants[0]); // コンテキストは開いていないが、枠を持っている
      const others = [];
      try {
        for (const entry of entries.slice(1)) others.push(await entry.browser.createBrowserContext());
        const error = await getBrowser('name:extra').then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(ResourceBusyError);
        expect(entries[0].browser.connected).toBe(true);
      } finally {
        lease();
        for (const context of others) await context.close();
      }
    });
  }, 180000);

  test('使った回数が上限（200）に達した tenant のプロセスは、全体が空いたとき（maybeRotateSharedBrowser）に閉じる。ほかの tenant のプロセスは閉じない', async () => {
    await strict(async () => {
      const a = (await getBrowser('name:A')).browser;
      const b = (await getBrowser('name:B')).browser;
      for (let i = 0; i < 200; i++) recordBrowserUsage('name:A');
      recordBrowserUsage('name:B');
      maybeRotateSharedBrowser();
      expect(await waitUntilDead([a.process()?.pid])).toBe(true);
      expect(b.connected).toBe(true);
    });
  }, 90000);

  test('利用者の要求の中の public の取得（scrape）は、ブラウザを使った回数も、その利用者のプロセスに数える（上限で、そのプロセスが入れ替わる）', async () => {
    const page = `<!doctype html><html><head><title>p</title></head><body><main><h1>h</h1><p>${'公開の取得のページです。'.repeat(20)}</p></main></body></html>`;
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } }) });
    // strict の変換の別プロセスは、別の uid に落とせないと失敗する。本番と同じ経路を、偽の起動用バイナリで通す（PDF と共通の起動用バイナリ）
    const launcher = installFakePdfLauncher();
    try {
      await withEnv({ SORA_ISOLATION: 'strict', SORA_BROWSER_IDLE_TTL_MS: '0', SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true' }, async () => {
        const a = (await getBrowser('name:A')).browser;
        for (let i = 0; i < MAX_BROWSER_USES - 1; i++) recordBrowserUsage('name:A');
        const result = await runAsCaller('name:A', () => scrapeUrl({ tenantId: PUBLIC_TENANT_ID, url: `http://127.0.0.1:${server.port}/`, mode: 'browser', noCache: true }));
        expect(result.renderedWithBrowser).toBe(true);
        // 200 回目は A のプロセスで数え、枠が空いたときに入れ替える
        expect(await waitUntilDead([a.process()?.pid])).toBe(true);
      });
    } finally {
      launcher.restore();
      server.stop(true);
    }
  }, 90000);

  test('運用者が見る数（browserProcessUsage。設計 8）: 番号を持っているプロセスの数が、起動で増え、閉じると 0 に戻る。上限は設定に従う', async () => {
    await strict(async () => {
      expect(browserProcessUsage()).toEqual({ active: 0, max: STRICT_LIMITS.browserProcessMax });
      await getBrowser('name:A');
      expect(browserProcessUsage().active).toBe(1);
      await getBrowser('name:B');
      await getBrowser('name:A'); // 同じ tenant は数えない
      expect(browserProcessUsage().active).toBe(2);
      await closeSharedBrowser();
      expect(browserProcessUsage().active).toBe(0);
    });
    await withEnv({ SORA_ISOLATION: 'strict', SORA_BROWSER_MAX_PROCESSES: '7' }, () => {
      expect(browserProcessUsage().max).toBe(7);
    });
  }, 120000);

  test('分けていない水準（standard）の上限は 0（tenant ごとのプロセスがないので）', async () => {
    await withEnv({ SORA_ISOLATION: 'standard' }, () => {
      expect(browserProcessUsage()).toEqual({ active: 0, max: 0 });
    });
  });
});
