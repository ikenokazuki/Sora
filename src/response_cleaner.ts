import type { ScrapeFormat, ScrapeResult } from './types.js';
import { canonicalHighlightTexts } from './highlight_surface.js';

export interface FormatCompactOptions {
  verbose?: boolean;
  /** 呼んだ側が指定した formats（省略は undefined）。markdown を含まなければ content を省く（search_web・search_deep と同じ） */
  formats?: readonly ScrapeFormat[];
}

/**
 * ScrapeResult を LLM / API に最適化された高密度な Compact 形式に整形する。
 *
 * デフォルト (verbose !== true):
 * - 不要な内部メトリクス (quality, completeness, evidence, missingFields, qualityReasons 等) を除外
 * - 固定定数 (contentType, source, renderedWithBrowser, estimatedTokens 等) を除外
 * - isTruncated は true の時のみ出力 (false なら除外してトークン削減)
 * - pageType は LLM のタスク判断補助のために保持
 * - undefined や空のプロパティはキーごとパージ
 *
 * verbose === true:
 * - デバッグ・監査用に元の全プロパティをそのまま保持
 */
export function formatCompactScrapeResult(
  result: ScrapeResult,
  options?: FormatCompactOptions,
): Record<string, any> {
  if (!result) return result as any;
  if (options?.verbose) {
    return result;
  }

  const clean: Record<string, any> = {
    url: result.url,
    title: result.title,
  };
  const formats = options?.formats;
  if (!formats?.length || formats.includes('markdown')) clean.content = result.content;

  if (result.description) clean.description = result.description;
  if (result.contentStatus) clean.contentStatus = result.contentStatus;
  if (result.publishedTime) clean.publishedTime = result.publishedTime;
  if (result.author) clean.author = result.author;
  if (result.siteName) clean.siteName = result.siteName;
  if (result.pageType) clean.pageType = result.pageType;

  // 上限文字数超過で切り詰められた時のみ明示
  if (result.isTruncated) clean.isTruncated = true;

  // オプション要求時や存在時のみ付与
  const canonicalHighlights = canonicalHighlightTexts(result.highlights, result.highlightItems);
  if (canonicalHighlights) clean.highlights = canonicalHighlights;
  if (result.textFragmentUrl) clean.textFragmentUrl = result.textFragmentUrl;
  // includeMedia: false のときは finalizeScrapeResult が ogImage・media を消している
  if (result.ogImage) clean.ogImage = result.ogImage;
  if (result.media) clean.media = result.media;

  // EC系フィールド (値がある場合のみ)
  if (result.price) clean.price = result.price;
  if (result.priceCurrency) clean.priceCurrency = result.priceCurrency;
  if (result.availability) clean.availability = result.availability;
  if (result.brand) clean.brand = result.brand;
  if (result.sku) clean.sku = result.sku;

  // セレクタピンポイント抽出
  if (result.extracted && Object.keys(result.extracted).length > 0) {
    clean.extracted = result.extracted;
  }

  // formats で明示指定された場合
  if (result.images && result.images.length > 0) clean.images = result.images;
  if (result.links && result.links.length > 0) clean.links = result.links;
  if (result.tables && result.tables.length > 0) clean.tables = result.tables;
  if (result.events && result.events.length > 0) clean.events = result.events;
  if (result.breadcrumb && result.breadcrumb.length > 0) clean.breadcrumb = result.breadcrumb;
  if (result.jsonLd && result.jsonLd.length > 0) clean.jsonLd = result.jsonLd;
  if (result.html) clean.html = result.html;
  if (result.rawHtml) clean.rawHtml = result.rawHtml;
  if (result.screenshot) clean.screenshot = result.screenshot;
  if (result.warnings && result.warnings.length > 0) clean.warnings = result.warnings;
  if (result.cached !== undefined) clean.cached = result.cached;
  const cacheMeta = result as { cachedAt?: string; ageSeconds?: number };
  if (result.cached && cacheMeta.cachedAt) clean.cachedAt = cacheMeta.cachedAt;
  if (result.cached && cacheMeta.ageSeconds !== undefined) clean.ageSeconds = cacheMeta.ageSeconds;

  return clean;
}
