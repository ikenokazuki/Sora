import { describe, expect, spyOn, test } from 'bun:test';
const tLive = test.skipIf(!process.env.SORA_LIVE_TESTS);
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, McpSessionManager } from './mcp.js';
import { generateOpenApiDocument } from './openapi.js';
import { app } from './index.js';
import { defaultXDetailProvider, XDetailUpstreamError, type XPostDetailProvider } from './services/x_detail.js';

function stubProvider(calls: string[]): XPostDetailProvider {
  return {
    async fetchStatus(id: string) {
      calls.push(id);
      if (id === '999') return null;
      return {
        statusId: id,
        text: '線香花火大会の公式タイムテーブル公開。18:00スタート！',
        provider: 'fxtwitter',
      };
    },
  };
}

// X の個別投稿の取得（v5.0.0 で fetch_social_post に統合。REST は /realtime/post のまま）
describe('fetch_social_post (X) contract', () => {
  test('the X post fetch is part of the core fetch_social_post, without its own tool', () => {
    const deferred = createMcpServer({ deferTools: true });
    const handles = (deferred as any)._registeredTools;
    expect(handles['fetch_social_post'].enabled).toBe(true);
    expect(Object.keys(handles).some((name) => name.endsWith('fetch_x_post'))).toBe(false);
    const all = createMcpServer({ deferTools: false });
    const names = Object.entries((all as any)._registeredTools)
      .filter(([_, handle]: [string, any]) => handle.enabled !== false)
      .map(([name]) => name);
    expect(names).toContain('fetch_social_post');
    expect(names.filter((name: string) => !name.startsWith('default.')).length).toBe(33);
  });

  test('search_tools discovers the tool by ツイート', async () => {
    const manager = new McpSessionManager();
    const initRes = await manager.handleRequest(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } },
        }),
      }),
    );
    const sessionId = initRes.headers.get('mcp-session-id')!;
    await manager.handleRequest(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId,
          'mcp-protocol-version': '2024-11-05',
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }),
    );
    const searchRes = await manager.handleRequest(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId,
          'mcp-protocol-version': '2024-11-05',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'search_tools', arguments: { query: 'ツイート' } },
        }),
      }),
    );
    expect(await searchRes.text()).toContain('fetch_social_post');
  });

  test('invocation returns verified detail and flags misses', async () => {
    const calls: string[] = [];
    const server = createMcpServer({ deferTools: false, xDetailProvider: stubProvider(calls) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'contract', version: '1' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const ok: any = await client.callTool({
        name: 'fetch_social_post',
        arguments: { statusId: '2100871827090501852' },
      });
      const parsed = JSON.parse(ok.content[0].text);
      expect(parsed.found).toBe(true);
      expect(parsed.detail.text).toContain('18:00スタート');
      expect(ok.isError).toBeUndefined();
      const missing: any = await client.callTool({ name: 'fetch_social_post', arguments: { statusId: '999' } });
      expect(missing.isError).toBe(true);
      const invalid: any = await client.callTool({ name: 'fetch_social_post', arguments: { statusId: 'abc' } });
      expect(invalid.isError).toBe(true);
      expect(calls).toEqual(['2100871827090501852', '999']);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // 以前は、FxTwitter の 503・時間切れを、REST は 404「投稿が見つかりませんでした」、MCP は "X post not found" にしていた
  test('an FxTwitter failure is an upstream error: REST 502 (retryable), MCP isError with the reason', async () => {
    const failing: XPostDetailProvider = { fetchStatus: async () => { throw new XDetailUpstreamError('FxTwitter HTTP 503'); } };
    const server = createMcpServer({ deferTools: false, xDetailProvider: failing });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'contract', version: '1' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res: any = await client.callTool({ name: 'fetch_social_post', arguments: { statusId: '2100871827090501852' } });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('FxTwitter');
      expect(res.content[0].text).not.toContain('not found');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
    const spy = spyOn(defaultXDetailProvider, 'fetchStatus').mockRejectedValue(new XDetailUpstreamError('FxTwitter HTTP 503'));
    try {
      const rest = await app.request('/realtime/post', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ statusId: '2100871827090501852' }) });
      expect(rest.status).toBe(502);
      expect(await rest.json()).toMatchObject({ code: 'SEARCH_UPSTREAM_ERROR', retryable: true });
    } finally {
      spy.mockRestore();
    }
    expect((generateOpenApiDocument() as any).paths['/realtime/post'].post.responses['502']).toBeDefined();
  });

  test('REST rejects invalid input without fetching and documents the endpoint', async () => {
    // API キーの無い構成では、プロセスで最初の要求に匿名で使える旨の案内が 1 回だけ出る（先にほかのファイルが出していれば出ない）。
    // テストの出力に混ぜず、ここで受けて確かめる
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    let warned: string[];
    try {
      for (const body of [{}, { statusId: 'abc' }, { url: 'https://example.com/x' }, 'not-json']) {
        const res = await app.request('/realtime/post', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        });
        expect(res.status).toBe(400);
      }
      warned = warn.mock.calls.map((c) => c.map(String).join(' '));
    } finally {
      warn.mockRestore();
    }
    expect(warned).toEqual(warned.length > 0 ? [expect.stringContaining('[Sora] No API key configured: anonymous access is open')] : []);
    const doc: any = generateOpenApiDocument();
    expect(doc.paths['/realtime/post'].post.responses['404']).toBeDefined();
  });

  test('REST /realtime/post follows the web module like MCP fetch_social_post (SORA_MODULES)', async () => {
    const previous = process.env.SORA_MODULES;
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    // statusId が数字でないので、どちらの設定でも取得まで進まない（外へ要求しない）
    const call = () => app.request('/realtime/post', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ statusId: 'abc' }) });
    try {
      process.env.SORA_MODULES = 'web';
      expect((await call()).status).toBe(400);
      expect(Boolean((generateOpenApiDocument() as any).paths['/realtime/post'])).toBe(true);
      process.env.SORA_MODULES = 'yahoo';
      const res = await call();
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'MODULE_DISABLED' });
      expect((generateOpenApiDocument() as any).paths['/realtime/post']).toBeUndefined();
    } finally {
      warn.mockRestore();
      if (previous === undefined) delete process.env.SORA_MODULES; else process.env.SORA_MODULES = previous;
    }
  });

  tLive(
    'fetches a post discovered by live search',
    async () => {
      const searchRes = await app.request('/realtime', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '線香花火大会', sort: 'recent', limit: 5 }),
      });
      expect(searchRes.status).toBe(200);
      const searched: any = await searchRes.json();
      const liveItems = searched.data.items;
      expect(liveItems.length).toBeGreaterThan(0);
      const target = liveItems.find((item: any) => /^\d+$/.test(item.id));
      expect(target).toBeDefined();
      const res = await app.request('/realtime/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ statusId: target.id }),
      });
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.found).toBe(true);
      expect(body.statusId).toBe(target.id);
      expect(body.detail.text.length).toBeGreaterThan(0);
    },
    55000,
  );
});
