import { coverageWords } from './enrichment.js';
import { condenseMarkdown } from './markdown_links.js';

/** 書き出しの字数の目安。短いとページの別の場所にも当たり、長いと字数を使う */
const PHRASE_CHARS = 16;
const MIN_PART_CHARS = 8;
/** ページの文に無い行: 見出し（ハイライトの見出しは「A > B」の道筋）・Sora が足した目印・表の区切り */
const NOT_PAGE_TEXT_LINE = /^\s*(?:#{1,6}\s|>\s*[📌📍📅])|^[\s:|-]*$/u;
const LINE_MARK = /^\s*(?:>\s*)*(?:(?:[-*+]|\d+\.)\s+)?/;
const ALT_TEXT = /\[画像: [^[\]]*\]/g;
/** インラインのコード・逃がした記号は中身だけ残し、強調の記号は外す */
const INLINE_SYNTAX = /`([^`]*)`|\\([\\`*_{}[\]()#+\-.!|>~])|[*_]|~~/g;
/** 1 つの段落の中に収まるように切る: 行・表のマス・窓のつなぎ目（...）・文の終わり */
const PART_BREAK = /\n|\||\.\.\.|(?<=[。！？!?])/;
/** 空白・見えない字と、URL・Markdown のリンク・:~:text= の区切りになる記号 */
const NEEDS_ENCODING = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}"#%&(),<>[\\\]^`{|}-]/gu;

const encode = (text: string): string =>
  text.replace(NEEDS_ENCODING, (char) => Array.from(Buffer.from(char), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join(''));

/**
 * ページの該当箇所へ飛ぶ URL（`#:~:text=`）。ハイライトのうち、検索語をいちばん多く含む文の書き出しを指す。使える文が無ければ undefined。
 * ブラウザは、1 つの段落の中の文字の並びで、語の切れ目で始まって終わるものだけを当てる。そのため、ページに無い字を外し、
 * 段落をまたがず、語の切れ目で切る（保存した実ページ 100 枚で、当たるリンクが 15 枚から 96 枚になった。docs/evaluations/v4-highlights/results.md）
 */
export function textFragmentUrl(pageUrl: string, highlight: string, query: string): string | undefined {
  if (!URL.canParse(pageUrl)) return undefined;
  const words = coverageWords(query);
  let best = '';
  let bestHits = -1;
  for (const line of condenseMarkdown(highlight).split('\n')) {
    if (NOT_PAGE_TEXT_LINE.test(line)) continue;
    const text = line.replace(LINE_MARK, '').replace(ALT_TEXT, '\n').replace(INLINE_SYNTAX, (_, code, escaped) => code ?? escaped ?? '');
    for (const raw of text.split(PART_BREAK)) {
      const part = raw.replace(/[ \t]+/g, ' ').trim();
      if (part.length < MIN_PART_CHARS) continue;
      const lower = part.toLowerCase();
      const hits = words.filter((word) => lower.includes(word)).length;
      if (hits > bestHits) [best, bestHits] = [part, hits];
    }
  }
  let phrase = '';
  for (const { segment } of new Intl.Segmenter('ja', { granularity: 'word' }).segment(best.slice(0, 200))) {
    if (phrase.trimEnd().length >= PHRASE_CHARS) break;
    phrase += segment;
  }
  return phrase ? `${pageUrl.split('#')[0]}#:~:text=${encode(phrase.trimEnd())}` : undefined;
}
