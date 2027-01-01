import * as cheerio from 'cheerio';
import { XMLParser } from 'fast-xml-parser';
import type { CookieParam } from 'puppeteer-core';
import {
  type BatchScrapeResult,
  type BrowserActionOptions,
  type ScrapeFormat,
  type ScrapeResult,
  type SitemapEntry,
  DEFAULT_MAX_CHARS,
} from './types.js';
import {
  cacheKeyDigest,
  getFromCache,
  runWithSingleFlight,
  setToCache,
  CACHE_TTL_DEFAULT,
  CACHE_TTL_EMPTY,
  CACHE_TTL_TREND,
} from './cache.js';
import {
  calculateContentStats,
  estimateTokens,
  rerankByDeepEvidence,
  maskPiiInText,
  replaceMarkdownImages,
  safeTruncateMarkdown,
  truncateMarkdownWithin,
  sendWebhookNotification,
  extractTemporalAnchors,
  annotateTextWithTemporalAnchors,
  computeAnswerability,
  extractQueryHighlightDetails,
} from './enrichment.js';
import { currentCaller } from './security/caller.js';
import { bypassesSharedCache, isSensitiveHeaderName } from './security/credential_scope.js';
import { type Limits, limits as currentLimits } from './security/limits.js';
import { getFromTenantCache, setToTenantCache } from './security/tenant_cache.js';
import { markTenantStateUsed, tenantCacheKey, trackTenantState } from './security/tenant_state.js';
import { incrementSecurityCounter } from './security/metrics.js';
import { tokenizeAndSelectTerms, parseMarkdownSections } from './extractor/markdown_sections.js';
import { textFragmentUrl } from './text_fragment.js';
import { SNIPPET_EVIDENCE_PREFIX, stripHighlightInternals } from './highlight_surface.js';
import { formatCompactScrapeResult } from './response_cleaner.js';
import { type ConvertResult, type ConvertWant, CONVERTED_IN_PROCESS_WARNING, convertPage, rememberLast } from './html_convert.js';
import { buildSearchDiagnostics } from './search_diagnostics.js';
import { formatCompactIntegratedSearchResponse } from './search_compact.js';
import { projectRequestedScrapeFormats } from './search_format_projection.js';
import { hasMeaningfulPageContent } from './scrape_content_quality.js';
import { splitFrontMatter } from './front_matter.js';
import {
  defaultXDetailProvider,
  enrichRealtimeItemsWithXDetail,
  cleanRealtimeItem,
} from './services/x_detail.js';

import { resolveChromiumPath, unsendableBrowserHeaderNames } from './browser_engine.js';
import { HEADER_NAME } from './net/egress_gateway.js';
import { parsePdfToMarkdown } from './pdf.js';
import { fileNameOf, readTextFile } from './text_file.js';
import {
  searchYahooWeb,
  searchYahooVideo,
  normalizeDomainList,
  normalizeRealtimeItem,
  searchYahooRealtime,
  fetchTweetsForUrlOrUser,
  extractOfficialXHandleFromWebResults,
  findOfficialXHandle,
  mergeRealtimeItemsWithDedup,
  extractRealtimeIntentRequirements,
  DEFAULT_REALTIME_ITEM_CAP,
  hasXFallbackPage,
  rethrowAsYahooFailure,
  YahooProviderError,
  parseRetryAfterMs,
} from './services/yahoo.js';
import { isXUrl } from './x_source_isolation.js';
import {
  anchorCandidates,
  detectRealtimeFocus,
  isPublicFocusTerm,
  officialAccountMatches,
  type RealtimeFocus,
} from './retrieval/realtime_anchor.js';

// ==========================================
// 1. 各専門サブモジュールの re-export (完全な後方互換性の維持)
// ==========================================
export * from './types.js';
export * from './cache.js';

/** 何も取れなかった統合検索（結果 0 件・no-usable-content）と、一部が欠けた統合検索（degraded・X の投稿の代わりのページ）は、取り直せるように短くだけキャッシュする。 */
const integratedSearchCacheTtl = (response: unknown) => {
  const r = response as { degraded?: unknown; results?: unknown } | null;
  return isUnusableIntegratedSearch(response) || r?.degraded || hasXFallbackPage(r?.results) ? CACHE_TTL_EMPTY : CACHE_TTL_DEFAULT;
};
/**
 * 本文を読み取れなかった scrape（contentStatus が unavailable）と、警告の付いた scrape（画像を撮れなかったなど。一時的な失敗のことがある）も、短くだけキャッシュする。
 * 結果が欠けていないことを知らせるだけの警告（本体で変換し直した・PDF をブラウザを使わずに読んだ）は、数えない
 */
const scrapeCacheTtl = (result: { contentStatus?: string; warnings?: string[] } | null | undefined) =>
  result?.contentStatus === 'unavailable' || (result?.warnings ?? []).some((w) => !COMPLETE_RESULT_WARNINGS.has(w)) ? CACHE_TTL_EMPTY : CACHE_TTL_DEFAULT;
export * from './db.js';
export * from './enrichment.js';
export * from './browser_engine.js';
export * from './pdf.js';
export * from './services/yahoo.js';
export * from './services/life.js';
export * from './services/jma_area.js';
export * from './services/disaster.js';
export * from './services/traffic.js';
export * from './services/watch.js';
export * from './services/music.js';
export * from './services/gov.js';
export * from './services/health.js';
export * from './services/trade.js';
export * from './services/eudr.js';
export * from './services/gcc.js';
export * from './services/image_inspect.js';
export * from './http_fetcher.js';
export * from './html_parser.js';
export * from './browser_stealth.js';

import {
  decodeHtmlBuffer,
  defaultReferrerHeaders,
  fetchWithSafeRedirects,
} from './http_fetcher.js';
import { BodyTimeoutError, BodyTooLargeError, DEFAULT_MAX_BODY_BYTES, peekBody, readBodyWithLimit, readTextWithLimit } from './net/safe_transport.js';
import { extractQueryRequirements } from './retrieval/requirements.js';
import { settleWithDeadline } from './scrape_deadline.js';
import { isUnusableIntegratedSearch, summarizeContextSufficiency } from './context_sufficiency.js';
import { computeEvidenceCoverage, entityTermsForQuery, kindsForFacet } from './retrieval/answerability.js';
import {
  findInvalidCssSelector,
  matchUrlPattern,
  parseYouTubeUrl,
  splitQueryUrls,
  uniqueTableHeaders,
} from './html_parser.js';
import { GlobBudgetError } from './url_glob.js';
import { envInt } from './config.js';
import { isModuleActive } from './mcp/registry.js';
import { getTiktokPage, parseTikTokVideoUrl } from './services/tiktok.js';
import { getYoutubePage } from './services/youtube.js';
import {
  fetchWithStealthBrowser,
} from './browser_stealth.js';
import { errorMessage, ResourceBusyError, ScrapeInputError } from './errors.js';
import { busyEventFields } from './routes/utils.js';
import { ATTRIBUTE_SELECTOR, findCostlySelector } from './css_selector_cost.js';
import { chargeQuota, quotaDay, refundQuota } from './security/quota.js';

// ==========================================
// 2. ブラウザ自動操作 (browser_action)
// ==========================================
export async function executeBrowserActions(options: BrowserActionOptions): Promise<any> {
  const { handleBrowserSessionAction } = await import('./browser_session.js');
  const sessionRes = await handleBrowserSessionAction({
    url: options.url,
    sessionId: options.sessionId,
    ownerToken: options.ownerToken,
    tenantId: (options as any).tenantId,
    createSession: options.createSession,
    closeSession: options.closeSession,
    actions: options.actions,
    extract: options.extract,
    timeout: options.timeout,
  });

  // 失敗したステップがあれば success は false、error に最初に失敗したステップ（各ステップの error は actionOutputs）
  const failed = sessionRes.actionLogs?.find((l) => !l.success);
  return {
    success: !failed,
    ...(failed ? { error: `step ${failed.step} (${failed.type}): ${failed.message}` } : {}),
    url: sessionRes.url,
    sessionId: sessionRes.sessionId,
    sessionClosed: sessionRes.sessionClosed,
    markdown: sessionRes.content,
    screenshot: sessionRes.screenshot,
    html: sessionRes.html,
    ...(sessionRes.warnings ? { warnings: sessionRes.warnings } : {}),
    actionOutputs: sessionRes.actionLogs?.map((l, idx: number) => ({
      step: idx + 1,
      type: l.type,
      result: l.success ? ('result' in l ? l.result : 'ok') : undefined,
      error: !l.success ? l.message : undefined,
    })),
    renderedWithBrowser: true,
    source: 'browser',
  };
}

const MEDIA_CONTENT_TYPE = /^(?:image|audio|video)\//;

/** URL のパスが .pdf で終わる（問い合わせ・断片は見ない） */
const isPdfPath = (url: string): boolean => new URL(url).pathname.toLowerCase().endsWith('.pdf');
/** 型が PDF でない .pdf の URL で、中身を確かめるために先に読む量（バイト）。looksLikePdf が見る範囲 */
const PDF_SNIFF_BYTES = 1024;
/** 中身が PDF か。PDF の頭（%PDF-）は、先頭の 1024 バイトの中にある（pdf.js と同じ許し方） */
const looksLikePdf = (body: Uint8Array): boolean => Buffer.from(body.buffer, body.byteOffset, Math.min(body.byteLength, PDF_SNIFF_BYTES)).includes('%PDF-');

/** 動画（YouTube・TikTok）を字幕と説明文で本文にした結果。 */
function videoPageResult(
  url: string,
  page: { title: string; content: string; author?: string; publishedTime?: string; description?: string; contentStatus: ScrapeResult['contentStatus']; media?: ScrapeResult['media']; warnings?: string[] },
  siteName: string,
  maxChars: number,
): ScrapeResult {
  const stats = calculateContentStats(page.content);
  const content = safeTruncateMarkdown(page.content, maxChars);
  return {
    url,
    title: page.title,
    content,
    isTruncated: page.content.length > maxChars,
    contentType: 'text/markdown',
    source: 'web',
    links: [],
    characterCount: stats.characterCount,
    wordCount: stats.wordCount,
    readingTimeMin: stats.readingTimeMin,
    estimatedTokens: estimateTokens(content),
    author: page.author,
    publishedTime: page.publishedTime,
    siteName,
    description: page.description,
    contentStatus: page.contentStatus,
    ...(page.media ? { media: page.media } : {}),
    ...(page.warnings?.length ? { warnings: page.warnings } : {}),
  };
}

/** 画像・音声・動画のファイルの結果。中身は文字にできないので読まず、種類と大きさだけを書く（本文は無いので unavailable）。 */
function mediaFileResult(url: string, contentType: string, contentLength: string | null): ScrapeResult {
  const type = contentType.split(';')[0].trim();
  const name = fileNameOf(url);
  const bytes = Number(contentLength);
  const content = [
    `# ${name}`,
    '',
    `- 種類: ${type}`,
    `- 大きさ: ${bytes > 0 ? `${bytes.toLocaleString('en-US')} バイト` : '不明'}`,
    `- URL: ${url}`,
    '',
    '画像・音声・動画のファイルです。Sora はファイルの中身を読めません。',
  ].join('\n');
  const stats = calculateContentStats(content);
  return {
    url,
    title: name,
    content,
    isTruncated: false,
    contentType: type,
    source: 'web',
    links: [],
    characterCount: stats.characterCount,
    wordCount: stats.wordCount,
    readingTimeMin: stats.readingTimeMin,
    estimatedTokens: estimateTokens(content),
    contentStatus: 'unavailable',
  };
}

/** 本文を読めなかったページにする（unavailable）。仕上げ（finalizeScrapeResult）の後に当て、その画面の文から作ったハイライトは外す。 */
function markUnreadable(result: ScrapeResult, note: string): ScrapeResult {
  const { highlights: _h, highlightItems: _i, highlightDiagnostics: _d, textFragmentUrl: _t, ...rest } = result;
  return { ...rest, contentStatus: 'unavailable', content: `${note}\n\n${result.content}` };
}

/** HTTP の状態が 400 以上のページは本文として扱わない（ブロックやエラーの画面。TikTok はブラウザでも 403 のことがある）。 */
function markHttpError(result: ScrapeResult, status: number | undefined): ScrapeResult {
  return !status || status < 400 ? result : markUnreadable(result, `HTTP ${status} が返ったため、本文として扱いません。`);
}

const TIKTOK_UNREADABLE_NOTE = 'TikTok の確認の画面のまま、動画のデータを読めませんでした。時間をおいて再試行してください。';
/** TikTok の字幕の取得に失敗した結果の警告（字幕の無い動画とは限らない。scrape は 1 分だけ残し、ウォッチは確認の失敗にする） */
const TIKTOK_CAPTION_FAILED_WARNING = 'TikTok から字幕を取得できませんでした（一時的な失敗のことがあります）。字幕の無い動画とは限りません';
/** 動画の近道（字幕と説明文から本文を作る）の結果の siteName */
const VIDEO_SHORTCUT_SITES: ReadonlySet<string | undefined> = new Set(['YouTube', 'TikTok']);

/**
 * ページそのものを読めなかった、または上流の失敗で欠けた結果（scrape が 1 分だけ残すもの）なら、その理由。ウォッチは、これを中身の変化でなく確認の失敗にする。
 * - HTTP の状態が 400 以上・TikTok の確認の画面（markUnreadable を当てた。本文の頭の 1 行）
 * - 結果が欠けていることを知らせる警告（COMPLETE_RESULT_WARNINGS のほか。X の投稿の代わりのページ・動画のページや字幕の取得の失敗・ブラウザの代わりなど）
 * - 動画（YouTube・TikTok）の情報・字幕を読めなかった結果（unavailable）
 * 同じ unavailable でも、画像などのファイル（種類と大きさを本文にする）と、本文の無いページは undefined（中身は、その文のまま比べられる）
 */
export function unreadablePageReason(result: Pick<ScrapeResult, 'contentStatus' | 'content' | 'warnings' | 'siteName'>): string | undefined {
  const incomplete = result.warnings?.find((w) => !COMPLETE_RESULT_WARNINGS.has(w));
  if (incomplete) return incomplete;
  if (result.contentStatus !== 'unavailable') return undefined;
  const head = (result.content ?? '').split('\n', 1)[0];
  if (/^HTTP \d{3} が返ったため、本文として扱いません。$/.test(head) || head === TIKTOK_UNREADABLE_NOTE) return head;
  return VIDEO_SHORTCUT_SITES.has(result.siteName) ? `${result.siteName} の動画の情報・字幕を読めませんでした` : undefined;
}

// ==========================================
// 3. スクレイピング完了処理 & オプション統合
// ==========================================
/** ハイライトを（responseMode: 'evidence' では）つなぐ区切り */
const HIGHLIGHT_SEPARATOR = '\n\n---\n\n';
/** maxChars に収めるとき、これより長いハイライト（切り詰めた長い表も入る）は、ふつうのハイライトを入れた残りに切る */
export const LARGE_HIGHLIGHT_CHARS = 1200;

/**
 * ハイライトの合計を maxChars に収める。ハイライトは全文から選ぶので、maxChars が小さいと、合計がそれより大きいことがある。
 * つないだ字数（区切りの分も、残す件数に合わせて数える）が収まるように、次の順で確保する:
 * 1. LARGE_HIGHLIGHT_CHARS 以下のふつうのハイライトを、出力の順に丸ごと。丸ごと入らないものが出たら、残りの字数で切り（空白だけなら外す）、
 *    そこでやめる（その後ろのふつうのハイライトは外す）
 * 2. 残りの予算を、それより長いもの（表・コードの節）に、短いものを先に確保する形（max-min）で分ける: 長さの短い順に、
 *    自分の長さと「残りの予算 ÷ 残りの件数（切り捨て）」の小さいほうを割り当てる。残りが無ければ外す
 * 並びは変えない。予算（maxChars − 区切り ×（件数 − 1））が件数より小さい（区切りの分も入らない）ときは、先頭の 1 件だけを maxChars で切る。
 */
export function capHighlightItems<T extends { text: string }>(items: T[], maxChars: number): T[] {
  const gap = HIGHLIGHT_SEPARATOR.length;
  const budget = maxChars - gap * Math.max(items.length - 1, 0);
  if (items.length === 0 || budget >= items.reduce((sum, item) => sum + item.text.length, 0)) return items;
  if (budget < items.length) {
    const text = truncateMarkdownWithin(items[0].text, maxChars);
    return text.trim() ? [{ ...items[0], text }] : [];
  }
  const kept: Array<T | undefined> = [];
  const huge: number[] = [];
  let used = 0;
  let count = 0;
  let stopped = false;
  items.forEach((item, i) => {
    if (item.text.length > LARGE_HIGHLIGHT_CHARS) {
      huge.push(i);
      return;
    }
    if (stopped) return;
    const room = maxChars - used - (count > 0 ? gap : 0);
    const text = item.text.length <= room ? item.text : truncateMarkdownWithin(item.text, Math.max(room, 0));
    stopped = text.length < item.text.length;
    if (!text.trim()) return;
    kept[i] = text === item.text ? item : { ...item, text };
    used += (count > 0 ? gap : 0) + text.length;
    count++;
  });
  let rest = maxChars - used - gap * (count > 0 ? huge.length : Math.max(huge.length - 1, 0));
  if (rest >= huge.length) {
    let left = huge.length;
    for (const i of huge.sort((a, b) => items[a].text.length - items[b].text.length)) {
      const share = Math.min(items[i].text.length, Math.floor(rest / left));
      rest -= share;
      left--;
      const text = share < items[i].text.length ? truncateMarkdownWithin(items[i].text, share) : items[i].text;
      if (text.trim()) kept[i] = text === items[i].text ? items[i] : { ...items[i], text };
    }
  }
  return kept.filter((item): item is T => item !== undefined);
}

/** 結果に入れる、大きくなりうる欄（formats で頼まれたものだけ。別プロセスの変換は、ほかを返さない。html_convert.ts） */
const convertWantFor = (formats: readonly string[]): ConvertWant => ({
  links: formats.includes('links'),
  images: formats.includes('images'),
  jsonLd: formats.includes('jsonLd'),
  tables: formats.includes('tables'),
  html: formats.includes('html'),
});
/** HTML のタグから作る一覧。文字だけのファイル（タグの混じった Markdown など）でも、求められたら変換を通して作る */
const TAG_FORMATS: ReadonlySet<string> = new Set(['links', 'images', 'jsonLd', 'tables']);
/** 確かめるためだけの変換（ブラウザの描画を待つ間）は、大きな欄を受け取らない */
const NO_LARGE_FIELDS: ConvertWant = { links: false, images: false, jsonLd: false, tables: false, html: false };

/** ブラウザが送れず、外して開いた headers を知らせる文。名前だけを書く（値は資格情報のこともある） */
const unsendableHeaderWarning = (names: string[]) => `ブラウザが送れない headers は外して開きました: ${names.map((name) => JSON.stringify(name)).join('、')}`;

/** mode: "browser"・renderJs で PDF を読んだときの文（ブラウザでは本文が空になるので、ブラウザを使わずに読んだ） */
const PDF_NOT_RENDERED_WARNING = 'PDF はブラウザで描画できない（本文が空になる）ので、ブラウザを使わずに PDF として読みました';
/** ブラウザが PDF に着き、PDF としての取り直しもできなかったとき（ブラウザの Cookie が要る PDF など） */
const PDF_UNREADABLE_WARNING = 'このページは PDF でした。ブラウザでは PDF の本文を読めず（空になる）、ブラウザを使わない取り直しでも読めませんでした';
/** 結果は欠けていない（キャッシュを短くしない）警告 */
const COMPLETE_RESULT_WARNINGS: ReadonlySet<string> = new Set([PDF_NOT_RENDERED_WARNING, CONVERTED_IN_PROCESS_WARNING]);

/** ブラウザで描画できず、静的な取得の結果を返したことを知らせる文（付いた結果は、短い時間だけキャッシュする） */
const BROWSER_FALLBACK_WARNING = 'ブラウザで描画できなかった（時間切れなど）ので、静的な取得の結果を返しました。JavaScript で表示する内容が欠けていることがあります';

const SCREENSHOT_UNAVAILABLE_WARNING =
  'formats に screenshot がありますが、画像を取れませんでした（mode "fast"・fastOnly はブラウザを使わないため撮れません。Chromium がない、PDF、撮影の失敗でも付きます）'

/** URL の文字列（http(s):// で始まり、空白と @ を含まない）。数字の並びを電話番号と取り違えて壊さないよう、jsonLd・events ではマスクしない */
const PLAIN_URL = /^https?:\/\/[^\s@]*$/i;

/** 文字列を、入れ子の配列・オブジェクトの中までたどってマスクする（鍵は変えない）。keepUrls のときは URL の文字列を残す */
function maskPiiDeep<T>(value: T, keepUrls = false): T {
  if (typeof value === 'string') return (keepUrls && PLAIN_URL.test(value) ? value : maskPiiInText(value)) as T;
  if (Array.isArray(value)) return value.map((item) => maskPiiDeep(item, keepUrls)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskPiiDeep(item, keepUrls)])) as T;
  return value;
}

/**
 * maskPii: 本文だけでなく、応答が文字を運ぶ項目（title・description・author・siteName・html・rawHtml・tables・extracted・jsonLd・events・
 * breadcrumb・evidence、links の mailto:/tel:、images の alt・title・caption）にも同じマスクをかける。
 * URL（links の http(s)、images の url、jsonLd・events の中の URL の文字列など）は、数字の並びを電話番号と取り違えて壊さないよう、マスクしない
 * （socialLinks・ogImage・twitterHandle も、元からマスクの対象にしていない）
 */
function maskPiiInResult(result: ScrapeResult): void {
  result.content = maskPiiInText(result.content);
  result.title = maskPiiInText(result.title);
  for (const key of ['description', 'author', 'siteName', 'html', 'rawHtml'] as const) {
    const value = result[key];
    if (value) result[key] = maskPiiInText(value);
  }
  if (result.tables) {
    result.tables = result.tables.map((table) => {
      // 隠した見出しがぶつかっても列をまとめない（html_parser と同じく 2 列目以降に _2, _3 を付ける）
      const headers = uniqueTableHeaders(table.headers.map(maskPiiInText));
      const renamed = new Map(table.headers.map((header, i) => [header, headers[i]]));
      return {
        ...table,
        caption: table.caption && maskPiiInText(table.caption),
        headers,
        // 行の鍵は見出しの文字なので、見出しと同じ変換をかける
        rows: table.rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [renamed.get(key) ?? maskPiiInText(key), maskPiiInText(value)]))),
      };
    });
  }
  if (result.extracted) result.extracted = maskPiiDeep(result.extracted);
  if (result.jsonLd) result.jsonLd = maskPiiDeep(result.jsonLd, true);
  if (result.events) result.events = maskPiiDeep(result.events, true);
  if (result.breadcrumb) result.breadcrumb = maskPiiDeep(result.breadcrumb);
  if (result.evidence) result.evidence = maskPiiDeep(result.evidence);
  // PDF のメタデータ（verbose で返る Author など）と、動画のチャプターの題
  if (result.metadata) result.metadata = maskPiiDeep(result.metadata);
  if (result.media?.chapters) result.media = { ...result.media, chapters: result.media.chapters.map((c) => ({ ...c, title: maskPiiInText(c.title) })) };
  if (result.links) result.links = result.links.map((link) => (/^(?:mailto|tel):/i.test(link) ? maskPiiInText(link) : link));
  if (result.images) {
    result.images = result.images.map((image) => ({
      ...image,
      ...(image.alt && { alt: maskPiiInText(image.alt) }),
      ...(image.title && { title: maskPiiInText(image.title) }),
      ...(image.caption && { caption: maskPiiInText(image.caption) }),
    }));
  }
}

export async function finalizeScrapeResult(
  result: ScrapeResult,
  options: {
    query?: string;
    shouldExtractHighlights: boolean;
    shouldOnlyHighlights?: boolean;
    annotateTemporal?: boolean;
    highlightMaxCount?: number;
    verbose?: boolean;
    shouldMaskPii: boolean;
    /** formats に screenshot がある。画像が付いていなければ、取れなかった旨の警告を付ける */
    screenshotRequested?: boolean;
    snippet?: string;
    /** ScrapeUrlOptions の related */
    related?: readonly string[];
    includeMedia?: boolean;
    /** ハイライトを選ぶ元（maxChars で切る前の全文。HTML・PDF の経路が渡す。無ければ content） */
    highlightSource?: string;
    /** 要求の maxChars。ハイライトの合計（responseMode: 'evidence' では content）をこの字数に収める。無ければ切らない */
    maxChars?: number;
  },
): Promise<ScrapeResult> {
  if (options.shouldMaskPii) maskPiiInResult(result);
  if (options.screenshotRequested && !result.screenshot) {
    result.warnings = [...(result.warnings ?? []), SCREENSHOT_UNAVAILABLE_WARNING];
  }

  const stats = calculateContentStats(result.content);
  result.characterCount = stats.characterCount;
  result.wordCount = stats.wordCount;
  result.readingTimeMin = stats.readingTimeMin;

  if (options.shouldExtractHighlights && options.query) {
    // ハイライトの元。content と同じ加工（maskPii）をする
    let highlightSource = result.content;
    if (options.highlightSource !== undefined) {
      highlightSource = options.shouldMaskPii ? maskPiiInText(options.highlightSource) : options.highlightSource;
    }

    const supplemental: string[] = [];
    if (options.snippet?.trim()) {
      supplemental.push(options.snippet.trim());
    }
    if (result.description?.trim() && result.description !== options.snippet) {
      supplemental.push(result.description.trim());
    }

    // 段落ごとの BM25（見出し階層ボーナス付き）の上位を、MMR で重複を避けて選ぶ（extractQueryHighlightDetails）
    const picked = extractQueryHighlightDetails(highlightSource, options.query, {
      maxHighlights: options.highlightMaxCount,
      timeOrdered: VIDEO_SHORTCUT_SITES.has(result.siteName),
      related: options.related,
      ...(options.annotateTemporal ? { annotateTemporal: true, publishedTime: result.publishedTime } : {}),
    });
    let highlights = picked.highlights;
    let items: Array<{ text: string; score: number }> = picked.highlightItems.map((item) => ({ text: item.text, score: item.score }));
    // 本文に検索語が無いときは、検索結果のスニペットや説明文を根拠にする
    if (highlights.length === 0 && supplemental.length > 0) {
      highlights = [`${SNIPPET_EVIDENCE_PREFIX}${supplemental[0]}`];
      items = [{ text: highlights[0], score: 0 }];
    }
    if (options.maxChars !== undefined) {
      items = capHighlightItems(items, options.maxChars);
      highlights = items.map((item) => item.text);
    }
    result.highlights = highlights;
    result.highlightItems = items;
    if (options.verbose) {
      result.highlightDiagnostics = picked.diagnostics;
    }
    // 補完の証拠（スニペット・説明文）はページの文でないので、飛び先を作らない
    if (picked.highlights.length > 0) {
      result.textFragmentUrl = textFragmentUrl(result.url, picked.highlights[0].replace(/ \[\d{4}-\d{2}-\d{2}\]/g, ''), options.query);
    }
  }
  const isHighlightOnlyMode = options.shouldOnlyHighlights === true;

  if (isHighlightOnlyMode && result.highlights && result.highlights.length > 0) {
    result.content = result.highlights.join(HIGHLIGHT_SEPARATOR);
    const updatedStats = calculateContentStats(result.content);
    result.characterCount = updatedStats.characterCount;
    result.wordCount = updatedStats.wordCount;
    result.readingTimeMin = updatedStats.readingTimeMin;
    result.estimatedTokens = estimateTokens(result.content);
  }

  if (options.annotateTemporal) {
    if (!result.temporalAnchors || result.temporalAnchors.length === 0) {
      const anchors = extractTemporalAnchors(result.content, result.publishedTime);
      if (anchors.length > 0) {
        result.temporalAnchors = anchors;
      }
    }
    if (!isHighlightOnlyMode) {
      result.content = annotateTextWithTemporalAnchors(result.content, result.publishedTime);
      const updatedStats = calculateContentStats(result.content);
      result.characterCount = updatedStats.characterCount;
      result.wordCount = updatedStats.wordCount;
      result.readingTimeMin = updatedStats.readingTimeMin;
      result.estimatedTokens = estimateTokens(result.content);
    }
  }
  // includeMedia: false は search_deep と同じく、本文の画像を [画像: alt] にし、ogImage と media を省く（images・highlights は触らない）
  if (options.includeMedia === false) {
    result.content = replaceMarkdownImages(result.content);
    delete result.ogImage;
    delete result.media;
    const stats = calculateContentStats(result.content);
    result.characterCount = stats.characterCount;
    result.wordCount = stats.wordCount;
    result.readingTimeMin = stats.readingTimeMin;
    result.estimatedTokens = estimateTokens(result.content);
  }
  return result;
}

// ==========================================
// 4. 単一 URL スクレイピング (scrapeUrl)
// ==========================================
const BOT_MITIGATION_STATUS_CODES = new Set([403, 429, 503]);

let botUpgradeCount = 0;
let botRetryCount = 0;

export function getBotDetectionMetrics(): { upgradeCount: number; retryCount: number } {
  return { upgradeCount: botUpgradeCount, retryCount: botRetryCount };
}

export function detectSpaOrBotPage(options: {
  html: string;
  bodyOnlyMarkdown: string;
  status?: number;
  headers?: Record<string, string>;
}): boolean {
  const { html, bodyOnlyMarkdown, status, headers } = options;
  const hasLittleContent = bodyOnlyMarkdown.length < 50;

  const isJsDisabledMessage =
    /javascript\s+(?:is\s+)?(?:disabled|required|needed|must be enabled)/i.test(bodyOnlyMarkdown) ||
    /please\s+enable\s+(?:your\s+)?javascript/i.test(bodyOnlyMarkdown) ||
    /javascript\s*を\s*(?:有効|オン)/i.test(bodyOnlyMarkdown) ||
    /javascript\s*が\s*無効/i.test(bodyOnlyMarkdown) ||
    /^(?:loading\.*|読み込み中\.*|now loading\.*)$/i.test(bodyOnlyMarkdown);

  const isBotChallengeStatus = status !== undefined && BOT_MITIGATION_STATUS_CODES.has(status);

  const normalizedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    normalizedHeaders[key.toLowerCase()] = value.toLowerCase();
  }
  const isCloudflareMitigation =
    'cf-mitigated' in normalizedHeaders ||
    (status !== undefined && BOT_MITIGATION_STATUS_CODES.has(status) && (normalizedHeaders.server ?? '').includes('cloudflare'));

  const isBotChallengePage =
    html.includes('Please enable JavaScript') ||
    html.includes('Checking your browser') ||
    html.includes('Just a moment...') ||
    html.includes('cf-browser-verification') ||
    html.includes('cf-challenge');

  // Bot 遮断・チャレンジまたは JS 無効化メッセージはコンテンツ量に関わらずフラグ
  if (isJsDisabledMessage || isBotChallengeStatus || isCloudflareMitigation || isBotChallengePage) {
    return true;
  }

  // 極端にコンテンツが少ない（50文字未満）場合は SPA/空白ページとみなす
  if (hasLittleContent) {
    return true;
  }

  // SPA フレームワークのマウントマーカー
  const isSpaFrameworkMarker =
    html.includes('id="react-root"') ||
    html.includes('id="root"') ||
    html.includes('id="app"') ||
    html.includes('id="__next"') ||
    html.includes('id="__nuxt"') ||
    html.includes('id="svelte"') ||
    html.includes('__NEXT_DATA__') ||
    html.includes('react-data') ||
    html.includes('__NUXT_DATA__') ||
    html.includes('__INITIAL_STATE__') ||
    html.includes('__remixContext') ||
    html.includes('client-bootstrap') ||
    html.includes('data-build=') ||
    html.includes('data-reactroot');

  // SPA マーカーがあり、かつ本文が短文（300文字未満）の場合は
  // クライアントレンダリング待ちのSPAと判定してブラウザ描画へ移行
  // （300文字以上の十分な本文が既にHTML内にレンダリングされているSSR/SSGサイトはブラウザ不要）
  if (isSpaFrameworkMarker && bodyOnlyMarkdown.length < 300) {
    return true;
  }

  return false;
}

/**
 * Late browser escalation (spec section 52): static HTTP content exists but
 * an SPA/quality signal fired. Skip the browser only when recall extraction
 * demonstrates answers on the static body; otherwise preserve escalation.
 * Pure function for testability; the caller counts the outcome.
 */
export function shouldEscalateToBrowser(args: {
  spaDetected: boolean;
  staticMarkdown: string;
  query?: string;
}): { escalate: boolean; reason: string } {
  if (!args.spaDetected) return { escalate: false, reason: 'static-sufficient' };
  const body = (args.staticMarkdown || '').trim();
  if (body.length < 50) return { escalate: true, reason: 'no-static-content' };
  if (!args.query) return { escalate: true, reason: 'no-query' };
  try {
    // 静的な本文から広めに 5 件のハイライトを選び、問いの語（最大 10 語）の回答値が揃っているかを見る
    const highlights = extractQueryHighlightDetails(body, args.query, { maxHighlights: 5 }).highlights;
    const requirements = tokenizeAndSelectTerms(args.query, parseMarkdownSections(body), 10).terms;
    const coverage = requirements.length > 0 ? computeEvidenceCoverage(highlights, entityTermsForQuery(args.query), requirements).answerCoverage : 0;
    if (coverage >= 0.5) return { escalate: false, reason: `recall-answers:${coverage.toFixed(2)}` };
    return { escalate: true, reason: `weak-evidence:${coverage.toFixed(2)}` };
  } catch {
    return { escalate: true, reason: 'recall-failed' };
  }
}

export function isRenderStillBlockedOrBlank(options: {
  html: string;
  bodyOnlyMarkdown: string;
}): boolean {
  const { html, bodyOnlyMarkdown } = options;
  const hasLittleContent = bodyOnlyMarkdown.length < 50;
  const isJsDisabledMessage =
    /javascript\s+(?:is\s+)?(?:disabled|required|needed|must be enabled)/i.test(bodyOnlyMarkdown) ||
    /please\s+enable\s+(?:your\s+)?javascript/i.test(bodyOnlyMarkdown) ||
    /javascript\s*を\s*(?:有効|オン)/i.test(bodyOnlyMarkdown) ||
    /javascript\s*が\s*無効/i.test(bodyOnlyMarkdown) ||
    /^(?:loading\.*|読み込み中\.*|now loading\.*)$/i.test(bodyOnlyMarkdown);

  const isChallenge =
    html.includes('Checking your browser') ||
    html.includes('Just a moment...') ||
    html.includes('cf-browser-verification') ||
    html.includes('cf-challenge');

  return hasLittleContent || isJsDisabledMessage || isChallenge || !hasMeaningfulPageContent(bodyOnlyMarkdown);
}

type ScrapeUrlOptions = Parameters<typeof scrapeUrl>[0];

/**
 * scrapeUrl の結果の中身を変えない項目と、キャッシュキーとは別に扱う項目。ここに無い項目はすべてキーに入れる。
 * ScrapeUrlOptions に項目を足すと、キーに入れるかここに挙げるかを決めるまで型エラーになる。
 */
type ScrapeKeyIgnored =
  | 'url' // キーの先頭に別に置く
  | 'cookies' // 資格情報付きの要求は共有キャッシュを使わない
  | 'tenantId' // 公開ページの取得結果はテナントをまたいで共有する
  | 'noCache' | 'onProgress'; // 取得の進め方で、結果の中身は変えない

/** scrape の時間の予算（timeoutMs）の既定 */
const DEFAULT_SCRAPE_TIMEOUT_MS = 15_000;

/** キーに入れるヘッダー。資格情報を運ぶヘッダーを持つ要求は共有キャッシュを使わないので除く。名前は大文字小文字を区別しない。 */
function headersForCacheKey(headers: Record<string, string> | undefined): Array<[string, string]> {
  return Object.entries(headers ?? {})
    .filter(([name]) => !isSensitiveHeaderName(name))
    .map(([name, value]): [string, string] => [name.toLowerCase(), String(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** scrapeUrl の共有キャッシュのキー。結果の中身を変える入力はすべて含める。 */
export function buildScrapeCacheKey(
  options: ScrapeUrlOptions,
  resolved: { maxChars: number; formats: ScrapeFormat[]; onlyMainContent: boolean; shouldExtractHighlights: boolean },
): string {
  const digest = cacheKeyDigest<ScrapeUrlOptions, ScrapeKeyIgnored>({
    maxChars: resolved.maxChars,
    mode: options.mode ?? 'auto',
    renderJs: options.renderJs === true,
    fastOnly: options.fastOnly === true,
    formats: resolved.formats.slice().sort(),
    fullPage: options.fullPage ?? true,
    onlyMainContent: resolved.onlyMainContent,
    selectors: options.selectors ?? null,
    clipSelector: options.clipSelector ?? '',
    headers: headersForCacheKey(options.headers),
    removeSelectors: options.removeSelectors ?? [],
    stripLinks: options.stripLinks === true,
    query: options.query ?? '',
    extractHighlights: resolved.shouldExtractHighlights,
    responseMode: options.responseMode ?? 'full',
    highlightMaxCount: options.highlightMaxCount ?? 'auto',
    annotateTemporal: options.annotateTemporal === true,
    maskPii: options.maskPii === true,
    verbose: options.verbose === true,
    keepDataImages: options.keepDataImages === true,
    includeMedia: options.includeMedia !== false,
    contextTitle: options.contextTitle ?? '',
    snippet: options.snippet ?? '',
    related: options.related ?? [],
    // 時間の予算は結果の中身を変える（描画の途中のページ・ブラウザの時間切れの代わりの静的な結果）。予算の違う取得とは、キャッシュを分ける
    timeoutMs: options.timeoutMs ?? DEFAULT_SCRAPE_TIMEOUT_MS,
  });
  return `scrape:v12:${options.url}:${digest}`;
}

/**
 * 入力の誤りは、取得の前に断る（REST では 400。/scrape/stream はストリームを開く前にここで確かめる）。
 * セレクタの個数と長さの上限は、水準（SORA_ISOLATION）で決まる（設計 6・穴 21）。上限の検査は、セレクタを読む検査より先にする
 * （長すぎるセレクタを、読む前に断る）
 */
export function assertScrapeInputs(options: { mode?: 'auto' | 'fast' | 'browser'; renderJs?: boolean; fastOnly?: boolean; removeSelectors?: string[]; selectors?: Record<string, string>; clipSelector?: string; headers?: Record<string, string> }): void {
  if (options.fastOnly && options.renderJs) throw new ScrapeInputError('fastOnly と renderJs は同時に指定できません');
  // 名前が HTTP の token でないヘッダー（前後の空白・制御文字を含むものなど）は、どの経路でも送れない。黙って外さず、断る
  const badHeader = Object.keys(options.headers ?? {}).find((name) => !HEADER_NAME.test(name));
  if (badHeader !== undefined) throw new ScrapeInputError(`headers の名前 ${JSON.stringify(badHeader)} は使えません（HTTP のヘッダー名だけ。前後の空白・制御文字・区切りの文字は含められません）`);
  // 食い違う mode も断る（黙ってブラウザにしない）。fastOnly・renderJs だけ、mode と同じ向きの組は、今までどおり
  if (options.mode === 'fast' && options.renderJs) throw new ScrapeInputError('mode "fast" と renderJs は同時に指定できません');
  if (options.mode === 'browser' && options.fastOnly) throw new ScrapeInputError('mode "browser" と fastOnly は同時に指定できません');
  const lim = currentLimits();
  const removeSelectors = options.removeSelectors ?? [];
  if (removeSelectors.length > lim.selectorCount) throw new ScrapeInputError(`removeSelectors は ${lim.selectorCount} 個までです（${removeSelectors.length} 個）`);
  if (removeSelectors.some((selector) => selector.length > lim.selectorLength)) throw new ScrapeInputError(`removeSelectors の 1 つは ${lim.selectorLength} 文字までです`);
  const selectorValues = Object.values(options.selectors ?? {});
  if (selectorValues.length > lim.selectorCount) throw new ScrapeInputError(`selectors は ${lim.selectorCount} 個までです（${selectorValues.length} 個）`);
  if (selectorValues.some((selector) => String(selector).length > lim.selectorLength)) throw new ScrapeInputError(`selectors の 1 つは ${lim.selectorLength} 文字までです`);
  if (options.clipSelector !== undefined && options.clipSelector.length > lim.selectorLength) throw new ScrapeInputError(`clipSelector は ${lim.selectorLength} 文字までです`);
  const invalid = findInvalidCssSelector(options.removeSelectors ?? []);
  if (invalid) throw new ScrapeInputError(`removeSelectors の "${invalid.selector}" は CSS セレクタとして読めません: ${invalid.reason}`);
  // 段を重ねると時間が掛け算で伸びる形は断る（取得したページをメインスレッドで読むので、全員が止まる。clipSelector はブラウザが読む）
  for (const [name, list] of [['removeSelectors', removeSelectors], ['selectors', selectorValues.map((v) => ATTRIBUTE_SELECTOR.exec(String(v))?.[1] ?? String(v))]] as const) {
    const costly = findCostlySelector(list);
    if (costly) throw new ScrapeInputError(`${name} の "${costly.selector}" は使えません: ${costly.reason}`);
  }
}

/** crawl のパターンの個数と長さを確かめる（設計 6・穴 21）。入力の誤りは、取得の前に断る（REST では 400） */
export function assertCrawlInputs(options: { includePatterns?: string[]; excludePatterns?: string[] }): void {
  const lim = currentLimits();
  for (const name of ['includePatterns', 'excludePatterns'] as const) {
    const patterns = options[name] ?? [];
    if (patterns.length > lim.patternCount) throw new ScrapeInputError(`${name} は ${lim.patternCount} 個までです（${patterns.length} 個）`);
    if (patterns.some((pattern) => pattern.length > lim.patternLength)) throw new ScrapeInputError(`${name} の 1 つは ${lim.patternLength} 文字までです`);
  }
}

export async function scrapeUrl(options: {
  url: string;
  maxChars?: number;
  mode?: 'auto' | 'fast' | 'browser';
  renderJs?: boolean;
  fastOnly?: boolean;
  formats?: ScrapeFormat[];
  fullPage?: boolean;
  onlyMainContent?: boolean;
  selectors?: Record<string, string>;
  clipSelector?: string;
  headers?: Record<string, string>;
  cookies?: CookieParam[];
  removeSelectors?: string[];
  stripLinks?: boolean;
  query?: string;
  /** 内部用（search_web の formats・国の情報・integratedSearch の中の scrapeUrl の呼び出し）。公開の引数ではない */
  extractHighlights?: boolean;
  /** 'evidence': ハイライトがあれば、content をハイライトに置き換える */
  responseMode?: 'full' | 'evidence';
  highlightMaxCount?: number;
  annotateTemporal?: boolean;
  maskPii?: boolean;
  noCache?: boolean;
  timeoutMs?: number;
  /**
   * 取得の持ち主（必須。設計 5。穴 17）。保存済みの Cookie・localStorage と、結果のキャッシュ（tenant のキー）は、この tenant のもの。
   * 呼んだ利用者（認証が決めた tenant）を渡す。利用者を持たない取得（Sora が自分の都合で読むページ）は、PUBLIC_TENANT_ID
   */
  tenantId: string;
  verbose?: boolean;
  keepDataImages?: boolean;
  includeMedia?: boolean;
  contextTitle?: string;
  snippet?: string;
  /** 同じ検索の上位の結果の、題名と抜粋。ハイライトを選ぶときに使う（extractQueryHighlightDetails） */
  related?: readonly string[];
  onProgress?: (event: { stage: 'start' | 'fetch' | 'render' | 'enrich' | 'done'; message: string; data?: any }) => void;
}): Promise<ScrapeResult> {
  const url = options.url;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const formats = options.formats ?? ['markdown'];
  const onlyMainContent = options.onlyMainContent !== false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SCRAPE_TIMEOUT_MS;
  const onProgress = options.onProgress;
  const shouldExtractHighlights =
    options.extractHighlights ?? (Boolean(options.query?.trim()));

  onProgress?.({ stage: 'start', message: `Starting scrape for ${url}` });

  assertScrapeInputs(options);

  const cacheKey = buildScrapeCacheKey(options, { maxChars, formats, onlyMainContent, shouldExtractHighlights });

  // Never place credential-scoped content in public cache.
  // This invariant is required for multi-tenant safety.
  // Authenticated scrapes bypass shared cache on both read and write.
  // 資格情報の名前の一覧には頼らない: Cookie か、無害と決めたもの以外のヘッダーを渡した取得は、共有のキャッシュを読まず、書かない（設計 5）
  const useSharedCache = !options.noCache && !bypassesSharedCache({ headers: options.headers, cookies: options.cookies });
  if (!useSharedCache && !options.noCache) incrementSecurityCounter('sora_private_cache_bypass_total');

  // tenant の保存済みの状態（Cookie・localStorage）を使って得た結果は、その tenant のキーにだけ置く（共有のキーに置くと、別の tenant に返る。設計 5・E25）。
  // 状態を使ったかは、取得の側（静的取得・ブラウザ）が立てる印で分かる。読むのは、tenant のキー、共有のキーの順（security/tenant_cache.ts）
  const { tenantId } = options;
  const ownKey = tenantCacheKey(tenantId, cacheKey); // 取得をまとめる（single-flight）キー。別の tenant の取得とは、まとめない

  if (useSharedCache) {
    const cached = getFromTenantCache<ScrapeResult>(tenantId, cacheKey);
    if (cached) {
      onProgress?.({ stage: 'done', message: 'Cache hit', data: cached });
      return cached;
    }
  }

  /** 結果を置く。状態を使った取得なら tenant のキー、使わなければ共有のキー（資格情報つきの取得は、どちらにも置かない） */
  const cacheResult = (result: ScrapeResult, ttlMs = scrapeCacheTtl(result)) => {
    if (!useSharedCache) return;
    setToTenantCache(tenantId, cacheKey, result, ttlMs);
  };

  const scrapeTask = async () => {
    const finalizeOpts = {
      query: options.query,
      shouldExtractHighlights,
      shouldOnlyHighlights: options.responseMode === 'evidence',
      highlightMaxCount: options.highlightMaxCount,
      verbose: options.verbose,
      annotateTemporal: options.annotateTemporal,
      shouldMaskPii: options.maskPii ?? false,
      screenshotRequested: formats.includes('screenshot'),
      snippet: options.snippet,
      related: options.related,
      includeMedia: options.includeMedia,
      maxChars,
    };

    let result: ScrapeResult;
    let initialHttpResult: ScrapeResult | null = null;
    let initialHttpStatus: number | undefined;
    let initialHttpFull: string | undefined;

    // YouTube の動画 URL は、動画のページ（おすすめ動画の一覧しか読めない）ではなく、字幕と説明文から本文を作る。
    // ページそのもの（HTML・リンク・スクリーンショット）やブラウザでの描画を求められたときは、通常の取得に任せる
    const wantsPage = formats.some((f) => f === 'html' || f === 'rawHtml' || f === 'links' || f === 'screenshot') || options.mode === 'browser' || options.renderJs === true;
    if (!wantsPage && isModuleActive('youtube') && parseYouTubeUrl(url)) {
      const page = await getYoutubePage(url, { noCache: options.noCache, query: options.query, maxChars });
      result = await finalizeScrapeResult(videoPageResult(url, page, 'YouTube', maxChars), finalizeOpts);
      // 字幕が無い・配信中・取得の失敗は、字幕の記録と同じく短くだけ残す（あとで自動字幕が付く・配信が終わる）
      cacheResult(result, page.contentStatus === 'body' ? scrapeCacheTtl(result) : CACHE_TTL_EMPTY);
      return result;
    }

    // X (Twitter) アカウントURL/ポストURLのインテリジェント・バイパス (未ログイン遮断回避)
    // ページそのものやブラウザでの描画を求められたときは、YouTube と同じく通常の取得に任せる
    if (!wantsPage && isXUrl(url) && /^\/[a-zA-Z0-9_]+/.test(new URL(url).pathname)) {
      const tweetRes = await fetchTweetsForUrlOrUser(url, { contextTitle: options.contextTitle, snippet: options.snippet, noCache: options.noCache });
      if (tweetRes) {
        const stats = calculateContentStats(tweetRes.content);
        const truncatedContent = safeTruncateMarkdown(tweetRes.content, maxChars);
        const baseResult: ScrapeResult = {
          url,
          title: tweetRes.title,
          content: truncatedContent,
          isTruncated: tweetRes.content.length > maxChars,
          contentType: 'text/markdown',
          source: 'web',
          links: [],
          characterCount: stats.characterCount,
          wordCount: stats.wordCount,
          readingTimeMin: stats.readingTimeMin,
          estimatedTokens: estimateTokens(tweetRes.content),
          author: tweetRes.author,
          publishedTime: tweetRes.publishedTime,
          siteName: tweetRes.siteName,
          ...(tweetRes.warnings ? { warnings: tweetRes.warnings } : {}),
        };
        result = await finalizeScrapeResult(baseResult, finalizeOpts);
        cacheResult(result); // 上流の失敗で概要だけになった結果（警告つき）は、短くだけ残す（scrapeCacheTtl）
        return result;
      }
    }

    const isFastMode = options.mode === 'fast' || options.fastOnly === true;
    // TikTok の動画は、静的な取得では WAF の確認画面しか返らないので、最初からブラウザで開く（ページそのものを求められたときは除く）
    const tiktokVideo = !wantsPage && parseTikTokVideoUrl(url) !== undefined;
    const wantsScreenshot = formats.includes('screenshot');
    const browserRequested = options.mode === 'browser' || options.renderJs === true;
    // PDF は、ブラウザでは本文が空になる。パスが .pdf の URL は、ブラウザを頼まれても、まず静的に取得し、PDF なら PDF として読む（HTML なら、ブラウザで描画する）
    const isForcedBrowser = (browserRequested && !isPdfPath(url)) || (tiktokVideo && !isFastMode && Boolean(resolveChromiumPath()));
    const fullPage = options.fullPage ?? true;
    // ブラウザを使った結果（本文・画像）に足す警告。静的な取得は、Proxy- で始まるものと hop-by-hop のもののほかは headers をそのまま送るので、付けない
    const unsendableHeaders = unsendableBrowserHeaderNames(options.headers);
    const withBrowserWarnings = (own: string[] = []): { warnings?: string[] } => {
      const warnings = unsendableHeaders.length > 0 ? [...own, unsendableHeaderWarning(unsendableHeaders)] : own;
      return warnings.length > 0 ? { warnings } : {};
    };
    // ブラウザの描画を待つ間の「本文が出たか」の確認。同じ HTML を続けて 2 回確かめることがあるので、直前の 1 件の答えを覚える（rememberLast）
    const isContentReady = rememberLast(async (html: string, finalUrl: string): Promise<boolean> => {
      const { parsed: content } = await convertPage(
        { html, url: finalUrl, maxChars, isRendered: true, onlyMainContent, selectors: options.selectors, removeSelectors: options.removeSelectors, stripLinks: options.stripLinks, keepDataImages: options.keepDataImages },
        { tenantId, want: NO_LARGE_FIELDS },
      );
      return !isRenderStillBlockedOrBlank({ html, bodyOnlyMarkdown: splitFrontMatter(content.markdown).body.trim() });
    });
    const renderInBrowser = (message: string) => {
      try { incrementSecurityCounter('sora_browser_launch_total'); } catch {}
      onProgress?.({ stage: 'render', message });
      return fetchWithStealthBrowser(
        url,
        timeoutMs,
        wantsScreenshot ? options.clipSelector : undefined, // clipSelector は、formats に screenshot があるときだけ使う（無ければ撮らない）
        options.cookies,
        'networkidle2',
        wantsScreenshot,
        fullPage,
        tenantId,
        {
          isContentReady,
          onWait: () => {
            botRetryCount++;
            onProgress?.({ stage: 'render', message: 'Waiting for content on the current browser page' });
          },
        },
        options.headers,
      );
    };

    if (!isForcedBrowser) {
      onProgress?.({ stage: 'fetch', message: 'Fetching via safe HTTP client' });
      let fetched: Awaited<ReturnType<typeof fetchWithSafeRedirects>>;
      try {
        fetched = await fetchWithSafeRedirects(
          url,
          timeoutMs,
          5,
          { ...defaultReferrerHeaders(options.headers, options.cookies), ...options.headers },
          options.cookies,
          tenantId,
          undefined,
          true,
        );
      } catch (err: any) {
        // 上限を超える動画・音声のファイルも、読めないファイルとして返す（取得の失敗にしない）
        if (err?.code !== 'RESPONSE_TOO_LARGE' || !MEDIA_CONTENT_TYPE.test(String(err.contentType).toLowerCase())) throw err;
        result = await finalizeScrapeResult(mediaFileResult(err.finalUrl || url, err.contentType, err.contentLength), finalizeOpts);
        cacheResult(result);
        return result;
      }
      const { finalUrl, response } = fetched;

      const contentType = (response.headers.get('Content-Type') || '').toLowerCase();

      // PDF かは、型と中身で決める。型が PDF でない .pdf の URL（404 の画面・閲覧用のページ・型の無い PDF）は、先頭（1KB）だけを読み、%PDF- で確かめる。
      // 本文は、先頭から読み直せる body から読む（PDF なら解析の順番が来てから、ほかは下で）。先読みと残りで、本文の読み込みの timeoutMs を分け合う
      const peekStarted = Date.now();
      const sniffed = !contentType.includes('application/pdf') && (isPdfPath(url) || isPdfPath(finalUrl)) ? await peekBody(response, PDF_SNIFF_BYTES, { timeoutMs }) : undefined;
      const bodyTimeoutMs = Math.max(1, timeoutMs - (Date.now() - peekStarted));
      const body = sniffed?.rest ?? response;
      if (contentType.includes('application/pdf') || (sniffed && looksLikePdf(sniffed.head))) {
        // 解析の順番が来てから、本体（最大 30MB）を読む（待っている間に、本体をメモリに持たない）。断られたら、読まずに、接続を閉じる
        let parsed: Awaited<ReturnType<typeof parsePdfToMarkdown>>;
        try {
          parsed = await parsePdfToMarkdown(() => readBodyWithLimit(body, DEFAULT_MAX_BODY_BYTES, { timeoutMs: bodyTimeoutMs }), finalUrl, maxChars, { tenantId });
        } catch (e) {
          await body.body?.cancel().catch(() => {});
          throw e;
        }
        const { fullContent, ...pdfResult } = parsed;
        if (browserRequested) pdfResult.warnings = [...(pdfResult.warnings ?? []), PDF_NOT_RENDERED_WARNING];
        result = await finalizeScrapeResult(pdfResult, { ...finalizeOpts, highlightSource: fullContent });
        cacheResult(result);
        return result;
      }

      if (MEDIA_CONTENT_TYPE.test(contentType)) {
        await body.body?.cancel().catch(() => {});
        result = markHttpError(await finalizeScrapeResult(mediaFileResult(finalUrl, contentType, response.headers.get('Content-Length')), finalizeOpts), response.status);
        cacheResult(result);
        return result;
      }

      const buf = await readBodyWithLimit(body, DEFAULT_MAX_BODY_BYTES, { timeoutMs: bodyTimeoutMs });
      const html = decodeHtmlBuffer(buf, contentType);
      // 文字だけのファイルは、変換もブラウザも通さない（要素の指定があれば、変換だけ通す）。ボット対策の断りかもしれない状態のときは、これまでどおりページとして読む
      const plainFile = BOT_MITIGATION_STATUS_CODES.has(response.status) ? undefined
        : readTextFile(html, { contentType, url: finalUrl, maxChars, stripLinks: options.stripLinks, keepDataImages: options.keepDataImages });
      const picksElements = Object.keys(options.selectors ?? {}).length > 0 || (options.removeSelectors?.length ?? 0) > 0;
      const textFile = picksElements ? undefined : plainFile;
      // 変換（onlyMainContent なら本文の抽出も）。strict と要素の多いページは別プロセスで動かす（html_convert.ts）。
      // 文字だけのファイルは、TAG_FORMATS を求められたときだけ通し、その一覧だけを使う
      const converted = textFile && !formats.some((f) => TAG_FORMATS.has(f)) ? undefined : await convertPage(
        { html, url: finalUrl, maxChars, isRendered: false, onlyMainContent, selectors: options.selectors, removeSelectors: options.removeSelectors, stripLinks: options.stripLinks, keepDataImages: options.keepDataImages },
        { tenantId, mainContent: onlyMainContent ? { removeSelectors: options.removeSelectors, includeMedia: options.includeMedia } : undefined, want: convertWantFor(formats) },
      );
      const { links = [], images, tables, jsonLd } = converted?.parsed ?? {};
      const parsed: ConvertResult = textFile ? { ...textFile, links, images, tables, jsonLd } : converted!.parsed;
      const extractionWarnings = converted?.warnings ?? [];

      const bodyOnlyMarkdown = splitFrontMatter(parsed.markdown).body.trim();

      const chromePath = resolveChromiumPath();
      // ブラウザを頼まれたのに静的に取得したのは、.pdf の URL が HTML だったときだけ。頼まれたとおり、ブラウザで描画する
      const isSpaOrBlank =
        browserRequested ||
        (!plainFile &&
        !isFastMode &&
        chromePath &&
        (detectSpaOrBotPage({
          html,
          bodyOnlyMarkdown,
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
        }) || (parsed.quality !== undefined && parsed.quality < 45)));
      if (isSpaOrBlank) botUpgradeCount++;
      // formats に screenshot があれば、auto でもブラウザで画像を撮る（fast を明示したとき、Chromium がないとき、
      // PDF・画像などのファイルは撮らず、finalizeScrapeResult が警告を付ける）
      const screenshotNeedsBrowser = wantsScreenshot && !isFastMode && Boolean(chromePath);

      // Late escalation (spec section 52): recall extraction on the static
      // body can demonstrate answers and skip the browser launch.
      let recallSaved = false;
      if (isSpaOrBlank && options.query && !browserRequested) {
        try {
          const decision = shouldEscalateToBrowser({
            spaDetected: true,
            staticMarkdown: bodyOnlyMarkdown,
            query: options.query,
          });
          recallSaved = !decision.escalate;
        } catch { recallSaved = false; }
      }
      if (recallSaved) {
        try { incrementSecurityCounter('sora_browser_recall_saved_total'); } catch {}
      }

      const staticResult: ScrapeResult = {
        url: finalUrl,
        title: parsed.title,
        content: parsed.markdown,
        contentStatus: parsed.contentStatus,
        isTruncated: parsed.isTruncated,
        contentType: textFile ? contentType.split(';')[0].trim() : 'text/html',
        source: 'web',
        renderedWithBrowser: false,
        ogImage: parsed.ogImage,
        description: parsed.description,
        publishedTime: parsed.publishedTime,
        author: parsed.author,
        siteName: parsed.siteName,
        twitterHandle: parsed.twitterHandle,
        socialLinks: parsed.socialLinks,
        availability: parsed.availability,
        price: parsed.price,
        priceCurrency: parsed.priceCurrency,
        brand: parsed.brand,
        sku: parsed.sku,
        links: formats.includes('links') ? parsed.links : undefined,
        images: formats.includes('images') ? parsed.images : undefined,
        jsonLd: formats.includes('jsonLd') ? parsed.jsonLd : undefined,
        tables: formats.includes('tables') ? parsed.tables : undefined,
        events: parsed.events,
        breadcrumb: parsed.breadcrumb,
        extracted: parsed.extracted,
        media: parsed.media,
        html: formats.includes('html') ? parsed.html : undefined,
        rawHtml: formats.includes('rawHtml') ? html : undefined,
        estimatedTokens: parsed.estimatedTokens,
        quality: parsed.quality,
        completeness: parsed.completeness,
        pageType: parsed.pageType,
        qualityReasons: parsed.qualityReasons,
        missingFields: parsed.missingFields,
        evidence: parsed.evidence,
        ...(extractionWarnings.length ? { warnings: extractionWarnings } : {}),
      };

      if (!isSpaOrBlank || recallSaved) {
        // 本文は静的な取得で足りる。画像のためだけにブラウザを使うときも、本文と HTTP の状態は静的な取得のまま、ブラウザからは画像だけを取る
        // （ボット対策のページでは、ブラウザだけが 403 の画面に飛ばされ、取れた本文が「Access Denied」に替わる）。撮れなければ警告が付く
        if (screenshotNeedsBrowser) {
          staticResult.screenshot = (await renderInBrowser('Taking a screenshot via Stealth Chromium').catch((e: unknown) => {
            // ブラウザの枠の断り（ResourceBusyError）は、握って「画像なしの結果」にしない（キャッシュのキーに利用者は含まれず、枠に余裕のある別の利用者にも、画像なしの結果が返る）
            if (e instanceof ResourceBusyError) throw e;
            return undefined;
          }))?.screenshot;
          if (staticResult.screenshot) Object.assign(staticResult, withBrowserWarnings(staticResult.warnings));
        }
        onProgress?.({ stage: 'enrich', message: 'Enriching content with metadata and summaries' });
        result = markHttpError(await finalizeScrapeResult(staticResult, { ...finalizeOpts, highlightSource: parsed.fullMarkdown }), response.status);

        cacheResult(result);
        onProgress?.({ stage: 'done', message: 'Scraping completed successfully', data: result });
        return result;
      }

      // ブラウザレンダリングに進む場合でも、初期HTTPで取得できたコンテンツがあれば保持（フォールバック用）。
      // screenshot を求めているときは、本文が 50 字未満でも保持する（ブラウザが失敗したら、画像を取れない警告つきで静的な結果を返す）
      if ((parsed.markdown && parsed.markdown.trim().length >= 50) || wantsScreenshot) {
        initialHttpStatus = response.status;
        initialHttpFull = parsed.fullMarkdown;
        initialHttpResult = staticResult;
      }
    }

    let browserRes: Awaited<ReturnType<typeof renderInBrowser>>;

    try {
      browserRes = await renderInBrowser('Rendering SPA via Stealth Chromium');
    } catch (browserErr) {
      // ブラウザの枠の断り（ResourceBusyError）は、救済しない。静的な殻だけの結果を作って共有のキャッシュに入れると（キャッシュのキーに利用者は含まれない）、
      // 枠に余裕のある別の利用者にも、描画されていない殻が返る（ウォッチは、描画済みの基準との違いを、変更と誤る）
      if (browserErr instanceof ResourceBusyError) throw browserErr;
      // ブラウザレンダリングがタイムアウト等で失敗した場合、初期HTTPで取得できていたコンテンツがあれば救済
      if (initialHttpResult) {
        onProgress?.({ stage: 'enrich', message: 'Browser timed out; falling back to initial HTTP content' });
        const fallback = { ...initialHttpResult, warnings: [...(initialHttpResult.warnings ?? []), BROWSER_FALLBACK_WARNING] };
        result = markHttpError(await finalizeScrapeResult(fallback, { ...finalizeOpts, highlightSource: initialHttpFull }), initialHttpStatus);
        cacheResult(result);
        return result;
      }
      throw browserErr;
    }

    // TikTok の動画は、ページの埋め込みデータから説明文と自動字幕を本文にする（403 のときや、データが無いときは、ふつうのページとして読む）
    if (tiktokVideo && !((browserRes.status ?? 0) >= 400)) {
      const page = await getTiktokPage(browserRes.html, url, { title: browserRes.title });
      if (page) {
        const video = videoPageResult(url, page.captionFailed ? { ...page, warnings: [TIKTOK_CAPTION_FAILED_WARNING] } : page, 'TikTok', maxChars);
        result = await finalizeScrapeResult({ ...video, ...withBrowserWarnings(video.warnings) }, finalizeOpts);
        cacheResult(result); // 字幕の取得の失敗（警告つき）は、取り直せるように短くだけ残す（scrapeCacheTtl）
        return result;
      }
    }

    // ブラウザが PDF に着いたら（パスが .pdf でない URL・JavaScript で .pdf へ移すページ）、本文が空になるので、ブラウザを使わずに、PDF として読み直す
    const landedOnPdf = /application\/pdf/i.test(browserRes.contentType ?? '');
    if (landedOnPdf) {
      // 別の origin へ移ったら、呼び出し側の資格情報は送らない（HTTP の転送と同じ）
      const credentials = new URL(browserRes.finalUrl).origin === new URL(url).origin ? {} : { headers: undefined, cookies: undefined };
      const pdf = await scrapeUrl({ ...options, ...credentials, url: browserRes.finalUrl, mode: 'fast', renderJs: false, onProgress: undefined }).catch((e: unknown) => {
        if (e instanceof ResourceBusyError) throw e;
        return undefined;
      });
      if (pdf?.contentType === 'application/pdf') {
        result = browserRequested ? { ...pdf, warnings: [...(pdf.warnings ?? []), PDF_NOT_RENDERED_WARNING] } : pdf;
        cacheResult(result);
        return result;
      }
    }

    const { parsed, warnings: extractionWarnings } = await convertPage(
      { html: browserRes.html, url: browserRes.finalUrl, maxChars, isRendered: true, onlyMainContent, selectors: options.selectors, removeSelectors: options.removeSelectors, stripLinks: options.stripLinks, keepDataImages: options.keepDataImages },
      { tenantId, mainContent: onlyMainContent ? { removeSelectors: options.removeSelectors, includeMedia: options.includeMedia } : undefined, want: convertWantFor(formats) },
    );

    result = {
      url: browserRes.finalUrl,
      title: browserRes.title || parsed.title,
      content: parsed.markdown,
      contentStatus: parsed.contentStatus,
      isTruncated: parsed.isTruncated,
      contentType: 'text/html',
      source: 'web',
      renderedWithBrowser: true,
      ogImage: parsed.ogImage,
      description: parsed.description,
      publishedTime: parsed.publishedTime,
      author: parsed.author,
      siteName: parsed.siteName,
      twitterHandle: parsed.twitterHandle,
      socialLinks: parsed.socialLinks,
      availability: parsed.availability,
      price: parsed.price,
      priceCurrency: parsed.priceCurrency,
      brand: parsed.brand,
      sku: parsed.sku,
      screenshot: wantsScreenshot ? browserRes.screenshot : undefined,
      links: formats.includes('links') ? parsed.links : undefined,
      images: formats.includes('images') ? parsed.images : undefined,
      jsonLd: formats.includes('jsonLd') ? parsed.jsonLd : undefined,
      tables: formats.includes('tables') ? parsed.tables : undefined,
      events: parsed.events,
      breadcrumb: parsed.breadcrumb,
      extracted: parsed.extracted,
      media: parsed.media,
      html: formats.includes('html') ? parsed.html : undefined,
      rawHtml: formats.includes('rawHtml') ? browserRes.html : undefined,
      estimatedTokens: parsed.estimatedTokens,
      quality: parsed.quality,
      completeness: parsed.completeness,
      pageType: parsed.pageType,
      qualityReasons: parsed.qualityReasons,
      missingFields: parsed.missingFields,
      evidence: parsed.evidence,
      ...withBrowserWarnings(landedOnPdf ? [...extractionWarnings, PDF_UNREADABLE_WARNING] : extractionWarnings),
    };

    onProgress?.({ stage: 'enrich', message: 'Enriching rendered content with metadata and summaries' });
    result = markHttpError(await finalizeScrapeResult(result, { ...finalizeOpts, highlightSource: parsed.fullMarkdown }), browserRes.status);
    // TikTok の動画でページのデータが無いのは、確認の画面（"Please wait..."）のままのとき。その文を本文にしない
    if (tiktokVideo && result.contentStatus !== 'unavailable') {
      result = markUnreadable(result, TIKTOK_UNREADABLE_NOTE);
    }

    cacheResult(result);
    onProgress?.({ stage: 'done', message: 'Scraping completed successfully', data: result });
    return result;
  };
  const tracked = () => trackTenantState(scrapeTask);
  // Credential-scoped requests must not share in-flight results either.
  if (!useSharedCache) return (await tracked()).value;
  // 取得の途中でまとめるのも、同じ tenant の中だけ（別の tenant が、状態で見える内容を受け取らない）。
  // まとめられた呼び出しは取得を走らせないので、先の取得が状態を使ったなら、ここで自分の範囲にも印を付ける（外側のキャッシュが、共有のキーに置かない）。
  // public の取得は、呼んでいる利用者の分として数える（resourceTenant）ので、まとめるのも呼んでいる利用者ごと（先の利用者の混み合いを渡さない）
  const { value, used } = await runWithSingleFlight(`${ownKey}:${currentCaller()}`, tracked);
  if (used) markTenantStateUsed();
  return value;
}

// ==========================================
// 5. 一括並行スクレイピング (scrapeBatchUrls)
// ==========================================
export async function scrapeBatchUrls(options: {
  urls: string[];
  concurrency?: number;
  maxChars?: number;
  mode?: 'auto' | 'fast' | 'browser';
  formats?: ScrapeFormat[];
  onlyMainContent?: boolean;
  selectors?: Record<string, string>;
  clipSelector?: string;
  fastOnly?: boolean;
  renderJs?: boolean;
  headers?: Record<string, string>;
  cookies?: CookieParam[];
  removeSelectors?: string[];
  stripLinks?: boolean;
  query?: string;
  responseMode?: 'full' | 'evidence';
  highlightMaxCount?: number;
  annotateTemporal?: boolean;
  maskPii?: boolean;
  webhookUrl?: string;
  timeoutMs?: number;
  noCache?: boolean;
  tenantId: string;
  includeMedia?: boolean;
  verbose?: boolean;
}): Promise<BatchScrapeResult> {
  const { urls, concurrency = 3, webhookUrl, ...scrapeOpts } = options;
  assertScrapeInputs(scrapeOpts);
  // 日次クォータは、URL の件数を数える（要求の 1 回は、HTTP の層がもう数えている）。超えるなら、1 件も取らずに断る（設計 6。穴 26）
  chargeQuota(options.tenantId, urls.length - 1);
  const limitWorkers = Math.min(Math.max(concurrency, 1), 5);

  const results: ScrapeResult[] = [];
  const errors: BatchScrapeResult['errors'] = [];

  let index = 0;
  async function worker() {
    while (index < urls.length) {
      const currentIdx = index++;
      const targetUrl = urls[currentIdx];
      try {
        const res = await scrapeUrl({
          url: targetUrl,
          ...scrapeOpts,
        });
        results.push(res);
      } catch (e) {
        errors.push(failedItem(targetUrl, e));
      }
    }
  }

  const workers = Array.from({ length: Math.min(limitWorkers, urls.length) }, () => worker());
  await Promise.all(workers);

  const batchResult: BatchScrapeResult = {
    total: urls.length,
    successful: results.length,
    failed: errors.length,
    results,
    errors,
  };

  if (webhookUrl) {
    // webhook の中身は、応答（REST・MCP）と同じ整形後の結果にする
    sendWebhookNotification(webhookUrl, { ...batchResult, results: results.map((r) => formatCompactScrapeResult(r, { verbose: scrapeOpts.verbose, formats: scrapeOpts.formats })) });
  }

  return batchResult;
}

// ==========================================
// 6. sitemap.xml の探索 & 再帰パース
// ==========================================
/** サイトマップインデックスの子を、同時に取る数 */
const SITEMAP_CHILD_CONCURRENCY = 3;

/** robots.txt の本文の大きさの上限（Google の規格と同じ 500KiB 超は、読めなかったことにする） */
const ROBOTS_MAX_BYTES = 512 * 1024;
/** robots.txt・サイトマップの取得の時間の上限（ミリ秒）。ヘッダーを待つ時間と、本文を読む時間の、それぞれに使う */
const ROBOTS_TIMEOUT_MS = 5_000;
const SITEMAP_TIMEOUT_MS = 10_000;

/**
 * 1 回の map_site でサイトマップを取るあいだの共有の状態。上限（SORA_ISOLATION の水準）と、止める合図を持つ
 * （設計 6・穴 11: 1 回の呼び出しで、多数の第三者へ通信させない）
 */
export interface SitemapContext {
  tenantId: string;
  limits: Readonly<Limits>;
  /** 全体の時間（mapDeadlineMs）の期限か、クライアントの切断で中止される */
  signal: AbortSignal;
  /** これまでに取ったサイトマップの数（robots.txt の行・索引の子・入れ子の全部。limits.sitemapFetches まで） */
  fetched: number;
  /** 打ち切った上限（警告に書く） */
  cuts?: Set<MapCut>;
  /** robots.txt・サイトマップの取得が上流の失敗（5xx・429・時間切れ・接続の誤り）で読めなかった（無いのとは違う。警告を付け、短くだけ置く） */
  failed?: boolean;
}

const noteAmplificationLimit = () => incrementSecurityCounter('sora_amplification_limit_hit_total');

/** map_site がサイトマップの取得を打ち切った上限 */
type MapCut = 'robots' | 'children' | 'fetches' | 'size' | 'time' | 'deadline';
const MAP_CUT_REASONS: Record<MapCut, (lim: Readonly<Limits>) => string> = {
  robots: (lim) => `robots.txt の Sitemap 行は先頭の ${lim.sitemapRobotsLines} 行まで`,
  children: (lim) => `サイトマップの索引の子は先頭の ${lim.sitemapChildren} 件まで`,
  fetches: (lim) => `取得するサイトマップは ${lim.sitemapFetches} 本まで`,
  size: (lim) => `${lim.sitemapBytes >= 1024 * 1024 ? `${Math.round(lim.sitemapBytes / (1024 * 1024))}MB` : `${lim.sitemapBytes} バイト`}を超えるサイトマップは読まない`,
  time: () => `サイトマップの本文の読み込みは ${SITEMAP_TIMEOUT_MS / 1000} 秒まで`,
  deadline: (lim) => `全体の時間は ${Math.round(lim.mapDeadlineMs / 1000)} 秒まで`,
};
/** robots.txt・サイトマップの取得が上流の失敗で読めなかったか、代わりに読んだページが読めなかったときの警告 */
const MAP_UPSTREAM_FAILED_WARNING = 'robots.txt・サイトマップの取得の失敗（HTTP の 5xx・429・時間切れ・接続の誤り）か、代わりに読んだページを読めなかった（HTTP の誤りなど）ので、一覧に含まれていない URL があることがあります';
const mapCutWarning = (cuts: ReadonlySet<MapCut>, lim: Readonly<Limits>): string =>
  `サイトマップの取得が上限に達したので、一覧に含まれていない URL があることがあります（${[...cuts].map((cut) => MAP_CUT_REASONS[cut](lim)).join('・')}）`;

/** 上限に当たったことを数えて、どの上限かを覚える */
function noteMapCut(ctx: SitemapContext, cut: MapCut): void {
  noteAmplificationLimit();
  ctx.cuts?.add(cut);
}

export async function fetchSitemapEntries(
  sitemapUrl: string,
  ctx: SitemapContext,
  limit = 200,
  maxDepth = 2,
  currentDepth = 0,
): Promise<SitemapEntry[]> {
  if (currentDepth > maxDepth || limit <= 0) return [];
  if (ctx.signal.aborted) return [];
  if (ctx.fetched >= ctx.limits.sitemapFetches) {
    noteMapCut(ctx, 'fetches');
    return [];
  }
  ctx.fetched += 1;

  try {
    const { response } = await fetchWithSafeRedirects(sitemapUrl, SITEMAP_TIMEOUT_MS, 5, undefined, undefined, ctx.tenantId, ctx.signal);
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) ctx.failed = true; // 404 などは、サイトマップが無い（本当の答え）
      return [];
    }

    // 本文は上限まで（超えたら、このサイトマップは読めなかったことにする）
    let body: Uint8Array;
    try {
      body = await readBodyWithLimit(response, ctx.limits.sitemapBytes, { timeoutMs: SITEMAP_TIMEOUT_MS, signal: ctx.signal });
    } catch (error) {
      if (error instanceof ResourceBusyError) throw error; // 順番・予算の断りは、読めなかったことにしない（mapSiteUrl が投げ直す）
      if (error instanceof BodyTooLargeError) noteMapCut(ctx, 'size');
      else if (error instanceof BodyTimeoutError) noteMapCut(ctx, 'time');
      else if (ctx.signal.aborted) noteAmplificationLimit(); // 全体の時間の期限（finish が deadline を付ける）・クライアントの切断
      else ctx.failed = true; // 本文の途中で切れた接続など（無いサイトマップではない）
      return [];
    }
    const xml = new TextDecoder().decode(body);
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
    });
    const parsed = parser.parse(xml);

    const entries: SitemapEntry[] = [];

    if (parsed.urlset?.url) {
      const urlList = Array.isArray(parsed.urlset.url) ? parsed.urlset.url : [parsed.urlset.url];
      for (const item of urlList) {
        if (item.loc) {
          entries.push({
            url: String(item.loc).trim(),
            lastmod: item.lastmod ? String(item.lastmod).trim() : undefined,
          });
          if (entries.length >= limit) return entries;
        }
      }
    }

    if (parsed.sitemapindex?.sitemap && currentDepth < maxDepth) {
      const sitemaps = Array.isArray(parsed.sitemapindex.sitemap)
        ? parsed.sitemapindex.sitemap
        : [parsed.sitemapindex.sitemap];

      // 先頭の子を 1 つだけ先に取る（limit が小さければ、それで足りて残りは取らない）。まだ足りなければ、残りを SITEMAP_CHILD_CONCURRENCY 個ずつ並べて取る。
      // 結果は子の並びのまま足し、limit 件で切る（1 つずつ取るときと同じ結果）
      const childUrls = sitemaps.filter((sm: { loc?: unknown }) => sm.loc).map((sm: { loc?: unknown }) => String(sm.loc).trim());
      if (childUrls.length > ctx.limits.sitemapChildren) {
        noteMapCut(ctx, 'children');
        childUrls.length = ctx.limits.sitemapChildren;
      }
      for (let i = 0, size = 1; i < childUrls.length; i += size, size = SITEMAP_CHILD_CONCURRENCY) {
        const remaining = limit - entries.length;
        const batch = await Promise.all(
          childUrls.slice(i, i + size).map((loc: string) => fetchSitemapEntries(loc, ctx, remaining, maxDepth, currentDepth + 1)),
        );
        for (const subEntries of batch) entries.push(...subEntries);
        if (entries.length >= limit) return entries.slice(0, limit);
      }
    }

    return entries;
  } catch (error) {
    if (error instanceof ResourceBusyError) throw error;
    ctx.failed = true; // 時間切れ・接続の誤り（無いサイトマップではない）
    return [];
  }
}

// ==========================================
// 7. サイトマップ探索 (mapSiteUrl)
// ==========================================
export function filterSitemapEntriesByDate<T extends { lastmod?: string }>(entries: T[], since?: string, until?: string): T[] {
  const sinceTime = since ? new Date(since).getTime() : NaN;
  const untilTime = until ? new Date(until).getTime() : NaN;
  return entries.filter((e) => {
    if (!e.lastmod) return true;
    const t = new Date(e.lastmod).getTime();
    if (!Number.isNaN(sinceTime) && t < sinceTime) return false;
    if (!Number.isNaN(untilTime) && t > untilTime) return false;
    return true;
  });
}

/** 同一サイト判定用のホストキー。`www.` の有無だけが違うホストは同じサイトとして扱う。 */
function siteKey(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '');
}

/**
 * リンクのホストが、基準サイト群（siteKey 済み）のどれかに属するか。
 * includeSubdomains 時はサブドメインも含める。'evilexample.com' を 'example.com' の一部とみなさないよう、ドット区切りで比較する。
 */
export function isHostInSites(linkHost: string, sites: Iterable<string>, includeSubdomains = false): boolean {
  const host = linkHost.toLowerCase();
  for (const site of sites) {
    if (includeSubdomains) {
      if (host === site || host.endsWith('.' + site)) return true;
    } else if (siteKey(host) === site) {
      return true;
    }
  }
  return false;
}

/** map の since / until を指定したとき、日付で絞る前に読む sitemap の URL 数の上限 */
const MAP_DATE_SCAN_LIMIT = 5000;

type MapSiteOptions = {
  url: string;
  limit?: number;
  includeSubdomains?: boolean;
  since?: string;
  until?: string;
  timeoutMs?: number;
  noCache?: boolean;
  /** 呼んだ利用者（認証が決めた tenant）。robots.txt・サイトマップ・ページの取得は、この tenant の保存済みのセッションで行う */
  tenantId: string;
  /** クライアントの切断（REST の req.signal）。中止されたら、そのあとのサイトマップを取らず、中止で終わる */
  signal?: AbortSignal;
  /** 上限の値。省くと、SORA_ISOLATION の水準の値（テスト用に差し替えられる） */
  limits?: Readonly<Limits>;
};
type MapSiteResult = {
  url: string;
  links: string[];
  count: number;
  source: 'sitemap' | 'links';
  cached?: boolean;
  /** 上限で打ち切って、一覧が欠けうるときの知らせ */
  warnings?: string[];
};

export async function mapSiteUrl(options: MapSiteOptions): Promise<MapSiteResult> {
  // 取得が tenant の保存済みの状態を使ったなら、結果は、その tenant のキーにだけ置く（置く側が、この範囲の印を見る）
  return (await trackTenantState(() => mapSiteTracked(options))).value;
}

async function mapSiteTracked(options: MapSiteOptions): Promise<MapSiteResult> {
  const { tenantId } = options;
  const url = options.url;
  options.signal?.throwIfAborted();
  const limit = Math.min(options.limit ?? 200, 1000);
  // v2: 日付で絞ってから件数で切るようにした（v1 は先に切っていたので、limit と since を併用した結果が違う）
  // v3: tenant の保存済みの状態で見えた内容を、tenant のキーに置くようにした（v2 の、状態で見える内容が入っているかもしれない共有のキーは、読まない）
  // v4: since・until は自由な文字列なので、項目を JSON の配列にした（`:` でつなぐと、区切りの位置を変えた別の指定が同じキーになる）
  // 時間の予算は、サイトマップが無いときのページの取得に効くので、キーに入れる
  const cacheKey = `map:v4:${JSON.stringify([url, limit, options.includeSubdomains || false, options.since || '', options.until || '', options.timeoutMs ?? DEFAULT_SCRAPE_TIMEOUT_MS])}`;

  if (!options.noCache) {
    const cached = getFromTenantCache<any>(tenantId, cacheKey);
    if (cached) return cached;
  }

  const parsedUrl = new URL(url);
  const origin = parsedUrl.origin;

  const candidateSitemaps = [
    `${origin}/sitemap.xml`,
    `${origin}/sitemap_index.xml`,
    `${origin}/sitemap/sitemap.xml`,
  ];

  // 上限（水準）と、止める合図（全体の時間の期限と、クライアントの切断）
  const lim = options.limits ?? currentLimits();
  const deadline = AbortSignal.timeout(lim.mapDeadlineMs);
  const cuts = new Set<MapCut>();
  const ctx: SitemapContext = { tenantId, limits: lim, signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline, fetched: 0, cuts };
  /** 打ち切り・描画の失敗で、頼まれた件数に足りないときだけ、警告を付ける（足りていれば、結果は変わらない）。付いた結果を置く */
  const finish = (result: MapSiteResult, failures: string[] = []): MapSiteResult => {
    if (deadline.aborted) cuts.add('deadline');
    const warnings = result.count < limit ? [...(cuts.size > 0 ? [mapCutWarning(cuts, lim)] : []), ...failures] : [];
    const out: MapSiteResult = warnings.length > 0 ? { ...result, warnings } : result;
    // 時間の上限・描画の失敗で欠けた結果は、混み具合で変わるので、短い時間だけ置く
    const shortLived = warnings.length > 0 && (cuts.has('deadline') || cuts.has('time') || failures.length > 0);
    if (!options.noCache) setToTenantCache(tenantId, cacheKey, out, shortLived ? CACHE_TTL_EMPTY : CACHE_TTL_DEFAULT);
    return out;
  };

  try {
    const robotsRes = await fetchWithSafeRedirects(`${origin}/robots.txt`, ROBOTS_TIMEOUT_MS, 5, undefined, undefined, tenantId, ctx.signal);
    // robots.txt だけが知らせるサイトマップを、取れなかったかもしれない（404・410 などは、robots.txt が無い。本当の答え）
    if (robotsRes.response.status >= 500 || robotsRes.response.status === 429) ctx.failed = true;
    if (robotsRes.response.ok) {
      const robotsText = new TextDecoder().decode(await readBodyWithLimit(robotsRes.response, ROBOTS_MAX_BYTES, { timeoutMs: ROBOTS_TIMEOUT_MS, signal: ctx.signal }));
      const found: string[] | null = robotsText.match(/^Sitemap:\s*(https?:\/\/[^\r\n]+)/gim);
      if (found && found.length > lim.sitemapRobotsLines) noteMapCut(ctx, 'robots');
      const sitemapMatches = found?.slice(0, lim.sitemapRobotsLines);
      if (sitemapMatches) {
        for (const match of sitemapMatches) {
          const smUrl = match.replace(/^Sitemap:\s*/i, '').trim();
          if (!candidateSitemaps.includes(smUrl)) {
            candidateSitemaps.unshift(smUrl);
          }
        }
      }
    }
  } catch (error) {
    // 順番・予算の断り（本文の予算・出口のゲートウェイの上限）は、投げ直す（REST では 429）。握ると、断られた利用者の欠けた結果が、
    // 共有のキャッシュのキーに入り、余裕のある別の利用者にも返る（scrapeUrl と同じ扱い）。サイトマップの取得も同じ
    if (error instanceof ResourceBusyError) throw error;
    if (!(error instanceof BodyTooLargeError)) ctx.failed = true; // 時間切れ・接続の誤り（大きすぎる robots.txt は、いつも同じ答え）
  }

  // 日付で絞る前に limit 件で切ると、先頭の古い URL だけが残って新しい URL が落ちる。日付の指定があるときは多めに読み、絞ってから limit 件で切る
  // 読むのは先頭 MAP_DATE_SCAN_LIMIT 件まで。それより後ろの URL は、日付を指定しても拾えない
  const scanLimit = options.since || options.until ? MAP_DATE_SCAN_LIMIT : limit;
  for (const sitemapUrl of candidateSitemaps) {
    const entries = await fetchSitemapEntries(sitemapUrl, ctx, scanLimit);
    options.signal?.throwIfAborted();
    if (entries.length > 0) {
      const filteredEntries = filterSitemapEntriesByDate(entries, options.since, options.until);
      const links = filteredEntries.map((e) => e.url).slice(0, limit);
      return finish({ url, links, count: links.length, source: 'sitemap' }, ctx.failed ? [MAP_UPSTREAM_FAILED_WARNING] : []);
    }
  }

  // 全体の時間を超えて、サイトマップを取るのをやめた（クライアントの切断は、上で中止として終わっている）
  if (ctx.signal.aborted) noteAmplificationLimit();

  const scraped = await scrapeUrl({
    url,
    tenantId,
    maxChars: 5000,
    formats: ['links'],
    noCache: options.noCache,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  // 指定 URL のホストに加え、リダイレクト後のホスト（example.com → www.example.com など）も同じサイトとして扱う
  const baseSites = new Set<string>([siteKey(parsedUrl.hostname)]);
  try {
    baseSites.add(siteKey(new URL(scraped.url).hostname));
  } catch {}
  const internalLinks = (scraped.links || []).filter((link) => {
    try {
      return isHostInSites(new URL(link).hostname, baseSites, options.includeSubdomains);
    } catch {
      return false;
    }
  });

  return finish(
    { url, links: internalLinks.slice(0, limit), count: Math.min(internalLinks.length, limit), source: 'links' },
    [
      ...(scraped.warnings?.includes(BROWSER_FALLBACK_WARNING) ? [BROWSER_FALLBACK_WARNING] : []),
      // サイトマップの失敗・読めなかったページ（HTTP の誤りの画面など）から作った一覧は、欠けていることがある
      ...(ctx.failed || (scraped.contentStatus === 'unavailable' && unreadablePageReason(scraped) !== undefined) ? [MAP_UPSTREAM_FAILED_WARNING] : []),
    ],
  );
}

// ==========================================
// 8. 再帰クロール (crawlSiteUrl)
// ==========================================
/** crawl の pages の 1 項目。scrape の応答と同じ整形（formatCompactScrapeResult） */
type CrawledPage = Record<string, any> & { url: string };

/** crawl でたどるリンクの URL の長さの上限（これより長いリンクは、たどらない） */
const MAX_CRAWL_URL_LENGTH = 8192;

/** crawl が取るページ数の上限（maxPages の既定 10・最大 50）。本体の targetLimit と同じ */
export function crawlPageBudget(maxPages: number | undefined = 10): number {
  return Number.isFinite(maxPages) ? Math.max(0, Math.min(Math.floor(maxPages), 50)) : 10;
}

/**
 * 再帰クロール。日次クォータは、取ったページ数を数える（設計 6。穴 26）: 始める前に、最大ページ数ぶんを数えて（超えるなら 1 ページも取らずに断る）、
 * 終わったら、取らなかった分を戻す。途中で失敗したときも、取れたページの分だけ残す。要求の 1 回は、HTTP の層がもう数えている
 */
export async function crawlSiteUrl(options: Parameters<typeof crawlSiteUrlCore>[0]): ReturnType<typeof crawlSiteUrlCore> {
  assertCrawlInputs(options);
  const reserved = crawlPageBudget(options.maxPages);
  const day = quotaDay(); // 日をまたぐ crawl でも、足した日の行から戻す
  chargeQuota(options.tenantId, reserved - 1, day);
  const meter: CrawlMeter = { attempts: 0 };
  try {
    return await crawlSiteUrlCore(options, meter);
  } finally {
    // 数えるのは、取得を試みた回数（失敗したリンクも含む）。最大ページ数を超えた分は、戻す量が 0 以下になり、戻さない（先に数えた分より多くは数えない）
    refundQuota(options.tenantId, Math.max(0, reserved - 1) - Math.max(0, meter.attempts - 1), day);
  }
}

/** crawl 1 回の取得の試みの数（日次クォータが数える）。本体が、取得を始めるたびに足す */
interface CrawlMeter {
  attempts: number;
}

/** crawl が試みる取得の数の上限は、最大ページ数のこの倍数（取れないリンクを大量に並べたサイトで、試みが際限なく続かないように） */
const CRAWL_ATTEMPT_FACTOR = 3;

/** crawl が上限で打ち切って、取得できていないページがありうるときの警告 */
const CRAWL_PATTERN_WARNING = 'includePatterns・excludePatterns の照合が上限に達したので、途中から新しいリンクをたどっていません。取得できていないページがあることがあります';
const CRAWL_ATTEMPT_WARNING = `取得を試みる回数の上限（最大ページ数の ${CRAWL_ATTEMPT_FACTOR} 倍）に達したので、残りのリンクはたどっていません。取得できていないページがあることがあります`;
/** 取得できなかった（例外になった）ページの知らせに、URL と理由を書く件数。理由は、それぞれ短く切る */
const CRAWL_FAILED_SHOWN = 3;
const CRAWL_FAILED_REASON_MAX = 200;
/** 一括・crawl の、取得できなかった 1 件。Sora の側の混み合いで断られたなら、機械で見分けられる印（errorCode・retryAfterSec）を付ける */
function failedItem(url: string, error: unknown): BatchScrapeResult['errors'][number] {
  const busy = busyEventFields(error);
  return { url, error: errorMessage(error) || 'Unknown error', ...(busy ? { errorCode: busy.code, retryAfterSec: busy.retryAfterSec } : {}) };
}

const crawlFailedWarning = (failed: Array<{ url: string; error: unknown }>): string => {
  const shown = failed.slice(0, CRAWL_FAILED_SHOWN).map(({ url, error }) => `${url}（${(errorMessage(error) || '不明な誤り').slice(0, CRAWL_FAILED_REASON_MAX)}）`);
  const rest = failed.length - shown.length;
  return `取得できなかったページが ${failed.length} 件あります: ${shown.join('、')}${rest > 0 ? ` ほか ${rest} 件` : ''}`;
};

async function crawlSiteUrlCore(options: {
  url: string;
  maxPages?: number;
  maxDepth?: number;
  maxChars?: number;
  timeoutMs?: number;
  concurrency?: number;
  onlyMainContent?: boolean;
  formats?: ScrapeFormat[];
  includePatterns?: string[];
  excludePatterns?: string[];
  query?: string;
  responseMode?: 'full' | 'evidence';
  highlightMaxCount?: number;
  annotateTemporal?: boolean;
  includeMedia?: boolean;
  noCache?: boolean;
  webhookUrl?: string;
  /** 呼んだ利用者（認証が決めた tenant）。ページの取得は、この tenant の保存済みのセッションで行う */
  tenantId: string;
  /** 上限の値。省くと、SORA_ISOLATION の水準の値（テスト用に差し替えられる） */
  limits?: Readonly<Limits>;
  onPageScraped?: (page: ScrapeResult) => void;
  /** 応答の pages と同じ整形をかけた 1 ページを渡す */
  onPageCrawled?: (page: CrawledPage, count: number) => void;
}, meter: CrawlMeter): Promise<{
  url: string;
  baseUrl: string;
  count: number;
  totalPages: number;
  pages: CrawledPage[];
  /** 取得できなかったページ（件数と理由）と、上限で打ち切って、取得できていないページがありうるときの知らせ */
  warnings?: string[];
  /** 起点のほかの、取得できなかったページ（一括の errors と同じ形） */
  errors?: BatchScrapeResult['errors'];
}> {
  assertCrawlInputs(options);
  const {
    url: initialUrl,
    maxPages = 10,
    maxDepth = 2,
    maxChars = 15000,
    formats = ['markdown'],
    includePatterns,
    excludePatterns,
    query,
    responseMode,
    highlightMaxCount,
    annotateTemporal,
    includeMedia,
    noCache,
    webhookUrl,
    onPageScraped,
    onPageCrawled,
  } = options;

  const targetLimit = crawlPageBudget(maxPages);
  // 並行度は OpenAPI（CrawlRequestSchema）の記載どおり 1〜10、既定 3。
  const workers = Number.isFinite(options.concurrency) ? Math.max(1, Math.min(Math.floor(options.concurrency as number), 10)) : 3;

  // 同一サイトの判定に使うホスト。起点のホストに加え、起点がリダイレクトされた先のホスト
  // （example.com → www.example.com など）も同じサイトとして扱う。後者は起点の取得後に足す。
  const sites = new Set<string>([siteKey(new URL(initialUrl).hostname)]);

  const visited = new Set<string>();
  const queue: Array<{ url: string; depth: number }> = [{ url: initialUrl, depth: 0 }];
  const pages: ScrapeResult[] = [];
  let seedError: unknown;
  /** 起点以外の、取得できなかったページ（時間切れ・接続の誤り・遮断・混雑など）。ページには入れず、warnings で知らせる */
  const failed: Array<{ url: string; error: unknown }> = [];

  // 後読みは、/ の長い並びのリンク（ページの側が決める）で、二乗の時間にならないため
  const visitKey = (u: string) => u.split('#')[0].replace(/(?<!\/)\/+$/, '');
  /** scrape と同じ整形。リンクをたどるために links を取っているので、formats で求められていなければ外す */
  const shape = (p: ScrapeResult) => formatCompactScrapeResult(formats.includes('links') ? p : { ...p, links: undefined }, { formats: options.formats }) as CrawledPage;
  /**
   * パターンの照合に使える仕事の量は、crawl 1 回で決まった量まで（水準の limits.patternSteps。url_glob.ts）。超えたら、新しいリンクをたどらない
   * （悪意のあるパターンと、長い URL を並べたサイトの組で、メインのスレッドを使い切らせない。設計 6・穴 21）
   */
  const globBudget = { steps: (options.limits ?? currentLimits()).patternSteps };
  let patternBudgetSpent = false;
  /** include/exclude は、リンクをたどって見つけた URL にだけ適用する。起点 URL は常に取得する。 */
  const passesPatterns = (item: { url: string; depth: number }): boolean => {
    if (item.depth === 0) return true;
    if (item.url.length > MAX_CRAWL_URL_LENGTH || patternBudgetSpent) return false;
    try {
      if (excludePatterns && excludePatterns.length > 0 && matchUrlPattern(item.url, excludePatterns, globBudget)) return false;
      if (includePatterns && includePatterns.length > 0 && !matchUrlPattern(item.url, includePatterns, globBudget)) return false;
    } catch (error) {
      if (!(error instanceof GlobBudgetError)) throw error;
      patternBudgetSpent = true;
      noteAmplificationLimit();
      return false;
    }
    return true;
  };

  const attemptLimit = targetLimit * CRAWL_ATTEMPT_FACTOR;
  while (queue.length > 0 && pages.length < targetLimit) {
    // 幅優先の順序を保ったまま、残りページ枠・残りの試みの数を超えない範囲で最大 workers 件ずつ並行取得する
    const batch: Array<{ url: string; depth: number }> = [];
    const room = Math.min(workers, targetLimit - pages.length, attemptLimit - meter.attempts);
    while (batch.length < room && queue.length > 0) {
      const item = queue.shift()!;
      const key = visitKey(item.url);
      if (visited.has(key)) continue;
      visited.add(key);
      if (!passesPatterns(item)) continue;
      batch.push(item);
    }
    if (batch.length === 0) break;
    meter.attempts += batch.length; // 取得を始める前に数える（失敗しても、途中で中断されても、試みた分は数える）

    const settled = await Promise.all(
      batch.map(async (item) => {
        try {
          const scraped = await scrapeUrl({
            url: item.url,
            tenantId: options.tenantId,
            maxChars,
            formats: Array.from(new Set([...formats, 'links'])),
            query,
            responseMode,
            highlightMaxCount,
            annotateTemporal,
            includeMedia,
            noCache,
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            ...(options.onlyMainContent !== undefined ? { onlyMainContent: options.onlyMainContent } : {}),
          });
          return { item, scraped };
        } catch (error) {
          return { item, error };
        }
      }),
    );

    for (const r of settled) {
      if (pages.length >= targetLimit) break;
      if ('error' in r) {
        if (r.item.depth === 0) seedError = r.error;
        else failed.push({ url: r.item.url, error: r.error });
        continue;
      }
      const { item, scraped } = r;
      pages.push(scraped);
      try {
        if (onPageCrawled) onPageCrawled(shape(scraped), pages.length);
        if (onPageScraped) onPageScraped(scraped);
      } catch {}

      if (item.depth === 0) {
        try {
          sites.add(siteKey(new URL(scraped.url).hostname));
        } catch {}
      }
      if (item.depth < maxDepth && scraped.links) {
        for (const link of scraped.links) {
          try {
            if (isHostInSites(new URL(link).hostname, sites) && !visited.has(visitKey(link))) {
              queue.push({ url: link, depth: item.depth + 1 });
            }
          } catch {}
        }
      }
    }
  }

  // 起点そのものが取得できなかった（SSRF 遮断・接続失敗など）場合は、0 件の成功として返さずエラーを伝える
  if (pages.length === 0 && seedError !== undefined) throw seedError;

  const warnings: string[] = [];
  if (failed.length > 0) warnings.push(crawlFailedWarning(failed));
  if (patternBudgetSpent) warnings.push(CRAWL_PATTERN_WARNING);
  // ページが足りないのに、まだ見ていないリンクが残るのは、試みの回数の上限で止まったときだけ（ほかの終わり方は、リンクの待ち行列を使い切る）
  if (pages.length < targetLimit && queue.some((item) => !visited.has(visitKey(item.url)))) warnings.push(CRAWL_ATTEMPT_WARNING);

  const result = {
    url: initialUrl,
    baseUrl: initialUrl,
    count: pages.length,
    totalPages: pages.length,
    pages: pages.map(shape),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(failed.length > 0 ? { errors: failed.map(({ url, error }) => failedItem(url, error)) } : {}),
  };

  if (webhookUrl) {
    sendWebhookNotification(webhookUrl, result);
  }

  return result;
}

// ==========================================
// 9. リアルタイムトレンド取得 (fetchRealtimeTrends)
// ==========================================
const DEFAULT_TREND_LIMIT = 20;
const MAX_TREND_LIMIT = 50;

interface RealtimeTrends {
  source: 'x';
  type: 'trend';
  count: number;
  items: { rank: number; keyword: string; url: string }[];
  timestamp: string;
}

/** 件数の指定を 1〜50 に収める。数として読めない・1 未満（0 や負数）は既定の 20 件。 */
export function resolveTrendLimit(raw: unknown): number {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_TREND_LIMIT;
  return Math.min(n, MAX_TREND_LIMIT);
}

/** トレンドのページの、ヘッダーまでと、本文の読み込みの、それぞれの時間の上限（ミリ秒） */
const TRENDS_TIMEOUT_MS = 10_000;

export async function fetchRealtimeTrends(limit: number = DEFAULT_TREND_LIMIT): Promise<RealtimeTrends> {
  const take = resolveTrendLimit(limit);
  // キャッシュには件数で切る前の全件を入れ、返すときに切る。切った後を入れると、少ない件数で呼ばれた直後は多い件数を返せない
  const cacheKey = 'trends:realtime:v2';
  const cached = getFromCache<RealtimeTrends>(cacheKey);
  if (cached) return { ...cached, count: Math.min(cached.items.length, take), items: cached.items.slice(0, take) };

  const res = await fetchWithSafeRedirects('https://search.yahoo.co.jp/realtime', TRENDS_TIMEOUT_MS).catch(rethrowAsYahooFailure);
  // Yahoo の失敗（503・429 など）は、提供元の失敗（REST はやり直せる 502 と Yahoo の Retry-After）
  if (!res.response.ok) {
    throw new YahooProviderError(`Yahoo リアルタイムトレンドの取得に失敗しました（HTTP ${res.response.status}）`, res.response.status, parseRetryAfterMs(res.response.headers.get('retry-after')));
  }

  const html = await readTextWithLimit(res.response, DEFAULT_MAX_BODY_BYTES, { timeoutMs: TRENDS_TIMEOUT_MS });
  const $ = cheerio.load(html);
  const items: { rank: number; keyword: string; url: string }[] = [];

  // 「トレンド」の順位つきの一覧（#atkey）だけを読む。急上昇ワード（#boost）・話題の投稿・運行情報のリンクは入れない。
  // 項目のリンクの中は、順位（span）・矢印・見出し（h1）なので、キーワードは見出し（無ければ、リンクの文字から先頭の順位を除く）
  $('#atkey a[href*="/realtime/search"], a[data-cl-params*="_cl_link:atk;"]').each((_, el) => {
    const link = $(el);
    const rankText = link.children('span').first().text().trim();
    const all = link.text().trim();
    const keyword = (link.find('h1').first().text().trim() || (rankText && all.startsWith(rankText) ? all.slice(rankText.length) : all)).trim();
    const href = link.attr('href') || '';
    if (!keyword || keyword.length > 50) return;
    if (items.some((i) => i.keyword === keyword)) return;

    const rank = /^\d+$/.test(rankText) ? parseInt(rankText, 10) : items.length + 1;
    items.push({
      rank,
      keyword,
      url: href.startsWith('http') ? href : `https://search.yahoo.co.jp${href}`,
    });
  });

  // 一覧の無いページ（確認の画面・知らせ・形の変わったページ）は、0 件のトレンドにして残さず、失敗にする（再監査 5 回目）
  if (items.length === 0) throw new Error('Yahoo リアルタイムトレンドの一覧がページにありませんでした（確認の画面・形の変わったページ）');
  const result: RealtimeTrends = {
    source: 'x',
    type: 'trend',
    count: items.length,
    items,
    timestamp: new Date().toISOString(),
  };

  setToCache(cacheKey, result, CACHE_TTL_TREND);
  return { ...result, count: Math.min(items.length, take), items: items.slice(0, take) };
}

// ==========================================
// 10. Firecrawl / Tavily 互換 統合深層検索 (integratedSearch)
// ==========================================

/** Selection reason for observability (RFC selection reasons). */
export type SelectionReason =
  | 'provider_top_rank'
  | 'rrf_top_rank'
  | 'missing_requirement'
  | 'source_diversity'
  | 'official_source'
  | 'scrape_refill';

/** P1-4: Scrape対象選択 (上位3件はRRF/provider順保証 + 残りはcoverage/diversity) */
export function selectScrapeTargets(pool: any[], limit: number, query: string, rankKind: SelectionReason = 'provider_top_rank'): { targets: any[]; spares: any[] } {
  if (!pool || pool.length === 0 || limit <= 0) return { targets: [], spares: [] };
  if (pool.length <= limit || limit < 5) {
    return { targets: pool.slice(0, limit).map((it: any) => ({ ...it, selectionReason: rankKind as SelectionReason })), spares: pool.slice(limit) };
  }
  const guaranteed = pool.slice(0, 3).map((it: any) => ({ ...it, selectionReason: rankKind as SelectionReason }));
  const rest = pool.slice(3);
  const needed = limit - guaranteed.length;
  if (needed <= 0) {
    return { targets: guaranteed.slice(0, limit), spares: pool.slice(limit) };
  }
  try {
    const requirements = extractQueryRequirements(query);
    const requiredTerms = [...requirements.entityTerms, ...requirements.intentTerms];
    const guaranteedCorpus = guaranteed
      .map((it: any) => `${it.title || ''} \n ${it.snippet || it.description || ''}`.toLowerCase())
      .join('\n');
    const missingTerms = requiredTerms.filter((w) => !guaranteedCorpus.includes(w));
    const guaranteedHosts = new Set<string>();
    const guaranteedHostCounts = new Map<string, number>();
    for (const it of guaranteed) {
      try {
        const h = new URL((it as any).url || (it as any).link).hostname.toLowerCase();
        if (!h) continue;
        guaranteedHosts.add(h);
        guaranteedHostCounts.set(h, (guaranteedHostCounts.get(h) ?? 0) + 1);
      } catch {}
    }
    const scoredRest = rest.map((it: any, idx: number) => {
      const text = `${it.title || ''} \n ${it.snippet || it.description || ''}`.toLowerCase();
      let gain = 0;
      // lexical (diagnostic) をベースにし、順位を大きく崩さない
      gain += typeof it.lexicalScore === 'number' ? it.lexicalScore * 0.1 : 0;
      // RRF上位の寄与を残す (元の順位が上の候補を優遇)
      gain += (rest.length - idx) * 0.01;
      // 不足要求語の補完
      for (const t of missingTerms) {
        if (text.includes(t)) gain += 2.0;
      }
      try { const ab = computeAnswerability(it, query); gain += Math.min(1.0, ab.score * 0.25); } catch {}
      // 多様性: 新規ホスト優遇、同一ホスト飽和には軽い減点
      try {
        const h = new URL(it.url || it.link).hostname.toLowerCase();
        if (!h) {} else if (!guaranteedHosts.has(h)) gain += 1.0;
        else gain -= 0.5 * (guaranteedHostCounts.get(h) ?? 1);
      } catch {
        // ホスト不明時は加算なし
      }
      return { it, gain, idx };
    });
    scoredRest.sort((a, b) => {
      if (b.gain !== a.gain) return b.gain - a.gain;
      return a.idx - b.idx;
    });
    const picked = scoredRest.slice(0, needed).map((s) => {
      const coversMissing = missingTerms.some((t) => `${s.it.title || ''} ${s.it.snippet || s.it.description || ''}`.toLowerCase().includes(t));
      return { ...s.it, selectionReason: (coversMissing ? 'missing_requirement' : 'source_diversity') as SelectionReason };
    });
    const pickedSet = new Set(picked);
    const unpicked = rest.filter((it) => !pickedSet.has(it));
    return { targets: [...guaranteed, ...picked], spares: unpicked };
  } catch {
    return { targets: pool.slice(0, limit).map((it: any) => ({ ...it, selectionReason: rankKind as SelectionReason })), spares: pool.slice(limit) };
  }
}

/** RFC P0-WEB-03: usable scrape = full content, not snippet fallback. */
export function isUsableScrape(item: any): boolean {
  if (!item || item.scrapeError) return false;
  if (item.isSnippetFallback) return false;
  if (item.contentStatus === 'metadata_only' || item.contentStatus === 'unavailable') return false;
  const md = item.markdown || '';
  return typeof md === 'string' && md.length >= 50 && hasMeaningfulPageContent(md);
}

/** P1-3: Evidence充足判定 (adaptive scrape用) */
export function assessEvidenceSufficiency(items: any[], query: string): { sufficient: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!items || items.length === 0) return { sufficient: false, reasons: ['empty'] };
  const success = items.filter((it: any) => !it?.scrapeError && (it?.markdown || it?.highlights || it?.highlightItems));
  if (success.length < Math.min(3, items.length)) {
    reasons.push('few-success');
  }
  try {
    const words = query.toLowerCase().trim().split(/[\s　]+/).map((w) => w.trim()).filter((w) => w.length >= 2);
    if (words.length >= 2) {
      const corpus = success
        .map((it: any) => {
          const hl = Array.isArray(it?.highlights) ? it.highlights.join('\n') : '';
          return `${it.title || ''} \n ${it.markdown || ''} \n ${hl}`.toLowerCase();
        })
        .join('\n');
      const missing = words.filter((w) => !corpus.includes(w));
      if (missing.length > 0) reasons.push(`missing-evidence:${missing.join(',')}`);
    }
  } catch {
    // 判定失敗時は不足扱いにしない
  }
  // spec section 43: answer-seeking queries stop on answers, not mentions.
  try {
    const answerWords = query.toLowerCase().trim().split(/[\s　]+/).map((w) => w.trim()).filter((w) => w.length >= 2);
    const wantsAnswer = answerWords.some((w) => (kindsForFacet(w) || []).length > 0);
    if (wantsAnswer && answerWords.length > 0 && success.length > 0) {
      const blocks = success.map((it: any) => {
        const hl = Array.isArray(it?.highlights) ? it.highlights.join('\n') : '';
        return `${it.title || ''}\n${it.markdown || ''}\n${hl}`;
      });
      const coverage = computeEvidenceCoverage(blocks, entityTermsForQuery(query), answerWords);
      if (coverage.answerCoverage < 0.5) reasons.push(`missing-answer:${coverage.answerCoverage.toFixed(2)}`);
    }
  } catch {
    // 判定失敗時は不足扱いにしない
  }
  return { sufficient: reasons.length === 0, reasons };
}
/** 半数のページが揃ってから残りを待つ猶予。 */
const SCRAPE_DEADLINE_GRACE_MS = 5_000;
/** ハイライトの手がかり（ほかの検索結果にも出る語）を取り出す、上位の結果の数 */
const RELATED_RESULTS = 5;

type IntegratedSearchOptions = Parameters<typeof integratedSearch>[0];

/**
 * integratedSearch の結果の中身を変えない項目。ここに無い項目はすべてキャッシュキーに入れる。
 * IntegratedSearchOptions に項目を足すと、キーに入れるかここに挙げるかを決めるまで型エラーになる。
 */
type IntegratedSearchKeyIgnored =
  | 'query' // キーの先頭に別に置く
  | 'noCache'
  | 'tenantId' // 公開情報の検索なので、テナントをまたいで共有する
  | 'scrapeDeadlineMs'; // 締切で欠けた結果は保存しないので、保存される結果は締切の値に依らない

export async function integratedSearch(options: Parameters<typeof integratedSearchTracked>[0]): Promise<Record<string, any>> {
  // 検索の中で読んだページが、tenant の保存済みの状態を使ったなら、応答を共有のキャッシュに置かない（置く側が、この範囲の印を見る）
  return (await trackTenantState(() => integratedSearchTracked(options))).value;
}

async function integratedSearchTracked(options: {
  query: string;
  limit?: number;
  scrapeContent?: boolean;
  includeRealtime?: boolean;
  realtimeSort?: 'recent' | 'popular';
  realtimeFocus?: RealtimeFocus;
  /** X 検索で守る固有名詞（呼び出し側が分かる場合） */
  realtimeAnchor?: string;
  realtimeLimit?: number;
  officialAccountId?: string;
  maxChars?: number;
  noCache?: boolean;
  includeDomains?: string[];
  excludeDomains?: string[];
  updated?: 'all' | 'day' | 'week' | 'year';
  onlyMainContent?: boolean;
  formats?: ScrapeFormat[];
  verbose?: boolean;
  annotateTemporal?: boolean;
  /** false なら、ページを取る scrapeUrl にも includeMedia: false を渡す（画像を戻す rs-trafilatura の 2 回目を走らせない）。応答から画像・動画を省くのは formatIntegratedSearchHostResponse */
  includeMedia?: boolean;
  highlightMaxCount?: number;
  adaptiveScrape?: boolean;
  scrapeBudget?: number;
  /** 本文取得の締切 (ms)。半数が終わったら SCRAPE_DEADLINE_GRACE_MS だけ待ち、全体では本値で打ち切る。0 で無効。 */
  scrapeDeadlineMs?: number;
  /** Yahoo の動画検索の上位の YouTube 動画を、字幕から何本読んで results に足すか（0〜5。既定 0 で、動画は検索しない）。 */
  videos?: number;
  /** 呼んだ利用者（認証が決めた tenant）。読むページの取得と、応答のキャッシュは、この tenant のもの */
  tenantId: string;
}): Promise<Record<string, any>> {
  const query = options.query;
  // 検索語に URL があれば、検索せずにその URL を読む（URL を検索語にすると、Web・X・動画のどの検索でも関係ない結果になる）。
  // URL 以外の語は、ハイライトの選択と十分さの判定に使う
  const { urls: queryUrls, text: queryText } = splitQueryUrls(query);
  const readQueryUrls = queryUrls.length > 0;
  const evidenceQuery = readQueryUrls ? queryText : query;
  const limit = Math.min(options.limit ?? 5, 20);
  const scrapeContent = options.scrapeContent !== false;
  const includeRealtime = !readQueryUrls && options.includeRealtime !== false;
  const realtimeSort = options.realtimeSort || 'recent';
  const realtimeFocus: RealtimeFocus = options.realtimeFocus ?? detectRealtimeFocus(query);
  const realtimeAnchor = options.realtimeAnchor?.trim() || undefined;
  const realtimeLimit = options.realtimeLimit ?? DEFAULT_REALTIME_ITEM_CAP;
  const officialAccountId = options.officialAccountId?.trim()?.replace(/^@/, '');
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const noCache = options.noCache ?? false;
  const includeDomains = normalizeDomainList(options.includeDomains);
  const excludeDomains = normalizeDomainList(options.excludeDomains);
  const updated = options.updated;
  const extractHighlights = Boolean(evidenceQuery.trim());
  const onlyMainContent = options.onlyMainContent !== false;
  const formats = options.formats ?? ['markdown'];
  const annotateTemporal = options.annotateTemporal;
  // 偽のときだけ scrapeUrl に渡す（真・未指定は今までどおり何も渡さない）。scrapeUrl のキャッシュのキーには includeMedia が入る
  const includeMedia = options.includeMedia !== false;
  const mediaOption = includeMedia ? {} : { includeMedia: false };
  const highlightMaxCount = options.highlightMaxCount;
  const adaptiveScrape = options.adaptiveScrape ?? false;
  const scrapeBudget = Math.min(Math.max(options.scrapeBudget ?? 8, limit), 20);
  const videos = isModuleActive('youtube') && !readQueryUrls ? Math.min(Math.max(Math.floor(options.videos ?? 0), 0), 5) : 0;
  const requestTenantId = options.tenantId;
  // 題名は検索結果のものを使う。ただし検索語の URL と YouTube の動画は、読んだページの題名にする
  // （Yahoo は YouTube の題名を英語に訳して返すことがある。2026-10-26 に確認）
  // includeMedia: false の scrapeUrl は media を省くので、そのときは URL で YouTube の動画か見る
  const isYouTubePage = (scrape: ScrapeResult) => (includeMedia ? scrape.media?.type === 'youtube' : parseYouTubeUrl(scrape.url) !== undefined);
  const pageTitle = (scrape: ScrapeResult) => (scrape.title && (readQueryUrls || isYouTubePage(scrape)) ? { title: scrape.title } : {});
  const digest = cacheKeyDigest<IntegratedSearchOptions, IntegratedSearchKeyIgnored>({
    limit,
    scrapeContent,
    includeRealtime,
    realtimeSort,
    realtimeFocus,
    realtimeAnchor: realtimeAnchor ?? 'auto',
    realtimeLimit,
    officialAccountId: officialAccountId || 'none',
    maxChars,
    includeDomains: includeDomains ?? [],
    excludeDomains: excludeDomains ?? [],
    updated: updated ?? 'all',
    onlyMainContent,
    formats: formats.slice().sort(),
    verbose: options.verbose === true,
    annotateTemporal: annotateTemporal === true,
    includeMedia,
    highlightMaxCount: highlightMaxCount ?? 'auto',
    adaptiveScrape,
    scrapeBudget,
    videos,
  });
  const cacheKey = `search:integrated:v15:${query}:${digest}`;
  /** 応答を置く。読んだページが tenant の状態を使ったなら tenant のキー、使わなければ共有のキー */
  const cacheResponse = (response: unknown) => setToTenantCache(requestTenantId, cacheKey, response, videoWithoutCaptions ? CACHE_TTL_EMPTY : integratedSearchCacheTtl(finalResponse));
  if (!noCache) {
    const cached = getFromTenantCache<any>(requestTenantId, cacheKey);
    if (cached) return cached;
  }

  // 結果のページ・動画の検索・動画のページの読み取りが、順番・予算で断られたとき（ResourceBusyError）。断った利用者の欠けた結果（scrapeError つき・動画なし）は、共有のキャッシュに入れない。
  // 動画の検索は、Web 検索と並行して先に始まるので、ここ（動画の検索より前）で宣言する
  let busyHit = false;
  // 欠けた部分（X の検索の失敗・一部の失敗、古い・制限中・失敗した Web 検索、検索・読み取りに失敗した動画）。応答の degraded で知らせ、短くだけキャッシュする
  const degraded = new Set<'web' | 'realtime' | 'videos'>();
  // 字幕の無い・配信中の動画（説明文だけ）を入れた応答は、scrape と同じく短くだけキャッシュする（あとで自動字幕が付く・配信が終わる）
  let videoWithoutCaptions = false;
  const scrapeTracked: typeof scrapeUrl = async (...scrapeArgs) => {
    try {
      return await scrapeUrl(...scrapeArgs);
    } catch (e) {
      if (e instanceof ResourceBusyError) busyHit = true;
      throw e;
    }
  };
  const webSearchPromise = readQueryUrls
    ? Promise.resolve({ items: queryUrls.slice(0, limit).map((url) => ({ title: url, url, source: 'web' })) })
    : searchYahooWeb({ query, includeDomains, excludeDomains, updated, noCache });
  // 動画（videos）は Web 検索と並行して探し、字幕を読む（Web のページを読む間に終わる。実測 0.6〜2.3 秒）。
  // 字幕を読めるのは YouTube だけなので YouTube に絞り、期間（updated）も Web 検索と同じにする
  const videoResultsPromise: Promise<Record<string, any>[]> = videos > 0 && scrapeContent
    ? searchYahooVideo({ query, limit: 10, platform: 'youtube', ...(updated && updated !== 'all' ? { updated } : {}) })
        .then(async (found: any) => {
          const seen = new Set<string>();
          const picked = (Array.isArray(found?.items) ? found.items : []).filter((item: any) => {
            const id = typeof item?.url === 'string' ? parseYouTubeUrl(item.url)?.videoId : undefined;
            if (!id || seen.has(id)) return false;
            seen.add(id);
            return true;
          }).slice(0, videos);
          const read = await Promise.all(picked.map(async (item: any) => {
            const scrape = await scrapeTracked({
              url: item.url, tenantId: requestTenantId, contextTitle: item.title, snippet: item.summary, maxChars, timeoutMs: 12000,
              query, extractHighlights, onlyMainContent, formats, annotateTemporal,
              highlightMaxCount, noCache,
            }).catch(() => null);
            // 取得できなかった動画は根拠に入れない（字幕の無い動画は、説明文だけの結果として入れる）
            if (!scrape || scrape.contentStatus === 'unavailable') {
              degraded.add('videos');
              return null;
            }
            if (scrape.contentStatus === 'metadata_only') videoWithoutCaptions = true;
            return {
              title: scrape.title, url: item.url, snippet: item.summary, source: 'youtube', media: scrape.media,
              description: scrape.description, publishedTime: scrape.publishedTime, author: scrape.author, siteName: scrape.siteName,
              highlights: scrape.highlights, highlightItems: scrape.highlightItems, highlightDiagnostics: scrape.highlightDiagnostics,
              temporalAnchors: scrape.temporalAnchors, cached: scrape.cached, ...(scrape.isTruncated ? { isTruncated: true } : {}),
              ...projectRequestedScrapeFormats(scrape, formats, { minMarkdownChars: 50 }),
            };
          }));
          return read.filter((r): r is NonNullable<typeof r> => r !== null);
        })
        .catch((e: unknown) => {
          // 動画の検索（Yahoo）の順番・予算の断りは、動画なしの結果にして握るが、degraded で知らせ、共有のキャッシュには入れない（busyHit）
          if (e instanceof ResourceBusyError) busyHit = true;
          degraded.add('videos');
          return [];
        })
    : Promise.resolve([]);
  // 公式アカウントの投稿は、公式枠（先頭5件）と X 検索の別名検出（20件）で1回の取得を共有する
  const officialPostsByHandle = new Map<string, Promise<any[]>>();
  const fetchOfficialPosts = (handle: string): Promise<any[]> => {
    let posts = officialPostsByHandle.get(handle);
    if (!posts) {
      posts = searchYahooRealtime({ accountId: handle, limit: 20, sort: 'recent', detailEnrichment: false, noCache })
        .then((r) => {
          if (r.partial || r.throttled) degraded.add('realtime'); // 429 で止めた・一部が失敗した（投げずに返る）。主の X の検索と同じく、欠けた印を付ける
          return r.items;
        })
        .catch((e: unknown) => {
          if (e instanceof ResourceBusyError) busyHit = true; // 順番・予算の断りは、公式なしの結果にして握るが、degraded で知らせ、共有のキャッシュには入れない
          degraded.add('realtime');
          return [];
        });
      officialPostsByHandle.set(handle, posts);
    }
    return posts;
  };
  const webItemsForAnchor = () =>
    webSearchPromise.then((r: any) => (Array.isArray(r?.items) ? r.items : [])).catch(() => []);
  let anchorOfficialHandle: string | undefined;
  const realtimeSearchPromise = includeRealtime
    ? searchYahooRealtime({
        query,
        sort: realtimeSort,
        detailEnrichment: false,
        focus: realtimeFocus,
        noCache,
        ...(realtimeAnchor ? { anchor: realtimeAnchor } : {}),
        maxItems: realtimeLimit,
        // 上限を既定より上げた時は、取得（Yahoo の1回の最大は40件）も増やす
        ...(realtimeLimit > DEFAULT_REALTIME_ITEM_CAP ? { limit: Math.min(realtimeLimit, 40) } : {}),
        anchorHints: {
          webTitles: async () => (await webItemsForAnchor()).map((i: any) => String(i?.title || '')),
          officialPosts: async (anchor) => {
            const handle = officialAccountId || await findOfficialXHandle(anchor, await webItemsForAnchor(), { noCache });
            anchorOfficialHandle = handle;
            return handle ? fetchOfficialPosts(handle) : [];
          },
        },
      }).catch((e: unknown) => {
        // X の検索（アンカー判定の Web 検索・公式アカウントの探索を含む）の順番・予算の断りは、X なしの結果にして握るが、degraded で知らせ、共有のキャッシュには入れない
        if (e instanceof ResourceBusyError) busyHit = true;
        degraded.add('realtime');
        return null;
      })
    : Promise.resolve(null);
  const webParsedRes = await webSearchPromise;
  if (webParsedRes?.stale || webParsedRes?.throttled || webParsedRes?.failed || webParsedRes?.partial) degraded.add('web');

  const searchResults = Array.isArray(webParsedRes?.items)
    ? webParsedRes.items
    : Array.isArray(webParsedRes)
    ? webParsedRes
    : [];

  // P0-3 + P1-4: 候補プール確保とScrape対象選択
  // 上位3件はRRF/provider順保証、残り枠はcoverage/diversityで選択する
  const candidatePoolSize = adaptiveScrape ? Math.max(scrapeBudget, limit * 2, 10) : Math.max(limit * 2, 10);
  const candidatePool = searchResults.slice(0, candidatePoolSize);
  const related = candidatePool.slice(0, RELATED_RESULTS).map((it: any) => `${it.title || ''}\n${it.snippet || it.description || ''}`);
  const selected = selectScrapeTargets(candidatePool, limit, query, webParsedRes?.adaptiveUnion ? 'rrf_top_rank' : 'provider_top_rank');
  const topItems = selected.targets;
  const sparePool = selected.spares;

  // 公式Xアカウントの特定 (明示指定 or Web検索結果URLからの自動抽出)
  let targetOfficialHandle = officialAccountId;
  if (!targetOfficialHandle && searchResults.length > 0) {
    targetOfficialHandle = extractOfficialXHandleFromWebResults(searchResults);
  }

  // 公式枠の並行フェッチ（すでに公式IDが判明している場合）
  let officialRealtimePromise: Promise<any> | null = null;
  if (includeRealtime && targetOfficialHandle) {
    officialRealtimePromise = fetchOfficialPosts(targetOfficialHandle);
  }

  // 既定の締切は SORA_SEARCH_SCRAPE_DEADLINE_MS（既定 0 = 打ち切り無し）。
  // ponytail: 低速だが本文のあるページ（SPA 等は 9〜10s かかる）を落とすため opt-in。有効化の根拠は「修正後の」本文取得時間の実測が揃ってから決める。
  const scrapeDeadlineMs = options.scrapeDeadlineMs ?? envInt('SORA_SEARCH_SCRAPE_DEADLINE_MS');
  let scrapeDeadlineHit = false;
  const videoDeadlineAt = Date.now() + scrapeDeadlineMs;
  let enrichedResults = topItems;
  if (scrapeContent) {
    const settled = await settleWithDeadline(
      topItems.map(async (item: any) => {
        const itemUrl = item.url || item.link;
        if (!itemUrl) return item;
        const itemSnippet = item.snippet || item.description || '';

        try {
          const scrape = await scrapeTracked({
            url: itemUrl,
            tenantId: requestTenantId,
            // 検索語の URL には検索結果の題名が無い（X の読み取りは、渡した題名をそのまま題名にする）
            contextTitle: readQueryUrls ? undefined : item.title,
            snippet: itemSnippet,
            related,
            maxChars,
            timeoutMs: 12000,
            query: evidenceQuery,
            extractHighlights,
            onlyMainContent,
            formats,
            annotateTemporal,
            highlightMaxCount,
            noCache,
            ...mediaOption,
          });

          const enrichedItem: Record<string, any> = {
            ...item,
            ...pageTitle(scrape),
            ogImage: scrape.ogImage,
            media: scrape.media,
            description: scrape.description,
            publishedTime: scrape.publishedTime,
            author: scrape.author,
            siteName: scrape.siteName,
            twitterHandle: scrape.twitterHandle,
            socialLinks: scrape.socialLinks,
            pageType: scrape.pageType,
            highlights: scrape.highlights,
            highlightItems: scrape.highlightItems,
            highlightDiagnostics: scrape.highlightDiagnostics,
            temporalAnchors: scrape.temporalAnchors,
            textFragmentUrl: scrape.textFragmentUrl,
            cached: scrape.cached,
          };

          if (scrape.isTruncated) {
            enrichedItem.isTruncated = true;
          }
          if (options.verbose) {
            enrichedItem.quality = scrape.quality;
            enrichedItem.completeness = scrape.completeness;
            enrichedItem.evidence = scrape.evidence;
          }

          Object.assign(
            enrichedItem,
            projectRequestedScrapeFormats(scrape, formats, {
              minMarkdownChars: 50,
              markdownFallback: itemSnippet
                ? `# ${item.title || 'Web Search Result'}\n\nURL: ${itemUrl}\n\n${itemSnippet}`
                : undefined,
            }),
          );

          return enrichedItem;
        } catch (e) {
          const fallbackMd = itemSnippet
            ? `# ${item.title || 'Web Search Result'}\n\nURL: ${itemUrl}\n\n${itemSnippet}`
            : undefined;
          return {
            ...item,
            scrapeError: errorMessage(e),
            ...(formats.includes('markdown') && fallbackMd ? { markdown: fallbackMd, isSnippetFallback: true } : {}),
          };
        }
      }),
      { graceMs: SCRAPE_DEADLINE_GRACE_MS, capMs: scrapeDeadlineMs },
      (i) => {
        const item: any = topItems[i];
        const snippet = item?.snippet || item?.description || '';
        return {
          ...item,
          scrapeError: 'scrape_deadline_exceeded',
          deadlineExceeded: true,
          ...(formats.includes('markdown') && snippet
            ? { markdown: `# ${item?.title || 'Web Search Result'}\n\nURL: ${item?.url || item?.link}\n\n${snippet}`, isSnippetFallback: true }
            : {}),
        };
      },
    );
    enrichedResults = settled.values;
    if (settled.lateCount > 0) {
      scrapeDeadlineHit = true;
      incrementSecurityCounter('sora_scrape_deadline_total', settled.lateCount);
    }

    // 次に試す予備の位置。補充で試した予備（取得に失敗したものも）は、adaptive の追加取得で取り直さない
    let nextSpare = 0;
    // P0-3: 失敗分補充 (有効結果数が limit 未満かつ予備がある場合のみ1波補充)
    try {
      const isSuccess = (it: any) => isUsableScrape(it);
      let successCount = enrichedResults.filter(isSuccess).length;
      // 締切で打ち切った場合は待ち時間を優先し、補充の逐次取得は行わない（adaptiveScrape の追加取得も同様）
      if (successCount < limit && sparePool.length > 0 && !scrapeDeadlineHit) {
        for (; nextSpare < sparePool.length; nextSpare++) {
          if (successCount >= limit) break;
          const spareItem: any = sparePool[nextSpare];
          const spareUrl = spareItem?.url || spareItem?.link;
          if (!spareUrl) continue;
          const spareSnippet = spareItem?.snippet || spareItem?.description || '';
          incrementSecurityCounter('sora_scrape_refill_total');
          try {
            const scrape = await scrapeTracked({
              url: spareUrl,
              tenantId: requestTenantId,
              contextTitle: spareItem?.title,
              snippet: spareSnippet,
              related,
              maxChars,
              timeoutMs: 12000,
              query: evidenceQuery,
              extractHighlights,
              onlyMainContent,
              formats,
              annotateTemporal,
              highlightMaxCount,
              noCache,
              ...mediaOption,
            });
            const enrichedSpare: Record<string, any> = {
              ...spareItem,
              ...pageTitle(scrape),
              ogImage: scrape.ogImage,
              media: scrape.media,
              description: scrape.description,
              publishedTime: scrape.publishedTime,
              author: scrape.author,
              siteName: scrape.siteName,
              twitterHandle: scrape.twitterHandle,
              socialLinks: scrape.socialLinks,
              pageType: scrape.pageType,
              highlights: scrape.highlights,
              highlightItems: scrape.highlightItems,
              highlightDiagnostics: scrape.highlightDiagnostics,
              temporalAnchors: scrape.temporalAnchors,
              textFragmentUrl: scrape.textFragmentUrl,
              cached: scrape.cached,
            };
            if (scrape.isTruncated) {
              enrichedSpare.isTruncated = true;
            }
            if (options.verbose) {
              enrichedSpare.quality = scrape.quality;
              enrichedSpare.completeness = scrape.completeness;
              enrichedSpare.evidence = scrape.evidence;
            }
            Object.assign(
              enrichedSpare,
              projectRequestedScrapeFormats(scrape, formats, {
                minMarkdownChars: 50,
                markdownFallback: spareSnippet
                  ? `# ${spareItem?.title || 'Web Search Result'}\n\nURL: ${spareUrl}\n\n${spareSnippet}`
                  : undefined,
              }),
            );
            enrichedSpare.selectionReason = 'scrape_refill';
            enrichedResults.push(enrichedSpare);
            if (isUsableScrape(enrichedSpare)) successCount++;
          } catch (e) {
            // 補充の 1 件の失敗。その項目は足さない。混み合いの断りは degraded の web で知らせる（scrapeTracked が覚え、応答を共有のキャッシュに入れない）
            if (e instanceof ResourceBusyError) degraded.add('web');
          }
        }
      }
    } catch (e) {
      // 補充失敗時は初回結果をそのまま返す（混み合いの断りは degraded の web で知らせる）
      if (e instanceof ResourceBusyError) degraded.add('web');
    }

    // P1-3: adaptive evidence 不足時の追加取得 (opt-in, 最大8件)
    try {
      // 締切で打ち切った場合は、待ち時間の上限を守るため追加取得の波も行わない
      if (adaptiveScrape && scrapeContent && !scrapeDeadlineHit) {
        let ev = assessEvidenceSufficiency(enrichedResults, query);
        if (!ev.sufficient) {
          incrementSecurityCounter('sora_deep_search_wave_total');
          const remaining = sparePool.slice(nextSpare);
          for (const spare of remaining) {
            if (enrichedResults.length >= scrapeBudget) break;
            const spareItem = spare as any;
            const spareUrl = spareItem?.url || spareItem?.link;
            if (!spareUrl) continue;
            const spareSnippet = spareItem?.snippet || spareItem?.description || '';
            try {
              const scrape = await scrapeTracked({ url: spareUrl, tenantId: requestTenantId, contextTitle: spareItem?.title, snippet: spareSnippet, related, maxChars, timeoutMs: 12000, query: evidenceQuery, extractHighlights, onlyMainContent, formats, annotateTemporal, highlightMaxCount, noCache, ...mediaOption });
              const enrichedSpare: Record<string, any> = { ...spareItem, ...pageTitle(scrape), ogImage: scrape.ogImage, media: scrape.media, description: scrape.description, publishedTime: scrape.publishedTime, author: scrape.author, siteName: scrape.siteName, twitterHandle: scrape.twitterHandle, socialLinks: scrape.socialLinks, pageType: scrape.pageType, highlights: scrape.highlights, highlightItems: scrape.highlightItems, highlightDiagnostics: scrape.highlightDiagnostics, temporalAnchors: scrape.temporalAnchors, textFragmentUrl: scrape.textFragmentUrl, cached: scrape.cached, ...(scrape.isTruncated ? { isTruncated: true } : {}) };
              Object.assign(enrichedSpare, projectRequestedScrapeFormats(scrape, formats, { minMarkdownChars: 50 }));
              enrichedSpare.selectionReason = 'scrape_refill';
              enrichedResults.push(enrichedSpare);
              ev = assessEvidenceSufficiency(enrichedResults, query);
              if (ev.sufficient) break;
            } catch (e) {
              // 追加取得の 1 件の失敗。その項目は足さない。混み合いの断りは degraded の web で知らせる（scrapeTracked が覚える）
              if (e instanceof ResourceBusyError) degraded.add('web');
            }
          }
        }
      }
    } catch (e) {
      // 追加取得の失敗。それまでの結果を返す（混み合いの断りは degraded の web で知らせる）
      if (e instanceof ResourceBusyError) degraded.add('web');
    }

    // 動画は Web のページの後に足す（補充の計算を崩さない）。同じ動画が Web の結果にあれば足さない
    const webVideoIds = new Set(enrichedResults.map((r: any) => parseYouTubeUrl(String(r?.url || r?.link || ''))?.videoId).filter(Boolean));
    // 締切（scrapeDeadlineMs）があれば、そこまでだけ待つ。間に合わなかったら動画は足さず、欠けた結果として保存しない
    let videoTimer: ReturnType<typeof setTimeout> | undefined;
    const videoItems = await Promise.race([
      videoResultsPromise,
      ...(scrapeDeadlineMs > 0 ? [new Promise<null>((resolve) => { videoTimer = setTimeout(() => resolve(null), Math.max(0, videoDeadlineAt - Date.now())); })] : []),
    ]);
    if (videoTimer) clearTimeout(videoTimer);
    if (videoItems === null) scrapeDeadlineHit = true;
    for (const video of videoItems ?? []) {
      if (!webVideoIds.has(parseYouTubeUrl(video.url)?.videoId)) enrichedResults.push(video);
    }

    // Attempt order index for observability (RFC schema). Main wave keeps
    // pool order; refill and adaptive pushes append in attempt order.
    enrichedResults.forEach((it: any, scrapeAttemptIndex: number) => {
      if (it && typeof it === 'object' && it.scrapeAttemptIndex === undefined) {
        it.scrapeAttemptIndex = scrapeAttemptIndex;
      }
    });

    // 深層エビデンス駆動リランキング (スクレイピング本文・ハイライトの網羅性・エビデンススコアに基づく順位適正化)。検索語の URL は渡された順のまま
    if (enrichedResults.length > 1 && !readQueryUrls) {
      enrichedResults = rerankByDeepEvidence(enrichedResults, query);
      // 本文を読めなかったページ（エラーの画面・読めないファイル）は、検索語によく合っていても、読めたページの後ろに回す
      const unreadable = (r: any) => r?.contentStatus === 'unavailable';
      enrichedResults = [...enrichedResults.filter((r: any) => !unreadable(r)), ...enrichedResults.filter(unreadable)];
    }
  }

  // スクレイプ結果からのフォールバック公式Xアカウント検出（ページのメタタグで宣言されたアカウントだけ）
  if (!targetOfficialHandle && enrichedResults.length > 0) {
    for (const r of enrichedResults) {
      if (r.twitterHandle) {
        targetOfficialHandle = r.twitterHandle;
        break;
      }
    }
    if (includeRealtime && targetOfficialHandle && !officialRealtimePromise) {
      officialRealtimePromise = fetchOfficialPosts(targetOfficialHandle);
    }
  }

  // リアルタイム検索結果のマージ (公式枠 ＋ 一般枠の重複排除ハイブリッド)
  const realtimeMcpRes = await realtimeSearchPromise;
  if (realtimeMcpRes?.partial || realtimeMcpRes?.throttled) degraded.add('realtime');
  // 固有名詞が分かれば、公式枠も固有名詞の公式にそろえる（「ライブ 予定 =LOVE」で @LoveLive_staff を公式枠にしない）。
  // 別名の検出で公式を探していればそれを使い（取得済み）、そうでなければ自動抽出した公式だけを確かめる
  if (includeRealtime && !officialAccountId && realtimeMcpRes?.anchorTerm) {
    const anchoredHandle = anchorOfficialHandle
      ?? (targetOfficialHandle
        ? await findOfficialXHandle(realtimeMcpRes.anchorTerm, searchResults, { noCache }).catch((e: unknown) => {
          if (!(e instanceof ResourceBusyError)) throw e;
          busyHit = true; // 公式の探索の断りは、見つからない扱いにして握るが、degraded で知らせ、共有のキャッシュには入れない
          degraded.add('realtime');
          return undefined;
        })
        : undefined);
    if (anchoredHandle && anchoredHandle !== targetOfficialHandle) {
      targetOfficialHandle = anchoredHandle;
      officialRealtimePromise = fetchOfficialPosts(anchoredHandle);
    }
  }
  // 1件の投稿に揃わなかった語と、検索に使った別名は通常応答にも出す（固有名詞の判定語・除外件数は verbose のみ）
  const realtimeGap = {
    focus: realtimeMcpRes?.focus ?? realtimeFocus,
    ...(realtimeMcpRes?.missingTerms?.length ? { missingTerms: realtimeMcpRes.missingTerms } : {}),
    ...(realtimeMcpRes?.aliasTerms?.length ? { aliasTerms: realtimeMcpRes.aliasTerms } : {}),
    ...(realtimeMcpRes?.omittedCount ? { omittedCount: realtimeMcpRes.omittedCount } : {}),
    ...(realtimeMcpRes?.anchorTerm ? { anchorTerm: realtimeMcpRes.anchorTerm } : {}),
    ...(realtimeMcpRes?.anchorFiltered !== undefined ? { anchorFiltered: realtimeMcpRes.anchorFiltered } : {}),
  };
  let realtimeItems: any[] = [];
  let realtimeMeta: any = null;
  if (includeRealtime) {
    const rawPublicList = Array.isArray(realtimeMcpRes?.items) ? realtimeMcpRes.items : [];
    const publicMapped = rawPublicList.map((item: any) => normalizeRealtimeItem(item));

    let officialItems: any[] = [];
    if (officialRealtimePromise) {
      const officialPosts: any[] = await officialRealtimePromise;
      // 自動で見つけた公式は、表示名か投稿にクエリの語がある時だけ公式として扱う
      // （TimeTree のページから TimeTree 自身のアカウントを拾う、等を防ぐ）
      const checkTerms = [
        ...anchorCandidates(extractRealtimeIntentRequirements(query).semanticRequirements.filter((t) => !isPublicFocusTerm(t))),
        ...(realtimeMcpRes?.aliasTerms ?? []),
      ];
      if (officialAccountId || checkTerms.length === 0 || officialAccountMatches(officialPosts, checkTerms)) {
        // 公式の投稿は別枠: 公式優先は先頭に最大5件、第三者優先は後ろに最大2件
        officialItems = officialPosts.slice(0, realtimeFocus === 'public' ? 2 : 5).map((item: any) => normalizeRealtimeItem(item));
      } else {
        targetOfficialHandle = undefined;
      }
    }

    if (officialItems.length > 0 || publicMapped.length > 0) {
      let merged = mergeRealtimeItemsWithDedup(officialItems, publicMapped);
      if (realtimeFocus === 'public') {
        merged = [...merged.filter((i: any) => !i.isOfficial), ...merged.filter((i: any) => i.isOfficial)];
      }
      const enriched = await enrichRealtimeItemsWithXDetail(
        merged,
        query,
        defaultXDetailProvider,
        { verbose: options.verbose === true, noCache },
      ).catch((e: unknown) => {
        if (!(e instanceof ResourceBusyError)) throw e;
        // 投稿の全文の取得（FxTwitter）の順番・予算の断りは、補わない投稿のまま返すが、degraded で知らせ、キャッシュに入れない
        busyHit = true;
        degraded.add('realtime');
        return { items: merged, fxCalls: 0 };
      });
      merged = enriched.items.map((it: any) => cleanRealtimeItem(it, options.verbose === true));
      realtimeItems = merged;
      realtimeMeta = {
        source: 'x',
        sort: realtimeSort,
        count: realtimeItems.length,
        effectiveQuery: realtimeMcpRes?.effectiveQuery || (targetOfficialHandle ? `id:${targetOfficialHandle}` : query),
        isFallback: realtimeMcpRes?.isFallback || false,
        ...(Array.isArray(realtimeMcpRes?.retrievalQueries) ? { retrievalQueries: realtimeMcpRes.retrievalQueries } : {}),
        ...(Array.isArray(realtimeMcpRes?.contributingQueries) ? { contributingQueries: realtimeMcpRes.contributingQueries } : {}),
        ...(realtimeMcpRes?.resultsMerged !== undefined ? { resultsMerged: realtimeMcpRes.resultsMerged } : {}),
        ...(targetOfficialHandle ? { officialAccountId: targetOfficialHandle } : {}),
        ...realtimeGap,
        items: realtimeItems,
      };
    }
  }

  // Host-facing output boundary only. Keep highlightItems internally until
  // deep evidence reranking has completed, then canonicalize the public surface.
  if (!options.verbose) {
    enrichedResults = enrichedResults.map((item: any) => stripHighlightInternals(item));
  }

  const finalResponse: Record<string, any> = {
    query,
    source: 'integrated',
    results: enrichedResults,
    count: enrichedResults.length,
    ...(degraded.size > 0 ? { degraded: (['web', 'realtime', 'videos'] as const).filter((part) => degraded.has(part)) } : {}),
    cached: false,
  };

  if (options.verbose) {
    const diagRequirements = extractQueryRequirements(query);
    finalResponse.searchDiagnostics = buildSearchDiagnostics({
      originalQuery: query,
      effectiveQuery: evidenceQuery,
      webEffectiveQuery: webParsedRes?.effectiveQuery,
      webBindingQuery: webParsedRes?.bindingQuery,
      webRetrievalQueries: webParsedRes?.retrievalQueries,
      webIsFallback: webParsedRes?.isFallback,
      webResultCount: searchResults.length,
      includeRealtime,
      realtimeOriginalQuery: realtimeMcpRes?.originalQuery,
      realtimeEffectiveQuery: realtimeMcpRes?.effectiveQuery,
      realtimeIsFallback: realtimeMcpRes?.isFallback,
      realtimeRetrievalQueries: realtimeMcpRes?.retrievalQueries,
      realtimeContributingQueries: realtimeMcpRes?.contributingQueries,
      realtimeResultsMerged: realtimeMcpRes?.resultsMerged,
      realtimeExecutedWaves: realtimeMcpRes?.executedWaves,
      realtimeStopReason: realtimeMcpRes?.stopReason,
      realtimeRequiredTerms: realtimeMcpRes?.requiredTerms,
      realtimeCoveredTerms: realtimeMcpRes?.coveredTerms,
      realtimeMissingTerms: realtimeMcpRes?.missingTerms,
      webRequirements: [...diagRequirements.entityTerms, ...diagRequirements.intentTerms],
      realtimeCount: Array.isArray(realtimeMcpRes?.items) ? realtimeMcpRes.items.length : 0,
      officialAccountId: targetOfficialHandle,
      results: enrichedResults,
    });
  }

  if (includeRealtime) {
    finalResponse.realtime = realtimeMeta || {
      source: 'x',
      sort: realtimeSort,
      count: 0,
      effectiveQuery: query,
      isFallback: false,
      ...realtimeGap,
      items: [],
    };
  }

  // 判定材料（本文かハイライト）を要求した場合だけ付ける。どちらも無いのに insufficient と出さないため
  if (scrapeContent && (formats.includes('markdown') || extractHighlights)) {
    finalResponse.contextSufficiency = summarizeContextSufficiency(
      enrichedResults,
      includeRealtime ? finalResponse.realtime?.items ?? [] : [],
      evidenceQuery,
    );
  }

  // Public boundary: verbose keeps full diagnostics, default returns compact.
  // Retrieval/rerank internals above are untouched. Cache the shaped
  // response (the cache key already separates verbose from compact).
  // verbose が真のときは schedule を足さず、results[].events のまま返す（MCP の入力スキーマと OpenAPI の説明どおり）。
  if (options.verbose === true) {
    if (!noCache && !scrapeDeadlineHit && !busyHit) cacheResponse(finalResponse);
    return finalResponse;
  }
  const publicResponse = formatCompactIntegratedSearchResponse(finalResponse, {});
  // 締切で欠けた結果・順番や予算で断られた結果は劣化応答なのでキャッシュしない
  if (!noCache && !scrapeDeadlineHit && !busyHit) cacheResponse(publicResponse);
  return publicResponse;
}

// 荷物追跡サービス (Package Tracking)
export * from './services/tracking.js';
