import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createMcpServer } from '../mcp.js';

const filler = (n: number) => `<h2>沿革${n}</h2><p>${`この施設は${n}年に建てられ、地域の人に長く使われてきました。`.repeat(12)}</p>`;
const page = `<!doctype html><html><head><title>市民ホール</title></head><body><main><h1>市民ホール</h1>${[1, 2, 3, 4].map(filler).join('')}<h2>開場時間</h2><p>開場時間は17時、開演は18時です。</p></main></body></html>`;

describe('MCP の scrape・crawl_site の responseMode: evidence', () => {
  let server: ReturnType<typeof Bun.serve>;
  let url = '';
  const prev = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    server = Bun.serve({ port: 0, fetch: () => new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) });
    url = `http://127.0.0.1:${server.port}/`;
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prev;
    server.stop(true);
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const mcp = createMcpServer({ deferTools: false });
    try {
      const tool = (mcp as any)._registeredTools[name];
      const result = await tool.handler(tool.inputSchema.parse({ query: '開場時間', responseMode: 'evidence', ...args }));
      return JSON.parse(result.content[0].text);
    } finally {
      await mcp.close();
    }
  };

  test('content がハイライトのとき、同じ文の highlights を付けない（url・urls・crawl_site）', async () => {
    const pages = [
      await call('scrape', { url, noCache: true }),
      (await call('scrape', { urls: [url], noCache: true })).results[0],
      (await call('crawl_site', { url, maxPages: 1 })).pages[0],
    ];
    for (const result of pages) {
      expect(result.content).toContain('開場時間は17時');
      expect(result.content.match(/開場時間は17時/g)).toHaveLength(1);
      expect(result.highlights).toBeUndefined();
    }
  });

  test('content を返さない指定・full・verbose では、highlights を残す', async () => {
    const tables = await call('scrape', { url, noCache: true, formats: ['tables'] });
    expect(tables.content).toBeUndefined();
    expect(tables.highlights.join('\n')).toContain('開場時間は17時');
    expect((await call('scrape', { url, noCache: true, responseMode: 'full' })).highlights.join('\n')).toContain('開場時間は17時');
    expect((await call('scrape', { url, noCache: true, verbose: true })).highlights.join('\n')).toContain('開場時間は17時');
  });
});
