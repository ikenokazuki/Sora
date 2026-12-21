import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { randomUUID } from 'crypto';
import {
  PORT,
  closeSharedBrowser,
  closeDatabase,
} from './scraper.js';
import {
  closeAllBrowserSessions,
} from './browser_session.js';
import { callerScope, createAuthMiddleware } from './auth.js';
import { restInputLimits } from './routes/input_limits.js';
import { restModuleGuard } from './routes/module_guard.js';
import { envEnum, envList } from './config.js';
import { runStrictStartup } from './browser_startup.js';
import { installEgressFetch } from './net/egress_fetch.js';
import { installUnhandledRejectionGuard } from './process_guard.js';
import { checkStartupEnv } from './startup_check.js';

// ドメイン別サブルーター
import { failureResponse, formatError } from './routes/utils.js';
import { mcpSessionManager, mcpRoutes } from './routes/mcp_route.js';
import { systemRoutes } from './routes/system.js';
import { scrapeRoutes } from './routes/scrape.js';
import { searchRoutes } from './routes/search.js';
import { browserRoutes } from './routes/browser.js';
import { tradeRoutes } from './routes/trade.js';
import { publicDataRoutes } from './routes/public_data.js';
import { watchRoutes } from './routes/watch.js';
import { mediaRoutes } from './routes/media.js';
import { trackingRoutes } from './routes/tracking.js';
import { intelligenceRoutes } from './routes/intelligence.js';
import { socialRoutes } from './routes/social.js';
import { lyricsRoutes } from './routes/lyrics.js';
import { youtubeRoutes } from './routes/youtube.js';
import { songRecognitionRoutes } from './routes/song_recognition.js';
import { htsArchiveRoutes } from './routes/hts_archive.js';
import { toolsRoutes } from './routes/tools.js';
import { createMcpOriginMiddleware } from './security/mcp_origin.js';
import { createRestOriginPolicy } from './security/rest_origin.js';
import { isModuleActive } from './mcp/registry.js';
export { formatError, mcpSessionManager };

export const app = new Hono();

// MCP trust boundary (F1): validate Host + Origin before global CORS answers.
// Non-browser clients omit Origin; Host is always required. Violations get 403.
const mcpOriginGuard = createMcpOriginMiddleware();
app.use('/mcp', mcpOriginGuard);
app.use('/sse', mcpOriginGuard);
app.use('/message', mcpOriginGuard);

// REST trust boundary: 手元で動かすサーバーを、ブラウザで開いた別サイトのページ（cross-site の fetch・DNS rebinding）から守る。
// ブラウザ由来の要求にだけ Host と Origin の許可リストをかけ、curl・サーバー間通信は従来どおり通す。
// プリフライトも先に検査するため、CORS より前に置く。
const restOrigin = createRestOriginPolicy();
app.use('*', restOrigin.guard);

// ==========================================
// 1. CORS, セキュリティヘッダー & DoS 防御 (Body Limit)
// ==========================================
app.use(
  '*',
  cors({
    origin: restOrigin.corsOrigin,
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'mcp-session-id',
      'mcp-protocol-version',
      'x-request-id',
      'Last-Event-ID',
    ],
    exposeHeaders: ['mcp-session-id', 'mcp-protocol-version', 'X-Response-Time'],
  }),
);

app.use('*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  // 既定は何も読み込ませない。API の文書の画面（/docs）だけは、その経路が自分の CSP に置き換える
  c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none';");
  return next();
});

app.use(
  '*',
  bodyLimit({
    maxSize: 10 * 1024 * 1024, // 10MB
    onError: (c) => {
      return formatError(c, 'Payload Too Large: Request body exceeds 10MB limit', 'PAYLOAD_TOO_LARGE', 413);
    },
  }),
);

// ==========================================
// 2. Request ID, 応答時間計測 & 構造化ログミドルウェア
// ==========================================
app.use('*', async (c, next) => {
  const start = performance.now();
  const reqId = c.req.header('x-request-id') || randomUUID();
  c.header('x-request-id', reqId);

  await next();

  const latencyMs = Math.round((performance.now() - start) * 100) / 100;
  c.header('X-Response-Time', `${latencyMs}ms`);

  const path = c.req.path;
  if (path !== '/health' && path !== '/metrics') {
    const logPayload = {
      timestamp: new Date().toISOString(),
      reqId,
      method: c.req.method,
      path,
      status: c.res.status,
      latencyMs,
      ip: c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || 'direct',
      userAgent: c.req.header('user-agent') || '',
    };
    if (envEnum('SORA_LOG_FORMAT') === 'json') {
      console.log(JSON.stringify(logPayload));
    }
  }
});

app.use('*', createAuthMiddleware());
// 認証のあと、呼んでいる利用者を、共有の外部資源の順番・予算が読めるようにする（設計 6。穴 25）
app.use('*', callerScope);
// SORA_MODULES で絞ったモジュールの経路は、REST でも閉じる（認証のあと: 鍵のない要求には、設定を教えない）
app.use('*', restModuleGuard);
// 利用者の文字列の長さの上限（長い入力は、全員の要求を処理するメインスレッドを止める。MCP はツールの包みで掛ける）
app.use('*', restInputLimits);

// ==========================================
// 3. サブルーターのマウント
// ==========================================
app.route('/', systemRoutes);
app.route('/', mcpRoutes);
app.route('/', scrapeRoutes);
app.route('/', searchRoutes);
app.route('/', browserRoutes);
app.route('/', tradeRoutes);
app.route('/', publicDataRoutes);
app.route('/', watchRoutes);
app.route('/', mediaRoutes);
app.route('/', trackingRoutes);
app.route('/', intelligenceRoutes);
app.route('/', socialRoutes);
app.route('/', lyricsRoutes);
app.route('/', youtubeRoutes);
app.route('/', songRecognitionRoutes);
app.route('/', htsArchiveRoutes);
app.route('/', toolsRoutes);

// 知らないパスと、経路が受け止めなかった誤りも、ほかの誤りと同じ形（formatError）で答える。中の誤りの文は返さない（DB のパスなどを出さない）
app.notFound((c) => formatError(c, 'Not Found', 'NOT_FOUND', 404, false));
app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  // 経路が投げ直した誤りも、経路の catch と同じに、種類で分類する（混み合いは 429・断った宛先は 403・時間切れは 408）
  const failed = failureResponse(c, err);
  if (failed) return failed;
  console.error(`[Sora] Unhandled error on ${c.req.method} ${c.req.path}:`, err);
  return formatError(c, 'Internal Server Error', 'INTERNAL_ERROR', 500, false);
});

// 運用者が止めた Sora の DB を、イメージの server.js から開くため（README §3.12 のウォッチの付け替え）。開くときに移行を当てる
export { getDb } from './db.js';

// ==========================================
// 4. グレースフル・シャットダウン (ブラウザプロセス・DB完全解放)
// ==========================================
let isShuttingDown = false;
export async function gracefulShutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  await Promise.allSettled([
    closeAllBrowserSessions(),
    closeSharedBrowser(),
    closeDatabase(),
  ]);
}

// SIGINT/SIGTERM ハンドラは二重登録防止のため一元化する。
// import 時と import.meta.main の両方から呼ばれる。
let shutdownHandlersInstalled = false;
function installShutdownHandlers(stopServer?: () => void): void {
  if (shutdownHandlersInstalled || typeof process === 'undefined') return;
  shutdownHandlersInstalled = true;
  const cleanup = async (signal: string) => {
    console.log('Received ' + signal + ', shutting down Sora gracefully...');
    try {
      if (stopServer) stopServer();
    } catch (err) {
      console.error('Error stopping server:', err);
    }
    try {
      await gracefulShutdown();
    } catch (err) {
      console.error('Error during graceful shutdown:', err);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => cleanup('SIGINT'));
  process.on('SIGTERM', () => cleanup('SIGTERM'));
}

installShutdownHandlers();

// ==========================================
// 5. サーバー起動 (Bun.serve)
// ==========================================
/** 待ち受けを始める（bun src/index.ts と、compile した実行ファイルの入口 src/compiled_main.ts から） */
export async function startServer(): Promise<void> {
  // 環境変数の検査。誤りがあれば、待ち受ける前に exit(1)（テストが index.js を import しても走らない）
  checkStartupEnv();
  // SORA_ISOLATION=strict のときだけ、待ち受ける前に、前回の異常終了が残した Chromium のプロファイルを消し、Chromium を 1 回起動して確かめる
  // （サンドボックス・別の uid で起動できなければ exit(1)）。strict でなければ、何もしない
  await runStrictStartup();
  // SORA_EGRESS_GATEWAY=on のとき、Bun の fetch（固定の提供元・webhook など）も、出口のゲートウェイに通す。使わないときは、何も変えない
  installEgressFetch();
  const server = Bun.serve({
    port: PORT,
    idleTimeout: 255, // Bun の最大アイドルタイムアウト (255秒 = 4分15秒)。SSE ストリームや深層スクレイピング中の切断を防止
    fetch: (req) => app.fetch(req),
  });
  console.log(`Starting Sora service on port ${PORT}...`);
  // 待ち受けを始めた後に付ける（起動の失敗は、これまでどおり終了させる）
  installUnhandledRejectionGuard();

  installShutdownHandlers(() => server.stop(true));

  // 住所データの事前取得は、SORA_ADDRESS_PRELOAD を指定した運用者だけ。指定が無ければ（正しい要素が無いときも）何も読み込まず、何も始めない。
  if (envList('SORA_ADDRESS_PRELOAD').length > 0) {
    void import('./services/address_preload.js')
      .then(({ startAddressPreload }) => startAddressPreload())
      .catch((error) => console.warn(`[Sora/Address] preload failed to start: ${error instanceof Error ? error.message : String(error)}`));
  }

  // HTS の版の保存は、SORA_MODULES に hts-archive を挙げた運用者だけ。挙げなければ何も読み込まず、何も始めない。
  if (isModuleActive('hts-archive')) {
    void import('./services/hts_archive.js')
      .then(({ startHtsArchive }) => startHtsArchive())
      .catch((error) => console.warn(`[Sora/HtsArchive] failed to start: ${error instanceof Error ? error.message : String(error)}`));
  }
}

if (import.meta.main) await startServer();
