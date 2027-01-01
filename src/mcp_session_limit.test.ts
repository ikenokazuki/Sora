import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { heapStats } from 'bun:jsc';
import { envInt } from './config.js';
import { McpSessionManager } from './mcp.js';
import * as scraper from './scraper.js';
import { getSecurityMetrics, resetSecurityMetrics } from './security/metrics.js';
import { withEnv } from './test_fixtures/env.js';

// MCP セッションは 1 つあたり数 MB を保持する。以前は上限がなく、initialize を連打するだけでメモリが尽きた。

const rpcHeaders = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  'mcp-protocol-version': '2024-11-05',
};

const managers: McpSessionManager[] = [];
function newManager(options?: ConstructorParameters<typeof McpSessionManager>[0]) {
  const m = new McpSessionManager(options);
  managers.push(m);
  return m;
}

afterEach(() => {
  while (managers.length) managers.pop()!.clearAllSessions();
  resetSecurityMetrics();
  delete process.env.SORA_MCP_MAX_SESSIONS;
});

async function initialize(manager: McpSessionManager, tenantId?: string) {
  const res = await manager.handleRequest(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: rpcHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'session-limit-test', version: '1' } },
    }),
  }), tenantId === undefined ? undefined : { tenantId });
  await res.text();
  return { status: res.status, sessionId: res.headers.get('mcp-session-id'), retryAfter: res.headers.get('retry-after') };
}

/** そのセッションでリクエストを送る。生きていれば 200、退避済みなら 404。 */
async function ping(manager: McpSessionManager, sessionId: string, tenantId?: string) {
  const res = await manager.handleRequest(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { ...rpcHeaders, 'mcp-session-id': sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  }), tenantId === undefined ? undefined : { tenantId });
  await res.text();
  return res.status;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('SORA_MCP_MAX_SESSIONS', () => {
  test('正の整数はそのまま、未設定や不正な値は既定値の 100', () => {
    const read = (raw: string | undefined) => envInt('SORA_MCP_MAX_SESSIONS', { SORA_MCP_MAX_SESSIONS: raw });
    expect(read('50')).toBe(50);
    expect(read(' 7 ')).toBe(7);
    for (const raw of [undefined, '', '0', '-3', 'abc', '1.5', 'NaN']) {
      expect(read(raw)).toBe(100);
    }
  });

  test('環境変数 SORA_MCP_MAX_SESSIONS が上限になり、コンストラクタ引数が優先される', async () => {
    process.env.SORA_MCP_MAX_SESSIONS = '1';
    const fromEnv = newManager({ minIdleBeforeEvictMs: 60_000 });
    expect((await initialize(fromEnv)).status).toBe(200);
    expect((await initialize(fromEnv)).status).toBe(503);

    const explicit = newManager({ maxSessions: 2, minIdleBeforeEvictMs: 60_000 });
    expect((await initialize(explicit)).status).toBe(200);
    expect((await initialize(explicit)).status).toBe(200);
    expect((await initialize(explicit)).status).toBe(503);
  });
});

describe('MCP セッション数の上限', () => {
  test('直近まで使われていたセッションで満杯なら、新しい initialize は 503 と Retry-After で断り、既存は守る', async () => {
    const manager = newManager({ maxSessions: 2, minIdleBeforeEvictMs: 60_000 });
    const a = await initialize(manager);
    const b = await initialize(manager);
    expect([a.status, b.status]).toEqual([200, 200]);

    const c = await initialize(manager);
    expect(c.status).toBe(503);
    expect(c.sessionId).toBeNull();
    expect(c.retryAfter).toBe('5');
    expect(manager.getActiveSessionCount()).toBe(2);
    expect(await ping(manager, a.sessionId!)).toBe(200);
    expect(await ping(manager, b.sessionId!)).toBe(200);
    expect(getSecurityMetrics().sora_mcp_session_rejected_total).toBe(1);
  });

  test('しばらく使われていないセッションがあれば、最も古く使われたものを退避して受け入れる', async () => {
    const manager = newManager({ maxSessions: 2, minIdleBeforeEvictMs: 30 });
    const a = await initialize(manager);
    const b = await initialize(manager);
    await sleep(50);
    expect(await ping(manager, a.sessionId!)).toBe(200); // a を使う → 最も古く使われたのは b

    await sleep(50);
    const c = await initialize(manager);
    expect(c.status).toBe(200);
    expect(manager.getActiveSessionCount()).toBe(2);
    expect(await ping(manager, b.sessionId!)).toBe(404); // b が退避された
    expect(await ping(manager, a.sessionId!)).toBe(200);
    expect(await ping(manager, c.sessionId!)).toBe(200);
    expect(getSecurityMetrics().sora_mcp_session_evicted_total).toBe(1);
  });

  test('initialize を大量に送っても保持数は上限を超えない（並行でも）', async () => {
    const manager = newManager({ maxSessions: 3, minIdleBeforeEvictMs: 0 });
    const results = await Promise.all(Array.from({ length: 12 }, () => initialize(manager)));
    for (const r of results) expect([200, 503]).toContain(r.status);
    expect(results.some((r) => r.status === 200)).toBe(true);
    expect(manager.getActiveSessionCount()).toBeLessThanOrEqual(3);

    for (let i = 0; i < 10; i++) await initialize(manager);
    expect(manager.getActiveSessionCount()).toBeLessThanOrEqual(3);
  });

  test('DELETE で閉じたセッションの枠は、すぐ次の接続に使える', async () => {
    const manager = newManager({ maxSessions: 1, minIdleBeforeEvictMs: 60_000 });
    const a = await initialize(manager);
    expect((await initialize(manager)).status).toBe(503);

    const del = await manager.handleRequest(new Request('http://localhost/mcp', {
      method: 'DELETE', headers: { ...rpcHeaders, 'mcp-session-id': a.sessionId! },
    }));
    expect(del.status).toBe(200);
    expect(manager.getActiveSessionCount()).toBe(0);
    expect((await initialize(manager)).status).toBe(200);
  });

  test('上限に達していても、既存セッションへのリクエスト・セッション無しの単発リクエストは影響を受けない', async () => {
    const manager = newManager({ maxSessions: 1, minIdleBeforeEvictMs: 60_000 });
    const a = await initialize(manager);
    expect(await ping(manager, a.sessionId!)).toBe(200);

    const stateless = await manager.handleRequest(new Request('http://localhost/mcp', {
      method: 'POST', headers: rpcHeaders, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    }));
    expect(stateless.status).toBe(200);
    expect(manager.getActiveSessionCount()).toBe(1);
  });
});

describe('MCP セッション数の上限（利用者ごと）', () => {
  test('1 人の上限（全体×割合）に達した利用者の initialize は、その利用者のいちばん長く使われていないセッションを閉じて受け入れる。ほかの利用者のセッションは閉じない', async () => {
    const manager = newManager({ maxSessions: 10, tenantSharePercent: 20, minIdleBeforeEvictMs: 60_000 }); // 1 人 2 個
    const bob = await initialize(manager, 'name:bob');
    const a1 = await initialize(manager, 'name:alice');
    await sleep(5);
    const a2 = await initialize(manager, 'name:alice');
    await sleep(5);
    expect(await ping(manager, a1.sessionId!, 'name:alice')).toBe(200); // a1 を使う → いちばん長く使われていないのは a2
    await sleep(5);

    const a3 = await initialize(manager, 'name:alice');
    expect(a3.status).toBe(200);
    expect(await ping(manager, a2.sessionId!, 'name:alice')).toBe(404);
    expect(await ping(manager, a1.sessionId!, 'name:alice')).toBe(200);
    expect(await ping(manager, a3.sessionId!, 'name:alice')).toBe(200);
    expect(await ping(manager, bob.sessionId!, 'name:bob')).toBe(200);
    expect(manager.getActiveSessionCount()).toBe(3);
    expect(getSecurityMetrics().sora_mcp_session_tenant_limit_total).toBe(1);
    expect(getSecurityMetrics().sora_mcp_session_evicted_total ?? 0).toBe(0);
  });

  test('1 人の initialize を並行に大量に送っても、その利用者のセッションは上限を超えない。ほかの利用者は作れる', async () => {
    const manager = newManager({ maxSessions: 20, tenantSharePercent: 10, minIdleBeforeEvictMs: 60_000 }); // 1 人 2 個
    const results = await Promise.all(Array.from({ length: 10 }, () => initialize(manager, 'name:alice')));
    // 作成中の自分の分で埋まっていれば、その利用者だけを 429 で断る（全体の 503 ではない）
    for (const r of results) expect([200, 429]).toContain(r.status);
    expect(manager.getActiveSessionCount()).toBeLessThanOrEqual(2);
    expect((await initialize(manager, 'name:bob')).status).toBe(200);
  });

  test('割合は、水準の表から読む: strict は 10%（ここでは全体 20 個で 1 人 2 個）、standard は利用者ごとの上限なし', async () => {
    for (const [level, firstAlive] of [['strict', 404], ['standard', 200]] as const) {
      await withEnv({ SORA_ISOLATION: level }, async () => {
        const manager = newManager({ maxSessions: 20, minIdleBeforeEvictMs: 60_000 });
        const first = await initialize(manager, 'name:alice');
        await sleep(5);
        await initialize(manager, 'name:alice');
        await sleep(5);
        await initialize(manager, 'name:alice');
        expect(await ping(manager, first.sessionId!, 'name:alice')).toBe(firstAlive);
      });
    }
  });

  test('割合から決めた上限は、最低 1 個', async () => {
    const manager = newManager({ maxSessions: 5, tenantSharePercent: 1, minIdleBeforeEvictMs: 60_000 });
    const first = await initialize(manager, 'name:alice');
    const second = await initialize(manager, 'name:alice');
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await ping(manager, first.sessionId!, 'name:alice')).toBe(404);
    expect(manager.getActiveSessionCount()).toBe(1);
  });
});

describe('GET（サーバーから送る流れ）', () => {
  test('セッションなしの GET は 405 で断る（流れを開かない。セッションが無ければ、サーバーから送るものが無い）。セッションありの GET は、これまでどおり流れを開く', async () => {
    const manager = newManager({ maxSessions: 5, minIdleBeforeEvictMs: 60_000 });
    const sessionless = await manager.handleRequest(new Request('http://localhost/mcp', { method: 'GET', headers: { Accept: 'text/event-stream' } }));
    expect(sessionless.status).toBe(405);
    expect(sessionless.headers.get('allow')).toBe('POST');
    expect(sessionless.headers.get('content-type')).toContain('application/json');
    await sessionless.text();

    const opened = await initialize(manager);
    const stream = await manager.handleRequest(new Request('http://localhost/mcp', {
      method: 'GET',
      headers: { Accept: 'text/event-stream', 'mcp-session-id': opened.sessionId!, 'mcp-protocol-version': '2024-11-05' },
    }));
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    await stream.body?.cancel();
  });
});

describe('セッションなしの単発の要求の同時数（利用者ごと）', () => {
  // 単発の要求も、1 回ごとに MCP のサーバーを 1 つ作る（数 MB）。終わらない取得を並べた利用者が、メモリを使い続けられないよう、
  // 1 人の利用者が同時に動かせる数を、セッションと同じ上限（全体×割合）までにする。割合が 100%（standard）なら、上限を置かない
  let server: ReturnType<typeof Bun.serve>;
  let previousAllow: string | undefined;
  beforeAll(() => {
    previousAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch() {
        await sleep(400);
        return new Response(`<html><body><main><h1>slow</h1><p>${'本文 '.repeat(100)}</p></main></body></html>`, { headers: { 'content-type': 'text/html' } });
      },
    });
  });
  afterAll(() => {
    server.stop(true);
    if (previousAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previousAllow;
  });

  /** セッションなしで、遅いページの scrape を呼ぶ。HTTP の状態と Retry-After を返す */
  const slowCall = async (manager: McpSessionManager, tenantId: string, n: number) => {
    const res = await manager.handleRequest(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: rpcHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'scrape', arguments: { url: `http://127.0.0.1:${server.port}/p${n}?t=${encodeURIComponent(tenantId)}`, mode: 'fast' } } }),
    }), { tenantId });
    await res.text();
    return { status: res.status, retryAfter: res.headers.get('retry-after') };
  };

  test('上限（全体×割合）を超えて同時に送った要求は 429（Retry-After: 5）。ほかの利用者は通る。standard（割合 100%）は断らない', async () => {
    const strictManager = newManager({ maxSessions: 10, tenantSharePercent: 20 }); // 1 人 2 件
    const [a1, a2, a3, bob] = await Promise.all([1, 2, 3].map((n) => slowCall(strictManager, 'name:alice', n)).concat(slowCall(strictManager, 'name:bob', 4)));
    expect([a1.status, a2.status, a3.status].sort()).toEqual([200, 200, 429]);
    expect([a1, a2, a3].find((r) => r.status === 429)?.retryAfter).toBe('5');
    expect(bob.status).toBe(200);
    expect(getSecurityMetrics().sora_mcp_stateless_tenant_limit_total).toBe(1);
    expect((await slowCall(strictManager, 'name:alice', 5)).status).toBe(200); // 終われば、また動かせる

    const standardManager = newManager({ maxSessions: 2, tenantSharePercent: 100 });
    const results = await Promise.all([6, 7, 8].map((n) => slowCall(standardManager, 'name:alice', n)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
  }, 30_000);
});

describe('返し終えた応答を、セッションに残さない（SDK は、JSON で返した要求の記録を、応答の全文ごと、接続が終わるまで持ち続ける）', () => {
  test('同じセッションで何度呼んでも、応答の数が増えない', async () => {
    const manager = newManager();
    const { sessionId } = await initialize(manager);
    const held = async () => {
      await sleep(0);
      Bun.gc(true);
      return heapStats().objectTypeCounts.Response ?? 0;
    };
    await ping(manager, sessionId!);
    const before = await held();
    for (let i = 0; i < 30; i++) expect(await ping(manager, sessionId!)).toBe(200);
    expect((await held()) - before).toBeLessThan(10);
  });

  test('別の要求が先に終わっても、処理中の要求の記録は消さない（応答が届く）', async () => {
    const manager = newManager();
    const { sessionId } = await initialize(manager);
    let finish = (_: unknown) => {};
    const spy = spyOn(scraper, 'scrapeUrl').mockImplementation((() => new Promise((resolve) => { finish = resolve; })) as never);
    try {
      const slow = manager.handleRequest(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { ...rpcHeaders, 'mcp-session-id': sessionId! },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'scrape', arguments: { url: 'https://example.com/' } } }),
      }));
      while (spy.mock.calls.length === 0) await sleep(1);
      expect(await ping(manager, sessionId!)).toBe(200);
      finish({ url: 'https://example.com/', title: '遅れて届いた題名' });
      expect(await (await slow).text()).toContain('遅れて届いた題名');
    } finally {
      spy.mockRestore();
    }
  });
});
