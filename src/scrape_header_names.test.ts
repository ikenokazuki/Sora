import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { app } from './index.js';
import { createMcpServer } from './mcp.js';

/**
 * 呼び出し側の headers の名前が HTTP の token でないもの（前後の空白・制御文字・区切りの文字など）は、取得の前に入力の誤りで断る
 * （REST は 400 の INVALID_INPUT、MCP は isError）。静的な取得の HTTP クライアントは、名前の前の空白を削って送るので、
 * Proxy-・hop-by-hop・資格情報の名前の比べ方をすり抜け、ゲートウェイ・運用者のプロキシへの資格情報の代わりに使われた
 */
let server: ReturnType<typeof Bun.serve>;
let hits = 0;
let previousAllow: string | undefined;

beforeAll(() => {
  previousAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      hits++;
      return new Response('<html><head><title>ok</title></head><body><main><h1>hello</h1><p>This page is fine and has enough words to read.</p></main></body></html>', { headers: { 'content-type': 'text/html' } });
    },
  });
});

afterAll(() => {
  server.stop(true);
  if (previousAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previousAllow;
});

const BAD_NAMES = [' Proxy-Authorization', 'Proxy-Authorization ', '\tProxy-Authorization', ' Proxy-Authorization', '\nConnection', 'X\u0001A', '', 'x(paren)', '名前'];
const post = (path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('headers の名前が HTTP の token でないときは、取得の前に断る', () => {
  test('REST の /scrape・/scrape/stream・/scrape/batch は 400 の INVALID_INPUT（宛先には何も届かない）', async () => {
    const url = `http://127.0.0.1:${server.port}/`;
    hits = 0;
    for (const name of BAD_NAMES) {
      for (const [path, body] of [
        ['/scrape', { url, mode: 'fast', noCache: true, headers: { [name]: 'Basic Zm9yZ2VkOg==' } }],
        ['/scrape/stream', { url, mode: 'fast', noCache: true, headers: { [name]: 'Basic Zm9yZ2VkOg==' } }],
        ['/scrape/batch', { urls: [url], mode: 'fast', noCache: true, headers: { [name]: 'Basic Zm9yZ2VkOg==' } }],
      ] as const) {
        const res = await post(path, body);
        expect(res.status, `${path} ${JSON.stringify(name)}`).toBe(400);
        const json = (await res.json()) as { code: string; retryable: boolean; error: string };
        expect(json.code).toBe('INVALID_INPUT');
        expect(json.retryable).toBe(false);
        expect(json.error).toContain('headers');
      }
    }
    expect(hits).toBe(0);
  });

  test('token の名前は、これまでどおり送れる', async () => {
    hits = 0;
    const res = await post('/scrape', { url: `http://127.0.0.1:${server.port}/ok`, mode: 'fast', noCache: true, headers: { 'X-Ok': '1', "x_!#$%&'*+.^`|~": '1' } });
    expect(res.status).toBe(200);
    expect(hits).toBe(1);
  });

  test('MCP の scrape（url・urls）も、入力の誤り（isError）で断る', async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = createMcpServer({ deferTools: false });
    const client = new Client({ name: 'header-names', version: '1.0.0' });
    await mcp.connect(st);
    await client.connect(ct);
    hits = 0;
    try {
      const url = `http://127.0.0.1:${server.port}/`;
      for (const args of [{ url }, { urls: [url] }]) {
        const res: any = await client.callTool({ name: 'scrape', arguments: { ...args, mode: 'fast', headers: { ' Proxy-Authorization': 'Basic Zm9yZ2VkOg==' } } });
        expect(res.isError).toBe(true);
        expect(res.content?.[0]?.text).toContain('headers');
      }
    } finally {
      await client.close();
      await mcp.close();
    }
    expect(hits).toBe(0);
  });
});
