/**
 * Markdown の先頭の設定欄（frontmatter）。「---」のすぐ次の行が「名前:」で始まるものだけを、設定欄とみなす。
 * 本文が横線（<hr> → 「---」）で始まるページを設定欄と取り違えると、次の「---」（横線・表の区切り）までの本文が、全部消える
 */
const FRONT_MATTER = /^---\r?\n[\w-]+:[\s\S]*?\r?\n---[^\S\r\n]*(?:(?:\r?\n)+|$)/;

/** 先頭の設定欄（後ろの空行も含む）と、本文に分ける。設定欄が無ければ、front は空 */
export function splitFrontMatter(markdown: string): { front: string; body: string } {
  const front = FRONT_MATTER.exec(markdown)?.[0] ?? '';
  return { front, body: markdown.slice(front.length) };
}
