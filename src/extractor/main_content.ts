/**
 * 本文の候補（rs-trafilatura・Readability・main 要素）の選び直し。
 * どの取り出しも、ときどき本文を取り損ねる（関連リンクの並びや、見出しだけを本文にする）。選んだ本文の文章が、ページの文章に比べて
 * 少なすぎるときだけ、候補を比べて替える。測り方と、しきい値を決めた比較は docs/evaluations/main-content/results.md
 */
import * as cheerio from 'cheerio';

interface DomNode {
  type: string;
  data?: string;
  tagName?: string;
  attribs?: Record<string, string>;
  children?: DomNode[];
}

export interface ContentCandidate {
  html: string;
  /** 文章（リンクの外の字）の数 */
  prose: number;
  /** 全部の字の数 */
  all: number;
}

const NOT_TEXT = new Set(['script', 'style', 'noscript', 'template']);
const OUTSIDE_TAGS = new Set(['nav', 'aside', 'footer']);
const OUTSIDE_ROLES = new Set(['navigation', 'complementary', 'contentinfo', 'banner']);
/** 横の欄の id・class（aside を使わない、古い書き方） */
const SIDEBAR = /(?:^|\s)side-?bar(?=$|\s)/i;
/** コメント欄（WordPress の id="comments"・class="comment-list" など）の id・class */
const COMMENT_AREA = /(?:^|[\s_-])(?:comments?|commentlist|disqus)(?=$|[\s_-])/i;
/** 飛び先のあるリンク。`#` と javascript: は、開閉する見出しや本文に付くことがあるので、文章に数える */
const REAL_HREF = /^(?!#|javascript:)./i;

/** 本文の文章が、ページの文章のこの割合に届かなければ、取り損ねたとみなす */
const THIN_RATIO = 0.2;
/**
 * 本文の文章がこの字数以上なら、割合が小さくても、取り損ねとみなさない。残りの文章は、関連記事の全文や購入者の声などのことが多く、替えると応答だけが長くなる
 */
const ENOUGH_PROSE_CHARS = { article: 3000, other: 700 };
/** 見えない要素が、ページ全体の文章（prose）と、リンクも含めた字（all）の、どちらもこの割合以上を持てば、隠した文でなく、スクリプトがあとで見せる本文とみなす */
const UNSEEN_BODY_RATIO = { prose: 0.85, all: 0.7 };
/** 替える先の候補や、あとで見せる本文に要る、文章の字数 */
const MIN_PROSE_CHARS = 200;
/** いちばん文章の多い候補の、この割合以上を持つ候補のうち、いちばん小さいものを選ぶ（ページ全体に近い候補を避ける） */
const KEEP_RATIO = 0.5;

/**
 * 文章（リンクの外の字）と全部の字の数。空白とコメント欄は数えない。skipOutside なら、ナビ・フッターなど本文の外の領域も数えない。
 * marked を渡すと、どの領域も飛ばさずに数え、marked の要素の中にある数も返す
 */
function countText(root: DomNode, skipOutside = false, marked?: ReadonlySet<unknown>): { prose: number; all: number; markedProse: number; markedAll: number } {
  const count = { prose: 0, all: 0, markedProse: 0, markedAll: 0 };
  const stack = [{ node: root, inLink: false, inMain: false, inMarked: false }];
  for (let top = stack.pop(); top; top = stack.pop()) {
    for (const child of top.node.children ?? []) {
      if (child.type === 'text') {
        const chars = (child.data ?? '').replace(/\s+/g, '').length;
        count.all += chars;
        if (top.inMarked) count.markedAll += chars;
        if (top.inLink) continue;
        count.prose += chars;
        if (top.inMarked) count.markedProse += chars;
        continue;
      }
      const tag = child.tagName ?? '';
      if (!child.children || NOT_TEXT.has(tag)) continue;
      const { id = '', class: classes = '', role = '' } = child.attribs ?? {};
      if (!marked && (COMMENT_AREA.test(id) || COMMENT_AREA.test(classes))) continue;
      if (skipOutside && (SIDEBAR.test(id) || SIDEBAR.test(classes) || OUTSIDE_TAGS.has(tag) || OUTSIDE_ROLES.has(role) || (tag === 'header' && !top.inMain))) continue;
      stack.push({
        node: child,
        inLink: top.inLink || (tag === 'a' && REAL_HREF.test(child.attribs?.href ?? '')),
        inMain: top.inMain || tag === 'main' || tag === 'article' || role === 'main',
        inMarked: top.inMarked || marked?.has(child) === true,
      });
    }
  }
  return count;
}

/** html の字数を数えた候補。読み込み済みの木（$）があれば、読み直さない */
export function contentCandidate(html: string, $: cheerio.CheerioAPI = cheerio.load(html, null, false)): ContentCandidate {
  const { prose, all } = countText($.root()[0] as unknown as DomNode);
  return { html, prose, all };
}

/** elements が、ページ全体の文章と字のほとんどを持つか。数えない所があると、見える文がそこだけにあるページ（リンクの一覧・口コミなど）で、隠した文を本文と取り違える */
export function holdsPageText($: cheerio.CheerioAPI, elements: readonly unknown[]): boolean {
  const root = ($('body')[0] ?? $.root()[0]) as unknown as DomNode;
  const { prose, all, markedProse, markedAll } = countText(root, false, new Set(elements));
  return markedProse >= Math.max(MIN_PROSE_CHARS, prose * UNSEEN_BODY_RATIO.prose) && markedAll >= all * UNSEEN_BODY_RATIO.all;
}

/** ページの文章（ナビ・フッターなどの外）に比べて、本文の文章が少なすぎるか */
export function isThinContent($: cheerio.CheerioAPI, content: ContentCandidate, isArticle: boolean): boolean {
  if (content.prose >= ENOUGH_PROSE_CHARS[isArticle ? 'article' : 'other']) return false;
  const body = $('body')[0] as unknown as DomNode | undefined;
  return body !== undefined && content.prose < countText(body, true).prose * THIN_RATIO;
}

/** main・article などのうち、文章がいちばん多いもの（補助の領域の中は見ない） */
function richestMainElement($: cheerio.CheerioAPI): ContentCandidate | undefined {
  let best: { el: unknown; prose: number; all: number } | undefined;
  $('main, [role="main"], article, #content, #main').each((_, el) => {
    if ($(el).closest('aside, nav, [role="navigation"], [role="complementary"]').length > 0) return;
    const { prose, all } = countText(el as unknown as DomNode);
    if (prose > (best?.prose ?? 0)) best = { el, prose, all };
  });
  return best && { html: $.html(best.el as never), prose: best.prose, all: best.all };
}

/**
 * 取り損ねた本文を、ほかの候補と main 要素のうち、文章を十分に持つ、いちばん小さいものに替える。無ければ、そのまま返す。
 * いまより字の少ない候補は、記事のページ（isArticle）でだけ使う。一覧のページでは、リンクの並びが本文で、短い文章は宣伝枠のことがある
 */
export function replaceThinContent($: cheerio.CheerioAPI, chosen: ContentCandidate, others: Array<ContentCandidate | undefined>, isArticle: boolean): ContentCandidate {
  const candidates = [chosen, ...[...others, richestMainElement($)].filter((c) => c !== undefined && (isArticle || c.all >= chosen.all)) as ContentCandidate[]];
  const most = Math.max(...candidates.map((c) => c.prose));
  if (most < MIN_PROSE_CHARS) return chosen;
  return candidates.filter((c) => c.prose >= most * KEEP_RATIO).reduce((a, b) => (b.all < a.all ? b : a));
}

/** ボタンの直前が見出しの始まり、直後が見出しの終わりか（あいだは空白と飾りの要素だけ） */
const HEADING_START = /<(?:h[1-6]|dt)\b[^<>]*>\s*(?:<[a-z][^<>]*>\s*){0,3}$/i;
const HEADING_END = /^\s*>\s*(?:<\/?[a-z][^<>]*>\s*){0,4}?<\/(?:h[1-6]|dt)>/i;
/** 見出しの始まりと終わりを探す、ボタンの前後の字数 */
const HEADING_NEAR_CHARS = 1000;

/**
 * どの取り出しも、ボタンを操作の部品として除くので、よくある質問（開閉する見出し）は、問いが消えて答えだけが残る。取り出しに渡す前に、
 * 見出しの文がボタンだけのもの（WAI-ARIA の勧める書き方）と、「?」で終わる文のボタンを、文を持つ要素に替える
 */
export function questionButtonsAsText(html: string): string {
  // [前の HTML, '<button', 属性と中身, '</button', 後ろの HTML, …]
  const parts = html.split(/(<\/?button(?![\w-]))/i);
  for (let i = 1; i + 2 < parts.length; i += 2) {
    if (parts[i].startsWith('</') || !parts[i + 2].startsWith('</')) continue;
    const isHeading = HEADING_START.test(parts[i - 1].slice(-HEADING_NEAR_CHARS)) && HEADING_END.test(parts[i + 3].slice(0, HEADING_NEAR_CHARS));
    const text = `<button${parts[i + 1]}`.replace(/<[^<>]*>/g, '');
    if (!isHeading && !/[\p{L}\p{N}][^\p{L}\p{N}]*[?？][^\p{L}\p{N}]*$/u.test(text.slice(-20))) continue;
    const tag = isHeading ? 'span' : 'div';
    parts[i] = `<${tag}`;
    parts[i + 2] = `</${tag}`;
  }
  return parts.join('');
}
