import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { SessionRegistry, type RegistrySession } from './browser_session_registry.js';
import { ResourceBusyError } from './errors.js';
import { closeHttpSession, fetchWithSafeRedirects } from './http_fetcher.js';
import { app } from './index.js';
import { McpSessionManager } from './mcp.js';
import { within } from './test_fixtures/browser_slots.js';

/**
 * 上限のある池・登録簿が、ほかの利用者の「使っている最中」のものを閉じないことの検査（v5 の前の 5 回目の再監査。1 回目・2 回目・5 回目と同じ種類）。
 *
 * 1. 項目を外す場所を、src/**（テストを除く）の AST から全部数える: 使った時刻（last〜）の比べ・引き算（一番古いもの・使っていない時間）、
 *    入れた順の先頭（`.keys().next()`・`Array.from(x.keys())`）、trimMap の呼び出し。場所ごとに、下の SITES に、
 *    ここで動かす場面（使っている最中のものを閉じないこと）か、データだけの表で閉じるものが無い理由のどちらかを書く。
 *    新しい場所は、SITES に足すまで落ちる。何にも当たらない行も落ちる。
 * 2. 場面: 利用者 B が 1 つを使っている最中に、ほかの利用者が上限まで埋める。B のものは閉じない（ほかの利用者を 429 で断るか、使っていないものだけを外す）。
 */

const ROOT = `${import.meta.dir}/../`;

type Scenario = 'static-pool' | 'browser-session-registry' | 'mcp-sessions' | 'browser-process-pool';
/** 「ファイル 関数 :: 式の先頭」→ 場面か、閉じるものが無い理由 */
const SITES: Record<string, Scenario | { reason: string }> = {
  'src/http_fetcher.ts evictOldestHttpSessionIfNeeded :: p.lastUsed < oldest.lastUsed': 'static-pool',
  'src/browser_session_registry.ts oldestOf :: s.lastActive < oldest.lastActive': 'browser-session-registry',
  'src/mcp.ts oldestSession :: entry.lastActive < oldest.lastActive': 'mcp-sessions',
  'src/mcp.ts makeRoomForSession :: Date.now() - oldest.lastActive < this.minIdleBeforeEvictMs': 'mcp-sessions',
  'src/mcp.ts cleanupStaleSessions :: now - session.lastActive > this.sessionTtlMs': 'mcp-sessions',
  'src/browser_pool.ts closeIfIdle :: ttl - (this.now() - this.lastUse)': 'browser-process-pool',
  'src/browser_slots.ts candidates :: a[1].lastUse - b[1].lastUse': 'browser-process-pool',
  'src/security/api_keys.ts remindIfStale :: now - entry.lastReminderAt < STALE_REMINDER_MS': { reason: '警告の間隔。何も閉じない' },
  'src/services/address_store.ts touch :: this.now() - this.lastFlush > USE_FLUSH_MS': { reason: '使った時刻を DB に書く間隔。何も閉じない' },
  'src/services/country_intel/recent_context.ts buildTopics :: record.detail.retrievedAt > slot.lastSeenAt': { reason: '話題の最後の時刻の集計。何も閉じない' },
  'src/cache.ts memorySet :: memoryCache.keys().next()': { reason: 'キャッシュのデータ（読んだ人は写しを持つ）。閉じる資源は無い' },
  'src/cache.ts setToCache :: Array.from(memoryCache.keys())': { reason: '同上（キャッシュのデータ）' },
  'src/browser_cdp_transport.ts remember :: map.keys().next()': { reason: 'CDP の要求 ID の覚え。閉じる資源は無い' },
  'src/services/address_data.ts towns :: this.townCache.keys().next()': { reason: '住所データのキャッシュ（データ）' },
  'src/services/address_data.ts numbers :: this.numbersCache.keys().next()': { reason: '同上' },
  'src/services/address_data.ts mlit :: this.mlitCache.keys().next()': { reason: '同上' },
  'src/services/address_data.ts pump :: trimMap(this.servedAt': { reason: '配った時刻の覚え（データ）' },
  'src/services/address_postal.ts cityLinks :: cache.keys().next()': { reason: '郵便番号の参照先のキャッシュ（データ）' },
  'src/retrieval/yahoo_cache.ts setYahooSearchCache :: store.keys().next()': { reason: '検索結果のキャッシュ（データ）' },
  'src/http_fetcher.ts throttleDomain :: trimMap(domainLastAccess': { reason: 'ホストごとの最後の取得の時刻（データ）' },
  'src/net/precheck.ts rememberDnsValidation :: trimMap(dnsValidationCache': { reason: '名前の検査の結果のキャッシュ（データ）' },
  'src/security/tenant_budget.ts trim :: trimMap(this.spent': { reason: '利用者ごとの使った回数の記録（データ）' },
};

const COMPARE = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.MinusToken]);

function enclosingName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) return p.name.getText();
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent)) return p.parent.name.getText();
  }
  return '(top)';
}

/** 項目を外す場所（上の 3 種類）。式は、外側のものだけ（入れ子の内側は数えない） */
function evictionSites(): string[] {
  const found: string[] = [];
  for (const file of new Glob('src/**/*.ts').scanSync(ROOT)) {
    if (/\.test\.ts$|\/test_fixtures\//.test(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(ROOT + file, 'utf8'), ts.ScriptTarget.Latest, true);
    const isRecency = (node: ts.Node): boolean => {
      if (!ts.isBinaryExpression(node) || !COMPARE.has(node.operatorToken.kind)) return false;
      let hit = false;
      const look = (x: ts.Node) => {
        if (ts.isPropertyAccessExpression(x) && /^last[A-Z]/.test(x.name.text)) hit = true;
        ts.forEachChild(x, look);
      };
      look(node);
      return hit;
    };
    const keysCall = (node: ts.Node) => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'keys' && node.arguments.length === 0;
    const visit = (node: ts.Node, insideRecency: boolean) => {
      const recency = isRecency(node);
      let anchor: string | undefined;
      if (recency && !insideRecency) anchor = node.getText();
      // x.keys().next()
      else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'next' && keysCall(node.expression.expression)) anchor = node.getText();
      // Array.from(x.keys())
      else if (ts.isCallExpression(node) && node.expression.getText() === 'Array.from' && node.arguments[0] && keysCall(node.arguments[0])) anchor = node.getText();
      else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'trimMap') anchor = `trimMap(${node.arguments[0]?.getText()}`;
      if (anchor) found.push(`${file} ${enclosingName(node)} :: ${anchor.replace(/\s+/g, ' ')}`);
      ts.forEachChild(node, (child) => visit(child, insideRecency || recency));
    };
    visit(source, false);
  }
  return found;
}

describe('上限のある池・登録簿の、項目を外す場所の一覧', () => {
  test('項目を外す場所は、すべて SITES にある（場面か、閉じるものが無い理由）。SITES のどの行も、ちょうど 1 か所に当たる', () => {
    const sites = evictionSites();
    const counts = new Map<string, number>();
    for (const site of sites) {
      const key = Object.keys(SITES).find((k) => site === k || site.startsWith(k));
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    expect(sites.filter((site) => !Object.keys(SITES).some((k) => site === k || site.startsWith(k)))).toEqual([]);
    expect(Object.keys(SITES).filter((k) => counts.get(k) !== 1)).toEqual([]);
    for (const value of Object.values(SITES)) if (typeof value !== 'string') expect(value.reason.length).toBeGreaterThan(0);
  });
});

/** 止めておける応答（gate を開けるまで返さない） */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe('場面: 利用者 B が 1 つを使っている最中に、ほかの利用者が上限まで埋めても、B のものは閉じない', () => {
  const ran = new Set<Scenario>();
  afterAll(() => {
    // SITES に挙げた場面は、すべてここで動かす（動かさない場面を、表だけに書けない）
    const named = new Set(Object.values(SITES).filter((v): v is Scenario => typeof v === 'string'));
    expect([...named].filter((s) => !ran.has(s))).toEqual([]);
  });

  describe('静的な取得のセッションの池（http_fetcher.ts。全体で 50）', () => {
    const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    let server: ReturnType<typeof Bun.serve>;
    let holdB = gate();
    let holdOthers = gate();
    beforeAll(() => {
      process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === '/r1') {
            await holdB.opened;
            return new Response(null, { status: 302, headers: { Location: '/r2' } });
          }
          if (path === '/hold') await holdOthers.opened;
          return new Response('final page');
        },
      });
    });
    afterAll(async () => {
      holdB.open();
      holdOthers.open();
      server.stop(true);
      if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
    });

    test('B の転送の途中に、ほかの利用者が 60 個のホストのセッションを作っても（宛先に届かない取得でも作られる）、B の次の段は同じセッションで続く', async () => {
      ran.add('static-pool');
      holdB = gate();
      const b = fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/r1`, 10_000, 5, undefined, undefined, 'name:pool-b')
        .then(async ({ response }) => `ok ${response.status} ${await response.text()}`, (e: Error) => `error: ${e.message}`);
      await Bun.sleep(50);
      // 127.0.0.2〜61 の閉じたポート（すぐ断られる）。セッションは、宛先の検査と接続の前に作られる
      for (let i = 2; i < 62; i++) await fetchWithSafeRedirects(`http://127.0.0.${i}:1/`, 2000, 0, undefined, undefined, 'name:pool-a').catch(() => {});
      holdB.open();
      expect(await within(b, 5000)).toBe('ok 200 final page');
      await closeHttpSession('127.0.0.1', 'name:pool-b');
    }, 30_000);

    test('池の全部が使っている最中なら、新しい取得は閉じずに断る（ResourceBusyError。REST の /scrape は 429 と Retry-After）。使い終われば、また作れる', async () => {
      ran.add('static-pool');
      holdB = gate();
      holdOthers = gate();
      const status = (p: ReturnType<typeof fetchWithSafeRedirects>) => p.then(async ({ response }) => `${response.status} ${await response.text()}`, (e: Error) => `error: ${e.message}`);
      const b = status(fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/r1`, 10_000, 5, undefined, undefined, 'name:pool-b'));
      // ほかの利用者 49 人が、1 つずつ使っている最中（全体で 50）
      const others = Array.from({ length: 49 }, (_, i) => status(fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/hold`, 10_000, 0, undefined, undefined, `name:pool-hold-${i}`)));
      await Bun.sleep(300);
      const refused = await within(fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/x`, 2000, 0, undefined, undefined, 'name:pool-c').then(() => undefined, (e: unknown) => e), 5000);
      expect(refused).toBeInstanceOf(ResourceBusyError);
      const rest = await within(Promise.resolve(app.request('/scrape', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: `http://127.0.0.1:${server.port}/rest`, mode: 'fast' }) })), 5000);
      expect(rest.status).toBe(429);
      expect(rest.headers.get('retry-after')).toBeTruthy();
      holdB.open();
      holdOthers.open();
      expect(await within(b, 5000)).toBe('200 final page');
      expect(new Set(await within(Promise.all(others), 5000))).toEqual(new Set(['200 final page']));
      // 使い終わったセッションは、追い出してよい（新しい取得は作れる）
      expect((await fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/x`, 2000, 0, undefined, undefined, 'name:pool-c')).response.status).toBe(200);
      for (const tenant of ['name:pool-b', 'name:pool-c', ...Array.from({ length: 49 }, (_, i) => `name:pool-hold-${i}`)]) await closeHttpSession('127.0.0.1', tenant);
    }, 30_000);
  });

  test('ブラウザセッションの登録簿（全体の上限）: ほかの利用者は断られ、B の使用中のセッションは残る', () => {
    ran.add('browser-session-registry');
    const registry = new SessionRegistry<RegistrySession>();
    const add = (tenantId: string, id: string, inUse: number) => {
      registry.reserve(tenantId, id, { perTenant: 3, total: 3 });
      registry.commit({ id, tenantId, lastActive: Date.now() - 60_000, inUse });
    };
    add('name:b', 'b1', 1);
    add('name:a', 'a1', 0);
    add('name:a', 'a2', 0);
    expect(() => registry.reserve('name:a', 'a3', { perTenant: 3, total: 3 })).toThrow(ResourceBusyError);
    expect(registry.get('name:b', 'b1')).toBeDefined();
  });

  describe('MCP のセッション（mcp.ts）', () => {
    const managers: McpSessionManager[] = [];
    afterEach(() => {
      while (managers.length) managers.pop()!.clearAllSessions();
    });
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2024-11-05' };
    const initialize = async (manager: McpSessionManager, tenantId: string) => {
      const res = await manager.handleRequest(new Request('http://localhost/mcp', {
        method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pool-guard', version: '1' } } }),
      }), { tenantId });
      await res.text();
      return { status: res.status, id: res.headers.get('mcp-session-id') };
    };
    const call = (manager: McpSessionManager, id: string, tenantId: string) => manager.handleRequest(new Request('http://localhost/mcp', {
      method: 'POST', headers: { ...headers, 'mcp-session-id': id },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    }), { tenantId });

    test('B の要求が処理の途中なら、ほかの利用者の initialize と、期限切れの掃除は、B のセッションを閉じない', async () => {
      ran.add('mcp-sessions');
      // 使っていない時間の守り（既定 30 秒）と期限（既定 1 時間）を 0 に近くして、長い要求の途中を作る
      const manager = new McpSessionManager({ maxSessions: 2, minIdleBeforeEvictMs: 0, sessionTtlMs: 1 });
      managers.push(manager);
      const b = await initialize(manager, 'name:b');
      expect(b.status).toBe(200);
      const transport = (manager as unknown as { sessions: Map<string, { transport: { handleRequest: (...args: unknown[]) => Promise<Response> } }> }).sessions.get(b.id!)!.transport;
      const held = gate();
      const original = transport.handleRequest.bind(transport);
      const spy = spyOn(transport, 'handleRequest').mockImplementation(async (...args: unknown[]) => {
        await held.opened;
        return original(...args);
      });
      try {
        const inFlight = call(manager, b.id!, 'name:b');
        await Bun.sleep(20);
        expect((await initialize(manager, 'name:a')).status).toBe(200);
        expect((await initialize(manager, 'name:a')).status).toBe(200);
        (manager as unknown as { cleanupStaleSessions: () => void }).cleanupStaleSessions();
        held.open();
        expect((await within(inFlight, 3000)).status).toBe(200);
      } finally {
        held.open();
        spy.mockRestore();
      }
      expect((await call(manager, b.id!, 'name:b')).status).toBe(200);
    });
  });

  test('ブラウザのプロセスの池（browser_pool.ts・browser_slots.ts）: browser_pool.test.ts の場面が残っている', async () => {
    ran.add('browser-process-pool');
    const source = await Bun.file(`${import.meta.dir}/browser_pool.test.ts`).text();
    for (const title of [
      '使っているプロセス（枠を持っている・ページが開いている）は閉じない。ほかが空いていれば、そちらを閉じる',
      '閉じてよいプロセスが無ければ、ResourceBusyError（process_limit・browser）で断り、カウンターを数える。何も壊さない',
      '使っている間は、無操作の時間が過ぎても閉じない',
    ]) expect(source).toContain(`'${title}'`);
  });
});
