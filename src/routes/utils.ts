import type { Context } from 'hono';
import { BrowserDeadlineError } from '../browser_deadline.js';
import { AccessDeniedError, BlockedDestinationError, errorMessage, QuotaExceededError, ResourceBusyError, WatchLimitError } from '../errors.js';
import { ConvertLimitError } from '../html_convert.js';
import { BodyTimeoutError } from '../net/safe_transport.js';
import { PdfParseLimitError } from '../pdf.js';

/**
 * JSON の本文の最上位で null の項目を、指定なしとして取り除く（None・nil を「未指定」として送るクライアント向け）。
 * 必須の項目が null なら、取り除いたあとの検証で欠けとして 400 になる。オブジェクトでない本文はそのまま返す。
 */
export function dropNullFields(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null));
}

/** JSON の本文を読む。JSON として読めなければ 400 INVALID_JSON の応答を返す（呼び出し側は Response かどうかで分ける） */
export async function jsonBodyOr400(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }
}

/**
 * 構造化エラーレスポンス ヘルパー
 */
export function formatError(
  c: Context,
  message: string,
  code = 'INTERNAL_ERROR',
  status: 400 | 401 | 403 | 404 | 408 | 413 | 422 | 429 | 500 | 502 = 500,
  retryable = false,
  details?: unknown,
) {
  return c.json(
    {
      error: message,
      code,
      status,
      retryable,
      ...(details ? { details } : {}),
    },
    status,
  );
}

/** 混み合って断られたときの code: ブラウザの枠・セッションは BROWSER_BUSY（これまでどおり）、共有の外部資源（地名の検索など）は RESOURCE_BUSY */
export type BusyCode = 'BROWSER_BUSY' | 'RESOURCE_BUSY';

/**
 * 資源（ブラウザの枠・共有の外部資源の順番・予算）が混み合って断られたとき（ResourceBusyError。設計 6。穴 25）の、エラーの情報（code・status・retryable・Retry-After の秒数）。
 * ほかの失敗は undefined（呼び出し側が、これまでどおり分類する）。ストリームは、200 で開いたあとなので、error イベントにこれを入れる
 */
export function busyEventFields(err: unknown): { code: BusyCode; status: 429; retryable: true; retryAfterSec: number } | undefined {
  if (!(err instanceof ResourceBusyError)) return undefined;
  return { code: err.resource === 'browser' ? 'BROWSER_BUSY' : 'RESOURCE_BUSY', status: 429, retryable: true, retryAfterSec: err.retryAfterSec };
}

/** 混み合って断られたとき（ResourceBusyError）の応答: 429 と Retry-After（秒）。ほかの失敗は undefined */
export function busyResponse(c: Context, err: unknown): Response | undefined {
  const fields = busyEventFields(err);
  if (!fields) return undefined;
  c.header('Retry-After', String(fields.retryAfterSec));
  return formatError(c, (err as ResourceBusyError).message, fields.code, fields.status, fields.retryable);
}

/** 日次クォータの 429 の本文（認証のミドルウェアの 429 と同じ形。件数を数える呼び出しは、求めた件数 requested も付く） */
export function quotaBody(err: QuotaExceededError) {
  return {
    error: 'Too Many Requests: Daily quota limit exceeded',
    code: 'RATE_LIMIT_EXCEEDED' as const,
    status: 429 as const,
    retryable: false,
    limit: err.limit,
    current: err.current,
    requested: err.requested,
    message: err.message,
  };
}

/** 日次クォータを超える件数の呼び出しを断ったとき（QuotaExceededError。設計 6。穴 26）の応答: 429 と Retry-After（次の UTC の日の始まりまでの秒）。ほかの失敗は undefined */
export function quotaResponse(c: Context, err: unknown): Response | undefined {
  if (!(err instanceof QuotaExceededError)) return undefined;
  c.header('Retry-After', String(err.retryAfterSec));
  return c.json(quotaBody(err), 429);
}

/**
 * ウォッチの上限を超える呼び出しを断ったとき（WatchLimitError。設計 6。穴 18・24）の応答: 429。
 * 登録数の上限（WATCH_LIMIT_EXCEEDED）は、待っても空かない（delete が要る）ので retryable false で Retry-After なし。
 * 確認の最小の間隔（WATCH_TOO_FREQUENT）は retryable true で、Retry-After（あと何秒か）。ほかの失敗は undefined
 */
export function watchLimitResponse(c: Context, err: unknown): Response | undefined {
  if (!(err instanceof WatchLimitError)) return undefined;
  const tooFrequent = err.code === 'WATCH_TOO_FREQUENT';
  if (tooFrequent) c.header('Retry-After', String(err.retryAfterSec));
  return formatError(c, err.message, err.code, 429, tooFrequent, tooFrequent ? { limit: err.limit, retryAfterSec: err.retryAfterSec } : { limit: err.limit, current: err.current });
}

/**
 * 取得・ブラウザの失敗の REST のコードを、例外の種類で決める（文は見ない。文には呼び出し側の URL が入り、URL の語で 403・408 に変わっていた）。
 * 断った宛先は 403 SSRF_BLOCKED・権限が無いものは 403 FORBIDDEN（どちらもやり直しても同じ）、時間切れは 408 TIMEOUT。ほかは undefined
 */
export function failureClass(err: unknown): { code: 'SSRF_BLOCKED' | 'FORBIDDEN' | 'TIMEOUT'; status: 403 | 408; retryable: boolean } | undefined {
  if (err instanceof BlockedDestinationError) return { code: 'SSRF_BLOCKED', status: 403, retryable: false };
  if (err instanceof AccessDeniedError) return { code: 'FORBIDDEN', status: 403, retryable: false };
  // 名前が TimeoutError: puppeteer の時間切れと、AbortSignal.timeout の理由（Bun の fetch と、静的な取得 fetchWithSafeRedirects が投げる）。
  // PDF の解析・ページの変換の別プロセスは、時間の上限で止めたもの（reason 'time'）だけ（メモリなどの上限は 500）
  const timeout = err instanceof BodyTimeoutError || err instanceof BrowserDeadlineError
    || ((err instanceof PdfParseLimitError || err instanceof ConvertLimitError) && err.reason === 'time')
    || (err as { name?: unknown } | null)?.name === 'TimeoutError';
  return timeout ? { code: 'TIMEOUT', status: 408, retryable: true } : undefined;
}

/**
 * 経路の catch で、500 などの経路ごとの失敗にする前に呼ぶ: 混み合いは 429（busyResponse）、断った宛先・権限が無いは 403、時間切れは 408（failureClass）。
 * ほかは undefined（呼び出し側が、これまでどおりの失敗を返す）
 */
export function failureResponse(c: Context, err: unknown): Response | undefined {
  const busy = busyResponse(c, err);
  if (busy) return busy;
  const failure = failureClass(err);
  return failure && formatError(c, errorMessage(err) || failure.code, failure.code, failure.status, failure.retryable);
}
