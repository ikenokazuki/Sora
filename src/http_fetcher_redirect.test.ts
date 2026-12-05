import { describe, expect, test, afterEach } from 'bun:test';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchWithSafeRedirects } from './http_fetcher.js';

let prevAllow: string | undefined;
function allowLocal(on: boolean) {
  if (on) { prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK; process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true'; }
  else { if (prevAllow !== undefined) process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow; else delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK; }
}
function listen(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer(() => {});
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

describe('NativeFetchSession domain-scoped jar', () => {
  test('cookies never cross origins', async () => {
    const { NativeFetchSession } = await import('./http_fetcher.js');
    const seen: Record<string, string | undefined> = {};
    const { createServer } = await import('node:http');
    const mk = (tag: string, set?: string) => createServer((req: any, res: any) => {
      seen[tag] = req.headers.cookie as string | undefined;
      const h: any = { 'content-type': 'text/plain' };
      if (set) h['Set-Cookie'] = set;
      res.writeHead(200, h);
      res.end('ok');
    });
    const sA = mk('a', 'sess=A1; Path=/');
    const sB = mk('b');
    await new Promise<void>((r) => sA.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => sB.listen(0, '127.0.0.2', () => r()));
    const portA = (sA.address() as AddressInfo).port;
    const portB = (sB.address() as AddressInfo).port;
    const sess: any = new NativeFetchSession();
    try {
      await sess.fetch('http://127.0.0.1:' + portA + '/a');
      expect(seen.a).toBeUndefined();
      await sess.fetch('http://127.0.0.2:' + portB + '/b');
      expect(seen.b).toBeUndefined();
      await sess.fetch('http://127.0.0.1:' + portA + '/a2');
      expect(seen.a).toContain('sess=A1');
      const all = sess.getAllCookies();
      expect(all.length).toBe(1);
      expect(all[0].domain).toBe('127.0.0.1');
    } finally {
      sA.close();
      sB.close();
    }
  });

  test('Path・Secure・Max-Age に従う（平文の http で受けた Secure は受けない）', async () => {
    const { NativeFetchSession } = await import('./http_fetcher.js');
    const seen: Record<string, string> = {};
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        seen[path] = req.headers.get('cookie') ?? '';
        const headers = new Headers();
        if (path === '/set/page') {
          for (const sc of ['scoped=1; Path=/set', 'dir=2', 'sec=3; Secure; Path=/', 'gone=4; Path=/']) headers.append('set-cookie', sc);
        }
        if (path === '/set/del') headers.append('set-cookie', 'gone=4; Max-Age=0; Path=/');
        return new Response('ok', { headers });
      },
    });
    try {
      const session = new NativeFetchSession();
      const base = `http://127.0.0.1:${server.port}`;
      for (const path of ['/set/page', '/set/a', '/other', '/set/del', '/set/b']) await (await session.fetch(base + path)).text();
      expect(seen['/set/a'].split('; ').sort()).toEqual(['dir=2', 'gone=4', 'scoped=1']);
      expect(seen['/other']).toBe('gone=4');
      expect(seen['/set/b'].split('; ').sort()).toEqual(['dir=2', 'scoped=1']);
      expect(session.getAllCookies().map((c) => `${c.name}:${c.path}`).sort()).toEqual(['dir:/set', 'scoped:/set']);
    } finally {
      server.stop(true);
    }
  });
});
describe('redirect validation block metric', () => {
  test('blocked redirect target throws and counts', async () => {
    const { fetchWithSafeRedirects } = await import('./http_fetcher.js');
    const { getSecurityMetrics, resetSecurityMetrics } = await import('./security/metrics.js');
    const prev = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    resetSecurityMetrics();
    try {
      await expect(fetchWithSafeRedirects('http://169.254.169.254/', 3000, 2)).rejects.toThrow();
      expect(getSecurityMetrics()['sora_redirect_block_total'] ?? 0).toBeGreaterThanOrEqual(1);
    } finally {
      if (prev !== undefined) process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prev;
    }
  });
});
describe('fetchWithSafeRedirects auth stripping', () => {
  afterEach(() => { allowLocal(false); });
  test('strips authorization on origin change, keeps it same-origin', async () => {
    allowLocal(true);
    const seenB: Record<string, string | undefined> = {};
    const { server: serverB, port: portB } = await listen();
    serverB.on('request', (req: IncomingMessage, res: ServerResponse) => {
      seenB.authorization = req.headers.authorization as string | undefined;
      seenB.xcustom = req.headers['x-custom'] as string | undefined;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok-b');
    });
    const seenA2: Record<string, string | undefined> = {};
    const { server: serverA, port: portA } = await listen();
    serverA.on('request', (req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/go-cross') {
        res.writeHead(302, { location: `http://127.0.0.1:${portB}/landed` });
        res.end();
        return;
      }
      if (req.url === '/go-same') {
        res.writeHead(302, { location: `http://127.0.0.1:${portA}/landed-same` });
        res.end();
        return;
      }
      if (req.url === '/landed-same') {
        seenA2.authorization = req.headers.authorization as string | undefined;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok-a');
        return;
      }
      res.writeHead(404); res.end();
    });
    try {
      await fetchWithSafeRedirects(`http://127.0.0.1:${portA}/go-cross`, 10000, 5, {
        Authorization: 'Bearer secret',
        'X-Custom': 'keep-me',
      });
      expect(seenB.authorization).toBeUndefined();
      expect(seenB.xcustom).toBe('keep-me');
      await fetchWithSafeRedirects(`http://127.0.0.1:${portA}/go-same`, 10000, 5, {
        Authorization: 'Bearer secret',
      });
      expect(seenA2.authorization).toBe('Bearer secret');
    } finally {
      serverA.close();
      serverB.close();
    }
  });
});
