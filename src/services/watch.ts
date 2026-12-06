import { createHash } from 'crypto';
import { assertScrapeInputs, scrapeUrl, unreadablePageReason } from '../scraper.js';
import { deliverWebhook } from '../enrichment.js';
import {
  dbClaimWatchCheck,
  dbCountWatchTargets,
  dbReleaseWatchCheck,
  dbSaveWatchTarget,
  dbBeginWatchCheck,
  dbGetWatchTarget,
  dbListWatchTargets,
  dbUpdateWatchTargetCheck,
  dbDeleteWatchTarget,
  type WatchTargetRecord,
} from '../db.js';
import { errorCode, errorKind, errorMessage, ResourceBusyError, WatchLimitError } from '../errors.js';
import { busyEventFields } from '../routes/utils.js';
import { limits as currentLimits, type Limits } from '../security/limits.js';
import { incrementSecurityCounter } from '../security/metrics.js';

export class WatchSelectorNotFoundError extends Error {
  readonly code = 'WATCH_SELECTOR_NOT_FOUND';
  constructor(selector: string, url: string) {
    super(`Watch selector not found: ${selector} (${url})`);
    this.name = 'WatchSelectorNotFoundError';
  }
}

export class WatchNotFoundError extends Error {
  readonly code = 'WATCH_NOT_FOUND';
  constructor(targetId: string) {
    super(`Watch target not found: ${targetId}`);
    this.name = 'WatchNotFoundError';
  }
}

/** 取得したページそのものを読めなかった（HTTP の状態が 400 以上・TikTok の確認の画面）。確認の失敗で、変化ではない */
export class WatchPageUnavailableError extends Error {
  readonly code = 'WATCH_PAGE_UNAVAILABLE';
  constructor(url: string, reason: string) {
    super(`Watch page unavailable: ${reason} (${url})`);
    this.name = 'WatchPageUnavailableError';
  }
}

export interface WatchCheckResult {
  targetId: string;
  url: string;
  changed: boolean;
  previousHash?: string;
  currentHash: string;
  diffSummary?: string;
  snapshotSnippet?: string;
  checkedAt: string;
  webhookSent?: boolean;
  errorCode?: string;
  /** 最小の間隔（確認できる間隔の下限）の中なので、取得せずに見送った（一括の確認だけ） */
  skipped?: boolean;
  /** 見送ったとき・混み合いで断られたとき（一括の確認だけ）、もう一度確認できるまでの秒 */
  retryAfterSec?: number;
}

/** 文字列の SHA-256 ハッシュを算出 */
export function computeContentHash(content: string): string {
  return createHash('sha256').update(content.trim()).digest('hex');
}

/** 監視ターゲットの登録 (新規または更新)。持ち主は tenantId。別の tenant が持つ id への登録は断る */
export async function registerWatchTarget(options: {
  tenantId: string;
  id?: string;
  url: string;
  title?: string;
  selector?: string;
  webhookUrl?: string;
  initialFetch?: boolean;
  /** 上限の値。省くと、SORA_ISOLATION の水準の値（テスト用に差し替えられる） */
  limits?: Readonly<Limits>;
}, scrapeImpl: typeof scrapeUrl = scrapeUrl
): Promise<{ target: WatchTargetRecord; initialResult?: WatchCheckResult; initialError?: { code: string; message: string } }> {
  const lim = options.limits ?? currentLimits();
  // セレクタの形（長さ・重い形）は、確認のときの scrape と同じ検査を、保存の前に当てる（断った登録は残さない。REST は 400）
  if (options.selector !== undefined) assertScrapeInputs({ selectors: { content: options.selector } });
  // 1 人の登録数の上限。自分の既存のウォッチの更新（同じ id）は数えない。数えてから保存するまでに await が無いので、同時の登録でも超えない
  if (!(options.id && dbGetWatchTarget(options.id, options.tenantId))) {
    const current = dbCountWatchTargets(options.tenantId);
    if (current >= lim.watchTargetsPerTenant) {
      incrementSecurityCounter('sora_watch_limit_exceeded_total');
      throw new WatchLimitError(
        'WATCH_LIMIT_EXCEEDED',
        `登録できるウォッチは 1 人 ${lim.watchTargetsPerTenant} 件までです（いま ${current} 件）。使わないウォッチを delete してから登録してください`,
        lim.watchTargetsPerTenant,
        current,
      );
    }
  }
  let target = dbSaveWatchTarget({
    tenantId: options.tenantId,
    id: options.id,
    url: options.url,
    title: options.title,
    selector: options.selector,
    webhook_url: options.webhookUrl,
  });

  let initialResult: WatchCheckResult | undefined = undefined;

  // 初期フェッチによるハッシュベースライン作成
  if (options.initialFetch !== false) {
    try {
      initialResult = await checkWatchTarget(target.id, options.tenantId, scrapeImpl, lim);
      target = dbGetWatchTarget(target.id, options.tenantId) || target;
    } catch (err) {
      console.warn(`[Sora/Watch] Initial fetch for watch target ${target.id} failed:`, errorMessage(err));
      const code = errorCode(err) ?? 'WATCH_INITIAL_FETCH_FAILED';
      return { target, initialError: { code, message: String(errorMessage(err) ?? err).slice(0, 300) } };
    }
  }

  return { target, initialResult };
}

/** 単一ターゲットの差分スキャン & Webhook 通知。tenant が違う id は、存在しない id と同じに「見つからない」 */
export async function checkWatchTarget(targetId: string, tenantId: string, scrapeImpl: typeof scrapeUrl = scrapeUrl, lim: Readonly<Limits> = currentLimits()): Promise<WatchCheckResult> {
  const { result, sendWebhook } = await checkAndStore(targetId, tenantId, scrapeImpl, lim);
  if (sendWebhook) result.webhookSent = await sendWebhook();
  return result;
}

/** 差分の検出と保存まで行い、Webhook は送らずに送る関数として返す (保存してから送る順を守る) */
async function checkAndStore(
  targetId: string,
  tenantId: string,
  scrapeImpl: typeof scrapeUrl,
  lim: Readonly<Limits>,
): Promise<{ result: WatchCheckResult; sendWebhook?: () => Promise<boolean> }> {
  // 読むのと同時に、確認の番号を取る（同時の確認のうち、後に始めた確認の結果を残すため。再監査 5 回目 M-1）
  const begun = dbBeginWatchCheck(targetId, tenantId);
  if (!begun) throw new WatchNotFoundError(targetId);
  const { target, ticket } = begun;

  // 同じウォッチの確認の最小の間隔（設計 6。穴 18・24）。間隔があるとき（0 でない）だけ、取得の前に、確認の権利を同期で取る
  // （同時の確認でも 1 つだけが通る。間隔が 0 のときは何も書かず、これまでと同じ）。取得に失敗しても、上流には届いているので、間隔に数える
  // （届く前の失敗は、下で戻す）。間隔は、確認の「始め」から数える（確認の結果を保存するときも、この時刻を使う）
  const claim = lim.watchMinIntervalMs > 0 ? dbClaimWatchCheck(target.id, tenantId, lim.watchMinIntervalMs) : undefined;
  const claimedAt = claim?.claimed ? claim.at : undefined;
  if (claim && !claim.claimed) {
    incrementSecurityCounter('sora_watch_too_frequent_total');
    const retryAfterSec = Math.ceil(claim.waitMs / 1000); // waitMs は 1 以上なので、1 以上
    throw new WatchLimitError(
      'WATCH_TOO_FREQUENT',
      `このウォッチは、前の確認から ${Math.round(lim.watchMinIntervalMs / 1000)} 秒以上空けて確認してください（あと ${retryAfterSec} 秒）`,
      Math.round(lim.watchMinIntervalMs / 1000),
      0,
      retryAfterSec,
    );
  }

  // スクレイピング実行。持ち主の tenant で取得する（保存済みのセッションも、持ち主のものを使う）
  let scraped: Awaited<ReturnType<typeof scrapeUrl>>;
  try {
    scraped = await scrapeImpl({
      url: target.url,
      selectors: target.selector ? { content: target.selector } : undefined,
      onlyMainContent: true,
      noCache: true,
      tenantId,
    });
  } catch (err) {
    // ブラウザの枠が混み合って断られた失敗は、上流に届く前なので、間隔に数えない（5 秒後の再試行が、15 分待ちにならないように）
    if (claim?.claimed && err instanceof ResourceBusyError) dbReleaseWatchCheck(target.id, tenantId, claim.at, claim.previous);
    throw err;
  }

  // 誤りの画面などを中身として比べない（基準を変えず、Webhook も送らない。戻ったときの 2 回目の偽の変化も出ない）。
  // 画像などのファイルは、種類と大きさの文を、これまでどおり比べる（大きさの変化を見られる）
  const unreadable = unreadablePageReason(scraped);
  if (unreadable) {
    // まだ基準が無い（登録のときから読めない。公開前のページなど）なら、空の基準を置く。読めるようになった最初の確認が変化（Webhook）になる。
    // 基準があるときは触らない（一時的な誤りの画面を変化と言わない）。取得のあいだに同時の確認が基準を置いていれば、それも触らない
    if (!target.last_hash) dbUpdateWatchTargetCheck(target, tenantId, ticket, computeContentHash(''), undefined, claimedAt, true);
    throw new WatchPageUnavailableError(target.url, unreadable);
  }
  if (target.selector && typeof scraped.extracted?.content !== 'string') {
    throw new WatchSelectorNotFoundError(target.selector, target.url);
  }
  const rawText = target.selector
    ? (scraped.extracted?.content as string)
    : (scraped.content || '');

  const cleanText = rawText.replace(/\s+/g, ' ').trim();
  const currentHash = computeContentHash(cleanText);
  const checkedAt = new Date().toISOString();

  /**
   * 確認の結果を保存する。確認の最中に行が消された・置き換えられていたら、保存したと答えず「見つからない」にする（Webhook も送らない）。
   * 比べる前回値は、保存する直前の前回値（先に終わった同時の確認が保存していれば、その値）。後に始めた同時の確認が先に保存していたら、
   * 書かず・Webhook も送らず、見たものはそのまま（確認を始めたときの前回値と比べて）返し、保存しなかったと書き添える
   */
  const stored = dbUpdateWatchTargetCheck(target, tenantId, ticket, currentHash, cleanText.slice(0, 1000), claimedAt);
  if (stored === false) throw new WatchNotFoundError(target.id);
  const stale = stored === 'stale';
  const saved = typeof stored === 'object' ? stored : undefined;
  const previousHash = saved ? saved.previousHash : target.last_hash || undefined;
  const previousContent = saved ? saved.previousContent : target.last_content;

  const isFirstCheck = !previousHash;
  const isChanged = !isFirstCheck && previousHash !== currentHash;

  let diffSummary: string | undefined = undefined;
  let sendWebhook: (() => Promise<boolean>) | undefined;

  if (isFirstCheck) {
    diffSummary = `Initial baseline established (${cleanText.length} characters)`;
  } else if (isChanged) {
    const prevLen = (previousContent || '').length;
    diffSummary = `Content updated: length changed from ${prevLen} to ${cleanText.length} chars (hash: ${previousHash?.slice(0, 8)} -> ${currentHash.slice(0, 8)})`;

    // Webhook 通知 (SSRF 保護済み)。保存できたときだけ。呼んだ側が送り、2xx で受け取られたときだけ true
    if (saved && target.webhook_url) {
      const webhookUrl = target.webhook_url;
      const payload = {
        event: 'watch.diff_detected',
        targetId: target.id,
        url: target.url,
        title: target.title,
        diffSummary,
        currentHash,
        timestamp: checkedAt,
      };
      sendWebhook = () => deliverWebhook(webhookUrl, payload);
    }
  }

  if (stale) diffSummary = `${diffSummary ? diffSummary + ' ' : ''}Not saved: another check of this watch saved its result while this check was running (no webhook sent).`;

  return {
    result: {
      targetId: target.id,
      url: target.url,
      changed: isChanged,
      previousHash,
      currentHash,
      diffSummary,
      snapshotSnippet: cleanText.slice(0, 300),
      checkedAt,
    },
    sendWebhook,
  };
}

/** 一括チェックで同時に送る Webhook の上限 */
const WEBHOOK_CONCURRENCY = 5;

/** その tenant の全登録ターゲットの一括差分チェック（別の tenant の分は、取得も Webhook もしない） */
export async function checkAllWatchTargets(tenantId: string, scrapeImpl: typeof scrapeUrl = scrapeUrl, lim: Readonly<Limits> = currentLimits()): Promise<WatchCheckResult[]> {
  const targets = dbListWatchTargets(tenantId);
  const results: WatchCheckResult[] = [];
  const deliveries: Promise<void>[] = [];
  // 送信は同時に WEBHOOK_CONCURRENCY 件まで。空きを渡す順 (queue) は先に待った順
  let active = 0;
  const queue: Array<() => void> = [];
  const limited = async (send: () => Promise<boolean>): Promise<boolean> => {
    if (active >= WEBHOOK_CONCURRENCY) await new Promise<void>((resolve) => queue.push(resolve));
    else active += 1;
    try {
      return await send();
    } finally {
      const next = queue.shift();
      if (next) next(); // 空きをそのまま次に渡す
      else active -= 1;
    }
  };

  for (const t of targets) {
    try {
      const { result, sendWebhook } = await checkAndStore(t.id, tenantId, scrapeImpl, lim);
      results.push(result);
      // 保存したらすぐ送り始め、次の確認を待たせない。全部の返事は最後にまとめて待つ。
      // 送信が例外を投げても、ほかの対象の結果を失わない (その対象だけ false)
      if (sendWebhook) {
        deliveries.push(limited(sendWebhook).catch((err) => {
          // 送信の例外の文は宛先の URL（秘密を含みうる）を含むので、例外の種類だけを出す
          console.warn(`[Sora/Watch] Webhook delivery for watch target ${t.id} threw:`, errorKind(err));
          return false;
        }).then((sent) => { result.webhookSent = sent; }));
      }
    } catch (err) {
      // 最小の間隔の中のウォッチは、取得せずに見送る（失敗ではない。ほかのウォッチの確認は続ける）
      if (err instanceof WatchLimitError && err.code === 'WATCH_TOO_FREQUENT') {
        results.push({
          targetId: t.id,
          url: t.url,
          changed: false,
          currentHash: t.last_hash || '',
          diffSummary: `確認の間隔の中なので、見送りました（あと ${err.retryAfterSec} 秒）`,
          checkedAt: new Date(t.last_checked_at ?? Date.now()).toISOString(), // 実際に確認した時刻（いまではない）
          skipped: true,
          retryAfterSec: err.retryAfterSec,
        });
        continue;
      }
      // Sora の側の混み合いは、一括の全体を止めず、その対象に 429 と同じ code（RESOURCE_BUSY・BROWSER_BUSY）と再試行までの秒を付ける
      const busy = busyEventFields(err);
      results.push({
        targetId: t.id,
        url: t.url,
        changed: false,
        currentHash: t.last_hash || '',
        diffSummary: `Check failed: ${errorMessage(err) || err}`,
        checkedAt: new Date().toISOString(),
        ...(busy ? { errorCode: busy.code, retryAfterSec: busy.retryAfterSec } : errorCode(err) ? { errorCode: errorCode(err) } : {}),
      });
    }
  }

  await Promise.all(deliveries);
  return results;
}

export function listWatchTargets(tenantId: string): WatchTargetRecord[] {
  return dbListWatchTargets(tenantId);
}

export function deleteWatchTarget(targetId: string, tenantId: string): boolean {
  return dbDeleteWatchTarget(targetId, tenantId);
}
