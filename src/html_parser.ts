import TurndownService from 'turndown';
import * as cheerio from 'cheerio';
import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import { type GlobBudget, globMatch } from './url_glob.js';
import type {
  EventItem,
  FieldEvidence,
  ImageItem,
  MediaInfo,
  ScrapeContentStatus,
  TableData,
} from './types.js';
import { HIGHLIGHT_SOURCE_MAX_CHARS } from './types.js';
import {
  calculateContentQuality,
  calculateExtractionCompleteness,
  cleanMarkdownTokens,
  collectFieldEvidence,
  detectPageType,
  estimateTokens,
  safeTruncateMarkdown,
} from './enrichment.js';
import { MAX_COLSPAN, MAX_ROWSPAN, newTableBudget, plainMarkdownTable, spanValue, spanWithinBudget, takeMatrix, type TableBudget } from './extractor/table_limits.js';
import { minimizeTableMatrix } from './extractor/table_minimizer.js';
import { ATTRIBUTE_SELECTOR } from './css_selector_cost.js';
import { stripMarkdownLinks } from './markdown_links.js';
import { hasMeaningfulPageContent } from './scrape_content_quality.js';
import { sortEventsByProximity } from './events.js';
import { isXUrl } from './x_source_isolation.js';
import { type ContentCandidate, contentCandidate, holdsPageText, isThinContent, questionButtonsAsText, replaceThinContent } from './extractor/main_content.js';
import type { RsExtractOptions, RsMainContent } from './extractor/rs_trafilatura.js';

/**
 * 変換の重い段階（Readability と turndown）の直前に呼ぶ合図。変換の別プロセス（html_convert_child_main.ts）だけが、ここで GC を挟み、
 * それまでの段階が残したごみを片づけて、メモリの最大を下げる（本物のページと合成のページで 3〜21% 減。時間は 0〜12% 増）。
 * 本体の中の変換では使わない（GC は、その間、全員の要求を止める）
 */
export const conversionHooks: { beforeHeavyStage?: () => void } = {};

/** Markdown 冒頭の「📅 イベント情報」に出す予定の上限。超えた分は件数だけ示す（events には全件が入る） */
const MAX_EVENT_CALLOUT = 10;

// ==========================================
// 1. TurndownService インスタンス & GFM 拡張
// ==========================================
export const turndown = new TurndownService({
  headingStyle: 'atx',
  hr: '---',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '_',
  strongDelimiter: '**',
});

/** turndown の 1 回の変換（文書）ごとの、表の予算 */
const turndownTableBudgets = new WeakMap<object, TableBudget>();
const tableBudgetOf = (node: { ownerDocument?: object | null }): TableBudget => {
  const key = node.ownerDocument ?? node;
  let budget = turndownTableBudgets.get(key);
  if (!budget) turndownTableBudgets.set(key, (budget = newTableBudget()));
  return budget;
};

// GFM Table サポート (HTML table -> Markdown table, colspan/rowspan グリッド正規化 & Smart Column Pruning)
turndown.addRule('gfmTable', {
  filter: 'table',
  replacement: (_content, node: any) => {
    // 入れ子の表の文字は外の表のセルの文字に含まれるので、この表の行と、行の直下のセルだけを使う
    // （入れ子の行・セルも使うと、段組みの表のページで同じ文が何度も出る）
    const ownTable = (el: any) => {
      let p = el.parentNode;
      while (p && p.nodeName !== 'TABLE') p = p.parentNode;
      return p;
    };
    const rows = Array.from((node as any).querySelectorAll('tr')).filter((row: any) => ownTable(row) === node);
    if (rows.length === 0) return '';

    const budget = tableBudgetOf(node as any);
    const grid: string[][] = [];
    rows.forEach((row: any, rIdx: number) => {
      let cIdx = 0;
      const cells = Array.from((row as any).childNodes).filter((c: any) => c.nodeName === 'TH' || c.nodeName === 'TD');
      cells.forEach((cell: any) => {
        while (grid[rIdx]?.[cIdx] !== undefined) {
          cIdx++;
        }
        const text = (cell.textContent || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
        const [rowspan, colspan] = spanWithinBudget(spanValue(cell.getAttribute?.('rowspan'), MAX_ROWSPAN), spanValue(cell.getAttribute?.('colspan'), MAX_COLSPAN), text.length, budget);

        for (let r = 0; r < rowspan; r++) {
          const targetRow = rIdx + r;
          if (!grid[targetRow]) grid[targetRow] = [];
          for (let c = 0; c < colspan; c++) {
            grid[targetRow][cIdx + c] = text;
          }
        }
        cIdx += colspan;
      });
    });

    // セルの無い行（<tr></tr>）は行番号だけ進んで穴になるので、詰めてから使う（1 行目が空だと例外になっていた）
    const denseGrid = grid.filter((row) => row && row.length > 0);
    if (denseGrid.length === 0) return '';
    if (!takeMatrix(denseGrid, budget)) return plainMarkdownTable(denseGrid);

    // Smart Table Minimizer: 空欄列・冗長プレースホルダー列・空行の自動パージ
    const minimizedGrid = minimizeTableMatrix(denseGrid);
    if (minimizedGrid.length === 0 || minimizedGrid[0].length === 0) return '';

    const maxCols = minimizedGrid.reduce((max, r) => Math.max(max, r.length), 0);
    const normalizedMatrix = minimizedGrid.map((r) => {
      while (r.length < maxCols) r.push('');
      return r;
    });

    const header = '| ' + normalizedMatrix[0].join(' | ') + ' |';
    const separator = '| ' + normalizedMatrix[0].map(() => '---').join(' | ') + ' |';
    const body = normalizedMatrix
      .slice(1)
      .map((r) => '| ' + r.join(' | ') + ' |')
      .join('\n');

    return `\n\n${header}\n${separator}${body ? '\n' + body : ''}\n\n`;
  },
});

// GFM Codeblock 言語指定保持 (<pre><code class="language-python">)
turndown.addRule('fencedCodeBlock', {
  filter: (node: any, options: any) => {
    if (node.nodeName !== 'PRE') return false;
    const hasCode = Boolean(
      node.querySelector?.('code') ||
      (node.firstChild && node.firstChild.nodeName === 'CODE')
    );
    return options.codeBlockStyle === 'fenced' && hasCode;
  },
  replacement: (_content, node: any) => {
    const codeEl = node.querySelector?.('code') || node.firstChild || node;
    const lang =
      codeEl?.getAttribute?.('data-language') ||
      node.getAttribute?.('data-language') ||
      (codeEl?.getAttribute?.('class') || '').match(/(?:language|lang|highlight)-([a-zA-Z0-9_+-]+)/i)?.[1] ||
      (node.getAttribute?.('class') || '').match(/(?:language|lang|highlight)-([a-zA-Z0-9_+-]+)/i)?.[1] ||
      '';
    const code = (codeEl?.textContent || node.textContent || '').replace(/\r\n/g, '\n');
    return `\n\n\`\`\`${lang.toLowerCase()}\n${code.replace(/(?<!\n)\n+$/, '')}\n\`\`\`\n\n`;
  },
});

// ==========================================
// 2. メタデータ & セレクタ抽出ヘルパー
// ==========================================

export interface JsonLdMetadata {
  publishedTime?: string;
  author?: string;
  siteName?: string;
  description?: string;
  ogImage?: string;
  productName?: string;
  availability?: 'InStock' | 'OutOfStock' | 'PreOrder' | string;
  price?: string;
  priceCurrency?: string;
  brand?: string;
  sku?: string;
}

function normalizeAvailability(val: any): string | undefined {
  if (typeof val !== 'string') return undefined;
  const lower = val.toLowerCase();
  if (lower.includes('instock')) return 'InStock';
  if (lower.includes('outofstock') || lower.includes('soldout')) return 'OutOfStock';
  if (lower.includes('preorder')) return 'PreOrder';
  if (lower.includes('discontinued')) return 'Discontinued';
  if (lower.includes('limitedavailability')) return 'LimitedAvailability';
  return val.replace(/^https?:\/\/schema\.org\//i, '');
}

/** JSON-LD からのメタデータ（Schema.org）抽出（再帰深度ガード付き） */
export function extractMetadataFromJsonLd(items: any[]): JsonLdMetadata {
  const result: JsonLdMetadata = {};

  const flatObjects: any[] = [];
  function flatten(obj: any, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 10) return;
    if (Array.isArray(obj)) {
      obj.forEach((item) => { flatten(item, depth + 1); });
    } else {
      flatObjects.push(obj);
      if (obj['@graph'] && Array.isArray(obj['@graph'])) {
        obj['@graph'].forEach((item: any) => { flatten(item, depth + 1); });
      }
    }
  }
  items.forEach((item) => { flatten(item, 0); });

  for (const item of flatObjects) {
    if (!result.publishedTime) {
      if (typeof item.datePublished === 'string') result.publishedTime = item.datePublished;
      else if (typeof item.dateCreated === 'string') result.publishedTime = item.dateCreated;
      else if (typeof item.dateModified === 'string') result.publishedTime = item.dateModified;
    }

    if (!result.author) {
      if (typeof item.author === 'string') {
        result.author = item.author;
      } else if (item.author && typeof item.author === 'object') {
        if (typeof item.author.name === 'string') result.author = item.author.name;
        else if (Array.isArray(item.author) && typeof item.author[0]?.name === 'string') {
          result.author = item.author[0].name;
        }
      } else if (typeof item.creator === 'string') {
        result.author = item.creator;
      } else if (item.creator && typeof item.creator.name === 'string') {
        result.author = item.creator.name;
      }
    }

    if (!result.siteName) {
      if (item.publisher && typeof item.publisher.name === 'string') {
        result.siteName = item.publisher.name;
      } else if (item.isPartOf && typeof item.isPartOf.name === 'string') {
        result.siteName = item.isPartOf.name;
      }
    }

    if (!result.description && typeof item.description === 'string') {
      result.description = item.description;
    }

    if (!result.ogImage) {
      if (typeof item.image === 'string') {
        result.ogImage = item.image;
      } else if (item.image && typeof item.image === 'object') {
        if (typeof item.image.url === 'string') result.ogImage = item.image.url;
        else if (Array.isArray(item.image) && typeof item.image[0] === 'string') {
          result.ogImage = item.image[0];
        } else if (Array.isArray(item.image) && typeof item.image[0]?.url === 'string') {
          result.ogImage = item.image[0].url;
        }
      }
    }

    // 商品 (Schema.org Product / Offer) の解析
    const typeStr = Array.isArray(item['@type']) ? item['@type'].join(' ') : String(item['@type'] || '');
    const isProduct = /Product/i.test(typeStr);
    const isOffer = /Offer/i.test(typeStr);

    if (isProduct) {
      if (!result.productName && typeof item.name === 'string') {
        result.productName = item.name;
      }
      if (!result.brand) {
        if (typeof item.brand === 'string') result.brand = item.brand;
        else if (item.brand && typeof item.brand.name === 'string') result.brand = item.brand.name;
      }
      if (!result.sku && typeof item.sku === 'string') {
        result.sku = item.sku;
      }
      if (item.offers) {
        const offersList = Array.isArray(item.offers) ? item.offers : [item.offers];
        for (const offer of offersList) {
          if (!result.availability && offer.availability) {
            result.availability = normalizeAvailability(offer.availability);
          }
          if (!result.price && (offer.price !== undefined || offer.lowPrice !== undefined)) {
            result.price = String(offer.price ?? offer.lowPrice);
          }
          if (!result.priceCurrency && typeof offer.priceCurrency === 'string') {
            result.priceCurrency = offer.priceCurrency;
          }
        }
      }
    }

    if (isOffer) {
      if (!result.availability && item.availability) {
        result.availability = normalizeAvailability(item.availability);
      }
      if (!result.price && (item.price !== undefined || item.lowPrice !== undefined)) {
        result.price = String(item.price ?? item.lowPrice);
      }
      if (!result.priceCurrency && typeof item.priceCurrency === 'string') {
        result.priceCurrency = item.priceCurrency;
      }
    }
  }

  return result;
}

/** CSS セレクタまたは属性指定によるキーバリュー抽出 */
export function extractWithSelectors(
  $: cheerio.CheerioAPI,
  selectors?: Record<string, string>,
  baseUrl?: string,
): Record<string, string | null> | undefined {
  if (!selectors || Object.keys(selectors).length === 0) return undefined;
  const result: Record<string, string | null> = {};

  for (const [key, selectorExpr] of Object.entries(selectors)) {
    try {
      if (!selectorExpr || typeof selectorExpr !== 'string') continue;

      const attrMatch = selectorExpr.match(ATTRIBUTE_SELECTOR);
      if (attrMatch) {
        const cssSel = attrMatch[1].trim();
        const attrName = attrMatch[2].trim();
        const el = cssSel ? $(cssSel).first() : $('*').first();
        let val = el.attr(attrName) || null;
        if (val && baseUrl && ['href', 'src', 'data-src'].includes(attrName.toLowerCase())) {
          try {
            val = new URL(val, baseUrl).href;
          } catch {}
        }
        result[key] = val;
      } else {
        const el = $(selectorExpr).first();
        if (el.length > 0) {
          result[key] = el.text().replace(/\s+/g, ' ').trim();
        } else {
          result[key] = null;
        }
      }
    } catch {
      result[key] = null;
    }
  }

  return result;
}

/** Schema.org Event / MusicEvent 等のイベント・スケジュール構造化抽出 */
export function extractEventsFromJsonLd(items: any[]): EventItem[] {
  const events: EventItem[] = [];
  const flat: any[] = [];
  function flatten(obj: any, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 10) return;
    if (Array.isArray(obj)) {
      obj.forEach((i) => { flatten(i, depth + 1); });
    } else {
      flat.push(obj);
      if (obj['@graph'] && Array.isArray(obj['@graph'])) {
        obj['@graph'].forEach((i: any) => { flatten(i, depth + 1); });
      }
    }
  }
  items.forEach((i) => { flatten(i, 0); });

  for (const item of flat) {
    const typeStr = Array.isArray(item['@type']) ? item['@type'].join(' ') : String(item['@type'] || '');
    if (/event/i.test(typeStr)) {
      const name = item.name || item.headline;
      if (!name || typeof name !== 'string') continue;

      let locationStr: string | undefined;
      if (typeof item.location === 'string') {
        locationStr = item.location;
      } else if (item.location && typeof item.location === 'object') {
        locationStr = item.location.name || item.location.address?.streetAddress || item.location.address;
        if (typeof locationStr === 'object') {
          locationStr = JSON.stringify(locationStr);
        }
      }

      let performerStr: string | undefined;
      if (typeof item.performer === 'string') {
        performerStr = item.performer;
      } else if (Array.isArray(item.performer)) {
        performerStr = item.performer
          .map((p: any) => (typeof p === 'string' ? p : p.name))
          .filter(Boolean)
          .join(', ');
      } else if (item.performer && typeof item.performer === 'object') {
        performerStr = item.performer.name;
      }

      const offers = item.offers
        ? {
            price: item.offers.price !== undefined ? String(item.offers.price) : undefined,
            priceCurrency: item.offers.priceCurrency,
            url: item.offers.url,
            availability: item.offers.availability
              ? String(item.offers.availability).replace(/^https?:\/\/schema\.org\//i, '')
              : undefined,
          }
        : undefined;

      events.push({
        name,
        startDate: typeof item.startDate === 'string' ? item.startDate : undefined,
        endDate: typeof item.endDate === 'string' ? item.endDate : undefined,
        location: locationStr,
        performer: performerStr,
        description: typeof item.description === 'string' ? item.description : undefined,
        url: typeof item.url === 'string' ? item.url : undefined,
        eventStatus: item.eventStatus ? String(item.eventStatus).replace(/^https?:\/\/schema\.org\//i, '') : undefined,
        eventAttendanceMode: item.eventAttendanceMode
          ? String(item.eventAttendanceMode).replace(/^https?:\/\/schema\.org\//i, '')
          : undefined,
        offers,
      });
    }
  }

  return events;
}

/** パンくずリスト階層パスの抽出 (Schema.org BreadcrumbList / nav) */
export function extractBreadcrumbs($: cheerio.CheerioAPI, jsonLdItems: any[]): string[] {
  // 1. JSON-LD の BreadcrumbList
  const flat: any[] = [];
  function flatten(obj: any, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 10) return;
    if (Array.isArray(obj)) {
      obj.forEach((i) => { flatten(i, depth + 1); });
    } else {
      flat.push(obj);
      if (obj['@graph'] && Array.isArray(obj['@graph'])) {
        obj['@graph'].forEach((i: any) => { flatten(i, depth + 1); });
      }
    }
  }
  jsonLdItems.forEach((i) => { flatten(i, 0); });

  for (const item of flat) {
    const typeStr = Array.isArray(item['@type']) ? item['@type'].join(' ') : String(item['@type'] || '');
    if (typeStr.toLowerCase().includes('breadcrumblist') && Array.isArray(item.itemListElement)) {
      const sorted = [...item.itemListElement].sort((a, b) => (a.position || 0) - (b.position || 0));
      const crumbs = sorted
        .map((el) => el.name || el.item?.name || (typeof el.item === 'string' ? el.item : ''))
        .filter(Boolean);
      if (crumbs.length > 0) return crumbs;
    }
  }

  // 2. HTML DOM からの抽出
  const breadcrumbSelectors = [
    'nav[aria-label*="breadcrumb" i]',
    'nav[aria-label*="パンくず" i]',
    '.breadcrumb',
    '.breadcrumbs',
    '[id*="breadcrumb" i]',
    '[itemtype*="BreadcrumbList" i]',
  ];

  for (const sel of breadcrumbSelectors) {
    const $nav = $(sel).first();
    if ($nav.length > 0) {
      const crumbs: string[] = [];
      $nav.find('li, a, span[itemprop="name"]').each((_, el) => {
        const text = $(el).clone().children('ul, ol, nav').remove().end().text().trim();
        if (text && !['>', '/', '»', '＞', '|', '・'].includes(text) && !crumbs.includes(text)) {
          crumbs.push(text);
        }
      });
      if (crumbs.length > 1) return crumbs;
    }
  }

  return [];
}

/** 同名ヘッダーを左から一意化。既存の文字通り名 (Revenue_2 等) は予約し、二列目以降に _2, _3 を付与。 */
export function uniqueTableHeaders(rawHeaders: string[]): string[] {
  const used = new Set<string>(rawHeaders);
  const counts = new Map<string, number>();
  const out: string[] = [];
  for (const name of rawHeaders) {
    const n = (counts.get(name) ?? 0) + 1;
    counts.set(name, n);
    if (n === 1) {
      out.push(name);
      continue;
    }
    let k = n;
    let candidate = `${name}_${k}`;
    while (used.has(candidate)) {
      k++;
      candidate = `${name}_${k}`;
    }
    used.add(candidate);
    counts.set(name, k);
    out.push(candidate);
  }
  return out;
}

/**
 * 表の行と見出し（文書の順）。入れ子の表の中は見ない（入れ子の行・セルは、外の表のセルの文字に含まれる。gfmTable と同じ）。
 * find して closest で絞ると、深い入れ子の表で三乗の時間になる
 */
function ownTableParts(table: any): { rows: any[]; caption?: any } {
  const rows: any[] = [];
  let caption: any;
  const stack: any[] = [...(table.children ?? [])].reverse();
  while (stack.length > 0) {
    const node = stack.pop();
    if (node.type !== 'tag' || node.name === 'table') continue;
    if (node.name === 'tr') rows.push(node);
    else if (node.name === 'caption') caption ??= node;
    for (let i = (node.children?.length ?? 0) - 1; i >= 0; i--) stack.push(node.children[i]);
  }
  return { rows, caption };
}

/** HTML から <table> データを抽出して構造化 JSON に変換 (colspan/rowspan グリッド正規化) */
export function extractTablesFromHtml($: cheerio.CheerioAPI): TableData[] {
  const tables: TableData[] = [];
  const budget = newTableBudget();
  $('table').each((_, tableEl) => {
    const $t = $(tableEl);
    const id = $t.attr('id') || undefined;
    const own = ownTableParts(tableEl);
    const caption = (own.caption && $(own.caption).text().trim()) || undefined;

    const grid: string[][] = [];
    $(own.rows).each((rIdx, tr) => {
      let cIdx = 0;
      $(tr).children('th, td').each((_, cell) => {
        while (grid[rIdx]?.[cIdx] !== undefined) {
          cIdx++;
        }
        const $cell = $(cell);
        const cellText = $cell.text().replace(/\s+/g, ' ').trim();
        const [rowspan, colspan] = spanWithinBudget(spanValue($cell.attr('rowspan'), MAX_ROWSPAN), spanValue($cell.attr('colspan'), MAX_COLSPAN), cellText.length, budget);

        for (let r = 0; r < rowspan; r++) {
          const targetRow = rIdx + r;
          if (!grid[targetRow]) grid[targetRow] = [];
          for (let c = 0; c < colspan; c++) {
            grid[targetRow][cIdx + c] = cellText;
          }
        }
        cIdx += colspan;
      });
    });

    // セルの無い行（<tr></tr>）は行番号だけ進んで穴になるので、詰めてから使う（1 行目が空だと例外になっていた）
    const denseGrid = grid.filter((row) => row && row.length > 0);
    // 行×列が大きすぎる表は、構造化した tables に入れない（本文の Markdown には残る）
    if (denseGrid.length === 0 || !takeMatrix(denseGrid, budget)) return;

    // Smart Table Minimizer による空列・無情報列パージ
    const minimizedGrid = minimizeTableMatrix(denseGrid);
    if (minimizedGrid.length === 0 || minimizedGrid[0].length === 0) return;

    const rawHeaders = minimizedGrid[0].map((h, i) => h || `col_${i + 1}`);
    const headers = uniqueTableHeaders(rawHeaders);
    const rows: Record<string, string>[] = [];
    for (let r = 1; r < minimizedGrid.length; r++) {
      const rowObj: Record<string, string> = {};
      let hasData = false;
      headers.forEach((colName, c) => {
        const val = minimizedGrid[r][c] || '';
        if (val) hasData = true;
        rowObj[colName] = val;
      });
      if (hasData) rows.push(rowObj);
    }

    if (rows.length > 0) {
      tables.push({ id, caption, headers, rows });
    }
  });
  return tables;
}

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);
const YOUTUBE_VIDEO_ID = /^[\w-]{11}$/;
const YOUTUBE_PATH_VIDEO_ID = /^\/(?:shorts|live|embed|v)\/([\w-]{11})(?:[/?#]|$)/;
/** `/embed/` の後に来る、動画 ID ではない 11 文字の語（再生リストとチャンネルの配信の埋め込み） */
const YOUTUBE_NOT_VIDEO_IDS = new Set(['videoseries', 'live_stream']);

/** YouTube の `t` / `start`（`367`・`367s`・`6m7s`・`1h2m3s`）を秒にする。0 と読めない値は undefined。 */
function parseYouTubeStart(value: string | null): number | undefined {
  const m = value?.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (!m) return undefined;
  const seconds = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  return seconds > 0 && Number.isSafeInteger(seconds) ? seconds : undefined;
}

/** YouTube の動画 URL（watch・youtu.be・shorts・live・embed・v）か 11 文字の動画 ID から、動画 ID と開始秒を読む。ホストは完全一致で判定する。 */
export function parseYouTubeUrl(input: string): { videoId: string; startSec?: number } | undefined {
  const raw = input.trim();
  if (YOUTUBE_VIDEO_ID.test(raw)) return { videoId: raw };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  let videoId: string | undefined;
  if (host === 'youtu.be') videoId = url.pathname.slice(1).split('/')[0];
  else if (YOUTUBE_HOSTS.has(host)) videoId = url.pathname === '/watch' ? url.searchParams.get('v') ?? undefined : url.pathname.match(YOUTUBE_PATH_VIDEO_ID)?.[1];
  if (!videoId || !YOUTUBE_VIDEO_ID.test(videoId) || YOUTUBE_NOT_VIDEO_IDS.has(videoId)) return undefined;
  const startSec = parseYouTubeStart(url.searchParams.get('t') ?? url.searchParams.get('start'));
  return startSec ? { videoId, startSec } : { videoId };
}

const YOUTUBE_CHANNEL_ID = /^UC[\w-]{22}$/;
const YOUTUBE_CHANNEL_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
/** ハンドル・旧式のチャンネル名に使える文字（日本語のハンドルもある） */
const YOUTUBE_CHANNEL_NAME = /^[\p{L}\p{N}._\-·]{1,100}$/u;

/**
 * YouTube のチャンネルの URL（`/@ハンドル`・`/channel/UC…`・`/c/名前`・`/user/名前`）、`@ハンドル`、`UC…` のチャンネル ID を読む。
 * ID が分かればその ID、それ以外はチャンネルのページのパス（% エンコード済み。ここで検証した部品だけでできている）を返す。
 * 動画の URL と、ほかのホストは undefined。ホストは完全一致で判定し、`/@ハンドル/videos` のように後ろが付いていても最初の部分だけを使う。
 */
export function parseYouTubeChannelRef(input: string): { channelId: string } | { pagePath: string } | undefined {
  const raw = input.trim();
  if (YOUTUBE_CHANNEL_ID.test(raw)) return { channelId: raw };
  let url: URL;
  try {
    url = new URL(raw.startsWith('@') ? `https://www.youtube.com/${raw}` : /^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return undefined;
  }
  if (!YOUTUBE_CHANNEL_HOSTS.has(url.hostname.toLowerCase())) return undefined;
  let parts: string[];
  try {
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const [first = '', second = ''] = parts;
  if (first.startsWith('@')) {
    const handle = first.slice(1);
    return YOUTUBE_CHANNEL_NAME.test(handle) ? { pagePath: `/@${encodeURIComponent(handle)}` } : undefined;
  }
  if (first === 'channel') return YOUTUBE_CHANNEL_ID.test(second) ? { channelId: second } : undefined;
  if ((first === 'c' || first === 'user') && YOUTUBE_CHANNEL_NAME.test(second)) return { pagePath: `/${first}/${encodeURIComponent(second)}` };
  return undefined;
}

// URL に入らない文字と、全角の括弧・句読点・引用符（「（URL）と」「“URL”」）で止める。次の http(s):// の手前でも止める
// （「URL,URL」「[URL](URL)」）。日本語の入った URL（/wiki/君と見るそら）は切らない。
// ponytail: 空白なしで日本語の語が続く URL（「URLを要約」）は語まで URL に入る。呼び出し側の AI はふつう空白で区切る
const QUERY_URL = /https?:\/\/(?:(?!https?:\/\/)[^\s<>"`|[\]{}、。，．「」『』（）【】〔〕“”‘’])+/gi;

/** URL の中で対になっていない `)` から後ろと、末尾の句読点を外す（`(URL)の内容` → URL。`/wiki/Foo_(bar)` はそのまま）。 */
function trimQueryUrl(url: string): string {
  let depth = 0;
  for (let i = 0; i < url.length; i++) {
    if (url[i] === '(') depth++;
    else if (url[i] === ')' && --depth < 0) return trimQueryUrl(url.slice(0, i));
  }
  // 後読みで、句読点の並びの先頭からだけ試す（無いと、並びの途中の字ごとに最後まで読み、長い並びで二乗の時間になる）
  return url.replace(/(?<![.,;:!?'*~！？：；…])[.,;:!?'*~！？：；…]+$/u, '');
}

/** ホスト名に `.` がある URL だけを読む対象にする（「https://とは」や localhost は検索語のまま）。 */
function isReadableQueryUrl(url: string): boolean {
  try {
    return new URL(url).hostname.includes('.');
  } catch {
    return false;
  }
}

/** 検索語の中の http(s) の URL（重複を除き、出てきた順）と、URL を除いた残りの語。 */
export function splitQueryUrls(query: string): { urls: string[]; text: string } {
  const urls = [...new Set((query.match(QUERY_URL) ?? []).map(trimQueryUrl).filter(isReadableQueryUrl))];
  return { urls, text: query.replace(QUERY_URL, ' ').replace(/\s+/g, ' ').trim() };
}

/**
 * 時刻で始まる行（`0:00 はじめに`・`1:02:03 | まとめ`）をチャプターとして時刻順に読む。同じ時刻は最初の行だけ、題名は 2〜80 文字。
 * 行頭の字下げ・記号（`　∟0:33:27`・`- 1:02:54`・`• 1:05:17`）と、時刻の後の区切り（`|`・`-`・`：`）は読み飛ばす。
 */
const CHAPTER_LINE = /(?:^|\n)[ \t\u3000]*(?:[∟└├┗┣・•*>＞▶►■□◆◇○●-]+[ \t\u3000]*)?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[ \t\u3000]*[|｜:：・–—-][ \t\u3000]*|[ \t\u3000]+)([^\r\n]+)/g;

export function parseTimestampChapters(text: string): Array<{ title: string; time: string; seconds: number }> {
  const chapters: Array<{ title: string; time: string; seconds: number }> = [];
  const seenTimes = new Set<string>();
  for (const match of text.matchAll(CHAPTER_LINE)) {
    const hours = match[1] ? parseInt(match[1], 10) : 0;
    const mins = parseInt(match[2], 10);
    const secs = parseInt(match[3], 10);
    const title = match[4].replace(/\s+/g, ' ').trim();
    const timeStr = match[1] ? `${match[1]}:${match[2]}:${match[3]}` : `${match[2]}:${match[3]}`;

    if (!seenTimes.has(timeStr) && title.length >= 2 && title.length <= 80) {
      seenTimes.add(timeStr);
      chapters.push({ title, time: timeStr, seconds: hours * 3600 + mins * 60 + secs });
    }
  }
  return chapters.sort((a, b) => a.seconds - b.seconds);
}

/** 条件に合う最初の meta の content を返す関数。条件ごとに文書全体を探し直さず、meta を 1 回だけ集めて、その中から選ぶ */
function metaReader($: cheerio.CheerioAPI): (condition: string) => string | undefined {
  const metas = $('meta');
  return (condition) => metas.filter(condition).attr('content');
}

/** YouTube / 動画メディアメタデータ & チャプター抽出 */
export function extractMediaInfo(
  $: cheerio.CheerioAPI,
  targetUrl: string,
  rawHtml?: string,
): MediaInfo | undefined {
  try {
    const youtube = parseYouTubeUrl(targetUrl);
    if (youtube) {
      const { videoId } = youtube;
      const chapters = parseTimestampChapters((rawHtml || '') + '\n' + $('body').text());
      return {
        type: 'youtube',
        videoId,
        thumbnail: `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
        duration: $('meta[itemprop="duration"]').attr('content') || undefined,
        chapters: chapters.length > 0 ? chapters : undefined,
      };
    }

    const videoSrc = $('video source, video').attr('src');
    const ogVideo = $('meta[property="og:video"]').attr('content');
    if (videoSrc || ogVideo) {
      return {
        type: 'video',
        thumbnail: $('meta[property="og:image"]').attr('content') || undefined,
      };
    }
  } catch {}

  return undefined;
}

/** URL パターンマッチング (includePatterns / excludePatterns 用ワイルドカード対応) */
export function matchUrlPattern(targetUrl: string, patterns?: string[], budget?: GlobBudget): boolean {
  if (!patterns || patterns.length === 0) return true;
  let pathname = '';
  let filename = '';
  try {
    const u = new URL(targetUrl);
    pathname = u.pathname;
    filename = pathname.split('/').pop() || '';
  } catch {
    pathname = targetUrl;
    filename = targetUrl;
  }

  // 正規表現にしない（星の多いパターンで、メインのスレッドが止まらないように。設計 6・穴 21）
  return patterns.some((pattern) => globMatch(pattern, pathname, budget) || globMatch(pattern, targetUrl, budget) || globMatch(pattern, filename, budget));
}

/**
 * HTML から公式 X (Twitter) アカウント情報（@handle / プロフィールURL）を抽出。
 * twitterHandle はメタタグ（twitter:site / twitter:creator）で宣言されたものだけ。
 * 本文中のリンクは「そのページの公式」とは限らない（まとめサイトのフッターの開発者のアカウントなど）ため、socialLinks にだけ入れる。
 */
export function extractTwitterHandleFromHtml($: cheerio.CheerioAPI): {
  twitterHandle?: string;
  socialLinks?: Record<string, string>;
} {
  // 1. meta タグ (twitter:site, twitter:creator)
  const meta = metaReader($);
  let handle =
    meta('[name="twitter:site"]') ||
    meta('[property="twitter:site"]') ||
    meta('[name="twitter:creator"]') ||
    meta('[property="twitter:creator"]') ||
    undefined;

  if (handle) {
    handle = handle.trim().replace(/^@/, '');
    if (/^[a-zA-Z0-9_]{1,30}$/.test(handle)) {
      return {
        twitterHandle: handle,
        socialLinks: { twitter: `https://x.com/${handle}` },
      };
    }
  }

  // 2. ページ内リンク (a[href]) のプロフィールリンクは socialLinks にだけ入れる（twitterHandle にはしない）
  const socialLinks: Record<string, string> = {};
  const candidates: string[] = [];

  $('a[href*="twitter.com/"], a[href*="x.com/"]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    // シェア用URL、インテント、ハッシュタグ、検索等を除外
    if (/(?:intent\/|share|search|hashtag|home|explore|i\/web|privacy|tos)/i.test(href)) {
      return;
    }
    let link: URL;
    try {
      link = new URL(href);
    } catch {
      return;
    }
    if (!isXUrl(link)) return;
    const match = (link.pathname + link.hash).match(/^\/(?:#!\/)?@?([a-zA-Z0-9_]{1,30})(?:\/|$)/i);
    if (match?.[1]) {
      const h = match[1];
      // 一般的な予約語やサービス名を除外
      if (!/^(about|help|settings|login|signup|tos|privacy|download|jobs)$/i.test(h)) {
        candidates.push(h);
        if (!socialLinks.twitter) {
          socialLinks.twitter = `https://x.com/${h}`;
        }
      }
    }
  });

  if (candidates.length > 0) {
    return { socialLinks: Object.keys(socialLinks).length > 0 ? socialLinks : undefined };
  }

  return {};
}

// ==========================================
// 3. HTML -> Markdown 変換 (Readability & Token 最適化)
// ==========================================
/** lazy画像の実URL解決。優先順位: 実http(s) src > data-src > srcset/data-srcset(同種最大) 。
 * placeholder basename (placeholder/spacer/blank/transparent/1x1) ・data URI・未設定の src は実URLとみなさない。
 * 画像一覧と Markdown DOM 正規化の両方で使う。 */
const PLACEHOLDER_IMAGE_BASENAMES = new Set(['placeholder', 'spacer', 'blank', 'transparent', '1x1']);

export function resolveImageUrl(
  attrs: { src?: string; dataSrc?: string; srcset?: string; dataSrcset?: string },
  baseUrl: string,
): string | undefined {
  const resolveHttp = (value: string): string | undefined => {
    const v = value.trim();
    if (!v || v.startsWith('data:')) return undefined;
    try {
      const abs = new URL(v, baseUrl).href;
      if (abs.startsWith('http://') || abs.startsWith('https://')) return abs;
    } catch {}
    return undefined;
  };
  const isPlaceholderName = (absUrl: string): boolean => {
    const path = absUrl.split('?')[0].split('#')[0];
    const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    return PLACEHOLDER_IMAGE_BASENAMES.has(stem);
  };
  const pickSrcset = (value: string): string | undefined => {
    const w: Array<{ url: string; n: number }> = [];
    const x: Array<{ url: string; n: number }> = [];
    const plain: string[] = [];
    for (const part of value.split(',')) {
      const tokens = part.trim().split(/\s+/);
      if (!tokens[0]) continue;
      const abs = resolveHttp(tokens[0]);
      if (!abs) continue;
      const d = tokens[1] ?? '';
      if (/^[0-9]+w$/.test(d)) w.push({ url: abs, n: parseInt(d, 10) });
      else if (/^[0-9]+(\.[0-9]+)?x$/.test(d)) x.push({ url: abs, n: parseFloat(d) });
      else plain.push(abs);
    }
    if (w.length > 0) return w.sort((a, b) => b.n - a.n)[0].url;
    if (x.length > 0) return x.sort((a, b) => b.n - a.n)[0].url;
    return plain[0];
  };
  const src = (attrs.src ?? '').trim();
  const srcAbs = src ? resolveHttp(src) : undefined;
  if (srcAbs && !isPlaceholderName(srcAbs)) return srcAbs;
  const dataSrc = (attrs.dataSrc ?? '').trim();
  if (dataSrc) {
    const abs = resolveHttp(dataSrc);
    if (abs) return abs;
  }
  const srcset = (attrs.srcset ?? '').trim() || (attrs.dataSrcset ?? '').trim();
  if (srcset) {
    const picked = pickSrcset(srcset);
    if (picked) return picked;
  }
  if (srcAbs) return srcAbs;
  return undefined;
}

/** 絶対 URL のうち、非 ASCII の字（日本語のパスなど）のパーセントエンコードを字に戻す。本文の字数を URL に取られないように。
 * 空白・制御文字・書式文字・見えない字（ハングルの空白字 U+3164・U+FFA0、CGJ U+034F、異体字セレクタなど）になる並びと、
 * UTF-8 として読めない並び（Shift_JIS など）はエンコードのまま。ASCII の %XX は触らない */
function readableUrl(url: string): string {
  return url.replace(/(?:%[89a-f][0-9a-f])+/gi, (m) => {
    try {
      const s = decodeURIComponent(m);
      return /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/u.test(s) ? m : s;
    } catch {
      return m;
    }
  });
}

/**
 * 本文の HTML の a[href]・img[src] を、ページの URL を基準に絶対 URL にする（links の一覧と同じ基準）。日本語などの字はパーセントエンコードせずに書く（links の一覧はエンコードした形）。
 * # だけのリンク（#/route・#!/route のようなハッシュの経路は除く）と javascript: のリンクは、飛び先が無いので、リンクを外して文字だけにする（隣が要素なら空白を挟む）。mailto:・tel: はそのまま。
 * 外すリンクは、要素を動かさずに目印の名前にし、直列化のあとでそのタグだけを消す。要素ごと外すと、並んだリンクで親の子の配列の切り貼りが長さの二乗の時間になる。
 * href を外しただけの a や span にすると、Turndown が空の見出し・リストの項目を出したり、数字と点の逃がし方が変わったりして、Markdown が前と変わる。
 */
export function absolutizeContentUrls(contentHtml: string, baseUrl: string): string {
  if (!contentHtml) return contentHtml;
  const $ = cheerio.load(contentHtml, null, false);
  // 目印の要素名（属性は付けない）は、呼び出しごとの乱数にする。script・style・コメントなどの中の字は、直列化でエスケープされずにそのまま出るので、
  // 名前が決まっていると、ページがその中に `</scr<sora-unlinked>ipt>` のような字を書いておき、タグを消したあとに `</script>` ができて、
  // 要素を早く閉じさせ、隠れていた字を本文に出せる（間接プロンプトインジェクション）。ページは乱数の名前を前もって書けない
  const unlinkedTag = `sora-unlinked-${crypto.randomUUID()}`;
  const unlinked = new Set<unknown>();
  $('a[href]').each((_, el) => {
    const $a = $(el);
    const href = ($a.attr('href') ?? '').trim();
    let abs: URL | undefined;
    try { abs = new URL(href, baseUrl); } catch {}
    // new URL はタブ・改行・先頭の制御文字を取り除くので、文字参照で崩した java&#9;script: は protocol で見る
    if (!href || (href.startsWith('#') && !/^#!?\//.test(href)) || /^javascript:/i.test(href) || abs?.protocol === 'javascript:') {
      el.attribs = {};
      el.name = unlinkedTag;
      unlinked.add(el);
      // 隣が要素（並んだリンクなど）のときは空白を挟み、外した文字が隣の文字とくっつかないようにする。
      // 前が外したリンクなら、そのリンクが後ろに空白を足してある
      if (el.prev?.type === 'tag' && !unlinked.has(el.prev)) $a.prepend(' ');
      if (el.next?.type === 'tag') $a.append(' ');
    } else if (abs) {
      $a.attr('href', readableUrl(abs.href));
    }
  });
  $('img[src]').each((_, el) => {
    const $img = $(el);
    const src = ($img.attr('src') ?? '').trim();
    if (!src || src.startsWith('data:')) return;
    try { $img.attr('src', readableUrl(new URL(src, baseUrl).href)); } catch {}
  });
  const html = $.html();
  return unlinked.size > 0 ? html.replace(new RegExp(`</?${unlinkedTag}>`, 'g'), '') : html;
}

const STRUCTURED_CONTENT_SELECTOR =
  'table, [role="grid"], [role="gridcell"], [class*="calendar"], [id*="calendar"], [data-test-id*="calendar"]';

/** 本文の候補にしない領域（ナビ・ヘッダー・フッター・補助）。 */
const NON_CONTENT_SELECTOR = 'nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"]';
/** これ以下の長さの項目はナビのラベルとみなす（extractor/markdown_sections の NAV_LABEL_MAX_CHARS と同じ考え）。 */
const ITEM_LABEL_MAX_CHARS = 16;
/** Readability の本文がこれより短いときだけ、項目の並びへの差し替えを考える。
 * 上限が無いと、知恵袋の質問と回答（約 740 字）のように正しく取れた本文が、横の関連の並びに替わった。 */
const REPEATED_RESCUE_MAX_READ_CHARS = 600;
/** 差し替える項目の並びの、本文の文字数の下限。 */
const REPEATED_RESCUE_MIN_CHARS = 300;
/** 意味的主領域の無いページで、ページ全体に戻すのは Readability の本文がこれより短いときだけ（予定表だけのページなど）。 */
const BODY_FALLBACK_MAX_READ_CHARS = 500;

/** 見出しのある表（th・thead・caption があり、中に表を入れていないもの）。古いページの段組みに使うレイアウト用の表と分ける。 */
const isDataTable = ($: cheerio.CheerioAPI, el: any) => $(el).find('table').length === 0 && $(el).find('th, thead, caption').length > 0;

/**
 * 同じ形（タグと class）の子要素が 3 つ以上並ぶ入れ物のうち、ナビのラベルでない項目の文字数の合計が最も多いもの。
 * 一覧のカード・掲示板の投稿・検索結果の行がこれに当たる。項目の 6 割以上が短いラベルなら、ナビとして数えない。
 */
function largestRepeatedItemList($: cheerio.CheerioAPI): { el: any; chars: number } | undefined {
  let best: { el: any; chars: number } | undefined;
  $('body').find('*').each((_, el) => {
    const kids = $(el).children().toArray();
    if (kids.length < 3) return;
    const groups = new Map<string, any[]>();
    for (const k of kids) {
      const sig = `${(k as any).tagName}|${($(k).attr('class') || '').trim().split(/\s+/).sort().join('.')}`;
      groups.set(sig, [...(groups.get(sig) ?? []), k]);
    }
    for (const items of groups.values()) {
      if (items.length < 3) continue;
      const lens = items.map((it) => $(it).text().replace(/\s+/g, ' ').trim().length);
      const content = lens.filter((n) => n > ITEM_LABEL_MAX_CHARS);
      if (content.length < 3 || content.length < items.length * 0.4) continue;
      const chars = content.reduce((a, n) => a + n, 0);
      if (best && chars <= best.chars) continue;
      if ($(el).closest(NON_CONTENT_SELECTOR).length > 0) continue;
      best = { el, chars };
    }
  });
  return best;
}

interface ReadableContent {
  html: string;
  textChars?: number;
  raw?: ContentCandidate;
}

/**
 * Readability 結果と意味的コンテナを比較し、本文の劣化を防ぐ。
 * Readability が表/grid 内の本文を落としている場合も考慮し、
 * その構造を含む最も長い意味的コンテナで救済する。先頭要素の無条件
 * 採用や本文全体への無差別拡張はしない。
 * textChars は、Readability の本文をそのまま返すときだけの、本文の字数（空白はまとめる）。呼び出し側が、数えるために読み直さないで済む。
 * raw は、入れ替える前の Readability の本文
 */
function selectMainContent($: cheerio.CheerioAPI, readabilityHtml: string): ReadableContent {
  const readability$ = cheerio.load(readabilityHtml);
  const readText = readability$.text().replace(/\s+/g, ' ').trim();
  const raw = contentCandidate(readabilityHtml, readability$);
  const asIs = { html: readabilityHtml, textChars: readText.length, raw };
  // 一覧・まとめ・掲示板: Readability は本文を一つの要素として取るので、カード 1 枚や横の宣伝枠だけになることがある。
  // Readability の本文が短く、同じ形の項目が並ぶ入れ物にその 3 倍以上の文字があれば、そちらに替える
  // （WCXB の評価で、一覧・掲示板の 4 割前後が本文の 3 割も取れていなかった）
  if (readText.length < REPEATED_RESCUE_MAX_READ_CHARS) {
    const list = largestRepeatedItemList($);
    if (list && list.chars >= Math.max(REPEATED_RESCUE_MIN_CHARS, readText.length * 3)) return { html: $.html(list.el) ?? readabilityHtml, raw };
  }
  // レイアウト用の表は救済の対象にしない。対象にすると下でページ全体に戻り、ナビやフッターまで本文に入った
  // （Bevendorff ら 2023 の評価集の L3S-GN1 で精度 0.58。docs/evaluations/main-content/results.md）
  if ($(STRUCTURED_CONTENT_SELECTOR).filter((_, el) => !$(el).is('table') || isDataTable($, el)).length === 0) return asIs;
  const hasSemanticContainer = $('main, [role="main"], article, #content, #main').length > 0;
  // Readability 側の実質ブロック (80文字以上の p/li/blockquote) 。なければ全文保持を条件にする。
  const readBlocks: string[] = [];
  readability$('p, li, blockquote').each((_, el) => {
    const t = readability$(el).text().replace(/\s+/g, ' ').trim();
    if (t.length >= 80) readBlocks.push(t);
  });
  let bestHtml = '';
  let bestLen = -1;
  $('main, [role="main"], article, #content, #main').each((_, el) => {
    const $el = $(el);
    // aside/nav/補助ランドマーク内の候補は本文救済に使わない。
    if ($el.closest('aside, nav, [role="navigation"], [role="complementary"]').length > 0) return;
    if ($el.find(STRUCTURED_CONTENT_SELECTOR).length === 0 && !$el.is(STRUCTURED_CONTENT_SELECTOR)) return;
    const candText = $el.text().replace(/\s+/g, ' ').trim();
    const preserved = readBlocks.length > 0
      ? readBlocks.every((b) => candText.includes(b))
      : (readText.length === 0 || candText.includes(readText));
    if (!preserved) return;
    const len = candText.length;
    if (len > bestLen) {
      bestLen = len;
      bestHtml = $.html(el) ?? '';
    }
  });
  if (bestHtml) return { html: bestHtml, raw };
  if (readability$(STRUCTURED_CONTENT_SELECTOR).length > 0) return asIs;
  // 意味的主領域があるのに表が aside だけの場合、body へ戻さず Readability を維持する。
  // 意味的主領域が無くても、Readability が本文を取れていれば（BODY_FALLBACK_MAX_READ_CHARS 以上）ページ全体には戻さない。
  if (!hasSemanticContainer && readText.length < BODY_FALLBACK_MAX_READ_CHARS) return { html: $('body').html() || readabilityHtml, raw };
  return asIs;
}

/**
 * rs-trafilatura が「記事」と判定しても、Readability の本文がこれより短ければ rs-trafilatura の本文を使う。
 * 日本語のページで Readability が取り損ねたときは 200 字以下で、短いニュースの記事は 250 字前後でも本文として完結している
 */
const RS_ARTICLE_MIN_READ_CHARS = 200;

const NOISE_SELECTORS = [
  'script',
  'style',
  'noscript',
  'iframe',
  'svg',
  '.ads',
  '.advertisement',
  '#cookie-banner',
  '.cookie-consent',
  '.onetrust-pc-dark-filter',
  '#onetrust-consent-sdk',
  '#CybotCookiebotDialog',
  '[aria-hidden="true"]',
  '[style*="display:none"]',
  '[style*="display: none"]',
];
/** 文字が見えない style。濃さと大きさは、0 と 0.0x と、読めない大きさ（1px・1% に届かないもの、0.3em 未満）だけ。0.8 や 0.9rem は見える */
const UNSEEN_STYLE = /(?<![\w-])(?:(?:content-)?visibility\s*:\s*hidden|(?:opacity|font-size)\s*:\s*(?:0+(?:\.0\d*)?|\.0\d*)(?![\d.])|font-size\s*:\s*0*\.(?:\d+(?:p[xt]|%)|[0-2]\d*r?em))/i;

/**
 * 本文にしない要素（スクリプト・広告・Cookie の案内など）と、見えない要素を外す。
 * hidden・opacity:0 などは、スクリプトがあとで見せる本文にも付く（少しずつ届くページ、ふわっと出す演出）。ページの字のほとんどが
 * その中にあるときは、外さずに true を返す。display:none と aria-hidden は、閉じた窓やメニューが多いので、いつも外す
 */
function removeNoise($: cheerio.CheerioAPI, removeSelectors: string[] = []): boolean {
  $([...NOISE_SELECTORS, ...removeSelectors].join(', ')).remove();
  const unseen = $('[hidden], [style]').filter((_, el) => {
    const { hidden, style = '' } = (el as { attribs: Record<string, string> }).attribs;
    return hidden !== undefined || UNSEEN_STYLE.test(style);
  });
  if (unseen.length === 0) return false;
  if (holdsPageText($, unseen.get())) return true;
  unseen.remove();
  return false;
}

/**
 * 要素の入れ子がこれより深いページは、Readability を通さない（本文は main・article・body から取る）。Readability は要素ごとに中の文字を
 * 取り直すので、時間が「深さ × 要素の数」になる（50KB の 512 段で 21 秒）。実際のページの深さは、ふつう 30〜60 段ほど
 */
const READABILITY_MAX_DEPTH = 100;

/** 要素の入れ子が max より深いか（再帰にしない） */
function isDeeperThan($: cheerio.CheerioAPI, max: number): boolean {
  const stack: Array<[node: { type: string; children?: unknown[] }, depth: number]> = [[$.root()[0] as never, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (depth > max) return true;
    for (const child of (node.children ?? []) as Array<{ type: string; children?: unknown[] }>) {
      if (child.type === 'tag') stack.push([child, depth + 1]);
    }
  }
  return false;
}

/** これより長い name・property の meta は、変換の前に除く（実際の名前は、長くても数十字） */
const META_NAME_MAX_CHARS = 200;

/** CSS セレクタとして読めない最初のものを返す（無ければ undefined）。removeSelectors は変換のときに cheerio で読むので、取得の前に同じ読み方で確かめる */
export function findInvalidCssSelector(selectors: string[]): { selector: string; reason: string } | undefined {
  if (selectors.length === 0) return undefined;
  const $ = cheerio.load('');
  for (const selector of selectors) {
    try {
      $(selector);
    } catch (err) {
      return { selector, reason: (err as Error).message };
    }
  }
  return undefined;
}

/** 変換の結果 */
export interface HtmlConversion {
  title: string;
  markdown: string;
  fullMarkdown: string;
  contentStatus: ScrapeContentStatus;
  ogImage?: string;
  description?: string;
  publishedTime?: string;
  author?: string;
  siteName?: string;
  twitterHandle?: string;
  socialLinks?: Record<string, string>;
  availability?: 'InStock' | 'OutOfStock' | 'PreOrder' | string;
  price?: string;
  priceCurrency?: string;
  brand?: string;
  sku?: string;
  isTruncated: boolean;
  links: string[];
  images?: ImageItem[];
  jsonLd?: any[];
  tables?: TableData[];
  events?: EventItem[];
  breadcrumb?: string[];
  extracted?: Record<string, string | null>;
  media?: MediaInfo;
  html?: string;
  estimatedTokens: number;
  quality?: number;
  completeness?: number;
  pageType?: 'article' | 'product' | 'qa' | 'generic';
  qualityReasons?: string[];
  missingFields?: string[];
  evidence?: Record<string, FieldEvidence>;
}

/** 本文の抽出（rs-trafilatura）の結果を待たない部分を済ませた変換 */
export interface PreparedConversion {
  /** 抽出の結果を渡して、本文の取り出しと Markdown までを仕上げる */
  finish: (rsMain?: RsMainContent) => HtmlConversion;
  /** 記事と判定されたページを、抽出の本文なしで仕上げられるか（Readability の本文で足りるか） */
  articleNeedsNoRs: () => boolean;
}

/**
 * 変換のうち、本文の抽出の結果を待たない部分（読み込み・メタデータ・リンク・画像・表・ノイズの除去）をする。
 * 抽出のコマンドが動いている間に、先に進められるようにする（convertWhileExtracting）
 */
export function prepareHtmlConversion(
  rawHtml: string,
  targetUrl: string,
  maxChars: number,
  onlyMainContent = true,
  selectors?: Record<string, string>,
  removeSelectors?: string[],
  stripLinks?: boolean,
  keepDataImages = false,
): PreparedConversion {
  const $ = cheerio.load(rawHtml);
  // F4: Markdown/Readability へ渡す前に img src を実URLへ正規化 (画像一覧と同一解決)。
  $('img').each((_, el) => {
    const $img = $(el);
    const resolved = resolveImageUrl({ src: $img.attr('src'), dataSrc: $img.attr('data-src'), srcset: $img.attr('srcset'), dataSrcset: $img.attr('data-srcset') }, targetUrl);
    if (resolved) $img.attr('src', resolved);
  });

  // 1. JSON-LD の先行抽出 (script タグ削除前)
  const jsonLd: any[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const text = $(el).text().trim();
      if (text) {
        const parsed = JSON.parse(text);
        if (parsed) jsonLd.push(parsed);
      }
    } catch {}
  });

  // JSON-LD からのメタデータ（Schema.org）抽出
  const jsonLdMeta = extractMetadataFromJsonLd(jsonLd);
  const events = extractEventsFromJsonLd(jsonLd);
  const breadcrumb = extractBreadcrumbs($, jsonLd);

  // 2. メタデータの抽出 (OGP / JSON-LD / Standard Meta)
  const meta = metaReader($);
  const title =
    $('title').first().text().trim() ||
    meta('[property="og:title"]') ||
    targetUrl;

  const description =
    meta('[property="og:description"]') ||
    meta('[name="description"]') ||
    jsonLdMeta.description ||
    undefined;

  const ogImage =
    meta('[property="og:image"]') ||
    meta('[name="twitter:image"]') ||
    jsonLdMeta.ogImage ||
    undefined;

  const publishedTime =
    meta('[property="article:published_time"]') ||
    meta('[name="pubdate"]') ||
    meta('[name="publish-date"]') ||
    jsonLdMeta.publishedTime ||
    $('time[itemprop~="datePublished"][datetime], time[pubdate][datetime], time.published[datetime]').first().attr('datetime') ||
    undefined;

  const author =
    meta('[name="author"]') ||
    meta('[property="article:author"]') ||
    jsonLdMeta.author ||
    undefined;

  const siteName =
    meta('[property="og:site_name"]') ||
    jsonLdMeta.siteName ||
    undefined;

  const availability =
    jsonLdMeta.availability ||
    (meta('[property="og:availability"]')?.toLowerCase().includes('instock') ? 'InStock' : undefined);

  const price =
    jsonLdMeta.price ||
    meta('[property="og:price:amount"]') ||
    meta('[property="product:price:amount"]') ||
    undefined;

  const priceCurrency =
    jsonLdMeta.priceCurrency ||
    meta('[property="og:price:currency"]') ||
    meta('[property="product:price:currency"]') ||
    undefined;

  const brand = jsonLdMeta.brand || meta('[property="og:brand"]') || undefined;
  const sku = jsonLdMeta.sku || undefined;

  // 3. リンク一覧の抽出（重複は Set で除く。配列の中を毎回探すと、リンクの多いページで二乗の時間になる）
  const linkSet = new Set<string>();
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (href) {
      try {
        const absUrl = new URL(href, targetUrl).href;
        if (absUrl.startsWith('http')) linkSet.add(absUrl);
      } catch {}
    }
  });
  const links = [...linkSet];

  // 4. 画像一覧 & キャプション・メタデータの抽出
  const images: ImageItem[] = [];
  const imageUrls = new Set<string>();
  $('img').each((_, el) => {
    const $img = $(el);
    const src = resolveImageUrl({ src: $img.attr('src'), dataSrc: $img.attr('data-src'), srcset: $img.attr('srcset'), dataSrcset: $img.attr('data-srcset') }, targetUrl);
    if (src) {
      try {
        const absUrl = new URL(src, targetUrl).href;
        if (absUrl.startsWith('http') && !imageUrls.has(absUrl)) {
          imageUrls.add(absUrl);
          const alt = $img.attr('alt')?.trim() || undefined;
          const imgTitle = $img.attr('title')?.trim() || undefined;
          const widthStr = $img.attr('width');
          const heightStr = $img.attr('height');
          const width = widthStr ? parseInt(widthStr, 10) : undefined;
          const height = heightStr ? parseInt(heightStr, 10) : undefined;

          let caption: string | undefined = undefined;
          const figure = $img.closest('figure');
          if (figure.length > 0) {
            const figcaption = figure.find('figcaption').first().text().trim();
            if (figcaption) caption = figcaption;
          }

          const isMainImage = (ogImage && absUrl === ogImage) || images.length === 0;

          // 重要画像（フライヤー・タイムテーブル・図表・記事メイン図）の自動スコアリング
          const parentTag = $img.closest('article, main, figure, [role="main"]').length > 0;
          const altLower = (alt || '').toLowerCase();
          const titleLower = (imgTitle || '').toLowerCase();
          const captionLower = (caption || '').toLowerCase();
          const allText = `${altLower} ${titleLower} ${captionLower}`;

          const isFlyerOrSchedule = /フライヤー|チラシ|タイムテーブル|タイテ|スケジュール|出演順|レギュレーション|特典会|告知|ポスター|flyer|timetable|schedule/i.test(allText);
          const isDiagram = /図|チャート|グラフ|マップ|地図|系統図|間取り|フロー|diagram|chart|graph|map/i.test(allText);
          const isImportant = isFlyerOrSchedule || isDiagram || (parentTag && Boolean(caption || (alt && alt.length >= 5)));

          let imageType: 'flyer' | 'timetable' | 'diagram' | 'chart' | 'photo' | 'general' = 'general';
          if (/タイムテーブル|タイテ|timetable|出演順/i.test(allText)) imageType = 'timetable';
          else if (/フライヤー|チラシ|flyer|ポスター/i.test(allText)) imageType = 'flyer';
          else if (/チャート|chart|グラフ|graph/i.test(allText)) imageType = 'chart';
          else if (/図|diagram|マップ|地図|map/i.test(allText)) imageType = 'diagram';
          else if (isImportant) imageType = 'photo';

          images.push({
            url: absUrl,
            alt,
            title: imgTitle,
            caption,
            isMainImage: isMainImage ? true : undefined,
            isImportant: isImportant ? true : undefined,
            imageType,
            width: !Number.isNaN(width as number) ? width : undefined,
            height: !Number.isNaN(height as number) ? height : undefined,
          });
        }
      } catch {}
    }
  });

  // 5. 構造化テーブルの抽出
  const tables = extractTablesFromHtml($);

  // 6. YouTube / 動画メディアの抽出
  const media = extractMediaInfo($, targetUrl, rawHtml);

  // 7. ピンポイント セレクタ抽出
  const extracted = extractWithSelectors($, selectors, targetUrl);

  // 8. ノイズ要素 & Cookie 同意バナー & 不可視要素等のパージ
  const revealsBodyLater = removeNoise($, removeSelectors);
  // Readability は meta の name・property を正規表現で読み、長い空白の並びで二乗の時間になる。これほど長い名前の meta は、どの読み取りにも当たらない
  $('meta').filter((_, el) => {
    const { name = '', property = '' } = (el as { attribs?: Record<string, string> }).attribs ?? {};
    return name.length > META_NAME_MAX_CHARS || property.length > META_NAME_MAX_CHARS;
  }).remove();
  // Readability が見た目を調べるときに、linkedom は style を正規表現で分け、長い空白の並びで二乗の時間になる
  $('[style]').each((_, el) => {
    const { attribs } = el as { attribs: Record<string, string> };
    attribs.style = attribs.style.replace(/\s+/g, ' ');
  });

  // 8.1 構造化データ（InStock / OutOfStock）および CSS セマンティクスに基づく非表示バッジの剪定
  if (availability === 'InStock') {
    $(
      '.price__badge-sold-out, .badge--sold-out, [class*="badge-sold-out" i], [class*="badge--soldout" i], [class*="sold-out" i], [class*="out-of-stock" i], .sold-out-badge, .out-of-stock-badge'
    ).remove();
  } else if (availability === 'OutOfStock') {
    $(
      '.price__badge-sale, .badge--sale, [class*="badge-sale" i], .on-sale-badge'
    ).remove();
  }

  $('.price:not(.price--sold-out) .price__badge-sold-out, .price:not([class*="sold-out"]) [class*="sold-out"]').remove();
  $('.price.price--sold-out .price__badge-sale, .price[class*="sold-out"] [class*="sale"]').remove();

  // 8.5 コードブロックの言語情報保持
  $('pre code, pre').each((_, el) => {
    const cls = $(el).attr('class') || '';
    const match = cls.match(/(?:language|lang|highlight)-([a-zA-Z0-9_+-]+)/i);
    if (match) {
      $(el).attr('data-language', match[1]);
    }
  });

  // 深すぎるページは Readability を通さない（rs-trafilatura の本文があれば、そちらを使う）
  const tooDeep = onlyMainContent && isDeeperThan($, READABILITY_MAX_DEPTH);
  // Readability の本文（取れなければ、main・article・body）。1 回だけ取り出して、覚える
  let readable: ReadableContent | undefined;
  const readArticle = (): ReadableContent => {
    if (readable) return readable;
    if (!tooDeep) {
      try {
        conversionHooks.beforeHeavyStage?.();
        const { document } = parseHTML(questionButtonsAsText($.html()));
        const reader = new Readability(document);
        const article = reader.parse();
        if (article?.content) readable = selectMainContent($, article.content);
      } catch {}
    }
    if (!readable?.html) readable = { html: $('main').html() || $('article').html() || $('#content').html() || $('body').html() || '' };
    return readable;
  };
  const isArticleLongEnough = (): boolean => {
    const content = readArticle();
    content.textChars ??= cheerio.load(content.html).text().replace(/\s+/g, ' ').trim().length;
    return content.textChars >= RS_ARTICLE_MIN_READ_CHARS;
  };

  const articleContent = (): ContentCandidate => {
    const { html, raw } = readArticle();
    return raw?.html === html ? raw : contentCandidate(html);
  };

  const finish = (rsMain?: RsMainContent): HtmlConversion => {
    // 9. 本文の取り出し。rs-trafilatura の本文があれば、ページの種類で振り分ける: 記事と判定され、
    // Readability の本文が RS_ARTICLE_MIN_READ_CHARS 以上のときだけ Readability、ほかは rs-trafilatura。
    // あとで見せる本文の記事も rs-trafilatura（Readability は、段組みの一部だけを取ることがある）
    // （一覧・予定・掲示板のページで rs-trafilatura が強く、古い記事のページでは Readability が強い。docs/evaluations/main-content/results.md）
    let contentHtml = '';
    if (onlyMainContent) {
      const isArticle = rsMain?.pageType === 'article';
      const useReadability = !rsMain || (isArticle && !tooDeep && !revealsBodyLater && isArticleLongEnough());
      const rsContent = (): ContentCandidate | undefined => {
        if (!rsMain) return undefined;
        const rs$ = cheerio.load(rsMain.contentHtml, null, false);
        removeNoise(rs$, removeSelectors);
        return contentCandidate(rs$.html() ?? '', rs$);
      };
      let content = (useReadability ? undefined : rsContent()) ?? articleContent();
      // どちらも本文を取り損ねることがある。本文が少なすぎれば、もう一方と main 要素も比べて選び直す（深すぎるページでは、要素ごとに数えると重いのでしない）。
      // 記事でないページでは、ページから取り出した本文（articleContent）は比べない（まわりのリンクや宣伝まで入ることがある）
      if (!tooDeep && isThinContent($, content, isArticle)) {
        const other = useReadability ? rsContent() : isArticle ? articleContent() : undefined;
        content = replaceThinContent($, content, [other, readArticle().raw], isArticle);
      }
      contentHtml = content.html;
    } else {
      contentHtml = $('body').html() || $.html() || '';
    }
    // 本文の a・img の URL を絶対にし、飛び先の無いリンクを外す（formats の html もこの HTML を返す）
    contentHtml = absolutizeContentUrls(contentHtml, targetUrl);

    // 10. Frontmatter の組み立て
    const frontmatterLines: string[] = [];
    if (publishedTime) frontmatterLines.push(`publishedTime: "${publishedTime}"`);
    if (author) frontmatterLines.push(`author: "${author}"`);
    if (siteName) frontmatterLines.push(`siteName: "${siteName}"`);
    if (availability) frontmatterLines.push(`availability: "${availability}"`);
    if (price) frontmatterLines.push(`price: "${price}${priceCurrency ? ' ' + priceCurrency : ''}"`);
    if (brand) frontmatterLines.push(`brand: "${brand}"`);
    if (sku) frontmatterLines.push(`sku: "${sku}"`);
    const header = frontmatterLines.length > 0 ? `---\n${frontmatterLines.join('\n')}\n---\n\n` : '';

    // パンくず階層コンテキスト & イベント概要ブロック
    conversionHooks.beforeHeavyStage?.();
    let bodyMarkdown = cleanMarkdownTokens(turndown.turndown(contentHtml), keepDataImages);
    const hasBody = hasMeaningfulPageContent(bodyMarkdown);
    if (!hasBody) bodyMarkdown = '';
    let hasStructuredDescription = false;
    const contextPrefixLines: string[] = [];
    if (breadcrumb.length > 0) {
      contextPrefixLines.push(`> 📍 **階層**: ${breadcrumb.join(' > ')}`);
    }
    if (events.length > 0) {
      // 開催中・今後の予定を近い順、過去を後ろに並べて 1 件 1 行で出す。
      // 行頭の「> 📅 **…**:」は本文の評価から除外される目印なので、全行に付ける（extractor/markdown_sections / enrichment / scrape_content_quality）
      const ordered = sortEventsByProximity(events);
      const flat = (value: string) => value.replace(/\s+/g, ' ').trim();
      for (const ev of ordered.slice(0, MAX_EVENT_CALLOUT)) {
        const details = [
          ev.startDate ? `日時: ${ev.startDate}` : '',
          ev.endDate ? `終了: ${ev.endDate}` : '',
          ev.location ? `会場: ${ev.location}` : '',
          ev.performer ? `出演: ${ev.performer}` : '',
        ]
          .filter(Boolean)
          .map(flat)
          .join(' | ');
        contextPrefixLines.push(`> 📅 **イベント情報**: ${flat(ev.name)}${details ? ' (' + details + ')' : ''}`);
      }
      if (ordered.length > MAX_EVENT_CALLOUT) {
        contextPrefixLines.push(`> 📅 **イベント情報**: ほか ${ordered.length - MAX_EVENT_CALLOUT} 件`);
      }
      const ev = ordered[0];
      if (ev.description?.trim()) {
        const descriptionMarkdown = cleanMarkdownTokens(turndown.turndown(ev.description), keepDataImages);
        const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, '');
        if (descriptionMarkdown && !normalize(bodyMarkdown).includes(normalize(descriptionMarkdown))) {
          contextPrefixLines.push('', descriptionMarkdown);
        }
        hasStructuredDescription = hasMeaningfulPageContent(descriptionMarkdown);
      }
    }
    const contextPrefix = contextPrefixLines.length > 0 ? `${contextPrefixLines.join('\n')}\n\n` : '';

    // 11. HTML -> Markdown 変換 & クレンジング
    const contentStatus: ScrapeContentStatus = hasBody ? 'body'
      : hasStructuredDescription ? 'structured_data'
      : description || events.length > 0 ? 'metadata_only' : 'unavailable';
    let markdown = header + contextPrefix + bodyMarkdown;
    markdown = cleanMarkdownTokens(markdown, keepDataImages);

    if (stripLinks) {
      markdown = stripMarkdownLinks(markdown);
    }

    const isTruncated = markdown.length > maxChars;
    const truncatedMarkdown = safeTruncateMarkdown(markdown, maxChars);
    // ハイライトは、切る前の全文（上限まで）から選ぶ（finalizeScrapeResult）
    const fullMarkdown = safeTruncateMarkdown(markdown, HIGHLIGHT_SOURCE_MAX_CHARS);
    const estimatedTokens = estimateTokens(truncatedMarkdown);

    // 品質・ページ種別・充足度・Evidence の算出
    const qualityRes = calculateContentQuality({
      markdown: truncatedMarkdown,
      title,
      description,
      jsonLd,
      html: rawHtml,
    });
    if (contentStatus === 'metadata_only' || contentStatus === 'unavailable') {
      qualityRes.score = Math.min(qualityRes.score, 20);
      qualityRes.reasons.push('no_usable_page_content');
    }

    const metaLeft = metaReader($); // ノイズの除去で消えた meta は読まない
    const pageType = detectPageType({
      jsonLd,
      meta: {
        'og:type': metaLeft('[property="og:type"]') || '',
        'og:title': metaLeft('[property="og:title"]') || '',
      },
      url: targetUrl,
      markdown: truncatedMarkdown,
    });

    const completenessRes = calculateExtractionCompleteness({
      pageType,
      title,
      content: truncatedMarkdown,
      publishedTime,
      author,
      price,
      availability,
      images,
      description,
    });

    const evidence = collectFieldEvidence({
      jsonLd,
      meta: {
        title,
        description,
        publishedTime,
        author,
        price,
        availability,
        siteName,
      },
      title,
      description,
      publishedTime,
      author,
      price,
      availability,
      siteName,
    });

    const { twitterHandle, socialLinks } = extractTwitterHandleFromHtml($);

    return {
      title,
      markdown: truncatedMarkdown,
      fullMarkdown,
      contentStatus,
      ogImage,
      description,
      publishedTime,
      author,
      siteName,
      twitterHandle,
      socialLinks,
      availability,
      price,
      priceCurrency,
      brand,
      sku,
      isTruncated,
      links,
      images: images.length > 0 ? images : undefined,
      jsonLd: jsonLd.length > 0 ? jsonLd : undefined,
      tables: tables.length > 0 ? tables : undefined,
      events: events.length > 0 ? events : undefined,
      breadcrumb: breadcrumb.length > 0 ? breadcrumb : undefined,
      extracted,
      media,
      html: contentHtml,
      estimatedTokens,
      quality: qualityRes.score,
      completeness: completenessRes.completeness,
      pageType,
      qualityReasons: qualityRes.reasons,
      missingFields: completenessRes.missingFields,
      evidence,
    };
  };

  return { finish, articleNeedsNoRs: () => !tooDeep && !revealsBodyLater && isArticleLongEnough() && !isThinContent($, articleContent(), true) };
}

export function convertHtmlToMarkdown(
  rawHtml: string,
  targetUrl: string,
  maxChars: number,
  // 現在は未使用。後ろの真偽値の位置引数がずれないよう、呼び出し元との互換のために残している
  _isRendered = false,
  onlyMainContent = true,
  selectors?: Record<string, string>,
  removeSelectors?: string[],
  stripLinks?: boolean,
  keepDataImages = false,
  // rs-trafilatura の本文（extractMainContentWithRs）。あれば、ページの種類で Readability と振り分ける
  rsMain?: RsMainContent,
): HtmlConversion {
  return prepareHtmlConversion(rawHtml, targetUrl, maxChars, onlyMainContent, selectors, removeSelectors, stripLinks, keepDataImages).finish(rsMain);
}

/**
 * 本文の抽出（extract）を始め、コマンドが起動したら、終わるのを待つ間に prepare を済ませ、抽出の結果で仕上げる（起動しなかったら、抽出のあとにする）。
 * 記事と分かったら、抽出の本文を待たずに Readability の本文で仕上げる。短すぎて足りないときだけ、抽出を最後までやり直す。
 * 結果と誤りは、抽出が終わってから変換したときと同じ（誤りは、抽出のものが先。prepare の誤りは、抽出が終わってから投げる）
 */
export async function convertWhileExtracting(
  extract: (options: Pick<RsExtractOptions, 'onStarted' | 'stopAtArticle'>) => Promise<RsMainContent | undefined>,
  prepare: () => PreparedConversion,
): Promise<HtmlConversion> {
  let prepared: PreparedConversion | { error: unknown } | undefined;
  const prepareOnce = () => {
    if (prepared) return;
    try {
      prepared = prepare();
    } catch (error) {
      prepared = { error };
    }
  };
  const rsMain = await extract({ onStarted: prepareOnce, stopAtArticle: true });
  prepareOnce();
  const conversion = prepared!;
  if ('error' in conversion) throw conversion.error;
  return conversion.finish(rsMain?.stopped && !conversion.articleNeedsNoRs() ? await extract({}) : rsMain);
}
