import { afterEach, beforeEach, expect, test } from 'bun:test';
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
