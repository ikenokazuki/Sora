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
    resetSecurityMetrics();
    delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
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

describe('HTML の転送（meta refresh）', () => {
  const seen: Array<{ path: string; authorization?: string }> = [];
  let servers: Array<ReturnType<typeof Bun.serve>> = [];
  const serve = (pages: Record<string, string>, hostname = '127.0.0.1') => {
    const server = Bun.serve({
      hostname, port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        seen.push({ path: pathname, authorization: req.headers.get('authorization') ?? undefined });
        const body = pages[pathname];
        return body === undefined ? new Response('無い', { status: 404 }) : new Response(body, { headers: { 'content-type': pathname.endsWith('.pdf') ? 'application/pdf' : 'text/html; charset=utf-8' } });
      },
    });
    servers.push(server);
    return `http://${hostname}:${server.port}`;
  };
  const get = (url: string, headers?: Record<string, string>, follow = true) => fetchWithSafeRedirects(url, 5000, 5, headers, undefined, undefined, undefined, follow);
  afterEach(() => { for (const s of servers) s.stop(true); servers = []; seen.length = 0; allowLocal(false); });

  test('中身の無い転送用のページは、HTTP の転送と同じに、移る先を返す', async () => {
    allowLocal(true);
    const base = serve({
      '/news/1.html': '<!DOCTYPE html>\n<html lang="ja"><head>\n<meta http-equiv="refresh" content="0; URL=/news/_pdf/1.pdf">\n</head><body></body></html>',
      '/news/_pdf/1.pdf': '%PDF-1.7',
      '/moved.html': "<head><META CONTENT='0.5;url=new.html?a=1&amp;b=2' HTTP-EQUIV=Refresh></head><p>移転しました。</p>",
      '/new.html': '<h1>新しいページ</h1>',
    });
    const pdf = await get(`${base}/news/1.html`);
    expect([pdf.finalUrl, pdf.response.headers.get('content-type'), await pdf.response.text()]).toEqual([`${base}/news/_pdf/1.pdf`, 'application/pdf', '%PDF-1.7']);
    const moved = await get(`${base}/moved.html`);
    expect([moved.finalUrl, await moved.response.text()]).toEqual([`${base}/new.html?a=1&b=2`, '<h1>新しいページ</h1>']);
  });

  test('ブラウザが移らないページと、追わない取得では、そのページを全文で返す', async () => {
    allowLocal(true);
    const long = '本文。'.repeat(5000);
    const pages = {
      '/reload.html': `<meta http-equiv="refresh" content="5">${long}`,
      '/self.html': `<meta http-equiv="refresh" content="0; url=self.html#top">${long}`,
      '/later.html': `<meta http-equiv="refresh" content="600; url=/logout">${long}`,
      // 読む時間を置いてから移るページは、読ませるための本文を持つ
      '/closed.html': '<meta http-equiv="refresh" content="10;url=/"><h1>閉店のお知らせ</h1><p>1 月 31 日で閉店します。</p>',
      '/noscript.html': `<noscript><meta http-equiv="refresh" content="0; url=/nojs"></noscript>${long}`,
      '/comment.html': `<!-- <meta http-equiv="refresh" content="0; url=/old"> -->${long}`,
      '/scheme.html': `<meta http-equiv="refresh" content="0; url=javascript:alert(1)">${long}`,
    };
    const base = serve(pages);
    for (const [path, body] of Object.entries(pages)) {
      const { finalUrl, response } = await get(`${base}${path}`);
      expect([finalUrl, response.status, response.headers.get('content-type'), (await response.text()) === body]).toEqual([`${base}${path}`, 200, 'text/html; charset=utf-8', true]);
    }
    const plain = serve({ '/1.html': '<meta http-equiv="refresh" content="0; url=/2.html">' });
    expect((await get(`${plain}/1.html`, undefined, false)).finalUrl).toBe(`${plain}/1.html`);
  });

  test('先頭の 4 KB だけを調べる（本体がどんなに長くても、止まらない）', async () => {
    allowLocal(true);
    const base = serve({ '/digits.html': `<meta http-equiv="refresh" content="${'0'.repeat(50_000)}">`, '/tags.html': '<meta '.repeat(50_000), '/late.html': `${' '.repeat(5000)}<meta http-equiv="refresh" content="0; url=/x.html">` });
    for (const path of ['/digits.html', '/tags.html', '/late.html']) {
      const started = performance.now();
      const { finalUrl, response } = await get(`${base}${path}`);
      await response.text();
      expect(finalUrl, path).toBe(`${base}${path}`);
      expect(performance.now() - started, path).toBeLessThan(1000);
    }
  });

  test('移る先にも、転送と同じ扱いをする（別の origin に資格情報を送らない・行き来は上限で止める）', async () => {
    allowLocal(true);
    const other = serve({ '/b.html': 'B' }, '127.0.0.2');
    const base = serve({ '/a.html': `<meta http-equiv="refresh" content="0; url=${other}/b.html">`, '/x.html': '<meta http-equiv="refresh" content="0; url=/y.html">X', '/y.html': '<meta http-equiv="refresh" content="0; url=/x.html">Y' });
    await (await get(`${base}/a.html`, { Authorization: 'Bearer secret' })).response.text();
    expect(seen).toEqual([{ path: '/a.html', authorization: 'Bearer secret' }, { path: '/b.html', authorization: undefined }]);
    // 行き来するページは、上限の回数で止めて、そのページを返す（誤りにしない）
    seen.length = 0;
    expect(await (await get(`${base}/x.html`)).response.text()).toContain('Y');
    expect(seen.length).toBe(6);
  });
});
