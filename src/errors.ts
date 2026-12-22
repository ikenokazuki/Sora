/** catch で受けた値（unknown）から message を取り出す。文字列の message が無ければ undefined。 */
export function errorMessage(err: unknown): string | undefined {
  const message = (err as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : undefined;
}

/** catch で受けた値（unknown）から文字列の code を取り出す。無ければ undefined。 */
export function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * 例外の種類だけ（文字列の code、無ければ文字列の name、どちらも無ければ 'unknown error'）。
 * 秘密を含む宛先（Webhook など）への fetch の例外を記録するとき用。Bun の fetch の例外の文（message）は宛先の URL を
 * 丸ごと含むので、文は出さない（例: code `UnexpectedRedirect`・`ConnectionRefused`、時間切れは code が数なので name `TimeoutError`）。
 */
export function errorKind(err: unknown): string {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return errorCode(err) ?? (typeof name === 'string' ? name : 'unknown error');
}

/** scrape（url・urls）と REST の /scrape・/scrape/batch の入力の誤り（REST では 400 の INVALID_INPUT）。取得の前に見つけたものに使う */
export class ScrapeInputError extends Error {}

/**
 * Sora の守りが宛先を断った（プライベートネットワーク・安全でないホスト・名前を引けない・内部の IP への解決）。REST では 403 の SSRF_BLOCKED（やり直しても同じ）。
 * REST のコードは、文でなく、この種類で決める（文には、呼び出し側の URL が入る）
 */
export class BlockedDestinationError extends Error {}

/** 呼び出し側に、その資源を使う権限が無い（ほかの利用者のブラウザセッションなど）。REST では 403 の FORBIDDEN */
export class AccessDeniedError extends Error {}

/**
 * 断った理由（公平な待ち行列。設計 6。穴 25）:
 * tenant_queue_full = その利用者が待てる数の上限・queue_full = 全体で待てる数の上限・queue_timeout = 待ち時間の上限・
 * tenant_budget = その利用者の、一定の時間あたりの予算（回数）を使い切った
 * （ブラウザセッションの数。設計 6。穴 22）session_limit = 全体のセッション数の上限（ほかの利用者のセッションは閉じない）
 * （tenant ごとのブラウザのプロセス。設計 2）process_limit = 同時に持てるプロセスの数の上限（閉じてよい、使っていないプロセスが無い）
 * （出口のゲートウェイ）connection_limit = 同時の接続数の上限（その利用者の分か、全体）
 * （読み込み中の本文）memory_limit = 読み込み中の本文の量の上限（その利用者の分か、全体）
 */
export type BusyReason = 'tenant_queue_full' | 'queue_full' | 'queue_timeout' | 'tenant_budget' | 'session_limit' | 'process_limit' | 'connection_limit' | 'memory_limit';

/** 混み合った資源: ブラウザの枠・セッション（browser）、地名の検索（geocoding）、Yahoo、国の情報の提供元（country_intel）、住所データの構築（address）、出口のゲートウェイの接続（egress）、読み込み中の本文の量（body） */
export type BusyResource = 'browser' | 'geocoding' | 'yahoo' | 'country_intel' | 'address' | 'pdf' | 'convert' | 'hts' | 'egress' | 'body';

/**
 * 資源（ブラウザの枠・セッションの数・共有の外部資源の順番）が混み合っていて、待たせずに（または待たせたあとに）断ったときの例外。
 * REST では 429 と Retry-After（秒）、MCP ではエラーの文になる。再試行してよい
 */
export class ResourceBusyError extends Error {
  constructor(
    message: string,
    readonly reason: BusyReason,
    readonly retryAfterSec = 5,
    /** 何が混み合っているか（既定はブラウザ。これまでの呼び方は、そのまま） */
    readonly resource: BusyResource = 'browser',
  ) {
    super(message);
    this.name = 'ResourceBusyError';
  }
}

/**
 * 日次クォータ（SORA_AUTH_DAILY_LIMIT）を超える件数の呼び出しを、始める前に断ったときの例外（一括・crawl は、件数分を数える。設計 6。穴 26）。
 * REST では 429（RATE_LIMIT_EXCEEDED）と Retry-After（次の UTC の日の始まりまでの秒）、MCP ではエラーの文になる。その日のうちは、再試行しても通らない
 */
export class QuotaExceededError extends Error {
  constructor(
    /** 1 日の上限（回数） */
    readonly limit: number,
    /** 断った時点の、今日の回数 */
    readonly current: number,
    /** この呼び出しが足そうとした件数（最初の 1 回の要求の分を除く） */
    readonly requested: number,
  ) {
    super(`日次クォータ（1 日 ${limit} 回）を超えるため、始めません。この呼び出しは、あと ${requested} 回分を数えますが、今日の回数は ${current} 回です。次の UTC の日の始まりに戻ります`);
    this.name = 'QuotaExceededError';
  }

  /** 次の UTC の日の始まりまでの秒（Retry-After） */
  get retryAfterSec(): number {
    return secondsUntilNextUtcDay();
  }
}

/** 次の UTC の日の始まりまでの秒（日次クォータが戻るまで。1 以上） */
export function secondsUntilNextUtcDay(now = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

/**
 * ウォッチの上限を超える呼び出しを、取得も保存もせずに断ったときの例外（設計 6。穴 18・24）:
 * WATCH_LIMIT_EXCEEDED = 1 人の登録数の上限・WATCH_TOO_FREQUENT = 同じウォッチを確認できる最小の間隔の中。
 * REST では 429（と、間隔のときは Retry-After の秒）、MCP ではエラーの文になる
 */
export class WatchLimitError extends Error {
  constructor(
    readonly code: 'WATCH_LIMIT_EXCEEDED' | 'WATCH_TOO_FREQUENT',
    message: string,
    /** 登録数の上限（WATCH_LIMIT_EXCEEDED のとき）または最小の間隔の秒（WATCH_TOO_FREQUENT のとき） */
    readonly limit: number,
    /** いまの登録数（WATCH_LIMIT_EXCEEDED のとき） */
    readonly current = 0,
    /** もう一度試せるまでの秒（WATCH_TOO_FREQUENT のとき） */
    readonly retryAfterSec = 0,
  ) {
    super(message);
    this.name = 'WatchLimitError';
  }
}
