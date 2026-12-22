import { Hono, type Context } from 'hono';
import { existsSync } from 'fs';
import {
  CHROME_EXECUTABLE_PATH,
  YAHOO_MCP_EXECUTABLE_PATH,
  getCacheSize,
  getCacheMetrics,
  getBotDetectionMetrics,
  clearCache,
  checkDetailedHealth,
  isSharedBrowserConnected,
} from '../scraper.js';
import { requireAdminKey } from '../auth.js';
import { getActiveSessionCount } from '../browser_session.js';
import { clearTenantCache } from '../cache.js';
import { dbCacheStats } from '../db.js';
import { isolationLevel } from '../security/limits.js';
import { LEGACY_TENANT_ID } from '../security/tenant_context.js';
import { isolationGaugeLines, isolationStatus } from '../security/isolation_status.js';
import { getSecurityMetrics } from '../security/metrics.js';
import { SORA_VERSION, generateOpenApiDocument } from '../types.js';
import { isOperationActive } from '../rest_operations.js';
import { mcpSessionManager } from './mcp_route.js';

export const systemRoutes = new Hono();

systemRoutes.get('/', (c) => {
  return c.json({
    service: 'sora',
    description: 'Unified Web Scraping, Deep Search, Transit & MCP Service',
    version: SORA_VERSION,
    // 今の設定で使えない経路（無効なモジュール・SORA_ADDRESS_MODE=off の住所）は挙げない
    endpoints: Object.fromEntries(Object.entries({
      health: 'GET /health',
      metrics: 'GET /metrics',
      docs: 'GET /docs (Scalar API Reference)',
      openapi: 'GET /openapi.json (OpenAPI 3.0.0 Specification)',
      tools: 'GET /tools (操作の一覧), GET /tools/<name> (1 つの操作の入力スキーマ)',
      mcp: 'POST/GET /mcp (Streamable HTTP / SSE)',
      sse: 'GET /sse, POST /message',
      scrape: 'POST /scrape',
      scrapeStream: 'POST /scrape/stream (SSE)',
      scrapeBatch: 'POST /scrape/batch',
      searchWeb: 'POST /search/web',
      searchRealtime: 'POST /search/realtime',
      realtimePost: 'POST /realtime/post',
      searchTrend: 'POST /search/trend',
      searchIntegrated: 'POST /search',
      searchImage: 'POST /search/image',
      searchVideo: 'POST /search/video',
      searchNews: 'POST /search/news',
      searchChiebukuro: 'POST /search/chiebukuro',
      searchSuggest: 'POST /search/suggest',
      intelligenceCountry: 'POST /intelligence/country',
      intelligenceContext: 'GET /intelligence/context/:contextId',
      intelligenceContextEvidence: 'GET /intelligence/context/:contextId/evidence',
      transitRoute: 'POST /transit/route',
      weather: 'POST/GET /weather, GET /weather/:city',
      disasterWarnings: 'POST /disaster/warnings',
      disasterEarthquake: 'POST /disaster/earthquake',
      trafficRoad: 'POST/GET /traffic/road, GET /traffic/road/:pref',
      watchRegister: 'POST /watch/register',
      watchCheck: 'POST /watch/check',
      watchList: 'GET /watch/list',
      watchDelete: 'DELETE /watch/:id',
      searchSong: 'POST /search/song, POST /search/music/song',
      searchArtist: 'POST /search/artist, POST /search/music/artist',
      searchMusic: 'POST /search/music',
      searchSocialPosts: 'POST /social/search',
      fetchSocialPost: 'POST /social/fetch',
      trackingLookup: 'POST /tracking, GET /tracking/:carrier/:number, GET /tracking/:number',
      govLaws: 'POST /gov/laws',
      govLawText: 'POST /gov/law-text',
      govDietMinutes: 'POST/GET /gov/diet-minutes',
      geoElevation: 'POST/GET /geo/elevation',
      geoPoi: 'POST/GET /geo/poi',
      geoPostalCode: 'POST/GET /geo/postal-code',
      geoAddressNormalize: 'POST/GET /geo/address/normalize',
      geoReverse: 'POST/GET /geo/reverse',
      trafficFlight: 'POST/GET /traffic/flight, GET /traffic/flight/:airport',
      browserAction: 'POST /browser/action, POST /action',
      tradeCpscCheck: 'POST /trade/cpsc-check',
      tradeFdaCheck: 'POST /trade/fda-check',
      tradeEudrCheck: 'POST /trade/eudr-check',
      tradeHsVerify: 'POST /trade/hs-verify',
      tradeHsPredict: 'POST /trade/hs-predict',
      tradeCompliance: 'POST /trade/compliance',
      tradeGccGenerate: 'POST /trade/gcc-generate',
      mediaInspectImage: 'POST /media/inspect-image',
      youtubeTranscript: 'POST /youtube/transcript',
      youtubeChannel: 'POST /youtube/channel',
      map: 'POST /map',
      crawl: 'POST /crawl',
      crawlStream: 'POST /crawl/stream',
      cacheClear: 'POST /cache/clear',
      lyrics: 'POST /lyrics',
      musicRecognize: 'POST /music/recognize',
      musicRecognizeSignature: 'POST /music/recognize/signature',
      tradeHtsReleases: 'GET /trade/hts/releases, GET /trade/hts/releases/:id',
    }).filter(([, line]) => isListed(line))),
  });
});

/** 案内の行の最初の経路（'POST/GET /weather, GET /weather/:city' なら POST /weather）が、今の設定で使えるか */
function isListed(line: string): boolean {
  const [, methods, path] = /^([A-Z/]+) (\/[^\s,]*)/.exec(line)!;
  return isOperationActive(methods.split('/')[0], path);
}

/**
 * 鍵なしで開く経路（auth.ts の公開の一覧）のうち、strict のときだけ管理者の鍵を求めるものの関所（/health?detailed=true と /metrics。設計 5・穴 14）。
 * 公開の経路は認証の中間層を通らないので、経路の側が自分で鍵を調べる。通すときは undefined、断るときは応答。standard は何も調べない（今までどおり）。
 */
function strictAdminGate(c: Context): Response | undefined {
  return isolationLevel() === 'strict' ? requireAdminKey(c) : undefined;
}

systemRoutes.get('/health', async (c) => {
  const detailed = c.req.query('detailed');
  if (detailed === 'true' || detailed === '1') {
    // strict では、詳細（外部依存先の疎通・稼働の内訳）は管理者の鍵だけ。ふつうの /health は、コンテナの死活確認に使うので、公開のまま
    const rejected = strictAdminGate(c);
    if (rejected) return rejected;
    const report = await checkDetailedHealth();
    return c.json(report, report.status === 'ok' ? 200 : 503);
  }
  return c.json({
    status: 'ok',
    service: 'sora',
    version: SORA_VERSION,
    cachedEntries: getCacheSize(),
    chromiumAvailable: !!CHROME_EXECUTABLE_PATH,
    yahooMcpAvailable: existsSync(YAHOO_MCP_EXECUTABLE_PATH),
    activeMcpSessions: mcpSessionManager.getActiveSessionCount(),
    timestamp: new Date().toISOString(),
  });
});

systemRoutes.get('/metrics', (c) => {
  // strict では、管理者の鍵だけ。中身は全員分の合計（tenant を見分ける情報はない）だが、利用の多さ・失敗の多さは、他の利用者には見せない
  const rejected = strictAdminGate(c);
  if (rejected) return rejected;
  const format = c.req.query('format');
  const accept = c.req.header('accept') || '';
  const mem = process.memoryUsage();
  const cache = getCacheMetrics();
  // DB が読めなくても、/metrics は返す。そのときは、DB の欄を出さない（0 を返すと、空のキャッシュと見分けがつかない）
  let dbCache: { rows: number; bytes: number } | undefined;
  try {
    dbCache = dbCacheStats();
  } catch {}
  const botDetection = getBotDetectionMetrics();
  const activeSessions = getActiveSessionCount();
  const uptime = Math.floor(process.uptime());
  // 隔離の状態は、strict のときだけ（上の関所を通った管理者にだけ見える）。standard は、項目も行も増やさない
  const isolation = isolationStatus();

  if (format === 'prometheus' || accept.includes('text/plain')) {
    const lines = [
      '# HELP sora_uptime_seconds Process uptime in seconds',
      '# TYPE sora_uptime_seconds gauge',
      `sora_uptime_seconds ${uptime}`,
      '# HELP sora_memory_rss_bytes Resident set size in bytes',
      '# TYPE sora_memory_rss_bytes gauge',
      `sora_memory_rss_bytes ${mem.rss}`,
      '# HELP sora_memory_heap_used_bytes Heap used in bytes',
      '# TYPE sora_memory_heap_used_bytes gauge',
      `sora_memory_heap_used_bytes ${mem.heapUsed}`,
      '# HELP sora_cache_entries Total cache entries',
      '# TYPE sora_cache_entries gauge',
      `sora_cache_entries ${cache.size}`,
      '# HELP sora_cache_memory_bytes Memory cache size in bytes (JSON, UTF-8)',
      '# TYPE sora_cache_memory_bytes gauge',
      `sora_cache_memory_bytes ${cache.bytes}`,
      ...(dbCache
        ? [
            '# HELP sora_cache_db_entries Persistent (SQLite) cache rows',
            '# TYPE sora_cache_db_entries gauge',
            `sora_cache_db_entries ${dbCache.rows}`,
            '# HELP sora_cache_db_bytes Persistent (SQLite) cache size in bytes (JSON, UTF-8)',
            '# TYPE sora_cache_db_bytes gauge',
            `sora_cache_db_bytes ${dbCache.bytes}`,
          ]
        : []),
      '# HELP sora_cache_hits_total Total cache hits',
      '# TYPE sora_cache_hits_total counter',
      `sora_cache_hits_total ${cache.hits}`,
      '# HELP sora_cache_misses_total Total cache misses',
      '# TYPE sora_cache_misses_total counter',
      `sora_cache_misses_total ${cache.misses}`,
      '# HELP sora_cache_hit_rate Cache hit rate',
      '# TYPE sora_cache_hit_rate gauge',
      `sora_cache_hit_rate ${cache.hitRatio}`,
      '# HELP sora_active_browser_sessions Active browser sessions count',
      '# TYPE sora_active_browser_sessions gauge',
      `sora_active_browser_sessions ${activeSessions}`,
      '# HELP sora_bot_upgrade_total Static fetch results that triggered SPA/bot detection and were upgraded to browser rendering',
      '# TYPE sora_bot_upgrade_total counter',
      `sora_bot_upgrade_total ${botDetection.upgradeCount}`,
      '# HELP sora_bot_retry_total Browser-rendered results still flagged as SPA/bot after first render, triggering a retry',
      '# TYPE sora_bot_retry_total counter',
      `sora_bot_retry_total ${botDetection.retryCount}`,
      ...(isolation ? isolationGaugeLines(isolation) : []),
    ];
    for (const [name, value] of Object.entries(getSecurityMetrics())) {
      lines.push(`# TYPE ${name} counter`, `${name} ${value}`);
    }
    return c.text(lines.join('\n') + '\n', 200, {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
    });
  }

  return c.json({
    status: 'ok',
    service: 'sora',
    version: SORA_VERSION,
    uptimeSeconds: uptime,
    cache: { ...cache, ...(dbCache ? { dbEntries: dbCache.rows, dbBytes: dbCache.bytes } : {}) },
    botDetection,
    activeSessions,
    counters: getSecurityMetrics(),
    ...(isolation ? { isolation } : {}),
    chromium: {
      available: !!CHROME_EXECUTABLE_PATH,
      sharedConnected: isSharedBrowserConnected(),
    },
    memory: {
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
    },
    timestamp: new Date().toISOString(),
  });
});

// 全員分のキャッシュ（共有のキーも）を消せるのは、管理者だけ（鍵ファイルの admin: true の鍵。鍵ファイルを使わない運用は、全員が管理者）。
// それ以外は、呼んだ tenant のキャッシュだけを消す（共有のキーを消すと、全員のキャッシュの命中が下がるため。設計 5・穴 19）
systemRoutes.post('/cache/clear', (c) => {
  const tenant = c.get('tenant');
  if (tenant?.admin === true) return c.json({ status: 'ok', scope: 'all', cleared: clearCache() });
  return c.json({ status: 'ok', scope: 'tenant', cleared: clearTenantCache(tenant?.tenantId ?? LEGACY_TENANT_ID) });
});

// OpenAPI 仕様書エンドポイント (Zod スキーマから完全自動生成)
systemRoutes.get('/openapi.json', (c) => {
  c.header('Cache-Control', 'no-cache');
  return c.json(generateOpenApiDocument());
});

// API の文書の画面が読む、ただ 1 つの外のスクリプト。版を固定し、SRI で中身を確かめる（CDN や配布物が書き換えられても、Sora のオリジンで動かさない）。
// 版を上げるときは、npm の配布物の dist/browser/standalone.js の SHA-384 に、integrity も直す
const SCALAR_SRC = 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.68.0/dist/browser/standalone.js';
const SCALAR_INTEGRITY = 'sha384-PhSzhE9ihf7z/cKeRSKAeP+oJMMzotyFv0EjvNYgL798a2ODBQVuJLTP4Klle6IB';
// スクリプトはこのファイルだけ、接続は自分のサーバーだけ（「試す」も同じオリジンに送る）。style は、Scalar が描画の中で足すので許す。
// eval は許さない（Scalar の中の Zod は、使えないと分かると使わない動きに切り替わる）
const DOCS_CSP = `default-src 'none'; script-src ${SCALAR_SRC}; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

// モダンな API リファレンス (Scalar UI: パラメータの意味・型・制約を初期表示で美しく一覧化)
systemRoutes.get('/docs', (c) => {
  c.header('Cache-Control', 'no-cache');
  c.header('Content-Security-Policy', DOCS_CSP);
  const html = `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sora API Reference</title>
    <style>
      /* enumは件数によらず、Values枠内の折り返し可能なチップに統一する。 */
      .property-enum {
        border: 1px solid var(--scalar-border-color);
        border-radius: 6px;
        overflow: hidden;
        margin-top: 8px;
      }
      .property .property-enum .property-enum-property-names {
        padding: 8px 12px;
        text-transform: capitalize;
        margin: 0;
        display: block;
      }
      .property .property-enum .property-enum-values {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        padding: 8px 12px;
        margin: 0;
        border-top: 1px solid var(--scalar-border-color);
      }
      .property .property-enum .property-enum-value {
        border: 1px solid var(--scalar-border-color);
        border-radius: 4px;
        padding: 0 4px;
        margin: 0;
      }
      .property .property-enum .property-enum-value::before,
      .property .property-enum .property-enum-value::after,
      .property .property-enum .property-enum-value-label::after {
        display: none;
      }
      .property .property-enum .property-enum-value-content {
        padding: 0;
      }
    </style>
  </head>
  <body>
    <script
      id="api-reference"
      data-url="/openapi.json"
      data-configuration='{"theme":"purple","darkMode":true,"layout":"modern","showSidebar":true,"withDefaultFonts":false,"agent":{"disabled":true},"telemetry":false}'
      src="${SCALAR_SRC}"
      integrity="${SCALAR_INTEGRITY}"
      crossorigin="anonymous"
    ></script>
  </body>
</html>`;
  return c.html(html);
});
