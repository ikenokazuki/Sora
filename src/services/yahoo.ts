import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { filterByDomains, rerankSearchResults, scoreSearchCandidate, reciprocalRankFusion } from '../enrichment.js';
import { fetchWithSafeRedirects } from '../http_fetcher.js';
import { DEFAULT_MAX_BODY_BYTES, readTextWithLimit } from '../net/safe_transport.js';
import {
  enrichRealtimeItemsWithXDetail,
  defaultXDetailProvider,
  cleanRealtimeItem,
} from './x_detail.js';
import { egressChildProxyEnv } from '../net/egress.js';
import { currentCaller } from '../security/caller.js';
import { childEnv } from '../security/child_env.js';
import { type QueuePolicy, SimpleSemaphore } from '../security/fair_queue.js';
import { limits } from '../security/limits.js';
import { incrementSecurityCounter } from '../security/metrics.js';
import { TenantBudget } from '../security/tenant_budget.js';
import { ProviderPressureController, getYahooQueryBudget, defaultYahooPressureOptions } from '../retrieval/provider_pressure.js';
import { setYahooSearchCache, getYahooFreshCache, getYahooStaleCache } from '../retrieval/yahoo_cache.js';
import { CACHE_TTL_EMPTY, getFromCache, runWithSingleFlight, setToCache } from '../cache.js';
import { parseRetryAfterMs, searchYahooRealtimePage, type YahooRealtimePageOptions } from './yahoo_realtime_api.js';
import {
  anchorCandidates,
  detectAliasFromOfficialPosts,
  detectRealtimeAnchor,
  matchPreferredAnchor,
  detectRealtimeFocus,
  isAnchorBroken,
  isPublicFocusTerm,
  isSearchExcludedTerm,
  postMentions,
  selectRealtimeItems,
  termHits,
  type RealtimeFocus,
} from '../retrieval/realtime_anchor.js';
import { envInt, envPath } from '../config.js';
import { BlockedDestinationError, errorMessage, ResourceBusyError } from '../errors.js';
import { splitQueryUrls } from '../html_parser.js';
import { stripTags } from '../strip_tags.js';
import { isXUrl } from '../x_source_isolation.js';

// Yahoo MCP バイナリのパス（SORA_YAHOO_MCP_PATH は読み込み時に 1 回だけ読む。そのファイルが無ければ、未設定と同じく既定の場所を探す）
const configuredYahooMcpPath = envPath('SORA_YAHOO_MCP_PATH');
export const YAHOO_MCP_EXECUTABLE_PATH =
  (configuredYahooMcpPath && existsSync(configuredYahooMcpPath) ? configuredYahooMcpPath : undefined) ??
  (existsSync('/usr/local/bin/yahoo-search-mcp') ? '/usr/local/bin/yahoo-search-mcp' :
   existsSync(join(import.meta.dir, '../../bin/yahoo-search-mcp')) ? join(import.meta.dir, '../../bin/yahoo-search-mcp') :
   'yahoo-search-mcp');

/** Upstream rate discipline for Yahoo MCP calls.
 * Sequential candidate queries and the single rescue query can burst
 * against provider limits (observed HTTP 429). A shared gate enforces a minimum
 * interval; rate-limit responses trip a breaker instead of fanning
 * out into fallback and rescue queries.
 */
export function yahooMinIntervalMs(): number {
  return envInt('SORA_YAHOO_MIN_INTERVAL_MS');
}

/**
 * Yahoo の順番を待つ方針。水準（SORA_ISOLATION）の値を、呼ぶたびに読む（設計 6。穴 25）。
 * 順番は 1 つ（間隔を空けて出す）なので、割合は 100
 */
export function yahooQueuePolicy(): QueuePolicy {
  const lim = limits();
  return { perTenant: lim.yahooQueuePerTenant, total: lim.yahooQueueTotal, waitMs: lim.yahooQueueWaitMs, sharePercent: 100 };
}

export interface YahooGateOptions {
  /** 順番を待つ方針。呼ぶたびに読む。既定は水準の値 */
  queuePolicy?: () => QueuePolicy;
  /** 利用者ごとの予算（Yahoo へ出す回数）。既定は水準の値（strict は 1 分に 60 回、standard は制限なし） */
  budget?: TenantBudget;
  /** 問い合わせの最小の間隔（ミリ秒）。0 以下は、順番を使わない。既定は SORA_YAHOO_MIN_INTERVAL_MS */
  minIntervalMs?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Yahoo への問い合わせの入口（設計 6。穴 25）。
 *  - 予算: 1 人が 1 分に出せる回数。使い切った利用者だけを、待たせず断る（提供元の 429 に当たって、ブレーカーが全員を止める前に）
 *  - 順番: 同梱バイナリ・動画の直取得は、間隔（既定 500ms）を空けて、全体で 1 つずつ。利用者を順番に回して公平に渡し、待つ数・待ち時間に上限を置く
 * 待てる数の上限は、予算を使う前に確かめる。順番で断られた回・待ちきれなかった回は、予算を返す（提供元へ出していない）
 */
export function createYahooGate(options: YahooGateOptions = {}) {
  const minIntervalMs = options.minIntervalMs ?? yahooMinIntervalMs;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const newQueue = () => new SimpleSemaphore(1, { resource: 'yahoo', policy: options.queuePolicy ?? yahooQueuePolicy });
  const budget = options.budget ?? new TenantBudget({ resource: 'yahoo', policy: () => ({ perWindow: limits().yahooBudgetPerMinute, windowMs: 60_000 }) });
  let queue = newQueue();
  let lastStart = 0;

  return {
    budget,
    /**
     * 同梱バイナリ・動画の直取得の前に呼ぶ。予算 → 順番 → 間隔。使った予算の 1 回を返す関数を返す（呼び出し側が、提供元へ出さなかったときに呼ぶ）。
     * 予算を使い切っていれば、待たせず ResourceBusyError（tenant_budget）。順番を待てなければ ResourceBusyError（tenant_queue_full・queue_full・queue_timeout）。
     * guard は、順番が来た直後（間隔を待つ前）に呼ぶ。投げたら、予算を返し、順番を手放して、そのまま投げる
     * （ブレーカーが開いたとき、順番に並んでいた要求が、1 件ずつ間隔を空けて断られず、順番が来たところで、すぐ断られるように）
     */
    async admit(guard?: () => void): Promise<() => void> {
      const tenantId = currentCaller();
      const gated = minIntervalMs() > 0;
      if (gated) queue.assertCanWait(tenantId);
      const refund = budget.spend(tenantId);
      if (!gated) return refund;
      let release: () => void;
      try {
        release = await queue.acquire(tenantId);
      } catch (error) {
        refund(); // 待ちきれなかった回は、提供元へ出していない
        throw error;
      }
      try {
        guard?.();
        const interval = minIntervalMs();
        // 時計が戻ると、lastStart が未来になり、順番を握ったまま長く眠って、全員が待ちきれなくなる。待つのは、間隔まで
        const remaining = Math.min(interval, lastStart + interval - now());
        if (remaining > 0) await sleep(remaining);
        lastStart = now();
      } catch (error) {
        refund();
        throw error;
      } finally {
        release();
      }
      return refund;
    },
    /** 順番を使わない提供元への問い合わせ（Web 検索の直取得）の前に呼ぶ。予算だけを使い、その 1 回を返す関数を返す */
    spend(): () => void {
      return budget.spend(currentCaller());
    },
    /** 間隔・待ち・予算を、最初の状態に戻す（テスト用） */
    reset(): void {
      queue = newQueue();
      lastStart = 0;
      budget.clear();
    },
  };
}

/** このプロセスの Yahoo の入口（同梱バイナリ・動画の直取得・Web 検索の直取得が、これを通る） */
export const yahooGate = createYahooGate();

export function resetYahooCallGate(): void {
  yahooGate.reset();
}

export function isYahooRateLimitText(text: string): boolean {
  const t = text || '';
  if (/too many requests|rate[\s_-]*limit|request throttl/i.test(t)) return true;
  return /(http|status|error|code)[^0-9a-z]{0,20}429/i.test(t) || /429[^0-9]{0,30}(too many|rate limit|error)/i.test(t);
}

export function yahooResultHasData(rawText: string): boolean {
  try {
    const parsed = JSON.parse(rawText || '');
    if (Array.isArray(parsed)) return parsed.length > 0;
    if (parsed && Array.isArray(parsed.items)) return parsed.items.length > 0;
  } catch {}
  return false;
}

export function yahooBreakerCooldownMs(): number {
  return envInt('SORA_YAHOO_BREAKER_COOLDOWN_MS');
}

let yahooBreakerTrippedAt: number | null = null;

export function isYahooBreakerOpen(): boolean {
  if (yahooBreakerTrippedAt == null) return false;
  return yahooBreakerCooldownMs() > (Date.now() - yahooBreakerTrippedAt);
}

export function tripYahooBreaker(): void {
  yahooBreakerTrippedAt = Date.now();
}

export function resetYahooBreaker(): void {
  yahooBreakerTrippedAt = null;
}

/** ブレーカーが開いているときは、提供元へ出さずに、YAHOO_RATE_LIMITED で断る */
function throwIfYahooBreakerOpen(): void {
  if (!isYahooBreakerOpen()) return;
  const err: any = new Error('Yahoo provider throttled by breaker');
  err.code = 'YAHOO_RATE_LIMITED';
  try { incrementSecurityCounter('sora_throttled_total'); } catch {}
  throw err;
}

export function isYahooRateLimitedError(err: any): boolean {
  return !!err && (err as any).code === 'YAHOO_RATE_LIMITED';
}

/** Structured Yahoo provider failure: keeps status + Retry-After (spec section 6). */
export class YahooProviderError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'YahooProviderError';
  }
}

/**
 * Sora が選んだ Yahoo のページを取得して、手元の宛先の検査が断ったとき（名前を引けず IP を確かめられないなど）は、提供元の失敗として投げ直す。
 * 呼び出し側の宛先を断ったのではないので、REST は 403 SSRF_BLOCKED でなく 502（やり直せる）。ほかの誤り（時間切れ・混み合い）は、そのまま投げる
 */
export function rethrowAsYahooFailure(err: unknown): never {
  if (err instanceof BlockedDestinationError) throw new YahooProviderError(`Yahoo request failed: ${err.message}`);
  throw err;
}

export { parseRetryAfterMs };

/** Provider-wide Yahoo Web pressure controller (spec section 11). Never shared with X Realtime. */
export const yahooWebPressure = new ProviderPressureController(defaultYahooPressureOptions());

/** Test/support escape hatch. */
export function resetYahooWebPressure(): void {
  yahooWebPressure.reset();
}

/** Short bounded pacing between queries (spec section 5: never sleep long). */
async function paceForYahooPressure(): Promise<void> {
  const waitMs = Math.min(yahooWebPressure.snapshot().spacingMs, 250);
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
}

/**
 * Feed one provider outcome into the pressure controller.
 * Structured 429s win; legacy MCP text is the regex fallback (spec section 9).
 * Returns true when the outcome was a rate limit.
 */
export function recordYahooWebResult(err: unknown): boolean {
  // 順番・予算で断った（Sora の側の制限。提供元へ出していない）のは、提供元の失敗ではない。圧力にも、カウンターにも数えない
  if (err instanceof ResourceBusyError) return false;
  try { incrementSecurityCounter('yahoo_request_total'); } catch {}
  const limited =
    (err instanceof YahooProviderError && err.status === 429) ||
    isYahooRateLimitedError(err) ||
    (err instanceof Error && /429|too many requests|rate limit/i.test(err.message));
  if (limited) {
    const circuitBefore = yahooWebPressure.snapshot().circuit;
    yahooWebPressure.onRateLimit(err instanceof YahooProviderError ? err.retryAfterMs : undefined);
    try { incrementSecurityCounter('yahoo_429_total'); } catch {}
    if (circuitBefore !== 'open' && yahooWebPressure.snapshot().circuit === 'open') {
      try { incrementSecurityCounter('yahoo_circuit_open_total'); } catch {}
    }
  }
  return limited;
}

export function recordYahooWebSuccess(): void {
  try { incrementSecurityCounter('yahoo_request_total'); } catch {}
  yahooWebPressure.onSuccess();
}

/**
 * Web 検索の代替の経路（同梱バイナリ）の 1 回を、カウンターにだけ数える。429 なら true。
 * 直取得の混み具合（yahooWebPressure。全員の直取得の門）には入れない: バイナリの 429 はバイナリの指紋への制限で、ブレーカーがバイナリだけを止める
 */
function countYahooBinaryResult(err?: unknown): boolean {
  const limited = err !== undefined && (isYahooRateLimitedError(err) || (err instanceof Error && /429|too many requests|rate limit/i.test(err.message)));
  try {
    incrementSecurityCounter('yahoo_request_total');
    if (limited) incrementSecurityCounter('yahoo_429_total');
  } catch {}
  return limited;
}

/** Yahoo-Japan-Search-MCP 実行 (ステートレス 5ms 起動 & タイムアウト保護) */
export async function callYahooMcp(toolName: string, args: Record<string, any>, timeoutMs = 15000): Promise<any> {
  // ブレーカーが開いている間は、順番にも予算にも入らず、すぐ断る（以前は、順番を待ってから、1 件ずつ断っていた）
  throwIfYahooBreakerOpen();
  const refund = await yahooGate.admit(throwIfYahooBreakerOpen); // 順番が来た直後にも確かめる（待つ間に開いたら、間隔を空けずに断る）
  try {
    throwIfYahooBreakerOpen(); // 間隔を待つ間に開いたら、提供元へ出さない
  } catch (error) {
    refund();
    throw error;
  }
  // Sora の秘密は渡さない。yahoo-search-mcp が読むのは標準のプロキシ（HTTPS_PROXY・NO_PROXY など）と SSL_CERT_FILE・SSL_CERT_DIR だけで、それは残る。
  // 出口のゲートウェイを使うときは、その通信も、ゲートウェイに通す（HTTP(S)_PROXY がゲートウェイを指し、NO_PROXY・ALL_PROXY は渡らない）
  const env = childEnv(await egressChildProxyEnv());
  return new Promise((resolve, reject) => {
    let timer: any = null;
    let isSettled = false;

    const child = spawn(YAHOO_MCP_EXECUTABLE_PATH, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env, // 運用者の秘密を、通信するバイナリに渡さない
    });

    timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        try {
          child.kill('SIGKILL');
        } catch {}
        reject(new Error(`Yahoo MCP tool "${toolName}" timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        reject(new Error(`Failed to spawn Yahoo MCP (${YAHOO_MCP_EXECUTABLE_PATH}): ${err.message}`));
      }
    });

    child.on('close', (code) => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(timer);

      if (code !== 0 && !stdout) {
        return reject(new Error(`Yahoo MCP exited with code ${code}: ${stderr}`));
      }

      const lines = stdout.trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const json = JSON.parse(lines[i]);
          if (json.id === 1 && json.result) {
            const rawText = json.result?.content?.[0]?.text || '';
            if (!yahooResultHasData(rawText) && (isYahooRateLimitText(rawText) || isYahooRateLimitText(stderr))) {
              const err: any = new Error(`Yahoo provider rate limited (tool "${toolName}")`);
              err.code = 'YAHOO_RATE_LIMITED';
              try { tripYahooBreaker(); } catch {}
              try { incrementSecurityCounter('sora_throttled_total'); } catch {}
              return reject(err);
            }
            return resolve(json.result);
          }
        } catch {}
      }

      reject(new Error(`Invalid JSON-RPC response from Yahoo MCP: ${stdout}`));
    });

    const rpcPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args,
      },
    }) + '\n';

    child.stdin.write(rpcPayload);
    child.stdin.end();
  });
}

export interface YahooWebQueryBatch {
  query: string;
  queryIndex: number;
  items: any[];
}

export function webQueryUnionWeight(queryIndex: number): number {
  if (queryIndex <= 0) return 1.0;
  return 0.6;
}

export function mergeYahooWebQueryBatches(
  batches: YahooWebQueryBatch[],
  bindingQuery: string,
  includeDomains?: string[],
  excludeDomains?: string[],
): any[] {
  const merged: any[] = [];
  const seen = new Map<string, any>();
  let insertionOrder = 0;

  for (const batch of batches) {
    // providerRank は当該SERP内の元の順位 (フィルタ前のindex) を保持する
    const normalized = batch.items.map((item: any, providerRank: number) => ({
      source: 'web' as const,
      snippet: item.description || item.snippet,
      ...item,
      providerRank,
      retrievalQuery: batch.query,
      retrievalQueryIndex: batch.queryIndex,
    }));

    const filtered = filterByDomains(
      normalized,
      includeDomains,
      excludeDomains,
    );

    for (const item of filtered) {
      const urlKey =
        typeof (item.url || item.link) === 'string'
          ? `url:${item.url || item.link}`
          : '';
      const textKey =
        `text:${item.title || ''}\n${item.snippet || item.description || ''}`;
      const key = urlKey || textKey;
      const existing = seen.get(key);
      if (existing) {
        // P2:同一URLで後発SERPのsnippetが豊富な場合は保持 (first-winsによる証拠欠落防止)
        try {
          const curLen = `${existing.title || ""} ${existing.snippet || existing.description || ""}`.length;
          const newLen = `${item.title || ""} ${item.snippet || item.description || ""}`.length;
          if (newLen > curLen) {
            if (item.title) existing.title = item.title;
            if (item.snippet || item.description) { existing.snippet = item.snippet || item.description; if (item.description) existing.description = item.description; }
          }
        } catch {}

        // 重複URLは初出を保持し、providerRanks のみ追記する (RRF入力用)
        existing.providerRanks.push({ queryIndex: batch.queryIndex, rank: item.providerRank });
        continue;
      }
      item.providerRanks = [{ queryIndex: batch.queryIndex, rank: item.providerRank }];
      (item as any).__insertionOrder = insertionOrder++;
      seen.set(key, item);
      merged.push(item);
    }
  }

  // RRF で複数SERP統合 (検索プロバイダ順位を壊さず統合する)
  // 単一バッチ時は RRF 順 = providerRank 順と等価になる
  for (const item of merged) {
    item.rrfScore = reciprocalRankFusion(
      item.providerRanks.map((p: any) => ({ key: String(p.queryIndex), rank: p.rank })),
      60,
      (key) => webQueryUnionWeight(parseInt(key, 10)),
    );
  }

  // 診断用 lexical スコア (ランキング確定には使わない)
  try {
    const scored = scoreSearchCandidate(merged, bindingQuery);
    for (const s of scored) {
      (s.item as any).lexicalScore = s.lexicalScore;
    }
  } catch {
    // 診断失敗時は無視
  }

  merged.sort((a: any, b: any) => {
    if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
    const aMin = Math.min(...a.providerRanks.map((p: any) => p.rank));
    const bMin = Math.min(...b.providerRanks.map((p: any) => p.rank));
    if (aMin !== bMin) return aMin - bMin;
    return (a.__insertionOrder ?? 0) - (b.__insertionOrder ?? 0);
  });
  for (const item of merged) {
    delete (item as any).__insertionOrder;
  }
  return merged;
}

/** Retrieval confidence 判定 (追加検索が必要な弱い取得か) */
export function assessRetrievalConfidence(
  items: any[],
  originalQuery: string,
): { good: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!items || items.length === 0) {
    return { good: false, reasons: ['empty'] };
  }
  if (items.length < 3) {
    reasons.push('few-results');
  }
  // クエリ語のカバレッジ (2語以上クエリで要求語がsnippet不在なら弱い)
  try {
    const words = originalQuery
      .toLowerCase()
      .trim()
      .split(/[\s　]+/)
      .map((w) => w.trim())
      .filter((w) => w.length >= 2);
    if (words.length >= 2) {
      const corpus = items
        .slice(0, 5)
        .map((it: any) => `${it.title || ''} \n ${it.snippet || it.description || ''}`.toLowerCase())
        .join('\n');
      const missing = words.filter((w) => !corpus.includes(w));
      if (missing.length > 0) {
        reasons.push(`missing-terms:${missing.join(',')}`);
      }
    }
  } catch {
    // カバレッジ判定失敗時は無視
  }
  // 同一ドメイン偏り (上位5件が単一ホストなら弱い)
  try {
    const hosts = items.slice(0, 5).map((it: any) => {
      try {
        return new URL(it.url || it.link).hostname.toLowerCase();
      } catch {
        return '';
      }
    }).filter(Boolean);
    const uniq = new Set(hosts);
    if (hosts.length >= 3 && uniq.size === 1) {
      reasons.push('single-domain');
    }
  } catch {
    // ドメイン判定失敗時は無視
  }
  return { good: reasons.length === 0, reasons };
}

/**
 * ドメイン絞り込み配列の正規化。空文字・空白のみの要素を除き、前後の空白を除去して重複を除く。
 * API ドキュメントの「試す」フォームは配列項目を [""] で送りがちで、そのまま "site:" を組み立てると
 * 検索結果が0件になる。有効な要素が残らなければ undefined（絞り込みなし）を返す。
 */
export function normalizeDomainList(list: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const cleaned = [...new Set(list.map((d) => (typeof d === 'string' ? d.trim() : '')).filter((d) => d.length > 0))];
  return cleaned.length > 0 ? cleaned : undefined;
}

/** Yahoo Web 検索の入力。`_callMcp` は試験が差し込む内部用。 */
export interface YahooWebSearchOptions {
  query: string;
  includeDomains?: string[];
  excludeDomains?: string[];
  updated?: 'all' | 'day' | 'week' | 'year';
  disableFallback?: boolean;
  noCache?: boolean;
  _callMcp?: typeof callYahooMcp;
}

export interface YahooWebSearchDeps {
  callYahooMcp?: typeof callYahooMcp;
  fetchYahooWebDirect?: typeof fetchYahooWebDirect;
}

/** Yahoo Web 検索 (プレフィルタリング site: / -site: 対応 & 0件時スマートフォールバック) */
/**
 * Stable coalescing key for one Yahoo Web search（取得のまとめと、利用者をまたぐ保存のキー）。
 * 区切りの文字が値の中にあっても、違う指定が同じキーにならないように、項目は JSON の配列にする
 */
export function yahooWebSearchFlightKey(options: YahooWebSearchOptions): string {
  return `yahooweb:v2:${JSON.stringify([options.query, normalizeDomainList(options.includeDomains) ?? [], normalizeDomainList(options.excludeDomains) ?? [], options.updated || 'all', options.disableFallback ? 'nofb' : 'fb'])}`;
}

/**
 * Yahoo Web execution order (spec section 30):
 * Fresh Cache -> SingleFlight -> Provider Controller -> Yahoo -> Stale fallback.
 */
export async function searchYahooWeb(options: YahooWebSearchOptions, deps?: YahooWebSearchDeps): Promise<any> {
  options = { ...options, includeDomains: normalizeDomainList(options.includeDomains), excludeDomains: normalizeDomainList(options.excludeDomains) };
  const flightKey = yahooWebSearchFlightKey(options);
  const fresh = options.noCache ? null : getYahooFreshCache<any>(flightKey);
  if (fresh) {
    try { incrementSecurityCounter('yahoo_cache_hit_total'); } catch {}
    return { ...fresh, cached: true };
  }
  // 取得をまとめるのは、利用者ごと（まとめると、取得が先頭の利用者の予算・順番で動き、その断りが同じ語を頼んだ別の利用者に返る）。結果のキャッシュ（flightKey）は共有
  const res = await runWithSingleFlight(
    `${flightKey}:${currentCaller()}`,
    () => searchYahooWebUncached(options, deps, flightKey),
    () => { try { incrementSecurityCounter('yahoo_singleflight_join_total'); } catch {} },
  );
  // 古い結果の予備（stale）は、保存し直さない（新しい結果として残すと、失敗が続く間、古い結果が期限切れにならない）。
  // 検索語の失敗のあとに得た結果（partial）は、新しい結果としては 1 分だけ（戻った Yahoo に聞き直す）
  if (res && Array.isArray(res.items) && res.items.length > 0 && !res.throttled && !res.stale) {
    setYahooSearchCache(flightKey, res, res.partial ? CACHE_TTL_EMPTY : undefined);
  }
  return res;
}

async function searchYahooWebUncached(options: YahooWebSearchOptions, deps: YahooWebSearchDeps | undefined, flightKey: string): Promise<any> {
  const callMcp: typeof callYahooMcp = deps?.callYahooMcp ?? options._callMcp ?? callYahooMcp;
  const providerErrors: Array<{ query: string; message: string }> = [];
  const fetchDirect: typeof fetchYahooWebDirect = deps?.fetchYahooWebDirect ?? fetchYahooWebDirect;
  // The bundled MCP binary carries a fingerprint Yahoo currently rate-limits
  // (HTTP 429) while direct fetches with a browser fingerprint succeed.
  // Direct fetch is therefore the primary route; the binary is the alternate.
  // 2 つの経路の守りは別々: 直取得は混み具合（yahooWebPressure）、バイナリはブレーカー（バイナリの 429 で、直取得の Web 検索を全員ぶん止めない）
  const normDirectItem = (item: any): any => ({
    source: 'web' as const,
    title: item.title,
    url: item.url,
    description: item.snippet,
    snippet: item.snippet,
    ...(item.domain ? { domain: item.domain } : {}),
    directFetch: true,
  });
  const candidateQueries = options.disableFallback
    ? [options.query]
    : extractRealtimeFallbackQueries(options.query);
  // どれかの経路が答えたか（0 件を含む）。どれも答えなかった空の結果には failed を付ける（呼び出し側が、本当の 0 件と見分けて、保存しないように）
  let answered = false;
  // 失敗した検索語（直取得も代替も答えなかった）があったか。そのあとに得た結果（緩めた検索語の答え・追加の検索をしなかった初回の結果）は
  // 頼まれた検索の欠けた答えなので partial を付ける（呼び出し側は 1 分だけ残し、search_deep は degraded の web にする）
  let candidateFailed = false;

  /**
   * 1 つの候補の検索（主の検索と追加の検索の共通）。直取得を先に、失敗か 0 件なら代替の同梱バイナリ（ブレーカーが開いている間は呼ばない）。
   * 結果の JSON か、'limited'（429 で結果なし。この検索をやめる）か、null（失敗）を返す。順番・予算の断り（ResourceBusyError）は投げる
   */
  const runCandidate = async (q: string): Promise<any> => {
    let query = q;
    let site: string | undefined;
    if (options.includeDomains?.length === 1) site = options.includeDomains[0];
    else if (options.includeDomains && options.includeDomains.length > 1) query += ` (${options.includeDomains.map((d) => `site:${d}`).join(' OR ')})`;
    if (options.excludeDomains?.length) query += ` ${options.excludeDomains.map((d) => `-site:${d}`).join(' ')}`;
    let directLimited = false;
    // 直取得が 0 件と答えたあと、代替が答えなかったときは、この検索語の答えは 0 件（失敗ではない）
    let directAnswered = false;
    const noAnswer = () => (directAnswered ? { items: [] } : null);
    try {
      const directItems = await fetchDirect(query, 10, undefined, { updated: options.updated, ...(site ? { includeDomains: [site] } : {}) });
      answered = true;
      directAnswered = true;
      recordYahooWebSuccess();
      if (directItems.length > 0) return { items: directItems.map(normDirectItem) };
    } catch (err) {
      if (err instanceof ResourceBusyError) throw err; // Sora の側の制限（予算）。提供元の失敗でも、throttled の結果でもない。429 にする
      providerErrors.push({ query: q, message: `direct: ${(errorMessage(err) ?? String(err)).slice(0, 280)}` });
      directLimited = recordYahooWebResult(err);
    }
    if (isYahooBreakerOpen()) return directLimited ? 'limited' : noAnswer(); // 代替のバイナリは、429 のあと止めている
    try {
      const mcpRes = await callMcp('yahoo_web_search', {
        query,
        ...(site ? { site } : {}),
        ...(options.updated && options.updated !== 'all' ? { updated: options.updated } : {}),
      });
      const content = mcpRes?.content?.[0]?.text || '[]';
      if (mcpRes?.isError) {
        const message = String(content).slice(0, 300);
        providerErrors.push({ query: q, message });
        return countYahooBinaryResult(new Error(message)) || directLimited ? 'limited' : noAnswer();
      }
      const json = binaryListJson(content); // 一覧の無い答えは、0 件にせず失敗（下の catch）
      answered = true;
      countYahooBinaryResult();
      // 直取得が 429 なら、代替が 0 件のときは、この検索をやめる（429 の直取得を、次の候補で重ねない）
      return directLimited && !(Array.isArray(json?.items) && json.items.length > 0) ? 'limited' : json;
    } catch (err) {
      if (err instanceof ResourceBusyError) throw err; // 順番・予算で断られたのは、利用者が待って再試行できる 429
      providerErrors.push({ query: q, message: (errorMessage(err) ?? String(err)).slice(0, 300) });
      return countYahooBinaryResult(err) || directLimited ? 'limited' : noAnswer();
    }
  };
  // 半開きの試しの 1 件が、Yahoo へ出す前に Sora の側で断られたら（予算・外への接続の上限・本文の予算）、試しの権利を返す
  // （結果が来ないので、返さないと、冷却期間ずつ、ほかの全員の Web 検索が throttled になる）。admittedAt は canRequest に渡した時刻
  const runAdmitted = async (q: string, admittedAt: number): Promise<any> => {
    try {
      return await runCandidate(q);
    } catch (err) {
      if (err instanceof ResourceBusyError) yahooWebPressure.releaseProbe(admittedAt);
      throw err;
    }
  };
  // Pressure-aware query budget (spec sections 15-17): the more loaded the provider, the fewer queries.
  const queryBudget = () => getYahooQueryBudget(yahooWebPressure.getLevel());

  let lastParsedData: any = { items: [], count: 0, source: 'web' };

  let webSequentialThrottled = false;
  for (let i = 0; i < candidateQueries.length; i++) {
    // 候補の数も、混み具合の問い合わせの数で絞る（失敗が続く語で、候補ごとに上流を呼び続けない）
    if (i >= queryBudget()) break;
    const admittedAt = Date.now();
    if (!yahooWebPressure.canRequest(admittedAt)) {
      webSequentialThrottled = true;
      break;
    }
    if (i > 0) await paceForYahooPressure();
    const q = candidateQueries[i];
    const json = await runAdmitted(q, admittedAt);
    if (json === 'limited') {
      webSequentialThrottled = true;
      break;
    }
    if (json && Array.isArray(json.items) && json.items.length > 0) {
      // Provider ranking contains signals that are unavailable
      // to our lightweight lexical scorer. Do not globally
      // rerank a single SERP here. Local scores are used later
      // for diagnostics and deep-retrieval selection only.
      const normalizedItems = json.items.map((item: any, providerRank: number) => ({
        source: 'web' as const,
        snippet: item.description || item.snippet,
        ...item,
        providerRank,
        providerRanks: [{ queryIndex: i, rank: providerRank }],
        retrievalQuery: q,
        retrievalQueryIndex: i,
      }));
      const filtered = filterByDomains(normalizedItems, options.includeDomains, options.excludeDomains);
      // 診断用 lexical スコアのみ付与し、順序は provider順のまま返す
      try {
        const scored = scoreSearchCandidate(filtered, options.query);
        for (const s of scored) {
          (s.item as any).lexicalScore = s.lexicalScore;
        }
      } catch {
        // 診断失敗時は無視
      }
      // P1-2: 初回ヒットが弱い場合のみ1回だけ追加検索 (adaptive)
      // 0件時フォールバックとは別に、件数・カバレッジ・ドメイン偏りで判定する
      const rescueAt = Date.now();
      if (i === 0 && candidateQueries.length > 1 && queryBudget() >= 2 && yahooWebPressure.canRequest(rescueAt)) {
        const conf = assessRetrievalConfidence(filtered, options.query);
        if (!conf.good) {
          const rescueQ = candidateQueries[1];
          // 順番・予算で断られたときは、初回の弱い結果を返さず、断る（弱い結果が共有キャッシュに入って、予算に余裕のある別の利用者に返らないように）。
          // ほかの失敗は、初回の結果をそのまま返す
          const rescueJson = await runAdmitted(rescueQ, rescueAt);
          if (!rescueJson || rescueJson === 'limited') candidateFailed = true;
          if (rescueJson && rescueJson !== 'limited' && Array.isArray(rescueJson.items) && rescueJson.items.length > 0) {
            const merged = mergeYahooWebQueryBatches(
              [
                { query: q, queryIndex: 0, items: json.items },
                { query: rescueQ, queryIndex: 1, items: rescueJson.items },
              ],
              options.query,
              options.includeDomains,
              options.excludeDomains,
            );
            if (merged.length > 0) {
              try { incrementSecurityCounter('sora_search_queries_total'); } catch {}
              return {
                items: merged,
                count: merged.length,
                source: 'web',
                originalQuery: options.query,
                bindingQuery: options.query,
                retrievalQueries: [q, rescueQ],
                effectiveQuery: options.query,
                isFallback: true,
                adaptiveUnion: true,
                confidenceReasons: conf.reasons,
              };
            }
          }
        }
      }
      json.items = filtered;
      json.count = json.items.length;
      json.source = 'web';
      json.effectiveQuery = q;
      json.isFallback = i > 0;
      try { incrementSecurityCounter('sora_search_queries_total'); } catch {}
      if (providerErrors.length > 0) json.providerErrors = providerErrors;
      if (candidateFailed) json.partial = true;
      return json;
    }
    if (!json) candidateFailed = true;
    if (json && Array.isArray(json.items)) {
      lastParsedData = json;
    } else if (!json && i < candidateQueries.length - 1) {
      await paceForYahooPressure(); // 候補クエリの次を試行（失敗は記録した）
    }
  }

  if (webSequentialThrottled) {
    const staleSeq = getYahooStaleCache<any>(flightKey);
    if (staleSeq) {
      try { incrementSecurityCounter('yahoo_stale_hit_total'); } catch {}
      return { ...staleSeq, stale: true, throttled: true, stopReason: 'provider_rate_limited' };
    }
    return {
      ...lastParsedData,
      items: [],
      count: 0,
      source: 'web',
      originalQuery: options.query,
      bindingQuery: options.query,
      retrievalQueries: [options.query],
      effectiveQuery: options.query,
      isFallback: false,
      throttled: true,
      stopReason: 'provider_rate_limited',
      ...(providerErrors.length > 0 ? { providerErrors } : {}),
    };
  }
  if (providerErrors.length > 0) {
    const staleTail = getYahooStaleCache<any>(flightKey);
    if (staleTail) {
      try { incrementSecurityCounter('yahoo_stale_hit_total'); } catch {}
      return { ...staleTail, stale: true };
    }
  }
  return {
    ...lastParsedData,
    items: [],
    count: 0,
    providerErrors,
    ...(!answered && providerErrors.length > 0 ? { failed: true } : {}),
  };
}

export interface YahooWebDirectItem { url: string; title?: string; snippet?: string; domain?: string; }

function stripYahooTags(text: string): string {
  return stripTags(text).replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&nbsp;/g, ' ').replace(/&middot;/g, '·').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
}

/** Yahooの縦断ナビ（画像・動画・地図・リアルタイム等）へのリンクか。結果候補にしない。 */
export function isYahooNavUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname !== 'yahoo.co.jp' && !u.hostname.endsWith('.yahoo.co.jp')) return false;
    return u.hostname === 'search.yahoo.co.jp' || u.pathname.includes('/search');
  } catch {
    return false;
  }
}

export interface YahooWebDirectOptions {
  updated?: 'all' | 'day' | 'week' | 'year';
  includeDomains?: string[];
}

const UPDATED_TO_VD: Record<string, string> = { day: 'd', week: 'w', year: 'y' };

/** 直接取得用の検索URLを組み立てる。期間と単一ドメイン条件を実パラメーターへ反映する。 */
export function buildYahooWebDirectUrl(query: string, opts: YahooWebDirectOptions = {}): string {
  let q = query;
  if (opts.includeDomains && opts.includeDomains.length === 1) {
    q += ' site:' + opts.includeDomains[0];
  } else if (opts.includeDomains && opts.includeDomains.length > 1) {
    q += ' (' + opts.includeDomains.map((d) => 'site:' + d).join(' OR ') + ')';
  }
  const params = new URLSearchParams({ p: q, ei: 'UTF-8' });
  const vd = opts.updated && opts.updated !== 'all' ? UPDATED_TO_VD[opts.updated] : undefined;
  if (vd) params.set('vd', vd);
  return 'https://search.yahoo.co.jp/search?' + params.toString();
}

/** Yahoo の Web 検索の 0 件のページの知らせ */
const YAHOO_NO_RESULTS_NOTICE = /一致する(?:情報|ウェブページ)は見つかりませんでした/;
/** Yahoo Web検索結果HTMLの直解析。MCPバイナリ429時のフォールバック用。 */
export function parseYahooWebHtml(html: string, maxItems = 10): YahooWebDirectItem[] {
  const out: YahooWebDirectItem[] = [];
  const push = (rawUrl: string, rawTitle: string, rawSnippet: string): void => {
    const url = stripYahooTags(rawUrl ?? '');
    if (!url || out.some((item) => item.url === url)) return;
    if (isYahooNavUrl(url)) return;
    const title = stripYahooTags(rawTitle ?? '');
    const snippet = stripYahooTags(rawSnippet ?? '');
    let domain: string | undefined;
    try {
      domain = new URL(url).hostname.replace(/^www\./, '');
    } catch {}
    out.push({ url, ...(title ? { title } : {}), ...(snippet ? { snippet } : {}), ...(domain ? { domain } : {}) });
  };
  // 現行マークアップ: sw-Card のタイトルリンクと概要文。旧フィクスチャにない場合の第一候補。
  const cardRe = /<a href="(https?:\/\/[^"]+)"[^>]*class="sw-Card__titleInner"[^>]*>(?:<br\/>)?<h3[^>]*><span>(.*?)<\/span>/g;
  let c: RegExpExecArray | null;
  while ((c = cardRe.exec(html)) !== null) {
    const after = html.slice(c.index, c.index + 8000);
    const s = after.match(/<p class="sw-Card__summary">(.*?)<\/p>/s);
    push(c[1] ?? '', c[2] ?? '', s ? s[1] : '');
    if (out.length >= maxItems) return out;
  }
  if (out.length > 0) return out;
  // 旧形式は結果領域 #web 内だけを読む
  const webSection = html.split('<div id="web">')[1]?.split('<div id="web_19">')[0];
  if (webSection) {
    const itemRe = /<li><a href="(https?:\/\/[^"]+)"[^>]*>(.*?)<\/a>(?:<div>(.*?)<\/div>)?/g;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(webSection)) !== null) {
      push(m[1] ?? '', m[2] ?? '', m[3] ?? '');
      if (out.length >= maxItems) break;
    }
    if (out.length > 0) return out;
  }
  // 結果を 1 件も読めなかった。0 件の知らせ（「一致する情報は見つかりませんでした」）のある検索結果のページだけを、本当の 0 件にする。
  // 混雑の知らせ・確認の画面・形の変わったカード（題名は検索結果のままでも）は、0 件にせず投げる（呼ぶ側は失敗として扱い、0 件の答えを保存せず、混み具合の成功にも数えない）
  if (html.includes('sw-Card__titleInner') || !/<title>[^<]*の検索結果 - Yahoo!検索<\/title>/.test(html) || !YAHOO_NO_RESULTS_NOTICE.test(html)) {
    throw new Error('Yahoo web search page has no readable results (not a results page)');
  }
  return out;
}

/** 直接fetchによるYahoo Web検索。MCPが429/空振りの場合のみ使う。 */
/** 直接fetchによるYahoo Web検索。MCPバイナリの指紋が制限される場合の主経路。 */
// ブラウザ指紋・間隔調整・SSRF検証は http_fetcher に集約。ここでは検索用ヘッダだけ足す。
const YAHOO_WEB_DIRECT_HEADERS: Record<string, string> = {
  Referer: 'https://search.yahoo.co.jp/',
};
/** Web 検索・動画検索のページを直接読むときの、ヘッダーまでと、本文の読み込みの、それぞれの時間の上限（ミリ秒） */
const YAHOO_DIRECT_TIMEOUT_MS = 15_000;
export async function fetchYahooWebDirect(query: string, maxItems = 10, signal?: AbortSignal, opts: YahooWebDirectOptions = {}): Promise<YahooWebDirectItem[]> {
  yahooGate.spend(); // 順番は通らない（Web 検索の主経路）。1 人の予算だけを使う。使い切っていれば、提供元へ出さずに断る
  const url = buildYahooWebDirectUrl(query, opts);
  const pending = fetchWithSafeRedirects(url, YAHOO_DIRECT_TIMEOUT_MS, 5, { ...YAHOO_WEB_DIRECT_HEADERS });
  const { response: res } = signal
    ? await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    ])
    : await pending;
  if (!res.ok) {
    throw new YahooProviderError(
      `Yahoo direct fetch failed: ${res.status}`,
      res.status,
      parseRetryAfterMs(res.headers.get('retry-after')),
    );
  }
  return parseYahooWebHtml(await readTextWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: YAHOO_DIRECT_TIMEOUT_MS, signal }), maxItems);
}

/** リアルタイムアイテムの正規化 (publishedTime, author_name, author_handle, url 正規化) */
export function normalizeRealtimeItem(item: any): Record<string, any> {
  const createdAtSec = typeof item.created_at === 'number' ? item.created_at : parseInt(item.created_at, 10);
  const publishedTime =
    !Number.isNaN(createdAtSec) && createdAtSec > 0
      ? new Date(createdAtSec * 1000).toISOString()
      : undefined;

  let authorHandle = item.author_handle ? String(item.author_handle).replace(/^@/, '') : '';
  let authorName = item.author_name || '';
  if (!authorName && !authorHandle && typeof item.author === 'string') {
    const m = item.author.match(/^(.*?)(?:\s*\(@?([a-zA-Z0-9_]+)\))?$/);
    if (m) {
      if (m[1]?.trim()) authorName = m[1].trim();
      if (m[2]?.trim()) authorHandle = m[2].trim();
    }
  }
  if (authorHandle) {
    authorHandle = authorHandle.replace(/^@/, '');
  }

  let url = item.url;
  if (typeof url === 'string') {
    try {
      const u = new URL(url);
      u.searchParams.delete('utm_source');
      u.searchParams.delete('utm_medium');
      u.searchParams.delete('utm_campaign');
      url = u.toString().replace(/\?$/, '');
    } catch {}
  }

  return {
    source: 'x' as const,
    id: String(item.id || item.statusId || ''),
    ...(authorName ? { author_name: authorName } : {}),
    ...(authorHandle ? { author_handle: authorHandle } : {}),
    text: typeof item.text === 'string' ? item.text : '',
    ...(url ? { url } : {}),
    ...(publishedTime || item.publishedTime ? { publishedTime: publishedTime || item.publishedTime } : {}),
    ...(typeof item.like_count === 'number' ? { like_count: item.like_count } : {}),
    ...(typeof item.reply_count === 'number' ? { reply_count: item.reply_count } : {}),
    ...(typeof item.repost_count === 'number' ? { repost_count: item.repost_count } : {}),
    ...(Array.isArray(item.media) && item.media.length > 0 ? { media: item.media } : {}),
    ...(item.isOfficial !== undefined ? { isOfficial: item.isOfficial } : {}),
    ...(item.detailEnriched !== undefined ? { detailEnriched: item.detailEnriched } : {}),
    ...(item.detailProvider !== undefined ? { detailProvider: item.detailProvider } : {}),
    ...(item.isNoteTweet !== undefined ? { isNoteTweet: item.isNoteTweet } : {}),
    // Preserve upstream retrieval provenance when re-normalizing final items.
    ...(item.providerRank !== undefined ? { providerRank: item.providerRank } : {}),
    ...(item.providerSort ? { providerSort: item.providerSort } : {}),
    ...(item.retrievalQuery ? { retrievalQuery: item.retrievalQuery } : {}),
    ...(item.retrievalQueryIndex !== undefined ? { retrievalQueryIndex: item.retrievalQueryIndex } : {}),
    ...(item.retrievalWave !== undefined ? { retrievalWave: item.retrievalWave } : {}),
    ...(item.providerRanks !== undefined ? { providerRanks: item.providerRanks } : {}),
    ...(item.rrfScore !== undefined ? { rrfScore: item.rrfScore } : {}),
  };
}

export interface YahooRealtimeOptions {
  query?: string;
  accountId?: string;
  fromUser?: string;
  toAccount?: string;
  hashtags?: string[] | string;
  excludeWords?: string[] | string;
  orWords?: string[];
  url?: string;
  sort?: 'recent' | 'popular';
  limit?: number;
  page?: number;
  disableFallback?: boolean;
  detailEnrichment?: boolean;
  verbose?: boolean;
  /** 固有名詞の判定材料。渡した時だけ、wave1 で網羅できない場合に固有名詞を守る緩和をする */
  anchorHints?: RealtimeAnchorHints;
  /** 優先する発信者。省略時はクエリの語から推定する（評判系の目印が無ければ公式優先） */
  focus?: RealtimeFocus;
  /** 守る固有名詞（呼び出し側が分かる場合）。クエリの語に対応すれば推定より優先する。anchorHints がある時だけ効く */
  anchor?: string;
  /** 返す投稿の上限（既定は limit、それも無ければ20）。deep search の realtimeLimit 用 */
  maxItems?: number;
  /** 試験用の差し込み。Yahoo 呼び出し */
  _callMcp?: typeof callYahooMcp;
  /** 試験用の差し込み。語ごとの総件数の取得 */
  _termTotals?: typeof fetchRealtimeTermTotals;
  /** 中のキャッシュ（語ごとの総件数・投稿の全文）を読まない。固有名詞の判定の Web 検索には、anchorHints を作る側が渡す */
  noCache?: boolean;
}

/** 返す投稿の既定の上限（search_realtime の limit の既定値と同じ）。 */
export const DEFAULT_REALTIME_ITEM_CAP = 20;

/** 固有名詞の判定材料。どちらも必要になった時だけ呼ばれる。 */
export interface RealtimeAnchorHints {
  /** Web 検索上位のタイトル */
  webTitles: () => Promise<string[]>;
  /** 固有名詞の公式 X アカウントの最近の投稿（別名の検出用）。公式が分からなければ空 */
  officialPosts: (anchor: string) => Promise<Array<{ text?: string }>>;
}

/**
 * Yahoo リアルタイム検索クエリ構築・サニタイズ
 * - X/Twitter 公式の from:xxx を Yahoo 仕様の id:xxx に自動置換
 * - accountId / fromUser を id:xxx に変換
 * - toAccount を @xxx に変換
 * - hashtags を #xxx に変換
 * - excludeWords を -xxx に変換
 * - orWords を (A B) に変換
 */
const REALTIME_HANDLE_RE = /^[A-Za-z0-9_]{1,30}$/;
const REALTIME_TOKEN_RE = /^[^\s()"'“”‘’『』「」]+$/;

/** URLや引用文字列の内部を除き、単独の from:演算子だけ id:へ変換する */
function convertFromOperatorToId(query: string): string {
  return query.replace(/(^|[\s(])from:([A-Za-z0-9_]+)/gi, '$1id:$2');
}

function hasQueryToken(baseQuery: string, token: string): boolean {
  return baseQuery.split(/\s+/).includes(token);
}

function assertRealtimeHandle(value: string, option: string): string {
  const clean = value.trim().replace(/^@/, '');
  if (!REALTIME_HANDLE_RE.test(clean)) {
    throw new Error(`Invalid ${option}: use 1-30 chars of A-Za-z0-9_ (got "${value}")`);
  }
  return clean;
}

function assertRealtimeToken(value: string, option: string): string {
  const clean = value.trim();
  if (!clean || !REALTIME_TOKEN_RE.test(clean)) {
    throw new Error(`Invalid ${option}: single token without spaces or query syntax (got "${value}")`);
  }
  return clean;
}

export function buildYahooRealtimeQuery(options: YahooRealtimeOptions | string): string {
  if (typeof options === 'string') {
    return convertFromOperatorToId(options).trim();
  }

  let baseQuery = (options.query || '').trim();
  // from: を id: に自動置換 (X/Twitter 記法への耐性)
  baseQuery = convertFromOperatorToId(baseQuery).trim();

  const tokens: string[] = [];

  // 特定アカウントの投稿: id:xxx
  const rawAccount = (options.accountId || options.fromUser || '').trim();
  if (rawAccount) {
    const cleanAccount = assertRealtimeHandle(rawAccount, options.accountId ? 'accountId' : 'fromUser');
    const accountRegex = new RegExp(`\\b(?:id|ID):${cleanAccount}\\b`, 'i');
    if (!accountRegex.test(baseQuery)) {
      tokens.push(`id:${cleanAccount}`);
    }
  }

  // 特定アカウント宛ての投稿: @xxx
  const rawTo = (options.toAccount || '').trim();
  if (rawTo) {
    const cleanTo = assertRealtimeHandle(rawTo, 'toAccount');
    const toRegex = new RegExp(`(^|\\s)@${cleanTo}\\b`, 'i');
    if (!toRegex.test(baseQuery)) {
      tokens.push(`@${cleanTo}`);
    }
  }

  // 特定ハッシュタグ: #xxx
  if (options.hashtags) {
    const tagList = Array.isArray(options.hashtags) ? options.hashtags : [options.hashtags];
    for (const rawTag of tagList) {
      if (!rawTag.trim()) continue;
      const cleanTag = assertRealtimeToken(rawTag.trim().replace(/^#/, ''), 'hashtags');
      if (!hasQueryToken(baseQuery, `#${cleanTag}`)) {
        tokens.push(`#${cleanTag}`);
      }
    }
  }

  // 除外キーワード: -xxx
  if (options.excludeWords) {
    const exList = Array.isArray(options.excludeWords) ? options.excludeWords : [options.excludeWords];
    for (const rawEx of exList) {
      if (!rawEx.trim()) continue;
      const cleanEx = assertRealtimeToken(rawEx.trim().replace(/^-/, ''), 'excludeWords');
      if (!hasQueryToken(baseQuery, `-${cleanEx}`)) {
        tokens.push(`-${cleanEx}`);
      }
    }
  }

  // OR検索: (A B)
  if (options.orWords && options.orWords.length > 0) {
    const cleanOr = options.orWords
      .map((w) => (w || '').trim())
      .filter(Boolean)
      .map((w) => assertRealtimeToken(w, 'orWords'));
    if (cleanOr.length > 1) {
      tokens.push(`(${cleanOr.join(' ')})`);
    } else if (cleanOr.length === 1) {
      tokens.push(cleanOr[0]);
    }
  }

  // URL / ドメイン指定
  if (options.url) {
    const rawUrl = options.url.trim();
    if (rawUrl) {
      if (/\s/.test(rawUrl)) throw new Error(`Invalid url: must not contain spaces (got "${options.url}")`);
      const urlToken = /^(?:URL|url):/.test(rawUrl) ? rawUrl : `URL:${rawUrl}`;
      if (!hasQueryToken(baseQuery, urlToken)) {
        tokens.push(urlToken);
      }
    }
  }

  const parts = [baseQuery, ...tokens].filter(Boolean);
  return parts.join(' ').trim();
}

/**
 * 複雑な検索式の判定。OR括弧・URL条件・引用符・未対応演算子を含む式は
 * 意味を変える自動relaxの対象にせず、原式の単発取得に固定する。
 */
export function requiresExactRealtimeQuery(query: string): boolean {
  const q = (query || '').trim();
  if (!q) return false;
  if (/[()]/.test(q)) return true;
  if (/["'“”‘’『』「」]/.test(q)) return true;
  if (/\bOR\b/i.test(q)) return true;
  if (/https?:\/\//i.test(q)) return true;
  if (/(?:^|\s)(?:URL|url):/.test(q)) return true;
  return false;
}

/** realtime HTTPキャッシュキー。完成クエリで識別し条件の混在を防ぐ。 */
export function buildRealtimeSearchCacheKey(options: YahooRealtimeOptions): string {
  return JSON.stringify([
    'search:realtime:json-v3',
    buildYahooRealtimeQuery(options),
    options.sort ?? 'recent',
    options.limit ?? 20,
    options.page ?? 1,
    options.disableFallback === true,
    options.verbose === true,
    options.focus ?? 'auto',
    options.anchor?.trim() || 'auto',
  ]);
}

/** 検索向けフォールバック候補クエリの自動抽出 (JST 相対日付解決・記号/日付正規化・ノイズ語句パージ・重要語抽出・修飾子保護) */
export function extractRealtimeFallbackQueries(query: string): string[] {
  if (!query || typeof query !== 'string') return [];
  const normalized = query.normalize('NFKC').trim();
  const candidates: string[] = [query.trim()];
  if (normalized !== query.trim()) {
    candidates.push(normalized);
  }

  // 修飾子 (id:xxx, @xxx, #xxx, -xxx) の抽出と保護
  const modifiers: string[] = [];
  let remaining = normalized;

  // id: / ID:
  remaining = remaining.replace(/\b(?:id|ID):([a-zA-Z0-9_]+)/gi, (_, id) => {
    modifiers.push(`id:${id}`);
    return ' ';
  });

  // @mention (単語先頭の @)
  remaining = remaining.replace(/(?:^|\s)@([a-zA-Z0-9_]+)/g, (_, m) => {
    modifiers.push(`@${m}`);
    return ' ';
  });

  // #hashtag
  remaining = remaining.replace(/(?:^|\s)#([^\s#]+)/g, (_, tag) => {
    modifiers.push(`#${tag}`);
    return ' ';
  });

  // -exclude
  remaining = remaining.replace(/(?:^|\s)-([^\s-]+)/g, (_, ex) => {
    modifiers.push(`-${ex}`);
    return ' ';
  });

  const modifierPrefix = modifiers.join(' ').trim();
  remaining = remaining.replace(/\s+/g, ' ').trim();

  // 1. 日付の検出 (絶対日付 or JST 相対日付, 年月日 / スラッシュ / ハイフン / ドット)
  let targetDateStr: string | null = null;
  const kanjiDateMatch = remaining.match(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/);
  if (kanjiDateMatch) {
    const month = parseInt(kanjiDateMatch[2], 10);
    const day = parseInt(kanjiDateMatch[3], 10);
    targetDateStr = `${month}/${day}`;
  } else {
    const ymSeparatedMatch = remaining.match(/(?:(\d{4})[-/.])?(\d{1,2})[-/.](\d{1,2})/);
    if (ymSeparatedMatch) {
      targetDateStr = `${parseInt(ymSeparatedMatch[2], 10)}/${parseInt(ymSeparatedMatch[3], 10)}`;
    } else {
      // 相対日付の判定（日本時間 JST: UTC+9）
      const now = new Date();
      const jstNow = new Date(now.getTime() + (9 * 60 + now.getTimezoneOffset()) * 60000);
      if (/(?:明日|あした|あす)/.test(remaining)) {
        const tomorrow = new Date(jstNow.getTime() + 24 * 60 * 60 * 1000);
        targetDateStr = `${tomorrow.getMonth() + 1}/${tomorrow.getDate()}`;
      } else if (/(?:今日|本日|きょう)/.test(remaining)) {
        targetDateStr = `${jstNow.getMonth() + 1}/${jstNow.getDate()}`;
      } else if (/(?:明後日|あさって)/.test(remaining)) {
        const dayAfter = new Date(jstNow.getTime() + 48 * 60 * 60 * 1000);
        targetDateStr = `${dayAfter.getMonth() + 1}/${dayAfter.getDate()}`;
      } else if (/(?:一昨日|おととい)/.test(remaining)) {
        const dayBeforeYesterday = new Date(jstNow.getTime() - 48 * 60 * 60 * 1000);
        targetDateStr = `${dayBeforeYesterday.getMonth() + 1}/${dayBeforeYesterday.getDate()}`;
      } else if (/(?:昨日|きのう)/.test(remaining)) {
        const yesterday = new Date(jstNow.getTime() - 24 * 60 * 60 * 1000);
        targetDateStr = `${yesterday.getMonth() + 1}/${yesterday.getDate()}`;
      }
    }
  }

  // 2. ノイズ語句の除去 (自然言語フレーズ、助詞、冗長語)
  const noisePattern = /(?:明日|あした|あす|今日|本日|きょう|一昨日|おととい|昨日|きのう|明後日|あさって|予定|スケジュール|情報|一覧|最新|公式|について|まとめ|何時|何時から|いつ|どこ|どこで|教えて|ライブ予定|ライブ情報|チケット情報|チケット一覧|開催情報|詳細|概要|購入方法|チケット購入方法|タイムテーブル|タイテ|出演時間)/g;
  const cleaned = remaining
    .replace(/(?:\d{4}年)?\d{1,2}月\d{1,2}日/g, '')
    .replace(/(?:\d{4}[-/.])?\d{1,2}[-/.]\d{1,2}/g, '')
    .replace(noisePattern, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const words = cleaned.split(' ').filter((w) => w.length > 0);
  const mainEntity = words[0] || '';

  // 3. 候補クエリの優先度生成 (修飾子を維持)
  const attachModifiers = (str: string) => {
    return modifierPrefix ? `${modifierPrefix} ${str}`.trim() : str.trim();
  };

  if (mainEntity && targetDateStr) {
    candidates.push(attachModifiers(`${mainEntity} ${targetDateStr}`));
    const [m, d] = targetDateStr.split('/');
    candidates.push(attachModifiers(`${mainEntity} ${m}月${d}日`));
  }

  if (words.length > 1) {
    candidates.push(attachModifiers(words.join(' ')));
  }

  if (mainEntity) {
    candidates.push(attachModifiers(mainEntity));
  }

  // 修飾子が存在し、キーワード単体でヒットしなかった場合のフォールバック（例: id:xxx 単体、#tag 単体）
  if (modifierPrefix) {
    candidates.push(modifierPrefix);
  }

  return Array.from(new Set(candidates.map((c) => c.trim()).filter((c) => c.length > 0)));
}

/** Realtime Retrieval v1: retrieval bounds (wave max 2, total max 5) */
export const MAX_REALTIME_RETRIEVAL_QUERIES = 5;
export const MAX_REALTIME_QUERIES_PER_WAVE = 2;

export interface RealtimeIntentRequirements {
  semanticRequirements: string[];
  protectedModifiers: string[];
}

function splitRealtimeQueryParts(query: string): { semantics: string[]; modifiers: string[] } {
  const normalized = (query || '').replace(/\bfrom:([a-zA-Z0-9_]+)/gi, 'id:$1').normalize('NFKC');
  const modifiers: string[] = [];
  let remaining = ` ${normalized} `;
  const addModifier = (m: string) => {
    modifiers.push(m.replace(/\s+/g, ' ').trim());
    return ' ';
  };
  // `(` の直前の - は、語頭に 1 つだけのときに限り除外の記号（-(A B)）。それ以外（foo-(bar)・(a)-(b)・--(a)）は語の一部でも
  // 記号でもないので外す。直前が - でない位置から始めて走査を線形に保つ
  remaining = remaining.replace(/(?<!-)-+(?=\()/g, (m, offset: number, str: string) => (m === '-' && /\s/.test(str[offset - 1]) ? m : ' '));
  // OR の括弧（(A B)・-(A B)）と URL: は、1 件の投稿にそろえる語ではないので修飾子にする（括弧の中の # や - は分けない）。
  // 入れ子は内側から外す（深さ 16 まで。それより深い残りは下の断片として 1 つにする）
  for (let prev = '', depth = 0; prev !== remaining && depth < 16; depth++) {
    prev = remaining;
    remaining = remaining.replace(/-?\([^()]*\)|(?:^|\s)(?:URL|url):\S+/g, addModifier);
  }
  remaining = remaining.replace(/\b(?:id|ID):([a-zA-Z0-9_]+)/gi, (_, id) => {
    modifiers.push(`id:${id}`);
    return ' ';
  });
  remaining = remaining.replace(/(?:^|\s)@([a-zA-Z0-9_]+)/g, (_, m) => {
    modifiers.push(`@${m}`);
    return ' ';
  });
  remaining = remaining.replace(/(?:^|\s)#([^\s#]+)/g, (_, tag) => {
    modifiers.push(`#${tag}`);
    return ' ';
  });
  // 括弧が閉じていない断片（A (B・A B)）も語にしない。閉じていない ( は末尾まで、対のない ) はその語だけ
  remaining = remaining.replace(/-?\([\s\S]*$|(?<![^\s(])[^\s(]*\)[^\s(]*/g, addModifier);
  remaining = remaining.replace(/(?:^|\s)-([^\s-]+)/g, (_, ex) => {
    modifiers.push(`-${ex}`);
    return ' ';
  });
  const semantics = remaining.replace(/\s+/g, ' ').trim().split(' ').filter((w) => w.length > 0);
  return { semantics, modifiers };
}

/**
 * Realtime Retrieval v1: original queryのみからintent requirementsを決定論的に抽出する。
 * candidate contextに依存するobserveRequirements()は停止判定に使わない。
 * 空白区切りsemantic termsはatomic requirementとして保持し、bigram縮約しない。
 */
export function extractRealtimeIntentRequirements(query: string): RealtimeIntentRequirements {
  if (!query || typeof query !== 'string') return { semanticRequirements: [], protectedModifiers: [] };
  const { semantics, modifiers } = splitRealtimeQueryParts(query);
  return { semanticRequirements: semantics, protectedModifiers: modifiers };
}

/**
 * Wave 1 exact-intent variants: original + 意味を削らないcanonical syntax variant
 * (protected modifiersを先頭へ移動)。同一文字列なら重複排除。semantic fallbackではない。
 */
export function buildRealtimeExactQueryVariants(query: string): string[] {
  const original = (query || '').trim();
  if (!original) return [];
  const { semantics, modifiers } = splitRealtimeQueryParts(original);
  const canonical = [...modifiers, ...semantics].join(' ').trim();
  const variants = [original];
  if (canonical && canonical !== original) variants.push(canonical);
  return variants.slice(0, MAX_REALTIME_QUERIES_PER_WAVE);
}

/**
 * Wave 2 minimal relaxation: drop-oneのみ。全subset(2^N)生成は禁止。
 * best itemのmissing termsを多く保持するcandidateを優先し、同点はoriginal順序で決定論的に並べる。
 * protected modifiersは常に維持し、modifier-only queryは生成しない。
 * keepTerm（固有名詞）を落とす候補は作らない。
 */
export function buildRealtimeRelaxationCandidates(
  semanticRequirements: string[],
  protectedModifiers: string[],
  missingTerms: string[],
  executedQueries: Set<string> | string[],
  keepTerm?: string,
): string[] {
  if (!Array.isArray(semanticRequirements) || semanticRequirements.length <= 1) return [];
  const executed = executedQueries instanceof Set ? executedQueries : new Set(executedQueries || []);
  const missingSet = new Set((missingTerms || []).map((t) => t.toLowerCase()));
  const prefix = (protectedModifiers || []).join(' ').trim();
  const scored: Array<{ query: string; score: number; dropped: number }> = [];
  for (let drop = 0; drop < semanticRequirements.length; drop++) {
    if (keepTerm !== undefined && semanticRequirements[drop] === keepTerm) continue;
    const retained = semanticRequirements.filter((_, i) => i !== drop);
    if (retained.length === 0) continue;
    const body = retained.join(' ').trim();
    const q = prefix ? `${prefix} ${body}`.trim() : body;
    if (!q || executed.has(q)) continue;
    let score = 0;
    for (const term of retained) {
      if (missingSet.has(term.toLowerCase())) score++;
    }
    scored.push({ query: q, score, dropped: drop });
  }
  scored.sort((a, b) => b.score - a.score || a.dropped - b.dropped);
  return scored.map((s) => s.query);
}

export interface RealtimeCoverageEvaluation {
  requiredTerms: string[];
  bestCoveredTerms: string[];
  missingTerms: string[];
  hasFullCoverage: boolean;
  authorConstraintSatisfied: boolean;
  /** 全ての語を含む投稿の数（hasFullCoverage は1件でも真になるため、割合の判断用） */
  itemsWithAllTerms: number;
  itemCount: number;
}

/**
 * per-item coverageでretrieval qualityを判定する。corpus全体の分散存在では判定しない。
 * -excludeはpositive coverage requirementにしない。authorはid: constraintのみ検証する。
 * termAliasesの別名を含む投稿は、その語を含むとみなす（=LOVE → イコラブ）。照合はNFKCで行う。
 */
export function evaluateRealtimeRetrievalCoverage(
  items: Array<Record<string, any>>,
  requirements: RealtimeIntentRequirements,
  termAliases: Record<string, string[]> = {},
): RealtimeCoverageEvaluation {
  const requiredTerms = requirements?.semanticRequirements || [];
  const protectedModifiers = requirements?.protectedModifiers || [];
  const idHandles = protectedModifiers
    .filter((m) => /^id:/i.test(m))
    .map((m) => m.slice(3).replace(/^@/, '').toLowerCase())
    .filter(Boolean);
  let bestCovered: string[] = [];
  let bestMissing: string[] = [...requiredTerms];
  let authorSatisfied = idHandles.length === 0;
  if (!Array.isArray(items) || items.length === 0 || requiredTerms.length === 0) {
    if (Array.isArray(items)) {
      for (const item of items) {
        const handle = String(item?.author_handle || '').replace(/^@/, '').toLowerCase();
        if (idHandles.length > 0 && idHandles.includes(handle)) {
          authorSatisfied = true;
          break;
        }
      }
      if (idHandles.length === 0) authorSatisfied = true;
    }
    return {
      requiredTerms,
      bestCoveredTerms: bestCovered,
      missingTerms: bestMissing,
      hasFullCoverage: requiredTerms.length === 0 && authorSatisfied && items.length > 0,
      authorConstraintSatisfied: authorSatisfied,
      itemsWithAllTerms: requiredTerms.length === 0 && Array.isArray(items) ? items.length : 0,
      itemCount: Array.isArray(items) ? items.length : 0,
    };
  }
  const norm = (s: string) => s.normalize('NFKC').toLowerCase();
  let itemsWithAllTerms = 0;
  for (const item of items) {
    const haystack = norm([
      item?.author_name || '',
      item?.author_handle || '',
      item?.author_handle ? `@${String(item.author_handle).replace(/^@/, '')}` : '',
      item?.text || '',
    ].join(' '));
    const covered = requiredTerms.filter((t) => [t, ...(termAliases[t] || [])].some((v) => haystack.includes(norm(v))));
    if (covered.length === requiredTerms.length) itemsWithAllTerms++;
    if (covered.length > bestCovered.length) {
      bestCovered = covered;
      const coveredSet = new Set(covered.map((t) => t.toLowerCase()));
      bestMissing = requiredTerms.filter((t) => !coveredSet.has(t.toLowerCase()));
    }
    const handle = String(item?.author_handle || '').replace(/^@/, '').toLowerCase();
    if (idHandles.length > 0 && idHandles.includes(handle)) authorSatisfied = true;
  }
  if (idHandles.length === 0) authorSatisfied = true;
  return {
    requiredTerms,
    bestCoveredTerms: bestCovered,
    missingTerms: bestMissing,
    hasFullCoverage: bestMissing.length === 0 && authorSatisfied,
    authorConstraintSatisfied: authorSatisfied,
    itemsWithAllTerms,
    itemCount: items.length,
  };
}

/** 全語を含む投稿がこの割合未満なら、1件だけ全語に一致しても網羅できたとみなさない（Yahoo が記号を無視している等）。 */
export const WEAK_COVERAGE_RATIO = 0.5;
/** 割合で判断するのに必要な最小の件数（少ない件数のぶれで追加の検索をしない）。 */
export const WEAK_COVERAGE_MIN_ITEMS = 6;

/**
 * canonical post identity: status ID > URL内status ID > normalized URL > stable fallback。
 * text単独をidentityにしない。同一本文・別IDは別postとして保持する。
 */
export function getRealtimeCanonicalIdentity(item: Record<string, any>): string {
  if (!item || typeof item !== 'object') return '';
  const directId = String(item.id || item.statusId || item.status_id || item.tweetId || '').trim();
  if (/^\d+$/.test(directId)) return `status:${directId}`;
  const url = typeof item.url === 'string' ? item.url : typeof item.link === 'string' ? item.link : '';
  if (url) {
    const m = url.match(/(?:\/status\/|\/i\/web\/status\/)(\d+)/i);
    if (m?.[1]) return `status:${m[1]}`;
    try {
      const u = new URL(url);
      u.searchParams.delete('utm_source');
      u.searchParams.delete('utm_medium');
      u.searchParams.delete('utm_campaign');
      const normalized = u.toString().replace(/\?$/, '').toLowerCase();
      if (normalized) return `url:${normalized}`;
    } catch {
      return `url:${url.trim().toLowerCase()}`;
    }
  }
  const handle = String(item.author_handle || item.author_name || '').replace(/^@/, '').trim().toLowerCase();
  const time = String(item.publishedTime || item.created_at || '').trim();
  const text = (typeof item.text === 'string' ? item.text : '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  if (text) return `fallback:${handle}|${time}|${text.slice(0, 240)}`;
  return '';
}

export interface YahooRealtimeQueryBatch {
  query: string;
  queryIndex: number;
  items: any[];
  throttled?: boolean;
  /** 429 の Retry-After（ミリ秒） */
  retryAfterMs?: number;
  wave?: number;
  sort?: 'recent' | 'popular';
}

/**
 * plan順でmergeしcanonical identityでdedupする。Promise completion順にしない。
 * contributingQueriesはmerged poolへunique postを1件以上提供したquery。
 */
export function mergeRealtimeQueryBatches(
  batches: YahooRealtimeQueryBatch[],
): { items: any[]; contributingQueries: string[] } {
  // X retrieval provenance (P0-X-04): providerRank / providerSort /
  // retrievalQuery / retrievalWave are preserved; repeats across
  // waves accumulate providerRanks and an RRF confidence score (P1-X-01).
  const seen = new Map<string, any>();
  const merged: any[] = [];
  const contributed = new Set<string>();
  for (const batch of batches) {
    if (!batch || !Array.isArray(batch.items)) continue;
    batch.items.forEach((raw: any, batchIndex: number) => {
      const key = getRealtimeCanonicalIdentity(raw);
      if (!key) return;
      const existing = seen.get(key);
      if (existing) {
        existing.providerRanks.push({ queryIndex: batch.queryIndex, rank: batchIndex + 1 });
        return;
      }
      const item = {
        ...raw,
        providerRank: batchIndex + 1,
        providerSort: batch.sort,
        retrievalQuery: batch.query,
        retrievalQueryIndex: batch.queryIndex,
        retrievalWave: batch.wave ?? 1,
        providerRanks: [{ queryIndex: batch.queryIndex, rank: batchIndex + 1 }],
      };
      seen.set(key, item);
      contributed.add(batch.query);
      merged.push(item);
    });
  }
  for (const item of merged) {
    try {
      item.rrfScore = reciprocalRankFusion(
        item.providerRanks.map((pr: any) => ({ key: String(pr.queryIndex), rank: pr.rank })),
      );
    } catch {}
  }
  const order = new Map<string, number>();
  batches.forEach((b, i) => {
    if (!order.has(b.query)) order.set(b.query, i);
  });
  const contributingQueries = [...contributed].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  return { items: merged, contributingQueries };
}

/** provider応答の読み取り。JSON直取得の {items} と既存MCP形状の両方を受け付ける。 */
function readRealtimeProviderList(res: any): any[] {
  if (!res || typeof res !== 'object') throw new Error('Invalid realtime provider response shape');
  if (Array.isArray((res as any).items)) return (res as any).items;
  const content = (res as any)?.content?.[0]?.text;
  if (typeof content !== 'string' || !content) throw new Error('Invalid realtime provider response shape');
  const parsed = JSON.parse(content);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray((parsed as any).items)) return (parsed as any).items;
  throw new Error('Invalid realtime provider response shape');
}

/** X のリアルタイム検索の 1 ページ（Yahoo の JSON の直取得）。Web 検索の直取得と同じく、順番は通らず、利用者ごとの予算を 1 回使う（使い切っていれば、提供元へ出さずに断る） */
export function searchYahooRealtimePageBudgeted(options: YahooRealtimePageOptions, deps?: Parameters<typeof searchYahooRealtimePage>[1]): ReturnType<typeof searchYahooRealtimePage> {
  yahooGate.spend();
  return searchYahooRealtimePage(options, deps);
}

/** 既定の realtime 取得。Yahoo JSON を直接呼び、MCP互換形状で返す。バイナリ不使用。 */
export async function callYahooRealtimeJson(toolName: string, args: Record<string, any>): Promise<any> {
  void toolName;
  const page = await searchYahooRealtimePageBudgeted({
    query: args.query,
    sort: args.sort,
    limit: args.limit,
    page: args.page,
  });
  return { content: [{ text: JSON.stringify({ items: page.items }) }] };
}

async function fetchRealtimeBatch(
  query: string,
  queryIndex: number,
  sort: 'recent' | 'popular',
  limit: number | undefined,
  page: number | undefined,
  callMcp: typeof callYahooMcp,
  wave = 1,
  errors?: Array<{ query: string; message: string }>,
): Promise<YahooRealtimeQueryBatch> {
  try {
    const mcpRes = await callMcp('yahoo_realtime_search', {
      query,
      sort,
      ...(limit ? { limit } : {}),
      ...(page ? { page } : {}),
    });
    const rawList = readRealtimeProviderList(mcpRes);
    return { query, queryIndex, wave, sort, items: rawList.map((item: any) => normalizeRealtimeItem(item)) };
  } catch (batchErr) {
    if (batchErr instanceof ResourceBusyError) throw batchErr; // 順番・予算の断りは、提供元の失敗にしない（429 で断る）
    errors?.push({ query, message: errorMessage(batchErr) || String(batchErr) });
    if (isYahooRateLimitedError(batchErr)) {
      const retryAfterMs = (batchErr as { retryAfterMs?: unknown }).retryAfterMs;
      return { query, queryIndex, wave, sort, items: [], throttled: true, ...(typeof retryAfterMs === 'number' ? { retryAfterMs } : {}) };
    }
    try { incrementSecurityCounter('sora_x_provider_error_total'); } catch {}
    return { query, queryIndex, wave, sort, items: [] };
  }
}

async function runRealtimeWave(
  queries: string[],
  startIndex: number,
  sort: 'recent' | 'popular',
  limit: number | undefined,
  page: number | undefined,
  callMcp: typeof callYahooMcp,
  wave = 1,
  errors?: Array<{ query: string; message: string }>,
): Promise<YahooRealtimeQueryBatch[]> {
  const settled = await Promise.allSettled(
    queries.map((q, i) => fetchRealtimeBatch(q, startIndex + i, sort, limit, page, callMcp, wave, errors)),
  );

  const busy = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected' && r.reason instanceof ResourceBusyError);
  if (busy) throw busy.reason;
  return settled.map((r, i) => {
    if (r.status === 'fulfilled') return r.value;
    errors?.push({ query: queries[i], message: 'wave settled without a response' });
    return { query: queries[i], queryIndex: startIndex + i, wave, sort, items: [] };
  });
}

const REALTIME_TERM_TOTAL_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 語ごとの X 総ヒット数（固有名詞の判定で、ありふれた語を下げる）。24時間キャッシュし、取得できなかった語は省く。
 * 取得件数は既定のまま問い合わせる。1件だけ取ると総ヒット数が過少に返る語がある（「内山優花」で 250 → 6）。
 */
export async function fetchRealtimeTermTotals(
  terms: string[],
  searchPage: typeof searchYahooRealtimePage = searchYahooRealtimePageBudgeted,
  { noCache = false }: { noCache?: boolean } = {},
): Promise<Record<string, number>> {
  const totals: Record<string, number> = {};
  await Promise.all(terms.map(async (term) => {
    const key = `rt-term-total:v2:${term.normalize('NFKC').toLowerCase()}`;
    const cached = noCache ? undefined : getFromCache<{ total: number }>(key);
    if (cached) {
      totals[term] = cached.total;
      return;
    }
    const page = await searchPage({ query: term }).catch(rethrowBusy(null));
    if (page?.total === undefined) return;
    totals[term] = page.total;
    setToCache(key, { total: page.total }, REALTIME_TERM_TOTAL_TTL_MS);
  }));
  return totals;
}

interface ResolvedRealtimeAnchor {
  term: string;
  alias?: string;
  /** wave1 で固有名詞を含む投稿が少ない（Yahoo が記号を無視する等）。最後に固有名詞も別名も無い投稿を除く */
  broken: boolean;
}

/**
 * 固有名詞の解決。呼び出し側の指定がクエリの語に対応すればそれを使う。
 * 推定の判定材料（Web タイトル・総ヒット数）は候補が2語以上の時だけ、別名は壊れている時だけ取りに行く。
 */
/**
 * アンカーの判定の失敗は握って、判定なしで続ける。ただし、Web 検索の順番・予算の断り（ResourceBusyError）は握らず、断る
 * （握ると、ノイズの混ざった劣化した結果が共有キャッシュに入り、予算に余裕のある別の利用者に返る）
 */
function rethrowBusy<T>(fallback: T): (error: unknown) => T {
  return (error) => {
    if (error instanceof ResourceBusyError) throw error;
    return fallback;
  };
}

async function resolveRealtimeAnchor(
  terms: string[],
  wave1Items: any[],
  hints: RealtimeAnchorHints,
  termTotals: (terms: string[]) => Promise<Record<string, number>>,
  preferred?: string,
): Promise<ResolvedRealtimeAnchor | undefined> {
  const detect = async () => {
    const candidates = anchorCandidates(terms);
    const [titles, totals] = candidates.length > 1
      ? await Promise.all([hints.webTitles().catch(rethrowBusy([])), termTotals(candidates).catch(rethrowBusy({}))])
      : [[], {}];
    return detectRealtimeAnchor(terms, titles, totals);
  };
  const term = matchPreferredAnchor(terms, preferred) ?? await detect();
  if (!term) return undefined;
  const broken = isAnchorBroken(term, wave1Items);
  const alias = broken ? detectAliasFromOfficialPosts(await hints.officialPosts(term).catch(rethrowBusy([])), terms) : undefined;
  return { term, ...(alias ? { alias } : {}), broken };
}

/** Yahoo リアルタイム検索 (Retrieval v1: bounded query union + parallel waves + adaptive stop) */
export async function searchYahooRealtime(options: YahooRealtimeOptions): Promise<{
  items: any[];
  count: number;
  effectiveQuery: string;
  originalQuery: string;
  isFallback: boolean;
  source: 'x';
  focus: RealtimeFocus;
  retrievalQueries: string[];
  contributingQueries: string[];
  resultsMerged: boolean;
  executedWaves: number;
  stopReason: string;
  requiredTerms: string[];
  coveredTerms: string[];
  missingTerms: string[];
  anchorTerm?: string;
  aliasTerms?: string[];
  anchorFiltered?: number;
  omittedCount?: number;
  throttled?: boolean;
  partial?: boolean;
  providerErrors?: Array<{ query: string; message: string }>;
  /** 429 で止めたとき（throttled）の Retry-After（ミリ秒） */
  retryAfterMs?: number;
}> {
  const builtQuery = buildYahooRealtimeQuery(options);
  const originalQuery = builtQuery || (typeof options === 'object' ? options.query || '' : options);
  const sort = options.sort || 'recent';
  const limit = options.limit;
  const page = options.page;
  const detailEnrichment = typeof options === 'object' && options.detailEnrichment !== undefined
    ? options.detailEnrichment
    : true;
  const callMcp: typeof callYahooMcp = options._callMcp || callYahooRealtimeJson;
  const fetchTermTotals: typeof fetchRealtimeTermTotals = options._termTotals || fetchRealtimeTermTotals;
  const termTotals = (terms: string[]) => fetchTermTotals(terms, undefined, { noCache: options.noCache });
  // wave1 で網羅できなかった時だけ解決する（それまで undefined = 従来の緩和）
  let anchor: ResolvedRealtimeAnchor | undefined;
  const anchorAliases = (): Record<string, string[]> => (anchor?.alias ? { [anchor.term]: [anchor.alias] } : {});
  const focus: RealtimeFocus = (options as YahooRealtimeOptions).focus ?? detectRealtimeFocus(originalQuery);
  // 第三者優先: 評判・感想などの目印は必須語にしない（「内山優花 感想」に揃う投稿は1件しかない）
  const parsedRequirements = extractRealtimeIntentRequirements(originalQuery);
  const focusMarkers = focus === 'public' ? parsedRequirements.semanticRequirements.filter(isPublicFocusTerm) : [];
  const contentTerms = parsedRequirements.semanticRequirements.filter((t) => !focusMarkers.includes(t));
  const requirements: RealtimeIntentRequirements = focusMarkers.length > 0 && contentTerms.length > 0
    ? { semanticRequirements: contentTerms, protectedModifiers: parsedRequirements.protectedModifiers }
    : parsedRequirements;

  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 40)) {
    throw new Error(`Invalid realtime limit: integer 1-40 expected (got ${String(limit)})`);
  }
  if (page !== undefined && (!Number.isInteger(page) || page < 1)) {
    throw new Error(`Invalid realtime page: integer >= 1 expected (got ${String(page)})`);
  }

  // provider障害と正常0件を区別する。wave内の1件でも正常応答があれば継続する。
  const providerErrors: Array<{ query: string; message: string }> = [];
  const throwIfTotalFailure = (items: any[]) => {
    if (items.length === 0 && providerErrors.length > 0) {
      throw new Error(
        `Yahoo realtime provider failed: ${providerErrors.map((e) => `${e.query}: ${e.message}`).join('; ')}`,
      );
    }
  };

  const finish = async (
    batches: YahooRealtimeQueryBatch[],
    executedWaves: number,
    stopReason: string,
    coverage: RealtimeCoverageEvaluation,
    exactVariants: string[],
  ) => {
    // 全取得がprovider障害で空の場合は0件成功に見せかけず例外にする。
    // throttled終端は正常な停止状態（throttledマーカー付きで返却）のため除外する。
    if (stopReason !== 'throttled') throwIfTotalFailure(mergeRealtimeQueryBatches(batches).items);
    // 固有名詞が壊れている時は、固有名詞も別名も含まない投稿（記号を無視された別物）を除く
    let anchorFiltered = 0;
    if (anchor?.broken) {
      const keep = [anchor.term, ...(anchor.alias ? [anchor.alias] : [])];
      const before = mergeRealtimeQueryBatches(batches).items.length;
      batches = batches.map((b) => ({ ...b, items: b.items.filter((i) => postMentions(i, keep)) }));
      const kept = mergeRealtimeQueryBatches(batches).items;
      anchorFiltered = before - kept.length;
      coverage = evaluateRealtimeRetrievalCoverage(kept, requirements, anchorAliases());
    }
    const { items: merged, contributingQueries } = mergeRealtimeQueryBatches(batches);
    try {
      incrementSecurityCounter('sora_x_stop_total');
      if (stopReason === 'query_budget') incrementSecurityCounter('sora_x_query_budget_stop_total');
      if (stopReason === 'full_coverage') incrementSecurityCounter('sora_x_full_coverage_stop_total');
    } catch {}
    try { incrementSecurityCounter('sora_x_wave_total', Math.max(1, executedWaves)); } catch {}
    const retrievalQueries = batches.map((b) => b.query);
    const resultsMerged = contributingQueries.length >= 2;
    const exactSet = new Set(exactVariants);
    const isFallback = contributingQueries.some((q) => !exactSet.has(q));
    const effectiveQuery = contributingQueries.length === 1
      ? contributingQueries[0]
      : originalQuery;
    // X-native policy: recent/popular preserve provider order (no generic BM25 rerank).
    // 上限は返す件数だけに効く。取得は上の wave で済んでおり、省いた件数は omittedCount で返す
    const selection = selectRealtimeItems(merged, {
      cap: (options as YahooRealtimeOptions).maxItems ?? limit ?? DEFAULT_REALTIME_ITEM_CAP,
      focus,
      terms: coverage.requiredTerms,
      aliases: anchorAliases(),
    });
    let finalItems = selection.items;
    if (detailEnrichment && finalItems.length > 0 && originalQuery) {
      const { items: enriched } = await enrichRealtimeItemsWithXDetail(
        finalItems,
        originalQuery,
        defaultXDetailProvider,
        { verbose: options.verbose === true, noCache: options.noCache },
      );
      finalItems = enriched;
    } else if (finalItems.length > 0) {
      finalItems = finalItems.map((it) => cleanRealtimeItem(it, options.verbose === true));
    }
    return {
      source: 'x' as const,
      originalQuery,
      effectiveQuery,
      isFallback,
      focus,
      count: finalItems.length,
      items: finalItems,
      retrievalQueries,
      contributingQueries,
      resultsMerged,
      executedWaves,
      stopReason,
      requiredTerms: coverage.requiredTerms,
      coveredTerms: coverage.bestCoveredTerms,
      missingTerms: coverage.missingTerms,
      ...(anchor ? { anchorTerm: anchor.term } : {}),
      ...(anchor?.alias ? { aliasTerms: [anchor.alias] } : {}),
      ...(anchor?.broken ? { anchorFiltered } : {}),
      ...(selection.omitted > 0 ? { omittedCount: selection.omitted } : {}),
      ...(providerErrors.length > 0 ? { partial: true, providerErrors: [...providerErrors] } : {}),
    };
  };

  /** 429 で止めた結果の印。Retry-After（いちばん長いもの）があれば残す */
  const throttledResult = <T extends object>(done: T, from: YahooRealtimeQueryBatch[]) => {
    const retryAfterMs = Math.max(0, ...from.map((b) => b.retryAfterMs ?? 0));
    return { ...done, throttled: true, ...(retryAfterMs > 0 ? { retryAfterMs } : {}) };
  };

  // 緩めない指定・複雑な式・2ページ目以降は、原式の単発取得に固定し、意味を変えるrelaxを行わない。429 は、ほかの波と同じく throttled で止める
  const fallbackDisabled = options.disableFallback === true;
  if (fallbackDisabled || requiresExactRealtimeQuery(builtQuery) || (page !== undefined && page > 1)) {
    const q = builtQuery;
    const batches = q ? await runRealtimeWave([q], 0, sort, limit, page, callMcp, 1, providerErrors) : [];
    if (batches.some((b) => b.throttled)) {
      const exactCov = evaluateRealtimeRetrievalCoverage([], requirements);
      const exactDone = await finish([], 0, 'throttled', exactCov, q ? [q] : []);
      return throttledResult(exactDone, batches);
    }
    const merged = mergeRealtimeQueryBatches(batches);
    throwIfTotalFailure(merged.items);
    const coverage = evaluateRealtimeRetrievalCoverage(merged.items, requirements);
    const stopReason = fallbackDisabled ? 'fallback_disabled' : coverage.hasFullCoverage ? 'full_coverage' : 'no_next_candidate';
    return finish(batches, batches.length > 0 ? 1 : 0, stopReason, coverage, q ? [q] : []);
  }

  const prefix = requirements.protectedModifiers.join(' ').trim();
  const withPrefix = (body: string) => (prefix ? `${prefix} ${body}` : body).trim();
  // 第三者優先で目印がある時は、目印つき（投稿に書かれない「評判」などは外す）と目印なしを並行して検索する
  const exactVariants = requirements === parsedRequirements
    ? buildRealtimeExactQueryVariants(builtQuery)
    : [...new Set([
        withPrefix(parsedRequirements.semanticRequirements.filter((t) => !isSearchExcludedTerm(t)).join(' ')),
        withPrefix(contentTerms.join(' ')),
      ])];
  const batches: YahooRealtimeQueryBatch[] = [];
  const executed = new Set<string>();
  let executedWaves = 0;
  let sawThrottle = false;

  const takeBudget = (candidates: string[]): string[] => {
    const out: string[] = [];
    for (const q of candidates) {
      if (batches.length + out.length >= MAX_REALTIME_RETRIEVAL_QUERIES) break;
      if (out.length >= MAX_REALTIME_QUERIES_PER_WAVE) break;
      if (!q || executed.has(q)) continue;
      out.push(q);
    }
    return out;
  };

  // Wave 1: exact intent (original + canonical syntax variant)
  const wave1Queries = takeBudget(exactVariants);
  if (wave1Queries.length > 0) {
    const res = await runRealtimeWave(wave1Queries, batches.length, sort, limit, page, callMcp, 1, providerErrors);
    for (const b of res) {
      batches.push(b);
      executed.add(b.query);
      if (b.throttled) sawThrottle = true;
    }
    executedWaves = 1;
    if (sawThrottle) {
      const w1Cov = evaluateRealtimeRetrievalCoverage(mergeRealtimeQueryBatches(batches).items, requirements);
      const w1Done = await finish(batches, executedWaves, 'throttled', w1Cov, exactVariants);
      return throttledResult(w1Done, batches);
    }
  }
  let coverage = evaluateRealtimeRetrievalCoverage(mergeRealtimeQueryBatches(batches).items, requirements);
  const anchorHints = (options as YahooRealtimeOptions).anchorHints;
  const anchorEnabled = anchorHints !== undefined;
  // 1件だけ全語に一致しても、大半が全語を含まなければ網羅できたとはみなさない（判定材料がある時だけ）
  const weakCoverage = anchorEnabled && coverage.hasFullCoverage
    && coverage.itemCount >= WEAK_COVERAGE_MIN_ITEMS
    && coverage.itemsWithAllTerms / coverage.itemCount < WEAK_COVERAGE_RATIO;
  if (coverage.hasFullCoverage && !weakCoverage) {
    return finish(batches, executedWaves, 'full_coverage', coverage, exactVariants);
  }
  if (requirements.semanticRequirements.length === 0) {
    return finish(batches, executedWaves, 'no_semantic_requirements', coverage, exactVariants);
  }

  // 固有名詞（anchor）: 判定材料を渡された時だけ解決する。解決できなければ従来の緩和。
  if (anchorEnabled && anchorHints) {
    anchor = await resolveRealtimeAnchor(
      requirements.semanticRequirements,
      mergeRealtimeQueryBatches(batches).items,
      anchorHints,
      termTotals,
      (options as YahooRealtimeOptions).anchor,
    ).catch(rethrowBusy(undefined));
  }
  // 全語に一致した投稿が少ないだけで、固有名詞は壊れていなければ、従来どおり網羅できたものとして終える
  if (weakCoverage && !anchor?.broken) {
    anchor = undefined;
    return finish(batches, executedWaves, 'full_coverage', coverage, exactVariants);
  }
  // 固有名詞を落とす緩和はしない。壊れていて別名があれば、別名に置き換えて緩和する（=LOVE → イコラブ）
  const toRelaxed = (t: string) => (anchor?.alias && t === anchor.term ? anchor.alias : t);
  const relaxTerms = requirements.semanticRequirements.map(toRelaxed);
  const relaxAnchor = anchor ? toRelaxed(anchor.term) : undefined;
  const evaluate = () => evaluateRealtimeRetrievalCoverage(mergeRealtimeQueryBatches(batches).items, requirements, anchorAliases());

  // Wave 2: minimal relaxation (missing-term-driven drop-one, max 2)。別名があれば別名での全語検索を先頭に置く
  const wave2Candidates = [
    ...(anchor?.alias ? [withPrefix(relaxTerms.join(' '))] : []),
    ...buildRealtimeRelaxationCandidates(
      relaxTerms,
      requirements.protectedModifiers,
      coverage.missingTerms.map(toRelaxed),
      executed,
      relaxAnchor,
    ),
  ];
  const wave2Queries = takeBudget(wave2Candidates);
  if (wave2Queries.length > 0) {
    const res2 = await runRealtimeWave(wave2Queries, batches.length, sort, limit, page, callMcp, 2, providerErrors);
    for (const b of res2) {
      batches.push(b);
      executed.add(b.query);
      if (b.throttled) sawThrottle = true;
    }
    executedWaves = 2;
    if (sawThrottle) {
      const w2Done = await finish(batches, executedWaves, 'throttled', evaluate(), exactVariants);
      return throttledResult(w2Done, batches);
    }
  }
  coverage = evaluate();
  if (coverage.hasFullCoverage) {
    return finish(batches, executedWaves, 'full_coverage', coverage, exactVariants);
  }
  if (batches.length >= MAX_REALTIME_RETRIEVAL_QUERIES) {
    return finish(batches, executedWaves, 'query_budget', coverage, exactVariants);
  }

  // Wave 3: bounded rescue (unexecuted drop-one remainder + missing-term singles)。
  // 固有名詞があれば、不足語の単独検索（無関係な投稿ばかりになる）の代わりに固有名詞だけで検索する
  const rescue: string[] = [];
  const remainder = buildRealtimeRelaxationCandidates(
    relaxTerms,
    requirements.protectedModifiers,
    coverage.missingTerms.map(toRelaxed),
    executed,
    relaxAnchor,
  );
  for (const q of remainder) {
    if (!executed.has(q) && !rescue.includes(q)) rescue.push(q);
  }
  for (const term of relaxAnchor ? [relaxAnchor] : coverage.missingTerms) {
    const q = withPrefix(term);
    if (q && !executed.has(q) && !rescue.includes(q) && term.trim()) rescue.push(q);
  }
  const wave3Queries = takeBudget(rescue);
  if (wave3Queries.length === 0) {
    return finish(batches, executedWaves, 'no_candidates', coverage, exactVariants);
  }
  const res3 = await runRealtimeWave(wave3Queries, batches.length, sort, limit, page, callMcp, 3, providerErrors);
  for (const b of res3) {
    batches.push(b);
    executed.add(b.query);
    if (b.throttled) sawThrottle = true;
  }
  executedWaves = 3;
  coverage = evaluate();
  if (sawThrottle) {
    const done = await finish(batches, executedWaves, 'throttled', coverage, exactVariants);
    return throttledResult(done, batches);
  }
  throwIfTotalFailure(mergeRealtimeQueryBatches(batches).items);
  if (coverage.hasFullCoverage) {
    return finish(batches, executedWaves, 'full_coverage', coverage, exactVariants);
  }
  if (batches.length >= MAX_REALTIME_RETRIEVAL_QUERIES) {
    return finish(batches, executedWaves, 'query_budget', coverage, exactVariants);
  }
  return finish(batches, executedWaves, 'waves_complete', coverage, exactVariants);
}

const X_SNIPPET_FALLBACK_WARNING = 'X の投稿を取得できませんでした（FxTwitter・Yahoo のリアルタイム検索の失敗）。検索結果の題名と概要だけを返します。時間をおいて再試行してください';
const X_TIMELINE_FALLBACK_WARNING = 'X の投稿を取得できませんでした（FxTwitter の失敗）。このアカウントの最近の投稿を返します（頼んだ投稿を含まないことがあります）。時間をおいて再試行してください';
/** X の投稿の代わりのページ（警告つき）を含む検索の結果。scrape と同じく、search_deep・search_web（formats）の応答も短くだけキャッシュする（再監査 4 回目 C N2） */
export function hasXFallbackPage(items: unknown): boolean {
  return Array.isArray(items) && items.some((item) => Array.isArray(item?.warnings)
    && item.warnings.some((w: unknown) => w === X_SNIPPET_FALLBACK_WARNING || w === X_TIMELINE_FALLBACK_WARNING));
}

/** X (Twitter) アカウントページやポストURLからリアルタイム検索・スニペットを用いてコンテンツを抽出（未ログイン遮断バイパス） */
export async function fetchTweetsForUrlOrUser(
  urlOrHandle: string,
  options: { limit?: number; contextTitle?: string; snippet?: string; noCache?: boolean; _searchPage?: typeof searchYahooRealtimePage } = {},
): Promise<{ title: string; content: string; author?: string; publishedTime?: string; siteName: string; warnings?: string[] } | null> {
  let handle = '';
  let statusId = '';

  // URL は X のホスト（isXUrl）のときだけパスを読む。URL でなければ "handle" "handle/status/123" として読む
  let path = urlOrHandle;
  if (/^https?:\/\//i.test(urlOrHandle)) path = isXUrl(urlOrHandle) ? new URL(urlOrHandle).pathname.slice(1) : '';
  // 1. 個別ポストURL (/status/123456 または /i/web/status/123456) の判定
  const statusMatch = path.match(/^(?:i\/web\/status\/|([a-zA-Z0-9_]{1,30})\/status\/)(\d+)/i);
  if (statusMatch) {
    if (statusMatch[1]) handle = statusMatch[1];
    statusId = statusMatch[2];
  } else {
    // アカウントトップ (/username) の判定
    const userMatch = path.match(/^@?([a-zA-Z0-9_]{1,30})(?:\/|$|\?)/i);
    if (userMatch) {
      const extracted = userMatch[1].toLowerCase();
      const reserved = ['home', 'explore', 'notifications', 'messages', 'i', 'settings', 'search'];
      if (!reserved.includes(extracted)) {
        handle = userMatch[1];
      }
    }
  }

  if (!handle && !statusId && !options.contextTitle && !options.snippet) return null;

  // FxTwitter・リアルタイム検索のどちらかが失敗したか。失敗して概要だけの本文になったら、警告を付ける（scrape は、警告つきの結果を短くだけキャッシュする）
  let upstreamFailed = false;
  // statusId が判明している場合、まず FxTwitter detail を 1回直接試行 (Note Tweet 全文取得)
  if (statusId) {
    try {
      const detail = await defaultXDetailProvider.fetchStatus(statusId, { noCache: options.noCache });
      // 画像・動画だけの投稿は、その URL を本文にする
      const body = detail?.text || detail?.media?.join('\n');
      if (detail && body) {
        const author = detail.author
          ? `${detail.author.name} (@${detail.author.screenName})`
          : handle ? `@${handle}` : 'X User';
        const title = options.contextTitle || `${author} on X${detail.text ? `: "${detail.text.slice(0, 50)}..."` : ''}`;
        const markdown = `# ${title}\n\nURL: ${urlOrHandle}\nAuthor: ${author}\n\n${body}`;
        return {
          title,
          content: markdown.trim(),
          author,
          publishedTime: detail.createdAt,
          siteName: 'X (Twitter)',
        };
      }
    } catch (error) {
      if (error instanceof ResourceBusyError) throw error; // 順番・予算の断りで、欠けた結果を作らない（scrape の共有のキャッシュに入る）
      upstreamFailed = true; // fail-soft: 既存の Yahoo リアルタイム検索・スニペットフォールバックへ
    }
  }

  // 検索クエリ: ハンドルが分かれば本人の投稿（id:）だけを使う。表示名での検索は別人の投稿を拾うため
  // （「＝LOVE_official」で「LOVE off vocal」の投稿など）、ハンドルが分からない時だけ使う
  const searchQueries: string[] = [];
  if (handle) {
    searchQueries.push(`id:${handle}`);
  } else if (options.contextTitle) {
    const cleanTitle = options.contextTitle
      .replace(/\s*\(@?[a-zA-Z0-9_]+\)\s*\/.*$/, '')
      .replace(/\s*\/\s*(?:X|Twitter)\s*$/i, '')
      .replace(/^[^\s]+ on X:\s*"?/i, '')
      .trim();
    if (cleanTitle.length > 2) searchQueries.push(cleanTitle);
  }

  const searchPage: typeof searchYahooRealtimePage = options._searchPage || searchYahooRealtimePageBudgeted;
  let matchedItems: any[] = [];
  let authorName = '';

  for (const q of searchQueries) {
    try {
      const page = await searchPage({ query: q, sort: 'recent', limit: options.limit || 15 });
      const lowerHandle = handle.toLowerCase();
      const items = handle
        ? page.items.filter((it: any) => (it.author_handle || '').replace(/^@/, '').toLowerCase() === lowerHandle)
        : page.items;
      if (items.length > 0) {
        matchedItems = items;
        authorName = items[0].author_name || (items[0] as any).author || handle;
        break;
      }
    } catch (error) {
      if (error instanceof ResourceBusyError) throw error; // 順番・予算の断りで、欠けた結果を作らない（scrape の共有のキャッシュに入る）
      upstreamFailed = true;
    }
  }

  // リアルタイム検索でヒットしなかった場合、または個別ポストでスニペット/タイトルがある場合のフォールバック
  if (matchedItems.length === 0) {
    if (options.snippet || options.contextTitle) {
      const displayAuthor = authorName || (handle ? `@${handle}` : 'X User');
      const textBody = options.snippet || options.contextTitle || '';
      const markdown = `# ${options.contextTitle || `${displayAuthor} / X`}\n\nURL: ${urlOrHandle}\n\n${textBody}`;
      return {
        title: options.contextTitle || `${displayAuthor} (@${handle}) / X`,
        content: markdown.trim(),
        author: displayAuthor,
        siteName: 'X (Twitter)',
        ...(upstreamFailed ? { warnings: [X_SNIPPET_FALLBACK_WARNING] } : {}),
      };
    }
    return null;
  }

  const displayAuthor = authorName || (handle ? `@${handle}` : 'X User');
  const latestPublished = matchedItems[0]?.created_at
    ? new Date(matchedItems[0].created_at * 1000).toISOString()
    : undefined;

  let markdown = `# ${displayAuthor} (@${handle || displayAuthor}) - X (Twitter) 最新ポスト\n\n`;
  if (statusId && options.snippet) {
    markdown += `### ポスト本文\n${options.snippet}\n\n---\n\n`;
  }

  markdown += `### 最新ポスト一覧\n\n`;
  for (const tweet of matchedItems.slice(0, options.limit || 10)) {
    const dateStr = tweet.created_at
      ? new Date(tweet.created_at * 1000).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })
      : '';
    const author = tweet.author_name ? `${tweet.author_name} (@${tweet.author_handle})` : `@${tweet.author_handle}`;
    markdown += `#### ${author} [${dateStr}]\n${tweet.text}\n\n`;
  }

  return {
    title: options.contextTitle || `${displayAuthor} (@${handle}) / X`,
    content: markdown.trim(),
    author: displayAuthor,
    publishedTime: latestPublished,
    siteName: 'X (Twitter)',
    // 投稿の本文（FxTwitter）を取れず、アカウントの最近の投稿で代えた。頼んだ投稿を含まないことがあるので、警告を付ける（scrape は短くだけキャッシュする）
    ...(upstreamFailed ? { warnings: [X_TIMELINE_FALLBACK_WARNING] } : {}),
  };
}

/** 上流の item.source（例: "YouTube"）は platform に移し、Sora の source を固定する。 */
/**
 * 同梱のバイナリの検索の答え（JSON）を読む。一覧の欄（items・サジェストは suggestions）の無い答え（エラーの知らせなど）は投げる。
 * 呼ぶ側は raw（上流の不調の印。1 分だけ残す）にし、0 件の答えにしない（再監査 5 回目）
 */
function binaryListJson(content: string, list: 'items' | 'suggestions' = 'items'): any {
  const json = JSON.parse(content);
  if (!Array.isArray(json?.[list])) throw new Error(`Yahoo search binary answered without ${list}`);
  return json;
}

export function normalizeYahooMediaItems(json: any, source: 'image' | 'video'): any {
  json.source = source;
  if (Array.isArray(json.items)) {
    json.items = json.items.map((item: any) => ({
      ...item,
      ...(item.source && item.source !== source ? { platform: item.source } : {}),
      source,
    }));
  }
  return json;
}

/** Yahoo 画像検索 */
export async function searchYahooImage(options: {
  query: string;
  limit?: number;
  page?: number;
}): Promise<any> {
  const mcpRes = await callYahooMcp('yahoo_image_search', {
    query: options.query,
    ...(options.limit ? { limit: options.limit } : {}),
    ...(options.page ? { page: options.page } : {}),
  });

  const content = mcpRes?.content?.[0]?.text || '{}';
  try {
    return normalizeYahooMediaItems(binaryListJson(content), 'image');
  } catch {
    return { source: 'image', raw: content };
  }
}

export type YahooVideoUpdated = 'all' | 'hour' | 'day' | 'week' | 'month' | 'year';
export type YahooVideoPlatform = 'all' | 'youtube' | 'tiktok' | 'x' | 'instagram' | 'niconico' | 'dailymotion';

export interface YahooVideoSearchOptions {
  query: string;
  limit?: number;
  page?: number;
  /** 投稿日の期間（Yahoo の動画検索の絞り込み） */
  updated?: YahooVideoUpdated;
  /** 動画サイト。YouTube・ニコニコ・Dailymotion は Yahoo の絞り込み、ほかは検索語の site: で絞る */
  platform?: YahooVideoPlatform;
}

// Yahoo の動画検索のページの URL の指定（2026-10-26 にページの JavaScript から確認）。pd は投稿日、st は動画サイト、b は何件目から。
// st が無い TikTok・X・Instagram は、検索語に site: を足すと、そのサイトの動画だけになる（実測で 20 件すべて TikTok）
const VIDEO_UPDATED_PD: Partial<Record<YahooVideoUpdated, string>> = { hour: '0', day: '1', week: '2', month: '3', year: '4' };
const VIDEO_PLATFORM_ST: Partial<Record<YahooVideoPlatform, string>> = { youtube: 'youtube', niconico: 'niconico', dailymotion: 'dailymotion' };
const VIDEO_PLATFORM_DOMAIN: Partial<Record<YahooVideoPlatform, string>> = { tiktok: 'tiktok.com', x: 'x.com', instagram: 'instagram.com' };
const VIDEO_PAGE_SIZE = 20;

export function buildYahooVideoSearchUrl(options: YahooVideoSearchOptions): string {
  const domain = options.platform ? VIDEO_PLATFORM_DOMAIN[options.platform] : undefined;
  const params = new URLSearchParams({ p: domain ? `${options.query} site:${domain}` : options.query, ei: 'UTF-8' });
  const pd = options.updated ? VIDEO_UPDATED_PD[options.updated] : undefined;
  if (pd) params.set('pd', pd);
  const st = options.platform ? VIDEO_PLATFORM_ST[options.platform] : undefined;
  if (st) params.set('st', st);
  if (options.page && options.page > 1) params.set('b', String((options.page - 1) * VIDEO_PAGE_SIZE + 1));
  return 'https://search.yahoo.co.jp/video/search?' + params.toString();
}

/** Yahoo の動画検索のページ（__NEXT_DATA__）の結果を、同梱の MCP の検索と同じ形で読む。 */
export function parseYahooVideoHtml(html: string): any[] {
  const json = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  const items = json ? JSON.parse(json)?.props?.initialState?.domainState?.videoAlgo?.items : undefined;
  if (!Array.isArray(items)) throw new Error('Yahoo video search page has no results data');
  const out = items.flatMap((item: any) => {
    if (typeof item?.refererUrl !== 'string' || !item.refererUrl) return []; // 動画の URL の無い項目は読めない
    const summary = stripYahooTags(item.summary ?? '');
    return [{
      id: item.id,
      title: stripYahooTags(item.title ?? ''),
      url: item.refererUrl,
      duration: item.duration,
      ...(summary ? { summary } : {}),
      thumbnail: item.thumbnail?.url,
      upload_date: item.uploadDate,
      uploader: item.uploader,
      source: item.source,
    }];
  });
  // 項目はあるのに 1 つも読めないページは、形の変化（0 件の答えにしない）
  if (items.length > 0 && out.length === 0) throw new Error('Yahoo video search page has results the parser cannot read');
  return out;
}

/**
 * 期間・動画サイトを付けて、Yahoo の動画検索のページを直接読む（同梱の MCP は検索語と件数しか受け付けない）。
 * 同梱の MCP と同じく、Yahoo への間隔を守り、ブレーカーが開いている間は送らず、429 でブレーカーを開く。
 */
async function fetchYahooVideoDirect(options: YahooVideoSearchOptions): Promise<any> {
  throwIfYahooBreakerOpen();
  const refund = await yahooGate.admit(throwIfYahooBreakerOpen);
  try {
    throwIfYahooBreakerOpen();
  } catch (error) {
    refund();
    throw error;
  }
  const { response } = await fetchWithSafeRedirects(buildYahooVideoSearchUrl(options), YAHOO_DIRECT_TIMEOUT_MS, 5, { ...YAHOO_WEB_DIRECT_HEADERS }).catch(rethrowAsYahooFailure);
  if (!response.ok) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
    if (response.status !== 429) throw new YahooProviderError(`Yahoo video search failed: ${response.status}`, response.status, retryAfterMs);
    tripYahooBreaker();
    // ブレーカーが開いている間のやり直しは断る（REST は 500）ので、Retry-After はその間を含める
    throw new YahooProviderError(`Yahoo video search failed: ${response.status}`, response.status, Math.max(retryAfterMs ?? 0, yahooBreakerCooldownMs()) || undefined);
  }
  const items = parseYahooVideoHtml(await readTextWithLimit(response, DEFAULT_MAX_BODY_BYTES, { timeoutMs: YAHOO_DIRECT_TIMEOUT_MS })).slice(0, options.limit ?? VIDEO_PAGE_SIZE);
  return { ok: true, provider: 'yahoo_japan', vertical: 'video', query: options.query, page: options.page ?? 1, count: items.length, items };
}

/** Yahoo 動画検索 */
export async function searchYahooVideo(options: YahooVideoSearchOptions): Promise<any> {
  // URL を検索語にすると関係ない動画が返るので、検索せずに読み方を返す
  if (splitQueryUrls(options.query).urls.length > 0) {
    return {
      source: 'video', query: options.query, count: 0, items: [],
      message: '検索語が URL です。URL の動画は、YouTube なら get_youtube、ほかは scrape で読んでください。',
    };
  }
  if ((options.updated && options.updated !== 'all') || (options.platform && options.platform !== 'all')) {
    return normalizeYahooMediaItems(await fetchYahooVideoDirect(options), 'video');
  }
  const mcpRes = await callYahooMcp('yahoo_video_search', {
    query: options.query,
    ...(options.limit ? { limit: options.limit } : {}),
    ...(options.page ? { page: options.page } : {}),
  });

  const content = mcpRes?.content?.[0]?.text || '{}';
  try {
    return normalizeYahooMediaItems(binaryListJson(content), 'video');
  } catch {
    return { source: 'video', raw: content };
  }
}

/** Yahoo ニュース検索 */
export async function searchYahooNews(options: {
  query: string;
  limit?: number;
}): Promise<any> {
  const mcpRes = await callYahooMcp('yahoo_news_search', {
    query: options.query,
    ...(options.limit ? { limit: options.limit } : {}),
  });

  const content = mcpRes?.content?.[0]?.text || '{}';
  try {
    const json = binaryListJson(content);
    json.source = 'news';
    if (Array.isArray(json.items)) {
      json.items = json.items.map((item: any) => ({
        source: 'news' as const,
        siteName: 'Yahoo!ニュース',
        publisher: item.publisher,
        author: item.publisher,
        publishedTime: item.published_at,
        ...item,
      }));
    }
    return json;
  } catch {
    return { source: 'news', raw: content };
  }
}

/** Yahoo 知恵袋検索 */
export async function searchYahooChiebukuro(options: {
  query: string;
  limit?: number;
  page?: number;
  status?: 'all' | 'open' | 'vote' | 'solved';
}): Promise<any> {
  const mcpRes = await callYahooMcp('yahoo_chiebukuro_search', {
    query: options.query,
    ...(options.limit ? { limit: options.limit } : {}),
    ...(options.page ? { page: options.page } : {}),
    ...(options.status && options.status !== 'all' ? { status: options.status } : {}),
  });

  const content = mcpRes?.content?.[0]?.text || '{}';
  try {
    const json = binaryListJson(content);
    json.source = 'chiebukuro';
    if (Array.isArray(json.items)) {
      // 同梱バイナリの欄は posted_at・updated_at・answer_count（ベストアンサーの欄は無い）。日時は文書の欄（postedAt・updatedAt）にも入れる
      const normalized = json.items.map((item: any) => ({
        source: 'chiebukuro' as const,
        siteName: 'Yahoo!知恵袋',
        publishedTime: item.posted_at || item.updated_at,
        ...(item.posted_at ? { postedAt: item.posted_at } : {}),
        ...(item.updated_at ? { updatedAt: item.updated_at } : {}),
        snippet: item.snippet || item.description || item.content,
        ...item,
      }));
      json.items = rerankSearchResults(normalized, options.query);
      json.count = json.items.length;
    }
    return json;
  } catch {
    return { source: 'chiebukuro', raw: content };
  }
}

/** Yahoo サジェスト（キーワード補完） */
export async function getSuggestedKeywords(options: {
  query: string;
  limit?: number;
}): Promise<any> {
  const mcpRes = await callYahooMcp('yahoo_suggest_keywords', {
    query: options.query,
    ...(options.limit ? { limit: options.limit } : {}),
  });

  const content = mcpRes?.content?.[0]?.text || '{}';
  try {
    const json = binaryListJson(content, 'suggestions');
    json.source = 'suggest';
    return json;
  } catch {
    return { source: 'suggest', raw: content };
  }
}

/** Web 検索結果アイテム一覧から公式 X アカウント (@handle) を自動抽出 */
export function extractOfficialXHandleFromWebResults(items: any[]): string | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  for (const item of items) {
    const url = item.url || item.link || '';
    if (!url) continue;
    // 投稿URL、ハッシュタグ、インテント等は除外
    if (/(?:\/status\/|\/i\/|intent\/|share|search|hashtag)/i.test(url)) {
      continue;
    }
    // x.com または twitter.com のアカウントトップURLを検出
    if (!/^https?:\/\//i.test(url) || !isXUrl(url)) continue;
    const link = new URL(url);
    const match = (link.pathname + link.hash).match(/^\/(?:#!\/)?@?([a-zA-Z0-9_]{1,30})\/?$/i);
    if (match?.[1]) {
      const handle = match[1];
      // 予約語や機能パスを除外
      if (!/^(about|help|settings|login|signup|tos|privacy|download|jobs|home|explore)$/i.test(handle)) {
        return handle;
      }
    }
  }
  return undefined;
}

/**
 * 固有名詞の公式 X アカウントを探す。表示名（Web 結果のタイトル）が固有名詞を含むアカウントだけを採る
 * （「ライブ 予定 =LOVE」の結果に出る @LoveLive_staff を拾わない）。
 * クエリの Web 結果に無ければ、固有名詞を x.com に絞って Web 検索する（通常の検索は公式が出たり出なかったりする）。
 */
export async function findOfficialXHandle(anchor: string, webItems: any[] = [], { noCache }: { noCache?: boolean } = {}): Promise<string | undefined> {
  const pick = (items: any[]) => extractOfficialXHandleFromWebResults(items.filter((i) => termHits(anchor, String(i?.title || ''))));
  const fromQuery = pick(webItems);
  if (fromQuery) return fromQuery;
  // 順番・予算の断りは握らない（握ると、公式なしの欠けた結果が、共有のキャッシュに入る）
  const res: any = await searchYahooWeb({ query: anchor, includeDomains: ['x.com'], disableFallback: true, noCache }).catch(rethrowBusy(null));
  return pick(Array.isArray(res?.items) ? res.items : []);
}

/**
 * search_realtime 単体用の固有名詞の判定材料。Web 検索は必要になった時に1回だけ行い、
 * 公式アカウントの投稿は別名が必要な時だけ取得する。
 */
export function createWebAnchorHints(query: string, { noCache }: { noCache?: boolean } = {}): RealtimeAnchorHints {
  let webItems: Promise<any[]> | undefined;
  const items = () => (webItems ??= searchYahooWeb({
    query: extractRealtimeIntentRequirements(query).semanticRequirements.join(' '),
    disableFallback: true,
    noCache,
  })
    .then((r: any) => (Array.isArray(r?.items) ? r.items : []))
    .catch(rethrowBusy([])));
  return {
    webTitles: async () => (await items()).map((i: any) => String(i?.title || '')),
    officialPosts: async (anchor) => {
      const handle = await findOfficialXHandle(anchor, await items(), { noCache });
      if (!handle) return [];
      const res = await searchYahooRealtime({ accountId: handle, limit: 20, sort: 'recent', detailEnrichment: false, noCache });
      return res.items;
    },
  };
}

/**
 * 公式枠と一般枠のリアルタイム検索結果を重複排除し、公式投稿を最上位に配置してマージ
 */
export function mergeRealtimeItemsWithDedup(
  officialItems: any[],
  publicItems: any[],
): any[] {
  const seenKeys = new Set<string>();
  const merged: any[] = [];

  // 1. 公式枠の登録 (最優先)
  if (Array.isArray(officialItems)) {
    for (const item of officialItems) {
      const key = (item.url || item.id || item.text || '').trim();
      if (key && !seenKeys.has(key)) {
        seenKeys.add(key);
        merged.push({
          ...item,
          isOfficial: true,
        });
      }
    }
  }

  // 2. 一般枠の登録 (公式枠と重複しないものを追加)
  if (Array.isArray(publicItems)) {
    for (const item of publicItems) {
      const key = (item.url || item.id || item.text || '').trim();
      if (key && !seenKeys.has(key)) {
        seenKeys.add(key);
        merged.push({
          ...item,
          isOfficial: false,
        });
      }
    }
  }

  return merged;
}
