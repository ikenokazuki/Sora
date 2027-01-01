// Markdown のリンクと画像の記法を探す正規表現。ページの本文に当てるので、`[` や `![` が大量に並んでも、時間が長さに比例する形にする。
//
// `\[ラベル\]…` の正規表現は、素直に書くと二乗になる（閉じ括弧の無い `[` が並ぶと、どの `[` からも、ラベルを次の `]` まで読み直す）。
// 当たらないときは、そのラベルを丸ごと読み飛ばす枝を足す。同じ `]` で終わる開き位置は、`]` の後ろが同じなので結果も同じで、
// いちばん左の 1 つだけ試せば足りる（結果は、素直な正規表現と同じ。markdown_links.test.ts が、乱数の入力で突き合わせる）

/** リンク先 (url "title") の中身。URL の中の括弧は 1 段まで読む（filters:format(webp) など） */
export const MD_DEST = String.raw`[^()]*(?:\([^()]*\)[^()]*)*`;
// 画像の alt。\] のような逃がした字も読む。「ほどいたループ」で書く（1 字ごとに選ぶループ (?:a|b)* は、JSC が 100 万字ほどの data URI で
// 戻りの記録を使い切り、黙って一致しなくなる）
const MD_ALT = String.raw`[^\]\\]*(?:\\.[^\]\\]*)*`;

// javascript: のリンク。Turndown が逃がした `\[`（地の文の [。直前の `\` が奇数個）からは始めない。直前の `\` が偶数個なら、`\\` が字の `\` で、
// 続く `[a](javascript:x)` は生きたリンクなので外す。先頭の (?=\[) は、後読みを `[` の位置でだけ評価するため（無いと、`\` の長い並びで
// JSC が途中で諦める）。後読みは、読み飛ばす枝にも掛かる（逃がした `[` からは、読み飛ばしもしない）
const JS_LINK_RE = new RegExp(String.raw`(?=\[)(?<!(?<!\\)(?:\\\\)*\\)(?:\[([^\]]+)\]\(javascript:${MD_DEST}\)|\[[^\]]*)`, 'gi');
const DATA_IMAGE_RE = new RegExp(String.raw`!\[(?:(${MD_ALT})\]\(data:image\/${MD_DEST}\)|${MD_ALT})`, 'g');
const IMAGE_RE = new RegExp(String.raw`!\[(?:(${MD_ALT})\]\(${MD_DEST}\)|${MD_ALT})`, 'g');
// `[文字](飛び先)`。文字があって飛び先が閉じないときは、飛び先の終わりまで読み飛ばす（`[a](` が並ぶと、どの `[` からも最後まで読むため）。
// 文字が空の `[](` は、`[` だけを進める（飛び先の中の `[` からは、当たることがある）
const LINK_OR_SKIP = String.raw`\[(?:([^\]]+)\]\([^)]+\)|(?:[^\]]+(?:\]\([^)]*)?)?)`;
const STRIP_LINK_RE = new RegExp(`(?<!!)${LINK_OR_SKIP}`, 'g');
const COUNT_LINK_RE = new RegExp(LINK_OR_SKIP, 'g');

/** バッククォートの並びの位置から、コードの終わり（同じ長さの次の並びの後ろ）。段落をまたぐ短い並びは、コードにしない */
function codeSpanEnds(markdown: string): Map<number, number> {
  const ends = new Map<number, number>();
  const last = new Map<number, number>();
  for (const { 0: run, index } of markdown.matchAll(/`+/g)) {
    const start = last.get(run.length);
    // 段落をまたぐ始まりは、もう閉じない。閉じたときも、またぐときも忘れる（残すと、次の並びのたびに同じ所を探す）
    last.delete(run.length);
    if (start !== undefined && (run.length >= 3 || !markdown.slice(start, index).includes('\n\n'))) {
      ends.set(start, index + run.length);
      continue;
    }
    // 逃がした並び（\`）は、コードの始まりにならない。終わりにはなる（コードの中の \ は、ただの字）
    let slashes = 0;
    while (markdown[index - 1 - slashes] === '\\') slashes++;
    if (slashes % 2 === 0) last.set(run.length, index);
  }
  return ends;
}

/** コードの中の字を、同じ長さのまま、記法にならない字に替える（改行は残す）。コードの外の記法を探すための写し */
export function maskCode(markdown: string): string {
  if (!markdown.includes('`')) return markdown;
  let out = '';
  let at = 0;
  for (const [start, end] of [...codeSpanEnds(markdown)].sort(([a], [b]) => a - b)) {
    if (end <= at) continue;
    const from = Math.max(start, at);
    out += markdown.slice(at, from) + markdown.slice(from, end).replace(/[^\n]/g, 'x');
    at = end;
  }
  return out + markdown.slice(at);
}

/** markdown.replace(re, fn) と同じ。ただし、コードの中の字は記法とみなさない（C++ の `[](int a)` や `handlers[name](event)` は、リンクの記法ではない） */
export function replaceOutsideCode(markdown: string, re: RegExp, fn: (match: string, ...args: any[]) => string): string {
  const masked = maskCode(markdown);
  if (masked === markdown) return markdown.replace(re, fn);
  // 一致は写しで探し、字は元の文の同じ位置から取る（リンクの文字にコードがあっても、そのまま残る）
  let out = '';
  let at = 0;
  for (const { index, indices } of masked.matchAll(new RegExp(re.source, `${re.flags}d`))) {
    const [match = '', ...groups] = indices!.map((range) => range && markdown.slice(range[0], range[1]));
    out += markdown.slice(at, index) + fn(match, ...groups, index, markdown);
    at = index + match.length;
  }
  return out + markdown.slice(at);
}

/** javascript: の疑似リンクを、リンクの文字にする: [Click](javascript:void(0)) → Click */
export function removeJsLinks(markdown: string): string {
  return replaceOutsideCode(markdown, JS_LINK_RE, (match, text: string | undefined) => text ?? match);
}

const imageAlt = (alt: string) => (alt.trim() ? `[画像: ${alt.trim()}]` : '');

/** data: の画像を「[画像: alt]」にする（alt が無ければ消す） */
export function replaceDataImages(markdown: string): string {
  return replaceOutsideCode(markdown, DATA_IMAGE_RE, (match, alt: string | undefined) => (alt === undefined ? match : imageAlt(alt)));
}

/** Markdown の画像を「[画像: alt]」に置き換える（alt が無ければ消す）。includeMedia: false の応答で使う */
export function replaceMarkdownImages(markdown: string): string {
  return replaceOutsideCode(markdown, IMAGE_RE, (match, alt: string | undefined) => (alt === undefined ? match : imageAlt(alt)));
}

/** リンクを、リンクの文字にする（画像は残す） */
export function stripMarkdownLinks(markdown: string): string {
  return replaceOutsideCode(markdown, STRIP_LINK_RE, (match, text: string | undefined) => text ?? match);
}

/** リンクの記法の字数の合計（本文がほぼリンクの並びかを調べる） */
export function markdownLinkChars(markdown: string): number {
  let total = 0;
  for (const match of markdown.matchAll(COUNT_LINK_RE)) if (match[1] !== undefined) total += match[0].length;
  return total;
}

const LABEL_MAX_CHARS = 2000;
const DEST_MAX_CHARS = 4096;
/** 消した記法の跡。跡しか残らない行は、行ごと消す */
const REMOVED = '\0';
const REMOVED_LINE_RE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?\0[ \t\0]*(?:\n[ \t]*\n|\n|$)/gm;

/** URL の書き出し（「https:」などの名前か、/ # ? . <）。表のマスや PDF の本文の「電圧[V](定格)」の括弧は、リンクでない */
const URL_START = /^(?:[a-z][a-z0-9+.-]*:|[/#?.<])/i;

/** リンク先の中身から URL を取る（題は捨てる）。URL と題の形でなければ undefined（「配列[i](引数 2 つ)」など） */
function destUrl(dest: string): string | undefined {
  const trimmed = dest.trim();
  if (trimmed && !URL_START.test(trimmed)) return undefined;
  const space = trimmed.search(/\s/);
  if (space < 0) return trimmed || undefined;
  const title = trimmed.slice(space).trim();
  return title.length > 1 && (title[0] === '"' || title[0] === "'") && title.endsWith(title[0]) ? trimmed.slice(0, space) : undefined;
}

/**
 * 抜粋に入れる形の Markdown にする。画像は「[画像: alt]」（alt が無ければ消す）、リンクは文字だけにし、keepLink が選んだリンクだけ URL を残す。
 * 見出しで切れて片方だけ残ったリンクの記法も消す。コードと、リンクでない括弧は変えない。
 * 時間は長さに比例する: `(` と `)` の対とコードの範囲を先に 1 回で求め、長い文字（LABEL_MAX_CHARS 超）のリンクは、文字を組み立て直さない
 */
export function condenseMarkdown(markdown: string, keepLink?: (label: string, url: string) => boolean): string {
  if (!markdown.includes('[') && !markdown.includes('](')) return markdown;
  const closeOf = new Int32Array(markdown.length);
  const parens: number[] = [];
  for (let i = 0; i < markdown.length; i++) {
    const c = markdown[i];
    if (c === '\\') i++;
    else if (c === '(') parens.push(i);
    else if (c === ')' && parens.length > 0) closeOf[parens.pop() as number] = i;
  }
  const codeEnds = codeSpanEnds(markdown);
  const out: string[] = [];
  const open: Array<{ at: number; length: number; image: boolean }> = [];
  let length = 0;
  let removed = false;
  const push = (text: string) => {
    if (!text) return;
    out.push(text);
    length += text.length;
  };
  const drop = () => {
    removed = true;
    push(REMOVED);
  };
  const closeLink = (url: string) => {
    const { at, length: before, image } = open.pop() as (typeof open)[number];
    if (length - before > LABEL_MAX_CHARS) {
      out[at] = image ? '[画像: ' : '';
      if (image) push(']');
      return;
    }
    const raw = out.slice(at + 1).join('').replaceAll(REMOVED, '');
    const label = raw.trim();
    out.length = at;
    length = before;
    if (!label) return drop();
    // リンクの中の改行は残し、次のリンクがすぐ続くときは空白を入れる（文字がくっつくと、別の語になり、見出しの行も壊れる）
    if (raw.slice(0, raw.length - raw.trimStart().length).includes('\n') && out[at - 1]?.at(-1)?.trim()) push('\n');
    if (image) push(`[画像: ${label}]`);
    else push(keepLink?.(label, url) ? `[${label}](${url})` : label);
    const next = markdown[from];
    if (raw.slice(raw.trimEnd().length).includes('\n') && next !== undefined && next !== '\n') push('\n');
    else if (next === '[' || (next === '!' && markdown[from + 1] === '[')) push(' ');
  };

  const token = /\\[\s\S]?|`+|!?\[|\]/g;
  let from = 0;
  for (let m = token.exec(markdown); m; m = token.exec(markdown)) {
    push(markdown.slice(from, m.index));
    from = token.lastIndex;
    const mark = m[0];
    if (mark[0] === '`') {
      from = codeEnds.get(m.index) ?? from;
      push(markdown.slice(m.index, from));
    } else if (mark.endsWith('[') && mark[0] !== '\\') {
      open.push({ at: out.length, length, image: mark[0] === '!' });
      push(mark);
    } else if (mark === ']') {
      const end = markdown[from] === '(' ? closeOf[from] : 0;
      const url = end > 0 && end - from <= DEST_MAX_CHARS ? destUrl(markdown.slice(from + 1, end)) : undefined;
      if (url === undefined || (open.length === 0 && !/^(?:https?:|mailto:|tel:|\/)/i.test(url))) {
        open.pop();
        push(mark);
      } else {
        from = end + 1;
        if (open.length > 0) closeLink(url);
        else drop();
      }
    } else push(mark);
    token.lastIndex = from;
  }
  push(markdown.slice(from));
  // 閉じないまま残った「[」のうち、後ろが改行か終わりのもの（見出しで切れたリンクの書き出し）
  for (const { at } of open) {
    if (at + 1 < out.length && !/^[ \t]*\n/.test(out[at + 1])) continue;
    out[at] = REMOVED;
    removed = true;
  }
  const text = out.join('');
  return removed ? text.replace(REMOVED_LINE_RE, '').replaceAll(REMOVED, '').trim() : text;
}
