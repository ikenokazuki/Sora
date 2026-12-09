import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { browserSemaphore } from '../../../browser_engine.js';
import { clearCache } from '../../../cache.js';
import { ResourceBusyError } from '../../../errors.js';
import { egressBusyError } from '../../../net/egress.js';
import { currentCaller, runAsCaller } from '../../../security/caller.js';
import { SimpleSemaphore } from '../../../security/fair_queue.js';
import { within } from '../../../test_fixtures/browser_slots.js';
import { trackPackage } from '../index.js';
import { fedexAdapter } from './fedex.js';

// FedEx の API のトークンは、取った鍵（ID と秘密）ごとに覚える。鍵が替わったら（運用者が鍵を差し替えた・試験が別の鍵を使う）、前の鍵のトークンを使わない

const KEYS = ['SORA_TRACKING_FEDEX_CLIENT_ID', 'SORA_TRACKING_FEDEX_CLIENT_SECRET'] as const;
const saved: Record<string, string | undefined> = {};
const original = globalThis.fetch;
let tokenRequests: string[] = [];

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  tokenRequests = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://apis.fedex.com/oauth/token') {
      const id = new URLSearchParams(String(init?.body)).get('client_id') ?? '';
      tokenRequests.push(id);
      return Response.json({ access_token: 'token-for-' + id, expires_in: 3600 });
    }
    if (url === 'https://apis.fedex.com/track/v1/trackingnumbers') {
      return Response.json({ output: { completeTrackResults: [{ trackResults: [{ latestStatusDetail: { description: 'Delivered' }, scanEvents: [] }] }] } });
    }
    return new Response('not stubbed', { status: 500 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const trackWith = async (id: string) => {
  process.env.SORA_TRACKING_FEDEX_CLIENT_ID = id;
  process.env.SORA_TRACKING_FEDEX_CLIENT_SECRET = 'secret-' + id;
  return fedexAdapter.track('123456789012');
};

test('同じ鍵ならトークンを使い回し、鍵が替わったら新しい鍵でトークンを取り直す', async () => {
  const first = 'token-test-a-' + crypto.randomUUID();
  const second = 'token-test-b-' + crypto.randomUUID();
  expect((await trackWith(first)).status).toBe('delivered');
  expect((await trackWith(first)).status).toBe('delivered');
  expect(tokenRequests).toEqual([first]);
  expect((await trackWith(second)).status).toBe('delivered');
  expect(tokenRequests).toEqual([first, second]);
});

// v5 の前の 6 回目の再監査: トークンの取得は、同じ鍵の同時の要求で 1 回にまとめる。まとめた取得が、始めた利用者の混み合い（その利用者の外への接続の上限）で
// 断られても、加わったほかの利用者には、その断りを渡さない（自分の取得でやり直す）。始めた利用者の中止（signal）でも、加わった利用者の待ちを止めない
describe('まとめたトークンの取得は、始めた利用者の断り・中止を、加わったほかの利用者に渡さない', () => {
  const spies: Array<{ mockRestore(): void }> = [];
  const realAcquire = SimpleSemaphore.prototype.acquire;
  /** トークンの取得に入った利用者（順に） */
  let tokenCallers: string[] = [];
  beforeEach(() => {
    tokenCallers = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://apis.fedex.com/oauth/token') {
        const who = currentCaller();
        tokenCallers.push(who);
        // ほかの利用者が加わるのを待つ（その間に、渡された signal が中止されたら、その理由で失敗する）
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 40);
          init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal?.reason); }, { once: true });
        });
        if (who === 'tenant-a') throw egressBusyError();
        // 試験のあとに使えるトークンを残さない（有効期限 0 秒）
        return Response.json({ access_token: 'tok', expires_in: 0 });
      }
      if (url === 'https://apis.fedex.com/track/v1/trackingnumbers') {
        return Response.json({ output: { completeTrackResults: [{ trackResults: [{ latestStatusDetail: { description: 'Delivered' }, scanEvents: [] }] }] } });
      }
      return new Response('not stubbed', { status: 500 });
    }) as typeof fetch;
    process.env.SORA_TRACKING_FEDEX_CLIENT_ID = 'token-join-' + crypto.randomUUID();
    process.env.SORA_TRACKING_FEDEX_CLIENT_SECRET = 'secret';
    // API で照会できなかったときのブラウザの照会は起動しない（案内に退避する）
    spies.push(
      spyOn(SimpleSemaphore.prototype, 'acquire').mockImplementation(function (this: SimpleSemaphore, ...args: Parameters<SimpleSemaphore['acquire']>) {
        return this === browserSemaphore ? Promise.reject(new Error('no browser in this test')) : realAcquire.apply(this, args);
      }),
      spyOn(console, 'warn').mockImplementation(() => {}),
    );
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    clearCache();
  });

  test('始めた利用者が自分の混み合いで断られても、加わった利用者は自分の取得でやり直す（本物の経路 trackPackage）', async () => {
    const run = (tenant: string) => runAsCaller(tenant, () => trackPackage({ trackingNumber: '123456789012', carrier: 'fedex', noCache: true }, { tenantId: tenant }));
    const a = run('tenant-a').then((r) => r, (e: unknown) => e);
    await Bun.sleep(5);
    const b = run('tenant-b').then((r) => r, (e: unknown) => e);
    expect(await within(a)).toBeInstanceOf(ResourceBusyError);
    const rb = await within(b);
    expect(rb).not.toBeInstanceOf(ResourceBusyError);
    expect((rb as { status: string }).status).toBe('delivered');
    expect(tokenCallers).toEqual(['tenant-a', 'tenant-b']);
  });

  test('始めた利用者の中止（signal）で、加わった利用者の取得は止まらない', async () => {
    const controller = new AbortController();
    const a = runAsCaller('tenant-c', () => fedexAdapter.track('123456789012', { tenantId: 'tenant-c', signal: controller.signal }));
    await Bun.sleep(5);
    const b = runAsCaller('tenant-b', () => fedexAdapter.track('123456789012', { tenantId: 'tenant-b' }));
    await Bun.sleep(5);
    controller.abort(new Error('client closed'));
    expect((await within(b)).status).toBe('delivered');
    // 中止した利用者は、待ちをやめる（共有の取得の終わりを待たない）
    expect((await within(a)).status).toBe('unknown');
  });
});
