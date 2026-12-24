// 国の情報の報告の持ち主: 保存した報告と根拠は、保存した利用者（認証が決めた tenant）だけが読める。
// ほかの利用者には、無い contextId と同じ答え（404・空のページ）を返し、報告があるかどうかも分からないようにする
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Hono } from 'hono';
import { closeDb } from '../../db.js';
import { createMcpServer } from '../../mcp.js';
import { createIntelligenceRoutes, type IntelligenceRouteDeps } from '../../routes/intelligence.js';
import { makeDetail, minimalReport } from '../../test_fixtures/country_report.js';
import { getCountryContext, getEvidencePage, saveCountryContext } from './db.js';
import { researchCountryContext } from './report.js';

const A = 'name:alice';
const B = 'name:bob';

let directory: string;
let previousPath: string | undefined;

beforeEach(() => {
  closeDb();
  previousPath = process.env.SORA_DB_PATH;
  directory = mkdtempSync(join(tmpdir(), 'intel-owner-'));
  process.env.SORA_DB_PATH = join(directory, 'test.db');
});
afterEach(() => {
  closeDb();
  if (previousPath === undefined) delete process.env.SORA_DB_PATH;
  else process.env.SORA_DB_PATH = previousPath;
  rmSync(directory, { recursive: true, force: true });
});

describe('DB: 報告と根拠は、持ち主だけが読める', () => {
  test('持ち主には返し、ほかの利用者には、無い contextId と同じ答えを返す', () => {
    saveCountryContext(minimalReport('ctx-a'), [makeDetail(1)], { tenantId: A });

    expect(getCountryContext('ctx-a', A)?.contextId).toBe('ctx-a');
    expect(getEvidencePage('ctx-a', A).totalStored).toBe(1);
    expect(getEvidencePage('ctx-a', A, { ids: ['e-001'] }).items.map((detail) => detail.evidenceId)).toEqual(['e-001']);

    expect(getCountryContext('ctx-a', B)).toBeUndefined();
    expect(getEvidencePage('ctx-a', B)).toEqual({ ...getEvidencePage('nope', B), contextId: 'ctx-a' });
    expect(getEvidencePage('ctx-a', B, { ids: ['e-001'] })).toEqual({ contextId: 'ctx-a', items: [], totalStored: 0, missingIds: ['e-001'] });
    expect(getEvidencePage('ctx-a', B, { ids: ['e-001'] }).items).toEqual([]);
  });

  test('前の版の報告（持ち主は legacy）は、鍵なしの利用者だけが読める', () => {
    saveCountryContext(minimalReport('ctx-old'), [], { tenantId: 'legacy' });
    expect(getCountryContext('ctx-old', 'legacy')?.contextId).toBe('ctx-old');
    expect(getCountryContext('ctx-old', A)).toBeUndefined();
  });

  test('調査は、渡された持ち主で保存する（呼んでいる利用者の範囲の外でも）', async () => {
    const report = await researchCountryContext({ region: 'KR' }, { providers: [], cache: null, sourceVerifier: async (source) => source, tenantId: A });
    expect(getCountryContext(report.contextId, A)?.contextId).toBe(report.contextId);
    expect(getCountryContext(report.contextId, 'legacy')).toBeUndefined();
  });
});

describe('REST: 持ち主は、認証のミドルウェアが決めた tenant（認証のない組み立てでは legacy）', () => {
  const appFor = (tenantId: string | undefined, deps: IntelligenceRouteDeps = {}) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (tenantId) c.set('tenant', { tenantId, requestId: 'req-1', authMode: 'api_key' });
      await next();
    });
    app.route('/', createIntelligenceRoutes(deps));
    return app;
  };
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ region: 'KR' }) };

  test('POST は、認証の tenant を持ち主として、調査に渡す', async () => {
    const seen: unknown[] = [];
    const research = (async (_request: unknown, dependencies?: { tenantId?: string }) => {
      seen.push(dependencies?.tenantId);
      return minimalReport('ctx-1');
    }) as never;
    expect((await appFor(A, { research }).request('/intelligence/country', post)).status).toBe(200);
    expect((await appFor(undefined, { research }).request('/intelligence/country', post)).status).toBe(200);
    expect(seen).toEqual([A, 'legacy']);
  });

  test('GET は、持ち主には報告と根拠を返し、ほかの利用者と鍵なしには、無い contextId と同じ 404・空のページを返す', async () => {
    saveCountryContext(minimalReport('ctx-a'), [makeDetail(1)], { tenantId: A });
    const owner = appFor(A);
    expect((await owner.request('/intelligence/context/ctx-a')).status).toBe(200);
    expect(((await (await owner.request('/intelligence/context/ctx-a/evidence')).json()) as { totalStored: number }).totalStored).toBe(1);

    for (const other of [appFor(B), appFor(undefined)]) {
      const got = await other.request('/intelligence/context/ctx-a');
      const unknown = await other.request('/intelligence/context/nope');
      expect(got.status).toBe(404);
      expect(await got.json()).toEqual(await unknown.json());
      expect(await (await other.request('/intelligence/context/ctx-a/evidence?ids=e-001')).json()).toEqual({ contextId: 'ctx-a', items: [], totalStored: 0, missingIds: ['e-001'] });
    }
  });
});

describe('MCP: 持ち主は、セッションの tenant', () => {
  async function connect(tenantId: string, intelResearch?: (request: unknown, dependencies?: { tenantId?: string }) => Promise<unknown>) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({ modules: ['intel'], deferTools: false, sessionState: { activatedTools: new Set<string>(), tenantId }, ...(intelResearch ? { intelResearch } : {}) });
    const client = new Client({ name: 'intel-owner', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }
  type ToolResult = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: { contextId?: string; totalStored?: number } };

  test('get_country_context は、持ち主には返し、ほかの利用者には「見つからない」と空のページを返す', async () => {
    saveCountryContext(minimalReport('ctx-a'), [makeDetail(1)], { tenantId: A });
    const owner = await connect(A);
    const other = await connect(B);
    try {
      expect(((await owner.callTool({ name: 'get_country_context', arguments: { contextId: 'ctx-a' } })) as ToolResult).structuredContent?.contextId).toBe('ctx-a');
      expect(((await owner.callTool({ name: 'get_country_context', arguments: { contextId: 'ctx-a', part: 'evidence' } })) as ToolResult).structuredContent?.totalStored).toBe(1);

      const report = (await other.callTool({ name: 'get_country_context', arguments: { contextId: 'ctx-a' } })) as ToolResult;
      expect(report.isError).toBe(true);
      expect(report.content[0].text).toBe('Country context not found: ctx-a');
      expect(((await other.callTool({ name: 'get_country_context', arguments: { contextId: 'ctx-a', part: 'evidence' } })) as ToolResult).structuredContent?.totalStored).toBe(0);
    } finally {
      await owner.close();
      await other.close();
    }
  });

  test('research_country_context は、セッションの tenant を持ち主として、調査に渡す', async () => {
    const seen: unknown[] = [];
    const client = await connect(A, async (_request, dependencies) => {
      seen.push(dependencies?.tenantId);
      return minimalReport('ctx-1');
    });
    try {
      await client.callTool({ name: 'research_country_context', arguments: { region: 'KR' } });
      expect(seen).toEqual([A]);
    } finally {
      await client.close();
    }
  });
});
