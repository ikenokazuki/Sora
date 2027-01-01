/**
 * X Long-form Detail Provider (FxTwitter v2)
 *
 * Provides bounded, fail-soft detail enrichment for selected X posts.
 * - Single status ID only (^\d+$)
 * - Cached (5-min TTL) & Single-flight deduplication
 * - 5000ms timeout (SORA_X_DETAIL_TIMEOUT_MS), zero retries. FxTwitter waits up to 3.5s for X per attempt and
 *   stores a post only after it has sent the whole answer, so giving up earlier makes every retry start over.
 *   Upstream failures throw XDetailUpstreamError
 *   (the realtime enrichment stays fail-soft; the direct fetch reports them as upstream errors)
 * - FxTwitter answers 404 both for a missing post and when it could not read X. Only X's own embed endpoint
 *   (oEmbed) saying 404 makes a post "not found"
 * - Disabled if SORA_X_DETAIL_PROVIDER=off
 */

import { getFromCache, setToCache, runWithSingleFlight } from '../cache.js';
import { envBool, envInt, envUrl } from '../config.js';
import { fetchWithSafeRedirects } from '../http_fetcher.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit } from '../net/safe_transport.js';
import { currentCaller } from '../security/caller.js';
import { tokenizeAndSelectTerms, type ParsedSection } from '../extractor/markdown_sections.js';
import { parseXDiscoverySeed } from '../x_source_isolation.js';
import { errorMessage, ResourceBusyError } from '../errors.js';
import { parseRetryAfterMs } from './yahoo_realtime_api.js';

export interface XPostDetail {
  statusId: string;
  /** 画像・動画だけの投稿では空 */
  text: string;
  isNoteTweet?: boolean;
  author?: {
    name?: string;
    screenName?: string;
  };
  createdAt?: string;
  media?: string[];
  provider: 'fxtwitter';
}

export interface XPostDetailProvider {
  /** 見つからない・検証できない投稿は null。提供元の失敗（X にはある投稿の 404・429・5xx・時間切れ・通信の失敗）は XDetailUpstreamError で投げる。noCache はキャッシュを読まない */
  fetchStatus(statusId: string, options?: { noCache?: boolean }): Promise<XPostDetail | null>;
}

/** 提供元（FxTwitter）の失敗。投稿が無いのではないので、取り直せる */
export class XDetailUpstreamError extends Error {
  /** retryAfterMs: FxTwitter の Retry-After（REST の 502 に付ける） */
  constructor(message: string, readonly retryAfterMs?: number) {
    super(`FxTwitter から投稿を取得できませんでした（${message}）。時間をおいて再試行してください`);
    this.name = 'XDetailUpstreamError';
  }
}

/**
 * 投稿が X に無いか。X の公式の埋め込み（oEmbed）が 404 を返したときだけ true。
 * 確かめられないとき（断られた・時間切れ）は false にして、やり直せる失敗として返す
 */
async function isMissingOnX(statusId: string, timeoutMs: number): Promise<boolean> {
  try {
    const url = `https://publish.x.com/oembed?omit_script=1&url=${encodeURIComponent(`https://x.com/i/status/${statusId}`)}`;
    const { response } = await fetchWithSafeRedirects(url, Math.max(1, timeoutMs), 2, { Accept: 'application/json' });
    await response.body?.cancel().catch(() => {});
    return response.status === 404;
  } catch (err) {
    if (err instanceof ResourceBusyError) throw err;
    return false;
  }
}

const DETAIL_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

export const X_DETAIL_INSPECT_LIMIT = 10;
export const X_DETAIL_MAX_CALLS = 2;
/**
 * 経験的な保守的閾値 (conservative threshold)。
 * Yahoo Realtimeで長文切断が疑われる候補を拾うためのUTF-16 code unit長基準 (text.length)。
 * X仕様上の絶対上限という意味ではない。
 */
export const YAHOO_REALTIME_TRUNCATION_SUSPECT_MIN_CHARS = 240;

export class FxTwitterDetailProvider implements XPostDetailProvider {
  private base: string;
  private timeoutMs: number;
  private enabled: boolean;

  /** 環境変数は構築時に読む（defaultXDetailProvider は読み込み時に 1 回だけ作る）。 */
  constructor() {
    this.base = envUrl('SORA_X_DETAIL_BASE_URL');
    this.timeoutMs = envInt('SORA_X_DETAIL_TIMEOUT_MS');
    this.enabled = envBool('SORA_X_DETAIL_PROVIDER');
  }

  async fetchStatus(rawStatusId: string, options: { noCache?: boolean } = {}): Promise<XPostDetail | null> {
    if (!this.enabled) {
      return null;
    }

    const statusId = (rawStatusId || '').trim();
    // Strict statusId validation: numeric digits only
    if (!/^\d+$/.test(statusId)) {
      return null;
    }

    const cacheKey = `x-detail:fxtwitter:${statusId}`;
    const noCache = options.noCache === true;
    const cached = noCache ? null : getFromCache<XPostDetail>(cacheKey);
    if (cached) {
      return cached;
    }

    // 合流は利用者ごと（照会は呼んだ利用者の予算・枠で動き、その断りをほかの利用者に返さない）。結果のキャッシュは共有。
    // noCache の呼び出しは、キャッシュを読む呼び出しと合流しない
    return runWithSingleFlight(`x-detail:${statusId}:${currentCaller()}${noCache ? ':nocache' : ''}`, async () => {
      // Check cache again inside single-flight
      const doubleCheck = noCache ? null : getFromCache<XPostDetail>(cacheKey);
      if (doubleCheck) return doubleCheck;

      try {
        const startedAt = Date.now();
        const url = `${this.base}/2/status/${statusId}`;
        // 指紋・間隔・SSRF検証は http_fetcher に集約。独自UAは付けない。
        const { response: res } = await fetchWithSafeRedirects(url, this.timeoutMs, 2, { Accept: 'application/json' });

        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          // 400（投稿の番号でない）・401（非公開）は、見られない投稿。404 は、X にも無いときだけ。ほかは提供元の失敗
          if (res.status === 400 || res.status === 401) return null;
          if (res.status === 404 && (await isMissingOnX(statusId, this.timeoutMs - (Date.now() - startedAt)))) return null;
          throw new XDetailUpstreamError(`HTTP ${res.status}${res.status === 404 ? '。投稿が無いとは限りません' : ''}`, parseRetryAfterMs(res.headers.get('retry-after')));
        }

        const data = (await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: this.timeoutMs })) as any;
        // Support both FxTwitter v2 { tweet: ... } and { status: ... } envelopes
        const tweetObj = data?.tweet || data?.status || data;
        // 投稿（id と text の欄）の無い応答（保守・エラーの知らせ）は、見つからない投稿にせず、提供元の失敗にする（再監査 5 回目）
        if (!tweetObj || typeof tweetObj !== 'object' || (tweetObj.id === undefined && tweetObj.status_id === undefined) || typeof tweetObj.text !== 'string') {
          throw new XDetailUpstreamError('FxTwitter answered without a post');
        }

        const returnedId = String(tweetObj.id || tweetObj.status_id || '');
        if (returnedId !== statusId) {
          // Status ID mismatch: reject
          return null;
        }

        const text = tweetObj.text.trim();
        const isNoteTweet = Boolean(tweetObj.is_note_tweet || tweetObj.note_tweet);
        const mediaUrls: string[] = [];

        // Extract media URLs safely if present
        const mediaList = tweetObj.media?.all || tweetObj.media?.photos || tweetObj.media?.videos || [];
        if (Array.isArray(mediaList)) {
          for (const m of mediaList) {
            const mUrl = m?.url || m?.thumbnail_url;
            if (typeof mUrl === 'string' && mUrl.startsWith('http')) {
              mediaUrls.push(mUrl);
            }
          }
        }

        const authorObj = tweetObj.author;
        const author = authorObj
          ? {
              name: typeof authorObj.name === 'string' ? authorObj.name : undefined,
              screenName: typeof authorObj.screen_name === 'string' ? authorObj.screen_name : undefined,
            }
          : undefined;

        let createdAt: string | undefined;
        if (typeof tweetObj.created_at === 'string') {
          createdAt = tweetObj.created_at;
        } else if (typeof tweetObj.created_timestamp === 'number') {
          createdAt = new Date(tweetObj.created_timestamp * 1000).toISOString();
        }

        const result: XPostDetail = {
          statusId,
          text,
          isNoteTweet,
          author,
          createdAt,
          media: mediaUrls.length > 0 ? mediaUrls : undefined,
          provider: 'fxtwitter',
        };

        setToCache(cacheKey, result, DETAIL_CACHE_TTL);
        return result;
      } catch (err) {
        // 時間切れ・通信の失敗・読めない応答は、提供元の失敗（見つからないにしない）。強調の取得（enrichRealtimeItemsWithXDetail）は握って続ける。
        // Sora の側の混み合い（本文の予算・外への接続の上限）は、提供元の失敗にせず、そのまま投げる（REST は 429）
        if (err instanceof XDetailUpstreamError || err instanceof ResourceBusyError) throw err;
        throw new XDetailUpstreamError(errorMessage(err) || String(err));
      }
    });
  }
}

export const defaultXDetailProvider: XPostDetailProvider = new FxTwitterDetailProvider();

export interface XPostFetchInput {
  statusId?: string;
  url?: string;
}

export interface XPostFetchResult {
  found: boolean;
  statusId?: string;
  detail?: XPostDetail;
  reason?: 'invalid_input' | 'not_found';
}

/**
 * Direct per-tweet fetch for callers that already know the target
 * (LLM drill-down, quoted replies). Accepts a numeric status ID or an
 * x.com status URL. Identity is verified by the provider (ID match);
 * a null return only ever means "no verified detail", never a guess.
 */
export async function fetchXPostDetail(
  input: XPostFetchInput,
  provider: XPostDetailProvider = defaultXDetailProvider,
): Promise<XPostFetchResult> {
  let statusId = (input.statusId ?? '').trim();
  if (!statusId && input.url) {
    const seed = parseXDiscoverySeed(input.url.trim());
    if (seed?.kind === 'status' && seed.statusId) statusId = seed.statusId;
  }
  if (!/^\d+$/.test(statusId)) {
    return { found: false, reason: 'invalid_input' };
  }
  const detail = await provider.fetchStatus(statusId);
  if (!detail) return { found: false, statusId, reason: 'not_found' };
  return { found: true, statusId, detail };
}

// -----------------------------------------------------------------------------
// Adaptive Enrichment Trigger & Requirement Observation
// -----------------------------------------------------------------------------

export interface RequirementObservation {
  requirements: string[];
  observed: string[];
  missing: string[];
}

/**
 * Extracts pure semantic search query by removing operational modifiers
 * (e.g. id:xxx, from:xxx, @mention, -exclude, and URLs)
 */
export function extractSemanticQuery(query: string): string {
  if (!query || typeof query !== 'string') return '';
  return query
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/\b(?:id|ID|from|FROM):[a-zA-Z0-9_]+\b/g, ' ')
    .replace(/(?:^|\s)@[a-zA-Z0-9_]+\b/g, ' ')
    .replace(/(?:^|\s)-[^\s]+\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Observes which query requirements appear in the candidate text.
 * Reuses tokenizeAndSelectTerms for standard Japanese/English segmentation.
 */
export function observeRequirements(
  semanticQuery: string,
  text: string,
  contextTexts: string[] = [],
): RequirementObservation {
  if (!semanticQuery || !text) {
    return { requirements: [], observed: [], missing: [] };
  }

  const allTexts = [text, ...contextTexts];
  const dummySections: ParsedSection[] = allTexts.map((t, idx) => ({
    rawHeading: '',
    heading: '',
    headingLevel: 2,
    paragraphs: [t],
    fullText: t,
    charLength: t.length,
    startIndex: idx,
  }));

  const { terms } = tokenizeAndSelectTerms(semanticQuery, dummySections, 6);
  if (terms.length === 0) {
    return { requirements: [], observed: [], missing: [] };
  }

  const lowerText = text.toLowerCase();
  const observed: string[] = [];
  const missing: string[] = [];

  for (const term of terms) {
    if (lowerText.includes(term.toLowerCase())) {
      observed.push(term);
    } else {
      missing.push(term);
    }
  }

  return { requirements: terms, observed, missing };
}

function realtimeStatusId(item: Record<string, any>): string {
  return String(item.id || item.statusId || item.status_id || item.tweetId || '').trim();
}

/**
 * Determines whether a Yahoo Realtime item is suspected of being truncated.
 * Gate: text.length >= YAHOO_REALTIME_TRUNCATION_SUSPECT_MIN_CHARS (240).
 * Skips already enriched items, items without valid statusId, or empty text.
 */
export function isLikelyYahooRealtimeTruncated(item: Record<string, any>): boolean {
  if (!item || typeof item !== 'object') return false;
  if (item.detailEnriched === true) return false;

  if (!/^\d+$/.test(realtimeStatusId(item))) return false;

  const text = typeof item.text === 'string' ? item.text.trim() : '';
  if (!text) return false;

  return text.length >= YAHOO_REALTIME_TRUNCATION_SUSPECT_MIN_CHARS;
}

export interface EnrichRealtimeOptions {
  verbose?: boolean;
  /** 投稿の全文のキャッシュを読まない */
  noCache?: boolean;
}

/**
 * Canonical X realtime response cleaner.
 * - text を canonical 本文に一本化
 * - author_name + author_handle を canonical author 表現にする
 * - snippet, markdown, author, originalText, author_url, siteName などの重複を除去
 * - verbose: true の場合のみ detailDiagnostics を保持
 * - Yahoo tracking parameter (?utm_source=... 等) を url から除去
 */
export function cleanRealtimeItem(
  item: Record<string, any>,
  verbose = false,
): Record<string, any> {
  let url = typeof item.url === 'string' ? item.url : typeof item.link === 'string' ? item.link : undefined;
  if (url) {
    try {
      const u = new URL(url);
      u.searchParams.delete('utm_source');
      u.searchParams.delete('utm_medium');
      u.searchParams.delete('utm_campaign');
      url = u.toString().replace(/\?$/, '');
    } catch {}
  }

  let authorName = item.author_name;
  let authorHandle = item.author_handle;
  if (!authorName && !authorHandle && typeof item.author === 'string') {
    const m = item.author.match(/^(.*?)(?:\s*\(@?([a-zA-Z0-9_]+)\))?$/);
    if (m) {
      if (m[1]?.trim()) authorName = m[1].trim();
      if (m[2]?.trim()) authorHandle = m[2].trim();
    }
  }
  if (authorHandle) {
    authorHandle = String(authorHandle).replace(/^@/, '');
  }

  const cleaned: Record<string, any> = {
    source: 'x' as const,
    id: String(item.id || item.statusId || ''),
    ...(authorName ? { author_name: authorName } : {}),
    ...(authorHandle ? { author_handle: authorHandle } : {}),
    text: typeof item.text === 'string' ? item.text : '',
    ...(url ? { url } : {}),
    ...(item.publishedTime ? { publishedTime: item.publishedTime } : {}),
    // 0件の反応数と isOfficial: false は通常応答では省く（省略時は 0 / false）
    ...(typeof item.like_count === 'number' && (verbose || item.like_count > 0) ? { like_count: item.like_count } : {}),
    ...(typeof item.reply_count === 'number' && (verbose || item.reply_count > 0) ? { reply_count: item.reply_count } : {}),
    ...(typeof item.repost_count === 'number' && (verbose || item.repost_count > 0) ? { repost_count: item.repost_count } : {}),
    ...(Array.isArray(item.media) && item.media.length > 0 ? { media: item.media } : {}),
    ...(item.isOfficial === true || (verbose && item.isOfficial !== undefined) ? { isOfficial: item.isOfficial } : {}),
    ...(item.detailEnriched !== undefined ? { detailEnriched: item.detailEnriched } : {}),
    ...(item.detailProvider !== undefined ? { detailProvider: item.detailProvider } : {}),
    ...(item.isNoteTweet !== undefined ? { isNoteTweet: item.isNoteTweet } : {}),
    // Retrieval provenance is always preserved (P0-X-04).
    ...(item.providerRank !== undefined ? { providerRank: item.providerRank } : {}),
    ...(item.providerSort ? { providerSort: item.providerSort } : {}),
    ...(item.retrievalQuery ? { retrievalQuery: item.retrievalQuery } : {}),
    ...(item.retrievalQueryIndex !== undefined ? { retrievalQueryIndex: item.retrievalQueryIndex } : {}),
    ...(item.retrievalWave !== undefined ? { retrievalWave: item.retrievalWave } : {}),
  };
  // Internal scores stay verbose-only (API compatibility).
  if (verbose) {
    if (item.providerRanks !== undefined) cleaned.providerRanks = item.providerRanks;
    if (item.rrfScore !== undefined) cleaned.rrfScore = item.rrfScore;
    if ((item as any).lexicalScore !== undefined) cleaned.lexicalScore = (item as any).lexicalScore;
  }

  if (verbose && item.detailDiagnostics) {
    cleaned.detailDiagnostics = item.detailDiagnostics;
  }

  return cleaned;
}

/**
 * Applies bounded adaptive detail enrichment to Realtime/X search items.
 *
 * Architecture (v2.24.1):
 * Architecture (v2.24.1, widened inspection):
 * - Inspect up to top 10 candidates locally (X_DETAIL_INSPECT_LIMIT = 10).
 *   External fetch stays capped at 2, so widening only costs local string work.
 * - Gate: text.length >= 240 (isLikelyYahooRealtimeTruncated).
 * - Selector: query relevance (observed.length > 0 against author_name + author_handle + text).
 * - Provider-order suspect selection (no generic lexical rerank in X).
 * - Cap external FxTwitter calls at 2 (X_DETAIL_MAX_CALLS = 2), fetched in parallel so the search waits for one timeout at most.
 * - Canonical response: text is single source of truth; snippet/markdown/originalText/author stripped.
 * - Fail-soft on all errors.
 */
export async function enrichRealtimeItemsWithXDetail(
  items: Array<Record<string, any>>,
  rawQuery: string,
  provider: XPostDetailProvider = defaultXDetailProvider,
  options?: EnrichRealtimeOptions,
): Promise<{ items: Array<Record<string, any>>; fxCalls: number }> {
  if (!Array.isArray(items) || items.length === 0) {
    return { items: (items || []).map((it) => cleanRealtimeItem(it, options?.verbose === true)), fxCalls: 0 };
  }

  const semanticQuery = extractSemanticQuery(rawQuery);
  if (!semanticQuery) {
    return { items: items.map((it) => cleanRealtimeItem(it, options?.verbose === true)), fxCalls: 0 };
  }

  const resultItems = items.map((it) => ({ ...it }));

  const inspectItems = resultItems.slice(0, X_DETAIL_INSPECT_LIMIT);
  const contextTexts = inspectItems.map((it) => String(it.text || ''));

  // 1. Gate: Yahoo text truncation suspects
  const suspects = inspectItems.filter(isLikelyYahooRealtimeTruncated);

  // 2. Selector: Query relevance on (author_name + author_handle + text)
  const relevantSuspects = suspects.filter((item) => {
    const evidenceText = [item.author_name, item.author_handle, item.text].filter(Boolean).join('\n');
    const obs = observeRequirements(semanticQuery, evidenceText, contextTexts);
    return obs.observed.length > 0;
  });

  // 3. Bounded FxTwitter fetch: provider order among relevant suspects (no lexical rerank in X), capped at X_DETAIL_MAX_CALLS = 2
  const targets = relevantSuspects.slice(0, X_DETAIL_MAX_CALLS);
  const details = await Promise.all(targets.map((item) =>
    // fail-soft: 提供元の失敗でも、元の投稿のまま返す。Sora の側の混み合いは投げる（補わない結果を、欠けていない結果としてキャッシュしない）
    provider.fetchStatus(realtimeStatusId(item), { noCache: options?.noCache }).catch((error: unknown) => {
      if (error instanceof ResourceBusyError) throw error;
      return null;
    })));

  for (const [index, item] of targets.entries()) {
    const detail = details[index];
    if (detail?.text) {
      const originalText = item.text;
      item.text = detail.text;
      item.detailEnriched = true;
      item.detailProvider = 'fxtwitter';

      if (detail.isNoteTweet) {
        item.isNoteTweet = true;
      }
      if (detail.media && detail.media.length > 0) {
        item.media = detail.media;
      }

      delete item.snippet;
      delete item.markdown;
      delete item.originalText;

      if (options?.verbose) {
        item.detailDiagnostics = {
          provider: 'fxtwitter',
          originalText: typeof originalText === 'string' ? originalText : '',
          originalLength: typeof originalText === 'string' ? originalText.length : 0,
          enrichedLength: detail.text.length,
        };
      }
    }
  }

  const cleanedItems = resultItems.map((it) => cleanRealtimeItem(it, options?.verbose === true));
  return { items: cleanedItems, fxCalls: targets.length };
}
