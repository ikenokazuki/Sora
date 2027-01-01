import { cleanMarkdownTokens, estimateTokens, HIGHLIGHT_SOURCE_MAX_CHARS, neutralizeControlTokens, safeTruncateMarkdown } from './enrichment.js';
import { splitFrontMatter } from './front_matter.js';
import type { ConvertResult } from './html_convert.js';
import { condenseMarkdown, maskCode, stripMarkdownLinks } from './markdown_links.js';

// 文字だけのファイル（Markdown・コード・JSON・CSV・フィードなど）を、書かれているとおりに返す。
// HTML の変換を通すと、改行・字下げ・見出し・<T>・タグが消え、記号に \ が付く

/** 文字だけのファイルの型。HTML・XHTML と、型の無い本体は、ページとして読む */
const TEXT_FILE_TYPE = /^(?:text\/(?!html)|application\/(?:(?!xhtml)[\w.-]+\+|x-)?(?:json|jsonl|ndjson|xml|yaml|toml|csv|javascript|sql|sh)$)/;
/** 中身が HTML の文書（text/plain や application/xml で返る HTML は、ページとして読む） */
const HTML_DOCUMENT = /^\s*(?:<\?xml[^>]*\?>\s*)?<(?:!doctype\s+html|html)[\s>]/i;
const MARKDOWN_PATH = /\.(?:md|mdx|markdown)$/i;
/** 大見出し（# … か、<h1> の始まり）。題名に使うのは、先頭の 300 字まで */
const H1 = /^(?:#[ \t]+[^\n]{1,300}|<h1\b[^>]{0,300}>)/im;

/** URL のパスの最後の名前（無ければ URL） */
export function fileNameOf(url: string): string {
  try { return decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || url; } catch { return url; }
}

/**
 * Markdown の <!-- … --> を外す。読む人には見えない（隠した指示の置き場にもなる）。コードの中のものと、閉じていないものは、文字として残す。
 * 前から読んで、先に始まったほう（コードかコメント）が終わるまで進む。コメントの中の ` は、コードの始まりにも終わりにもならない
 */
function removeComments(markdown: string): string {
  if (!markdown.includes('<!--')) return markdown;
  const runs = new Map<number, number[]>(); // ` の並びの長さ → 位置（後ろから）
  for (const { 0: run, index } of markdown.matchAll(/`+/g)) (runs.get(run.length) ?? runs.set(run.length, []).get(run.length)!).push(index);
  for (const positions of runs.values()) positions.reverse();
  const token = /`+|<!--/g;
  let out = '';
  let at = 0;
  for (let found = token.exec(markdown); found; found = token.exec(markdown)) {
    const { 0: mark, index } = found;
    if (mark === '<!--') {
      const end = markdown.indexOf('-->', index + 4);
      if (end < 0) break;
      out += markdown.slice(at, index);
      at = token.lastIndex = end + 3;
      continue;
    }
    const positions = runs.get(mark.length)!;
    while (positions.length > 0 && positions[positions.length - 1] <= index) positions.pop();
    const close = positions.at(-1);
    // 3 つより短い並びは、段落をまたがない
    if (close !== undefined && (mark.length >= 3 || !markdown.slice(index, close).includes('\n\n'))) token.lastIndex = close + mark.length;
  }
  return out + markdown.slice(at);
}

/** Markdown の題名: 先頭の設定欄（frontmatter）の title か、コードの外の最初の大見出し。無ければ空 */
function markdownTitle(markdown: string): string {
  const { front, body } = splitFrontMatter(markdown);
  let title = /^title:[ \t]*(.{1,300})/m.exec(front)?.[1];
  const heading = title === undefined ? H1.exec(maskCode(body)) : null;
  if (heading) {
    const text = body.slice(heading.index);
    title = text[0] === '#' ? text.slice(1, heading[0].length) : (/^[\s\S]{0,2000}?(?=<\/h1)/i.exec(text)?.[0] ?? '').replace(/<[^>]*>/g, ' ');
  }
  return condenseMarkdown((title ?? '').trim().replace(/^["']|["']$|[ \t]+#+$/g, '')).replace(/\s+/g, ' ').trim();
}

/** 文字だけのファイルなら、HTML の変換の結果と同じ形で返す。HTML の文書と、ほかの型なら undefined */
export function readTextFile(text: string, options: { contentType: string; url: string; maxChars: number; stripLinks?: boolean; keepDataImages?: boolean }): ConvertResult | undefined {
  const { url, maxChars } = options;
  const type = options.contentType.split(';', 1)[0].trim();
  if (!TEXT_FILE_TYPE.test(type) || HTML_DOCUMENT.test(text)) return undefined;
  let full = safeTruncateMarkdown(text.replace(/\r\n?/g, '\n').replace(/^\n+/, '').trimEnd(), HIGHLIGHT_SOURCE_MAX_CHARS);
  let title = '';
  if (type.includes('markdown') || MARKDOWN_PATH.test(new URL(url).pathname)) {
    full = cleanMarkdownTokens(removeComments(full), options.keepDataImages);
    if (options.stripLinks) full = stripMarkdownLinks(full);
    title = markdownTitle(full);
  } else {
    // XML のコメントも、フィードを読む人には見えない
    if (/\bxml$/.test(type)) full = full.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => (comment.endsWith('-->') ? '' : comment));
    full = neutralizeControlTokens(full);
  }
  const markdown = safeTruncateMarkdown(full, maxChars);
  return {
    title: title || fileNameOf(url),
    markdown,
    fullMarkdown: full,
    contentStatus: full ? 'body' : 'unavailable',
    isTruncated: full.length > maxChars || text.length > HIGHLIGHT_SOURCE_MAX_CHARS,
    links: [],
    html: text,
    estimatedTokens: estimateTokens(markdown),
  };
}
