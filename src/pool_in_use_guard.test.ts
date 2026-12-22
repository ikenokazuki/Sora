import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Glob } from 'bun';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { SessionRegistry, type RegistrySession } from './browser_session_registry.js';
import { dbGetTenantCookies } from './db.js';
import { ResourceBusyError } from './errors.js';
import { closeHttpSession, credentialScopeFor, fetchWithSafeRedirects } from './http_fetcher.js';
import { app } from './index.js';
import { McpSessionManager } from './mcp.js';
import { EgressGateway } from './net/egress_gateway.js';
import { type QueuePolicy, SimpleSemaphore } from './security/fair_queue.js';
import { limits } from './security/limits.js';
import { within } from './test_fixtures/browser_slots.js';
import { project, REPO_ROOT } from './test_fixtures/ast_calls.js';
import { runAsCaller } from './security/caller.js';
import { createProviderHttpGate } from './services/country_intel/provider_http.js';

/**
 * 上限のある池・登録簿が、ほかの利用者の「使っている最中」のものを閉じず、1 人で使い切れないことの検査（v5 の前の 5・6 回目の再監査。1 回目・2 回目・5 回目と同じ種類）。
 *
 * 1. 項目を外す場所を、src/**（テストを除く）の AST から全部数える: 使った時刻（last〜）の比べ・引き算（一番古いもの・使っていない時間）、
 *    入れた順の先頭（`.keys().next()`・`Array.from(x.keys())`）、trimMap の呼び出し。場所ごとに、下の SITES に、
 *    ここで動かす場面（使っている最中のものを閉じないこと）か、データだけの表で閉じるものが無い理由のどちらかを書く。
 *    新しい場所は、SITES に足すまで落ちる。何にも当たらない行も落ちる。
 * 2. 全体の上限（CAPS）: 長く生きる入れ物（最上位の変数・クラスの欄の Map・Set・配列）の大きさか、長く生きる数（++・+= で数える欄・変数）を、
 *    0・1 でない値と比べる場所を、型検査器（test_fixtures/ast_calls.ts）で全部数える（ローカルの const を 2 段までたどる）。場所ごとに、
 *    「A だけで上限まで取りに行くと、A は自分の割合で断られ（か待たされ）、B はまだ 1 つ取れる」場面か、利用者の池でない理由を書く。
 *    場面の行のクラスは、作る場所（new）も全部数えて INSTANCES に書く（割合はインスタンスの方針で決まるものがある）。
 * 3. 項目を閉じる・外す場所（DROPS）: 使っている数（++・-- で数える欄。名前で）を値に持つ、長く生きる Map・Set を池とみなし、
 *    その delete・clear と、値の型（クラス・interface）と値の欄の型（項目が持つセッション・プロセスなど）の close・retire などの呼び出しを数える。場所ごとに、使っている最中の扱い（場所を囲む if・先に抜ける if の条件の字 guard、
 *    動かす場面、閉じる関数の呼び出しへ forwards、理由）を書く。forwards の行は、囲む関数の呼び出し・参照（別名・値も）を、さらに数える。
 *    選び方の形（last〜・values().next()・reduce）によらず、時刻のタイマー・期限・削除が入る。
 * 4. 場面: 利用者 B が 1 つを使っている最中に、ほかの利用者が上限まで埋める。B のものは閉じない（ほかの利用者を 429 で断るか、使っていないものだけを外す）。
 *    strict では、A が自分の割合まで使っている最中なら、A の次は断られ（429）、B はまだ取れる。
 * 見ないもの: ループの上限で数を決める池（BrowserSlots.allocate の番号。プロセスの池は利用者ごとに 1 つなので、割合は要らない。browser_pool.test.ts が見る）、
 * 引数で受け取った入れ物の大きさ（trimMap の中。呼ぶ場所は SITES が数える）、値の型の名前が close・retire などでない、閉じるメソッド。
 */

const ROOT = `${import.meta.dir}/../`;

type Scenario =
  | 'static-pool'
  | 'browser-session-registry'
  | 'mcp-sessions'
  | 'browser-process-pool'
  | 'static-pool-share'
  | 'mcp-share'
  | 'registry-share'
  | 'semaphore-share'
  | 'body-share'
  | 'egress-share'
  | 'country-intel-share';
/** 「ファイル 関数 :: 式の先頭」→ 場面か、閉じるものが無い理由 */
const SITES: Record<string, Scenario | { reason: string }> = {
  'src/http_fetcher.ts oldestIdleHttpSession :: p.lastUsed < oldest.lastUsed': 'static-pool',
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

type Row = { share: Scenario } | { reason: string };
/** 全体の上限の比べ（「ファイル 関数 :: 比べの式」）→ 割合の場面か、利用者の池でない理由 */
const CAPS: Record<string, Row> = {
  'src/http_fetcher.ts evictOldestHttpSessionIfNeeded :: httpSessionPool.size + creatingOthers < MAX_HTTP_SESSIONS': { share: 'static-pool-share' },
  'src/browser_cdp_transport.ts sent :: this.#largeId >= OWN_ID_BASE': { reason: '大きい返事を許した命令に付け替える ID の折り返し（ID の番号の範囲）。池の上限でなく、何も閉じない' },
  'src/browser_cdp_transport.ts #keep :: this.#size > cdpBufferStats.highWater': { reason: '溜めた量の最大の記録（試験が読む統計）。池の上限でなく、何も閉じない' },
  'src/mcp.ts makeRoomForSession :: this.sessions.size + this.pendingInitializations >= this.maxSessions': { share: 'mcp-share' },
  'src/browser_session_registry.ts reserve :: used >= caps.total': { share: 'registry-share' },
  'src/security/fair_queue.ts canGrant :: this.current < this.max': { share: 'semaphore-share' },
  'src/security/fair_queue.ts pump :: this.current < this.max': { share: 'semaphore-share' },
  'src/security/fair_queue.ts assertRoomToWait :: this.waitingTotal >= policy.total': { reason: '待つ数の全体の上限。1 人の待つ数の上限（perTenant。どの方針でも全体より小さい）を、同じ関数の 1 行前に先に見る' },
  'src/net/body_budget.ts reserve :: this.total + n > this.totalBytes()': { share: 'body-share' },
  'src/net/egress_gateway.ts accept :: this.activeClients >= this.limits.maxConnections': { share: 'egress-share' },
  'src/net/egress_gateway.ts warnOnce :: this.warned.size >= 50': { reason: '同じ警告を 1 回だけ出すための覚え（何も閉じない・断らない）' },
  'src/cache.ts memorySet :: memoryBytes + entry.size > maxBytes': { reason: 'キャッシュのデータ（読んだ人は写しを持つ）。外しても、使っている最中のものは無く、断らない' },
  'src/cache.ts setToCache :: memoryCache.size >= MAX_CACHE_SIZE': { reason: '同上（キャッシュのデータ）' },
  'src/retrieval/yahoo_cache.ts setYahooSearchCache :: store.size >= MAX_YAHOO_SEARCH_ENTRIES': { reason: '検索結果のキャッシュ（データ）' },
  'src/services/address_data.ts towns :: this.townCache.size > TOWN_CACHE_MAX': { reason: '住所データのキャッシュ（データ）' },
  'src/services/address_data.ts numbers :: this.numbersCache.size > NUMBERS_CACHE_MAX': { reason: '同上' },
  'src/services/address_data.ts mlit :: this.mlitCache.size > NUMBERS_CACHE_MAX': { reason: '同上' },
  'src/services/address_data.ts pump :: this.running < this.config.concurrency': { reason: '住所データの構築の同時数。次の構築は、いちばん長く順番が来ていない利用者のもの（pickNext）で、1 人が待たせられる数は addressQueuePerTenant まで。構築の結果は全員で共有する' },
  'src/browser_pool.ts rotateIfWorn :: this.usageCount < MAX_BROWSER_USES': { reason: '1 つのプロセスを使った回数（入れ替えの目安）。池の上限ではない' },
  'src/browser_cdp_transport.ts #fail :: this.#ownId >= 2 ** 31 - 1': { reason: 'CDP の要求の番号の折り返し。池ではない' },
  'src/browser_cdp_transport.ts #append :: this.#size <= (this.#limit || cdpEventSettings.maxBytes)': { reason: '1 つのパイプの 1 通の大きさの上限（そのブラウザだけのもの）' },
  'src/browser_cdp_transport.ts #append :: this.#size <= this.#limit': { reason: '同上' },
  'src/child_runner.ts push :: this.length + chunk.length > this.bytes.length': { reason: '1 つの子プロセスの出力の入れ物の大きさ。池ではない' },
  'src/child_runner.ts push :: size < this.length + chunk.length': { reason: '同上' },
  'src/services/country_intel/providers/social_posts.ts run :: items.length >= SOCIAL_MAX_PER_SERVICE * SOCIAL_PLATFORMS.length': { reason: '1 回の結果の件数の上限。池ではない' },
};

/** 割合の場面の行のクラスを作る場所（「ファイル 関数 :: new クラス」）→ 割合の場面か、理由 */
const INSTANCES: Record<string, Row> = {
  'src/browser_engine.ts (top) :: new SimpleSemaphore': { share: 'semaphore-share' },
  'src/pdf.ts (top) :: new SimpleSemaphore': { share: 'semaphore-share' },
  'src/html_convert.ts (top) :: new SimpleSemaphore': { share: 'semaphore-share' },
  'src/services/hts_model.ts (top) :: new SimpleSemaphore': { share: 'semaphore-share' },
  'src/services/geocoding.ts createGeocoder :: new SimpleSemaphore': { reason: '枠は 1 つ（Nominatim は 1 秒に 1 回）。割合で 1 より小さくできない。順番は利用者を回して渡し（B は A の待ちより先）、1 人が待てる数に上限がある' },
  'src/services/yahoo.ts newQueue :: new SimpleSemaphore': { reason: '同上（Yahoo の順番は 1 つ）' },
  'src/services/country_intel/provider_http.ts newQueue :: new SimpleSemaphore': { share: 'country-intel-share' },
  'src/routes/mcp_route.ts (top) :: new McpSessionManager': { share: 'mcp-share' },
  'src/browser_session.ts (top) :: new SessionRegistry': { share: 'registry-share' },
  'src/net/body_budget.ts (top) :: new BodyBudget': { share: 'body-share' },
  'src/net/egress.ts getEgressGateway :: new EgressGateway': { share: 'egress-share' },
  'src/net/egress_test_kit.ts startGateway :: new EgressGateway': { reason: 'テストの部品（src の中だが、呼ぶのはテストだけ）' },
};

type Handling = { guard: string } | { share: Scenario } | { forwards: true } | { reason: string };
/** 池の項目を閉じる・外す場所（「ファイル 関数 :: 呼び出しの式」。同じ関数に同じ式が 2 つ以上あれば ` #n`）→ 使っている最中の扱い */
const DROPS: Record<string, Handling> = {
  // 静的な取得のセッションの池（http_fetcher.ts）
  'src/http_fetcher.ts closePooledHttpSession :: httpSessionPool.delete(pooled.key)': { forwards: true },
  'src/http_fetcher.ts refreshHttpSessionTimer :: closePooledHttpSession(pooled)': { guard: 'pooled.inUse === 0' },
  'src/http_fetcher.ts evictOldestHttpSessionIfNeeded :: closePooledHttpSession(oldest) #1': { share: 'static-pool-share' },
  'src/http_fetcher.ts evictOldestHttpSessionIfNeeded :: closePooledHttpSession(oldest) #2': { share: 'static-pool' },
  'src/http_fetcher.ts closeHttpSession :: closePooledHttpSession(pooled)': { forwards: true },
  'src/http_fetcher.ts closePooledHttpSession :: pooled.session.close()': { forwards: true },
  // Cookie の上限を超えたセッション（どの取得も次の段を送らない）を、送っている要求が無くなったときに閉じる（印を付けたときに無ければ、そのとき）。使っている取得は、次の段で池の新しいセッションに替える
  'src/http_fetcher.ts endHop :: closePooledHttpSession(pooled)': { guard: 'pooled.inFlight === 0' },
  'src/http_fetcher.ts markOverCap :: closePooledHttpSession(pooled)': { guard: 'pooled.inFlight === 0' },
  'src/http_fetcher.ts fetchWithSafeRedirects :: throwaway.close()': { reason: '取得ごとの使い捨てのセッション（池に入らない。この取得だけが使う）を、取得の終わりに閉じる' },
  // MCP のセッション（mcp.ts）
  'src/mcp.ts closeSession :: this.sessions.delete(id)': { forwards: true },
  'src/mcp.ts closeSession :: this.sessions.get(id)?.transport.close()': { forwards: true },
  'src/mcp.ts makeRoomForSession :: this.closeSession(oldest.id) #1': { share: 'mcp-sessions' },
  'src/mcp.ts makeRoomForSession :: this.closeSession(oldest.id) #2': { share: 'mcp-sessions' },
  'src/mcp.ts onsessionclosed :: this.sessions.delete(closedSessionId)': { reason: 'クライアントが自分のセッションを閉じた（DELETE）。持ち主の操作' },
  'src/mcp.ts cleanupStaleSessions :: this.sessions.delete(id)': { guard: 'session.inFlight === 0' },
  'src/mcp.ts cleanupStaleSessions :: session.transport.close()': { guard: 'session.inFlight === 0' },
  'src/mcp.ts clearAllSessions :: this.sessions.clear()': { forwards: true },
  'src/mcp.ts clearAllSessions :: session.transport.close()': { forwards: true },
  // ブラウザセッションの登録簿（browser_session_registry.ts・browser_session.ts）
  'src/browser_session_registry.ts reserve :: this.sessions.delete(sessionKey(evicted.tenantId, evicted.id))': { share: 'registry-share' },
  'src/browser_session_registry.ts remove :: this.sessions.delete(key)': { forwards: true },
  'src/browser_session.ts closeBrowserSession :: sessionRegistry.remove(tenantId, sessionId)': { forwards: true },
  'src/browser_session.ts refreshSessionTimer :: closeBrowserSession(session.id, session.tenantId)': { guard: 'session.inUse > 0' },
  'src/browser_session.ts closeAllBrowserSessions :: closeBrowserSession(s.id, s.tenantId)': { forwards: true },
  'src/index.ts gracefulShutdown :: closeAllBrowserSessions()': { reason: 'サーバーを止めるとき（全部を閉じる）' },
  'src/browser_session.ts handleBrowserSessionAction :: closeBrowserSession(options.sessionId, options.tenantId)': { reason: '持ち主が、自分のセッションを閉じる要求（closeSession。持ち主を確かめたあと）' },
  'src/browser_session.ts handleBrowserSessionAction :: closeBrowserSession(existing.id, tenantId)': { guard: 'existing.inUse === 0' },
  'src/browser_session.ts handleBrowserSessionAction :: closeBrowserSession(session.id, session.tenantId)': { reason: '持ち主の closeSession。この呼び出しが、抽出まで済ませてから閉じる' },
  'src/browser_session.ts handleBrowserSessionAction :: closeBrowserSession(created.id, created.tenantId)': { guard: 'created.inUse === 0' },
  'src/browser_session.ts closeHung :: closeBrowserSession(session.id, session.tenantId)': { reason: 'この呼び出しが使っているセッションが、時間の上限を超えた（使っているのは、この呼び出し自身）' },
  // ブラウザのプロセスの池（browser_pool.ts・browser_engine.ts）
  'src/browser_pool.ts release :: this.handles.delete(handle.key)': { forwards: true },
  'src/browser_pool.ts step :: this.release(released)': { reason: 'プロセスが終わったあとの知らせ（onReleased）。閉じ始めるのは、下の retire の行' },
  'src/browser_pool.ts closeIfIdle :: this.retire() #1': { guard: '!browser' },
  'src/browser_pool.ts closeIfIdle :: this.retire() #2': { guard: '!idle' },
  'src/browser_pool.ts closeIfIdle :: this.close()': { guard: '!idle' },
  'src/browser_pool.ts rotateIfWorn :: this.retire()': { guard: '!idle' },
  'src/browser_pool.ts rotateIfWorn :: this.close()': { guard: '!idle' },
  'src/browser_pool.ts retire :: this.close()': { reason: 'retire の中（retire を呼ぶ場所は、それぞれの行が扱う）' },
  'src/browser_pool.ts closeBrowser :: browser.close()': { reason: 'closeBrowser の中（呼ぶのは close と、起動の途中で役目を終えたとき〔受け取る取得はまだ無い〕。close を呼ぶ場所は、それぞれの行が扱う）' },
  'src/browser_pool.ts step :: existing.retire()': { guard: 'existing && !existing.retired' },
  'src/browser_pool.ts step :: victim.retire()': { share: 'browser-process-pool' },
  'src/browser_pool.ts closeAll :: handle.retire()': { forwards: true },
  'src/browser_engine.ts closeSharedBrowser :: browserPool.closeAll()': { forwards: true },
  'src/browser_engine.ts closeSharedBrowser :: sharedBrowser.close()': { forwards: true },
  'src/index.ts gracefulShutdown :: closeSharedBrowser()': { reason: 'サーバーを止めるとき（全部を閉じる）' },
  'src/browser_startup.ts realBrowserDeps :: closeSharedBrowser': { reason: 'strict の起動の確かめ（要求を受ける前）で、確かめに使ったブラウザを閉じる（verifyStrictBrowser の deps.closeAll）' },
  'src/services/social/transport.ts openWeiboSession :: closeSharedBrowser': { reason: '参照するだけで呼ばない（void の式）' },
  'src/security/api_keys.ts resetApiKeyStoreCache :: watched.clear()': { reason: '鍵のファイルの覚えを捨てる（テスト用。閉じる資源は無い）' },
  // 出口のゲートウェイの、混雑の断りの見張り（net/egress_gateway.ts）
  'src/net/egress_gateway.ts watchBusyRefusals :: this.busyWatches.delete(owner)': { reason: '混雑の断りを数える見張りの覚え。閉じる資源は無い' },
};

const CAP_COMPARE = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken]);
const squash = (text: string) => text.replace(/\s+/g, ' ');
/** 長く生きる宣言（最上位の変数・クラスの欄・コンストラクターの欄の引数） */
const longLived = (d: ts.Node | undefined): boolean =>
  !!d && (ts.isPropertyDeclaration(d) || (ts.isParameter(d) && ts.isConstructorDeclaration(d.parent) && !!ts.getModifiers(d)?.length)
    || (ts.isVariableDeclaration(d) && ts.isVariableStatement(d.parent.parent) && ts.isSourceFile(d.parent.parent.parent)));
const isCounterWrite = (n: ts.Node): ts.Expression | undefined => {
  if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) return n.operand;
  if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken || n.operatorToken.kind === ts.SyntaxKind.MinusEqualsToken)) return n.left;
  return undefined;
};

/** src の木を全部たどる（組のファイルだけ） */
function eachNode(visit: (n: ts.Node, file: string) => void): void {
  const p = project();
  for (const file of p.files) {
    const walk = (n: ts.Node) => {
      visit(n, file);
      ts.forEachChild(n, walk);
    };
    walk(p.program.getSourceFile(`${REPO_ROOT}/${file}`)!);
  }
}

/** 名前のある、いちばん内の関数と、その名前（test_fixtures/ast_calls.ts の enclosingName と同じ。名前の無いコールバックは飛ばす） */
function enclosing(node: ts.Node): { name: string; decl?: ts.Node } {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && p.name) return { name: p.name.getText(), decl: p };
    if (ts.isConstructorDeclaration(p)) return { name: 'constructor', decl: p };
    if (ts.isPropertyDeclaration(p)) return { name: p.name.getText(), decl: p };
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && (ts.isVariableDeclaration(p.parent) || ts.isPropertyAssignment(p.parent))) return { name: p.parent.name.getText(), decl: p.parent };
  }
  return { name: '(top)' };
}

/** 全体の上限の比べ。CAPS の鍵と、比べの節 */
function capSites(): Array<{ key: string; node: ts.Node }> {
  const { checker } = project();
  const declOf = (e: ts.Node) => checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e)?.declarations?.[0];
  const counters = new Set<ts.Node>();
  eachNode((n) => {
    const target = isCounterWrite(n);
    if (target && (ts.isIdentifier(target) || ts.isPropertyAccessExpression(target)) && longLived(declOf(target))) counters.add(declOf(target)!);
  });
  /** 長く生きる入れ物の大きさか、長く生きる数を測る式か（ローカルの const は、初期化の式を 2 段までたどる） */
  const measures = (x: ts.Node, depth: number): boolean => {
    if (ts.isPropertyAccessExpression(x) && (x.name.text === 'size' || x.name.text === 'length')) {
      const type = checker.getTypeAtLocation(x.expression);
      const name = type.getSymbol()?.getName();
      if ((name === 'Map' || name === 'Set' || checker.isArrayType(type)) && longLived(declOf(x.expression))) return true;
    }
    if (ts.isIdentifier(x) || ts.isPropertyAccessExpression(x)) {
      const d = declOf(x);
      if (d && counters.has(d)) return true;
      if (d && depth < 2 && ts.isVariableDeclaration(d) && !longLived(d) && d.initializer && measures(d.initializer, depth + 1)) return true;
    }
    return ts.forEachChild(x, (c) => (measures(c, depth) ? true : undefined)) ?? false;
  };
  const out: Array<{ key: string; node: ts.Node }> = [];
  eachNode((n, file) => {
    if (!ts.isBinaryExpression(n) || !CAP_COMPARE.has(n.operatorToken.kind)) return;
    if ([n.left, n.right].some((side) => ts.isNumericLiteral(side) && Number(side.text) <= 1)) return;
    if (measures(n, 0)) out.push({ key: `${file} ${enclosing(n).name} :: ${squash(n.getText())}`, node: n });
  });
  return out;
}

/** 割合の場面の行（CAPS）のクラスを作る場所。INSTANCES の鍵と、new の節 */
function instanceSites(): Array<{ key: string; node: ts.Node }> {
  const p = project();
  const classes = new Map<string, string>();
  for (const { key, node } of capSites()) {
    const row = CAPS[key];
    if (!row || !('share' in row)) continue;
    for (let c: ts.Node | undefined = node.parent; c; c = c.parent) {
      if (ts.isClassDeclaration(c) && c.name) {
        classes.set(c.name.text, key.split(' ')[0]);
        break;
      }
    }
  }
  return [...classes].flatMap(([name, file]) => p.references({ file, name }).map((s) => ({ key: `${s.at} :: ${s.kind} ${name}`, node: s.node })));
}

/** 場所を囲む if・先に抜ける if・三項・&&・|| の条件の字（名前のある関数まで） */
function guardTexts(node: ts.Node): string[] {
  const texts: string[] = [];
  const exits = (s: ts.Statement): boolean =>
    ts.isReturnStatement(s) || ts.isContinueStatement(s) || ts.isBreakStatement(s) || ts.isThrowStatement(s) || (ts.isBlock(s) && s.statements.length > 0 && exits(s.statements.at(-1)!));
  const stop = enclosing(node).decl;
  let child: ts.Node = node;
  for (let a: ts.Node | undefined = node.parent; a && a !== stop; child = a, a = a.parent) {
    if (ts.isIfStatement(a) && child !== a.expression) texts.push(a.expression.getText());
    if (ts.isConditionalExpression(a) && child !== a.condition) texts.push(a.condition.getText());
    if (ts.isBinaryExpression(a) && child === a.right && (a.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || a.operatorToken.kind === ts.SyntaxKind.BarBarToken)) texts.push(a.left.getText());
    if (ts.isBlock(a) || ts.isSourceFile(a) || ts.isCaseClause(a)) {
      for (const st of a.statements) {
        if (st === child) break;
        if (ts.isIfStatement(st) && exits(st.thenStatement)) texts.push(st.expression.getText());
      }
    }
  }
  return texts.map(squash);
}

/** 池の項目を閉じる・外す場所（DROPS の鍵と、呼び出しの節）。forwards の行は、囲む関数の呼び出し・参照も、たどって返す */
function dropSites(): Array<{ key: string; node: ts.Node }> {
  const p = project();
  const { checker } = p;
  const declOf = (e: ts.Node) => checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e)?.declarations?.[0];
  // 使っている数の名前（++・-- で書く欄の名前）
  const counterNames = new Set<string>();
  eachNode((n) => {
    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) && ts.isPropertyAccessExpression(n.operand)) {
      counterNames.add(n.operand.name.text);
    }
  });
  /** 値の型が、使っている数の欄を持つ Map・Set（長く生きるもの）の宣言と、値の型 */
  const poolValue = (receiver: ts.Expression): ts.Type | undefined => {
    const type = checker.getTypeAtLocation(receiver);
    const name = type.getSymbol()?.getName();
    if ((name !== 'Map' && name !== 'Set') || !longLived(declOf(receiver))) return undefined;
    const value = checker.getTypeArguments(type as ts.TypeReference).at(-1);
    if (!value) return undefined;
    return checker.getPropertiesOfType(checker.getApparentType(value)).some((s) => counterNames.has(s.name)) ? value : undefined;
  };
  const found: Array<{ base: string; node: ts.Node }> = [];
  const add = (node: ts.Node, text: string) => found.push({ base: `${node.getSourceFile().fileName.slice(REPO_ROOT.length + 1)} ${enclosing(node).name} :: ${squash(text)}`, node });
  const valueClasses = new Set<ts.Node>();
  /** 型（合併は 1 つずつ。undefined・null を除く）を宣言したクラス・interface */
  const ownersOf = (type: ts.Type): ts.Node[] => {
    const t = checker.getNonNullableType(type);
    return (t.isUnion() ? t.types : [t]).flatMap((x) => (checker.getApparentType(x).getSymbol()?.declarations ?? []).filter((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d)));
  };
  for (const m of p.methodCalls(['delete', 'clear'])) {
    if (m.kind === 'value' || !ts.isCallExpression(m.node)) continue;
    const callee = m.node.expression;
    if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) continue;
    const value = poolValue(callee.expression);
    if (!value) continue;
    add(m.node, m.text);
    // 値の型（クラス・interface）と、値の欄の型（池の項目が持つセッション・プロセスなど。interface でも）
    for (const d of ownersOf(value)) valueClasses.add(d);
    for (const prop of checker.getPropertiesOfType(checker.getApparentType(value))) {
      const decl = prop.valueDeclaration ?? prop.declarations?.[0];
      if (decl) for (const d of ownersOf(checker.getTypeOfSymbolAtLocation(prop, decl))) valueClasses.add(d);
    }
  }
  // 値の型・値の欄の型（クラス・interface）の、閉じるメソッドの呼び出し
  for (const m of p.methodCalls(['close', 'retire', 'dispose', 'destroy', 'kill', 'terminate', 'shutdown', 'stop'])) {
    const callee = ts.isCallExpression(m.node) ? m.node.expression : m.node;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isElementAccessExpression(callee) ? callee.argumentExpression : undefined;
    const decl = name && checker.getSymbolAtLocation(name)?.declarations?.[0];
    if (decl?.parent && valueClasses.has(decl.parent)) add(m.node, m.text);
  }
  // forwards の行: 囲む関数を呼ぶ・参照する場所を、さらに数える
  const visited = new Set<ts.Node>();
  for (let i = 0; i < found.length; i++) {
    const keyOf = (j: number) => {
      const same = found.filter((f) => f.base === found[j].base);
      return same.length > 1 ? `${found[j].base} #${same.indexOf(found[j]) + 1}` : found[j].base;
    };
    const row = DROPS[keyOf(i)];
    if (!row || !('forwards' in row)) continue;
    const { name, decl } = enclosing(found[i].node);
    if (!decl || visited.has(decl)) continue;
    visited.add(decl);
    const file = decl.getSourceFile().fileName.slice(REPO_ROOT.length + 1);
    const sites = ts.isMethodDeclaration(decl)
      ? p.methodCalls([name]).filter((m) => {
          const callee = ts.isCallExpression(m.node) ? m.node.expression : m.node;
          const key = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isElementAccessExpression(callee) ? callee.argumentExpression : undefined;
          return m.kind === 'computed' || (key !== undefined && checker.getSymbolAtLocation(key)?.declarations?.includes(decl));
        })
      : p.references({ file, name });
    for (const s of sites) add(s.node, s.text);
  }
  return found.map((f) => {
    const same = found.filter((g) => g.base === f.base);
    return { key: same.length > 1 ? `${f.base} #${same.indexOf(f) + 1}` : f.base, node: f.node };
  });
}

/** 表と、数えた場所が合っているか（知らない場所・当たらない行・2 回以上当たる行） */
function tableProblems(table: Record<string, unknown>, sites: Array<{ key: string }>): string[] {
  const counts = new Map<string, number>();
  for (const s of sites) counts.set(s.key, (counts.get(s.key) ?? 0) + 1);
  return [
    ...[...counts.keys()].filter((k) => !(k in table)).map((k) => `表に無い: ${k}`),
    ...Object.keys(table).filter((k) => counts.get(k) !== 1).map((k) => `当たらない・2 回以上: ${k}（${counts.get(k) ?? 0} 回）`),
  ];
}

/** 表が場面を挙げた行（場面のテストが、どれも動いたかを確かめる） */
const NAMED = new Set<Scenario>([
  ...[...Object.values(CAPS), ...Object.values(INSTANCES), ...Object.values(DROPS)].flatMap((r) => ('share' in r ? [r.share] : [])),
]);

/** 型検査器の組を作る試験（最初の 1 つが組を作る。ふだん 2〜4 秒、負荷の高いときに 10 倍ほど）の上限 */
const AST_TIMEOUT_MS = 120_000;

describe('全体の上限と、項目を閉じる場所の一覧（型検査器で数える）', () => {
  test('全体の上限の比べは、すべて CAPS にある（割合の場面か理由）。CAPS のどの行も、ちょうど 1 か所に当たる', () => {
    expect(tableProblems(CAPS, capSites())).toEqual([]);
  }, AST_TIMEOUT_MS);

  test('割合の場面の行のクラスを作る場所は、すべて INSTANCES にある', () => {
    expect(tableProblems(INSTANCES, instanceSites())).toEqual([]);
  }, AST_TIMEOUT_MS);

  test('池の項目を閉じる・外す場所は、すべて DROPS にある。guard の行は、その条件の字が、場所を囲む if・先に抜ける if にある', () => {
    const sites = dropSites();
    const problems = tableProblems(DROPS, sites);
    for (const { key, node } of sites) {
      const row = DROPS[key];
      if (row && 'guard' in row && !guardTexts(node).some((t) => t.includes(row.guard))) problems.push(`guard が無い: ${key}（${row.guard}。見つけた条件: ${JSON.stringify(guardTexts(node))}）`);
      if (row && 'reason' in row && !row.reason) problems.push(`理由が空: ${key}`);
    }
    expect(problems).toEqual([]);
  }, AST_TIMEOUT_MS);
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
    // 表（SITES・CAPS・INSTANCES・DROPS）に挙げた場面は、すべてここで動かす（動かさない場面を、表だけに書けない）
    const named = new Set([...Object.values(SITES).filter((v): v is Scenario => typeof v === 'string'), ...NAMED]);
    expect([...named].filter((s) => !ran.has(s))).toEqual([]);
  });
  const prevIsolation = process.env.SORA_ISOLATION;
  afterEach(() => {
    if (prevIsolation === undefined) delete process.env.SORA_ISOLATION;
    else process.env.SORA_ISOLATION = prevIsolation;
  });

  describe('静的な取得のセッションの池（http_fetcher.ts。全体で 50）', () => {
    const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    let server: ReturnType<typeof Bun.serve>;
    let holdB = gate();
    let holdOthers = gate();
    /** 止めた要求（/r1・/hold）が届いた数。届いた取得は、セッションを使っている最中（決まった時間を待たずに、これを待つ。負荷が高くても同じに動く） */
    let arrivals = 0;
    const arrived = async (n: number) => {
      for (const end = Date.now() + 60_000; arrivals < n && Date.now() < end;) await Bun.sleep(10);
      expect(arrivals).toBe(n);
    };
    beforeAll(() => {
      process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === '/r1') {
            arrivals++;
            await holdB.opened;
            return new Response(null, { status: 302, headers: { Location: '/r2' } });
          }
          if (path === '/hold') {
            arrivals++;
            await holdOthers.opened;
          }
          // 閉じたセッションは、受けた Cookie を保存する（閉じたかどうかを、保存した行で見る）
          if (path === '/quick') return new Response('final page', { headers: { 'Set-Cookie': 'q=1; Path=/' } });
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
      arrivals = 0;
      const b = fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/r1`, 60_000, 5, undefined, undefined, 'name:pool-b')
        .then(async ({ response }) => `ok ${response.status} ${await response.text()}`, (e: Error) => `error: ${e.message}`);
      await arrived(1);
      // 127.0.0.2〜61 の閉じたポート（すぐ断られる）。セッションは、宛先の検査と接続の前に作られる
      for (let i = 2; i < 62; i++) await fetchWithSafeRedirects(`http://127.0.0.${i}:1/`, 2000, 0, undefined, undefined, 'name:pool-a').catch(() => {});
      holdB.open();
      expect(await within(b, 20_000)).toBe('ok 200 final page');
      await closeHttpSession('127.0.0.1', 'name:pool-b');
      for (let i = 2; i < 62; i++) await closeHttpSession(`127.0.0.${i}`, 'name:pool-a');
    }, 120_000);

    test('池の全部が使っている最中なら、新しい取得は閉じずに断る（ResourceBusyError。REST の /scrape は 429 と Retry-After）。使い終われば、また作れる', async () => {
      ran.add('static-pool');
      holdB = gate();
      holdOthers = gate();
      const status = (p: ReturnType<typeof fetchWithSafeRedirects>) => p.then(async ({ response }) => `${response.status} ${await response.text()}`, (e: Error) => `error: ${e.message}`);
      arrivals = 0;
      const b = status(fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/r1`, 60_000, 5, undefined, undefined, 'name:pool-b'));
      // ほかの利用者 49 人が、1 つずつ使っている最中（全体で 50）
      const others = Array.from({ length: 49 }, (_, i) => status(fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/hold`, 60_000, 0, undefined, undefined, `name:pool-hold-${i}`)));
      try {
        await arrived(50);
        const refused = await within(fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/x`, 20_000, 0, undefined, undefined, 'name:pool-c').then(() => undefined, (e: unknown) => e), 20_000);
        expect(refused).toBeInstanceOf(ResourceBusyError);
        const rest = await within(Promise.resolve(app.request('/scrape', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: `http://127.0.0.1:${server.port}/rest`, mode: 'fast' }) })), 20_000);
        expect(rest.status).toBe(429);
        expect(rest.headers.get('retry-after')).toBeTruthy();
      } finally {
        holdB.open();
        holdOthers.open();
      }
      expect(await within(b, 20_000)).toBe('200 final page');
      expect(new Set(await within(Promise.all(others), 20_000))).toEqual(new Set(['200 final page']));
      // 使い終わったセッションは、追い出してよい（新しい取得は作れる）
      expect((await fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/x`, 20_000, 0, undefined, undefined, 'name:pool-c')).response.status).toBe(200);
      for (const tenant of ['name:pool-b', 'name:pool-c', ...Array.from({ length: 49 }, (_, i) => `name:pool-hold-${i}`)]) await closeHttpSession('127.0.0.1', tenant);
    }, 120_000);

    test('strict: 1 人（認証の無い REST の legacy）が自分の割合まで使っている最中なら、その人の次の取得は 429。ほかの利用者は、まだ取れる', async () => {
      ran.add('static-pool-share');
      process.env.SORA_ISOLATION = 'strict';
      holdOthers = gate();
      const share = Math.floor((50 * limits().staticSessionTenantSharePercent) / 100);
      expect(share).toBeGreaterThan(0);
      expect(share).toBeLessThan(50);
      // 呼び出し側の Cookie が違えば、池のキーが分かれる（宛先は 1 つで足りる）
      const cookies = Array.from({ length: share }, (_, i) => [{ name: 'k', value: String(i), domain: '127.0.0.1', path: '/' }]);
      const status = (p: ReturnType<typeof fetchWithSafeRedirects>) => p.then(async ({ response }) => `${response.status} ${await response.text()}`, (e: Error) => `error: ${e.message}`);
      arrivals = 0;
      const a = cookies.map((c) => status(fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/hold`, 60_000, 0, undefined, c, 'legacy')));
      try {
        await arrived(share);
        const rest = await within(Promise.resolve(app.request('/scrape', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: `http://127.0.0.1:${server.port}/share-a`, mode: 'fast' }) })), 20_000);
        expect(rest.status).toBe(429);
        expect(rest.headers.get('retry-after')).toBeTruthy();
        const b = await within(fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/share-b`, 20_000, 0, undefined, undefined, 'name:share-b'), 20_000);
        expect(b.response.status).toBe(200);
        await b.response.text();
      } finally {
        holdOthers.open();
      }
      expect(new Set(await within(Promise.all(a), 20_000))).toEqual(new Set(['200 final page']));
      for (const c of cookies) await closeHttpSession('127.0.0.1', 'legacy', credentialScopeFor(undefined, c));
      await closeHttpSession('127.0.0.1', 'legacy');
      await closeHttpSession('127.0.0.1', 'name:share-b');
    }, 120_000);

    test('strict: 池が全体で満杯（ほかは全部使っている最中）で、A が割合の分を持ち 1 つだけ使っていないとき、A の次の取得は、それを閉じて空いた枠で通る。ほかの利用者の使っていないものは閉じない', async () => {
      ran.add('static-pool-share');
      process.env.SORA_ISOLATION = 'strict';
      holdOthers = gate();
      arrivals = 0;
      const share = Math.floor((50 * limits().staticSessionTenantSharePercent) / 100);
      const ck = (tenant: string, i: number) => [{ name: 'k', value: `${tenant}-${i}`, domain: '127.0.0.1', path: '/' }];
      const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
      // 使っている最中: ほかの利用者（1 人は割合まで）で 50 - 割合 - 1 個、A で 割合 - 1 個。使っていない: A と C の 1 つずつ（全体で 50）
      const held: Array<[string, number]> = [];
      for (let i = 0; i < 50 - share - 1; i++) held.push([`name:fill-${Math.floor(i / share)}`, i % share]);
      for (let i = 0; i < share - 1; i++) held.push(['name:share-a', i]);
      const holding = held.map(([t, i]) => fetchWithSafeRedirects(url('/hold'), 60_000, 0, undefined, ck(t, i), t).then(({ response }) => response.text(), (e: Error) => `error: ${e.message}`));
      let next = '';
      try {
        await arrived(held.length);
        await (await fetchWithSafeRedirects(url('/quick'), 20_000, 0, undefined, ck('name:share-a', 99), 'name:share-a')).response.text();
        await (await fetchWithSafeRedirects(url('/quick'), 20_000, 0, undefined, undefined, 'name:share-c')).response.text();
        next = await within(fetchWithSafeRedirects(url('/next'), 20_000, 0, undefined, ck('name:share-a', 100), 'name:share-a')
          .then(async ({ response }) => `${response.status} ${await response.text()}`, (e: Error) => `${e.constructor.name}: ${e.message}`), 20_000);
      } finally {
        holdOthers.open();
      }
      expect(next).toBe('200 final page');
      // C の使っていないセッションは、まだ閉じていない（閉じると、受けた Cookie q を行に保存する）
      expect(dbGetTenantCookies('name:share-c', '127.0.0.1')).toBeUndefined();
      expect(new Set(await within(Promise.all(holding), 20_000))).toEqual(new Set(['final page']));
      for (const [t, i] of [...held, ['name:share-a', 99], ['name:share-a', 100]] as Array<[string, number]>) await closeHttpSession('127.0.0.1', t, credentialScopeFor(undefined, ck(t, i)));
      await closeHttpSession('127.0.0.1', 'name:share-c');
      expect(dbGetTenantCookies('name:share-c', '127.0.0.1')?.map((c) => `${c.name}=${c.value}`)).toEqual(['q=1']);
    }, 120_000);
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

  test('strict のブラウザセッションの登録簿: A が自分の上限まで使っている最中なら、A の次は断られ（ResourceBusyError）、B はまだ作れる', () => {
    ran.add('registry-share');
    process.env.SORA_ISOLATION = 'strict';
    const lim = limits();
    const caps = { perTenant: lim.browserSessionsPerTenant, total: lim.browserSessionsTotal };
    expect(caps.perTenant).toBeLessThan(caps.total);
    const registry = new SessionRegistry<RegistrySession>();
    for (let i = 0; i < caps.perTenant; i++) {
      registry.reserve('name:a', `a${i}`, caps);
      registry.commit({ id: `a${i}`, tenantId: 'name:a', lastActive: Date.now() - 60_000, inUse: 1 });
    }
    expect(() => registry.reserve('name:a', 'a-next', caps)).toThrow(ResourceBusyError);
    expect(registry.reserve('name:b', 'b1', caps)).toBeUndefined();
    registry.cancel('name:b', 'b1');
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

    test('strict: A のセッションが自分の割合まであり、全部が処理の途中なら、A の initialize は 429（Retry-After）。B の initialize は通る', async () => {
      ran.add('mcp-share');
      process.env.SORA_ISOLATION = 'strict';
      const maxSessions = 10;
      const manager = new McpSessionManager({ maxSessions, minIdleBeforeEvictMs: 0 });
      managers.push(manager);
      const perTenant = Math.max(1, Math.floor((maxSessions * limits().mcpSessionTenantSharePercent) / 100));
      expect(perTenant).toBeLessThan(maxSessions);
      const held = gate();
      const spies: Array<{ mockRestore: () => void }> = [];
      const inFlight: Array<Promise<Response>> = [];
      try {
        for (let i = 0; i < perTenant; i++) {
          const a = await initialize(manager, 'name:a');
          expect(a.status).toBe(200);
          const transport = (manager as unknown as { sessions: Map<string, { transport: { handleRequest: (...args: unknown[]) => Promise<Response> } }> }).sessions.get(a.id!)!.transport;
          const original = transport.handleRequest.bind(transport);
          spies.push(spyOn(transport, 'handleRequest').mockImplementation(async (...args: unknown[]) => {
            await held.opened;
            return original(...args);
          }));
          inFlight.push(call(manager, a.id!, 'name:a'));
        }
        await Bun.sleep(20);
        const refused = await manager.handleRequest(new Request('http://localhost/mcp', {
          method: 'POST', headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pool-guard', version: '1' } } }),
        }), { tenantId: 'name:a' });
        expect(refused.status).toBe(429);
        expect(refused.headers.get('retry-after')).toBe('5');
        await refused.text();
        expect((await initialize(manager, 'name:b')).status).toBe(200);
        held.open();
        for (const res of await within(Promise.all(inFlight), 3000)) expect(res.status).toBe(200);
      } finally {
        held.open();
        for (const spy of spies) spy.mockRestore();
      }
    });
  });

  test('ブラウザのプロセスの池（browser_pool.ts・browser_slots.ts）: browser_pool.test.ts の場面が残っている', async () => {
    ran.add('browser-process-pool');
    const source = await Bun.file(`${import.meta.dir}/browser_pool.test.ts`).text();
    for (const title of [
      '使っているプロセス（枠を持っている・ページが開いている）は閉じない。ほかが空いていれば、そちらを閉じる',
      '閉じてよいプロセスが無ければ、ResourceBusyError（process_limit・browser）で断り、カウンターを数える。何も壊さない',
      '使っている間は、無操作の時間が過ぎても閉じない',
    ]) expect(source).toMatch(new RegExp(`\\btest\\('${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));
  });

  test('strict の枠（SimpleSemaphore）: INSTANCES の割合の場面の行のインスタンスごとに、A は自分の割合まで、その先は待つ。B はすぐ取れる', async () => {
    ran.add('semaphore-share');
    process.env.SORA_ISOLATION = 'strict';
    const rows = instanceSites().filter((s) => { const r = INSTANCES[s.key]; return r && 'share' in r && r.share === 'semaphore-share'; });
    expect(rows.length).toBeGreaterThan(0);
    const pending = Symbol('pending');
    for (const { key, node } of rows) {
      // 最上位の export const x = new SimpleSemaphore(…) のインスタンスの、方針（水準の表を呼ぶたびに読む）
      const decl = node.parent;
      expect(ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name), key).toBe(true);
      const mod = await import(`${REPO_ROOT}/${key.split(' ')[0]}`);
      const instance = mod[(decl as ts.VariableDeclaration).name.getText()] as SimpleSemaphore;
      expect(instance, key).toBeInstanceOf(SimpleSemaphore);
      const policy = (instance as unknown as { policy: () => QueuePolicy }).policy;
      expect(policy().sharePercent, key).toBeLessThan(100);
      const sem = new SimpleSemaphore(4, { policy });
      const cap = Math.max(1, Math.floor((4 * policy().sharePercent) / 100));
      const leases = [];
      for (let i = 0; i < cap; i++) leases.push(await within(sem.acquire('name:a'), 1000));
      const next = sem.acquire('name:a');
      expect(await Promise.race([next, Bun.sleep(30).then(() => pending)]), key).toBe(pending);
      leases.push(await within(sem.acquire('name:b'), 1000));
      for (const release of leases) release();
      (await within(next, 1000))();
    }
  });

  test('strict の国の情報の提供元の順番（createProviderHttpGate の既定）: A は自分の割合まで、その先は待つ。B はすぐ取れる', async () => {
    ran.add('country-intel-share');
    process.env.SORA_ISOLATION = 'strict';
    const gate = createProviderHttpGate();
    const pending = Symbol('pending');
    const leases = [];
    for (let held = 0; ; held++) {
      const next = runAsCaller('name:ci-a', () => gate.admit());
      const got = await Promise.race([next, Bun.sleep(30).then(() => pending)]);
      if (got === pending) {
        expect(held).toBeGreaterThan(0);
        expect(held).toBeLessThan(gate.queue.max);
        leases.push(await within(runAsCaller('name:ci-b', () => gate.admit()), 1000));
        for (const release of leases) release();
        (await within(next, 1000))();
        break;
      }
      leases.push(got as () => void);
      expect(held).toBeLessThan(gate.queue.max);
    }
  });

  test('strict の読み込み中の本文の量（bodyBudget）: A は自分の上限で断られ、B はまだ読める', async () => {
    ran.add('body-share');
    process.env.SORA_ISOLATION = 'strict';
    const { bodyBudget } = await import('./net/body_budget.js');
    const perTenant = limits().bodyBytesPerTenantMb * 1024 * 1024;
    expect(perTenant).toBeGreaterThan(0);
    bodyBudget.reserve('name:body-a', perTenant);
    try {
      expect(() => bodyBudget.reserve('name:body-a', 1)).toThrow(ResourceBusyError);
      bodyBudget.reserve('name:body-b', 1024);
      bodyBudget.release('name:body-b', 1024);
    } finally {
      bodyBudget.release('name:body-a', perTenant);
    }
  });

  test('strict の出口のゲートウェイ（getEgressGateway と同じ割合）: A は自分の割合の本数で断られ、B はまだつなげる', () => {
    ran.add('egress-share');
    process.env.SORA_ISOLATION = 'strict';
    const gateway = new EgressGateway({ maxConnections: 8, ownerSharePercent: limits().egressTenantSharePercent });
    const claim = (owner: string, socket: EventEmitter) => (gateway as unknown as { claimOwner: (s: EventEmitter, o: string) => boolean }).claimOwner(socket, owner);
    const sockets: EventEmitter[] = [];
    let held = 0;
    for (; held < 8; held++) {
      const socket = new EventEmitter();
      if (!claim('name:egress-a', socket)) break;
      sockets.push(socket);
    }
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThan(8);
    const b = new EventEmitter();
    expect(claim('name:egress-b', b)).toBe(true);
    for (const socket of [...sockets, b]) socket.emit('close');
  });
});
