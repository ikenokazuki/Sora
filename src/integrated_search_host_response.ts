import { evidenceCondenser, nextFence, replaceMarkdownImages, truncateMarkdownWithin } from './enrichment.js';
import { utcToJst } from './events.js';
import { isNavBlock } from './extractor/markdown_sections.js';
import { splitFrontMatter } from './front_matter.js';
import { isSnippetEvidence, SNIPPET_EVIDENCE_PREFIX } from './highlight_surface.js';
import { stripMarkdownLinks } from './markdown_links.js';
import { charScale } from './text_tokens.js';
import { isXUrl } from './x_source_isolation.js';
import {
  type ScrapeFormat,
  IntegratedSearchResponseModeSchema,
  type IntegratedSearchResponseMode,
} from './types.js';

export { IntegratedSearchResponseModeSchema, type IntegratedSearchResponseMode };

export interface IntegratedSearchHostResponseOptions {
  responseMode?: IntegratedSearchResponseMode;
  explicitFormats?: readonly ScrapeFormat[];
  verbose?: boolean;
  /** 全結果の markdown 合計文字数の上限。未指定なら制限しない。 */
  maxTotalChars?: number;
  /** false のとき、画像・動画の URL（ogImage・media・本文中の画像記法）を省く。未指定は含める。ただし evidence では、ページの ogImage と media を省く。 */
  includeMedia?: boolean;
}

function hasCanonicalHighlights(item: Record<string, any>): boolean {
  return (
    Array.isArray(item?.highlights) &&
    item.highlights.some(
      (value: unknown) =>
        typeof value === 'string' && value.trim().length > 0,
    )
  );
}

// ハイライトが本文のこの割合以上なら、本文を省いてもほとんど減らない。ハイライトの代わりに本文を返す（窓で切った根拠より答えを落とさない）。
// 保存した実ページの 76 問では、0.75 から 0.85 に上げても答えの残る結果は変わらず、evidence のトークンが減る
const MARKDOWN_INSTEAD_OF_HIGHLIGHTS_RATIO = 0.85;
/**
 * この字数以下のページは、いつも全文を返す。ハイライトの字数の目安（1,400 字）に近い長さのページで節を選ぶと、字数はあまり減らずに、
 * 答えの節や条件の書かれた節が落ちる（docs/evaluations/v4-highlights/results.md）
 */
const WHOLE_PAGE_MAX_CHARS = 2000;
/** 読めなかったページ（エラーや確認の画面）の文は、先頭の理由の行を含めて、この字数までを返す */
const UNREADABLE_PAGE_CHARS = 240;
/** 先頭のメタデータのうち、結果の欄（publishedTime・author・siteName）と同じ行だけのもの */
const DUPLICATED_FRONT_MATTER = /^---\n(?:(?:publishedTime|author|siteName): .*\n)+---\n+/;

/**
 * ハイライトの代わりに返す、画像とリンクの URL を外した全文。短いページか、ハイライトとほぼ同じ長さのページだけ
 */
function wholePageInsteadOfHighlights(item: Record<string, any>, query: string): string | undefined {
  if (typeof item.markdown !== 'string' || !Array.isArray(item.highlights)) return undefined;
  const whole = evidenceCondenser(query)(item.markdown.replace(DUPLICATED_FRONT_MATTER, ''));
  const highlightChars = item.highlights.reduce((n: number, h: unknown) => n + (typeof h === 'string' ? h.length : 0), 0);
  return whole && (whole.length <= WHOLE_PAGE_MAX_CHARS * charScale(whole) || highlightChars >= whole.length * MARKDOWN_INSTEAD_OF_HIGHLIGHTS_RATIO) ? whole : undefined;
}

/** evidence で外す欄: 取得の記録・url と重なる値・SNS のアカウント */
const EVIDENCE_OMITTED_FIELDS = ['scrapeAttemptIndex', 'directFetch', 'domain', 'twitterHandle', 'socialLinks'] as const;

/** 検索結果の抜粋の先頭の日付（「2026/9/5 -」「3日前 -」） */
const SNIPPET_DATE = /^\s*(\d{4}\/\d{1,2}\/\d{1,2}|\d+ ?(?:分|時間|日|週間|か月)前)\s*-\s*/;
/** 検索結果の抜粋の切れ目（文の終わり・項目の区切り・省略の ...） */
const SNIPPET_BREAK = /(?<=。|…|\.{3}|\s[·;]\s|\.\s)/;
/** 字と数だけにする。数は、途中だけが合わないように、空白で囲んでひとかたまりにする */
const wordsOnly = (text: string) => text.toLowerCase().replace(/(\d[\d,.]*)|[^\p{L}\p{N}]+/gu, (_, number?: string) => (number ? ` ${number.replace(/,|[,.]+$/g, '')} ` : ''));

/**
 * 検索結果の抜粋のうち、ページの根拠に無い部分。先頭の日付は、検索結果だけが知っている更新日のことがあるので、公開日と同じ日のときだけ外す
 */
function snippetBeyondEvidence(snippet: string, evidence: string, publishedTime: unknown): string | undefined {
  const [head = '', date = ''] = SNIPPET_DATE.exec(snippet) ?? [];
  const isoDate = date.split('/').map((part) => part.padStart(2, '0')).join('-');
  const words = wordsOnly(evidence);
  const rest = snippet.slice(head.length).split(SNIPPET_BREAK).filter((part) => !words.includes(wordsOnly(part))).join('').trim();
  return [String(publishedTime).startsWith(isoDate) ? '' : date, rest].filter(Boolean).join(' - ') || undefined;
}

/** 前の行に続けると、前の行が見出しになる行 */
const HEADING_UNDERLINE = /^\s*(?:-+|=+)\s*$/;

/** 文を変えずに字数を減らす: 空行を外し、表のマスの前後の空白を詰める。コードの中と、外すと意味の変わる空行（表のあと、--- の前）は残す */
function squeezeMarkdown(markdown: string): string {
  const out: string[] = [];
  let fence = '';
  let blank = false;
  for (const line of markdown.split('\n')) {
    if (!fence && !line.trim()) {
      blank = true;
      continue;
    }
    if (blank && (out.at(-1)?.startsWith('|') || HEADING_UNDERLINE.test(line))) out.push('');
    blank = false;
    const next = nextFence(fence, line);
    if (!fence && !next && line.trimStart().startsWith('|')) out.push(line.split('|').map((cell) => cell.trim()).join('|'));
    else out.push(line);
    fence = next;
  }
  return out.join('\n');
}

function itemUrl(item: Record<string, any>): URL | undefined {
  const rawUrl = typeof item?.url === 'string' ? item.url : typeof item?.link === 'string' ? item.link : '';
  try {
    return rawUrl ? new URL(rawUrl) : undefined;
  } catch {
    return undefined;
  }
}

function isXItem(item: Record<string, any>): boolean {
  if (item?.source === 'x') return true;
  const url = itemUrl(item);
  return url !== undefined && isXUrl(url);
}

/** 同じ応答の realtime.items にある投稿のアカウント（author_handle、小文字）。 */
function realtimeHandles(result: Record<string, any>): Set<string> {
  const handles = new Set<string>();
  if (!Array.isArray(result?.realtime?.items)) return handles;
  for (const post of result.realtime.items) {
    if (typeof post?.author_handle === 'string' && post.author_handle) handles.add(post.author_handle.toLowerCase());
  }
  return handles;
}

/**
 * X のタイムライン・プロフィールのページ（`/<アカウント>` とその下。投稿 1 件の `/status/` は除く）で、
 * 同じアカウントの投稿が同じ応答の realtime.items にあるか。ページの投稿はそちらと重なるので、本文を省ける。
 */
function isXTimelineCoveredByRealtime(item: Record<string, any>, handles: ReadonlySet<string>): boolean {
  const url = itemUrl(item);
  if (!url || !isXUrl(url)) return false;
  const [handle, ...rest] = url.pathname.split('/').filter(Boolean);
  return handle !== undefined && handles.has(handle.toLowerCase()) && !rest.some((s) => /^status(?:es)?$/i.test(s));
}

/**
 * A conservative, Host-facing evidence projection for one integrated-search item.
 *
 * It considers removing `markdown` (or, in the case below, `highlights`), then drops the fields a reader does not
 * need for an answer (EVIDENCE_OMITTED_FIELDS, constant values, page image URLs, `description` next to page evidence)
 * and the blank lines and table padding of the evidence. `full` and `verbose` keep everything.
 * X posts keep their markdown (a post is its own evidence), except X timeline/profile pages
 * whose account has posts in the same response's realtime.items: those drop the markdown and keep the highlights.
 *
 * `markdown` is NEVER overwritten with highlights.
 * `highlights` is removed only for a short page, or when it is nearly as long as the page (the whole `markdown` is
 * returned instead, without image and link URLs), unless another result points to it with `highlightsSameAs` (`highlightsReferenced`), `maxTotalChars`
 * may cut that markdown, or the markdown was already cut (`isTruncated`: the highlights are chosen from the full
 * text and may hold an answer the markdown lost).
 */
export function projectIntegratedSearchEvidenceItem(
  sourceItem: Record<string, any>,
  options: IntegratedSearchHostResponseOptions = {},
  highlightsReferenced = false,
  realtimeAccounts: ReadonlySet<string> = new Set(),
  query = '',
): Record<string, any> {
  const item = { ...sourceItem };

  const markdownWasExplicitlyRequested =
    options.explicitFormats?.includes('markdown') === true;

  const hasFallbackRisk =
    Boolean(item?.scrapeError) || item?.isSnippetFallback === true;

  // X の投稿はそれ自体が根拠なので本文を残す。ただしタイムラインのページは、同じアカウントの投稿が realtime.items にあれば重なるので省く
  const xTimelineCovered = isXTimelineCoveredByRealtime(item, realtimeAccounts);

  const mayElideMarkdown =
    !markdownWasExplicitlyRequested &&
    !hasFallbackRisk &&
    (!isXItem(item) || xTimelineCovered) &&
    // 同じハイライトが別の結果にある（highlightsSameAs）場合も、根拠はそちらで足りる
    (hasCanonicalHighlights(item) || typeof item?.highlightsSameAs === 'string');

  if (mayElideMarkdown) {
    // 全文を返してハイライトを消すのは、参照される（highlightsSameAs）ハイライトでなく、本文を切り詰める上限（maxTotalChars）も無く、
    // 本文が maxChars で切れていない（isTruncated でない。ハイライトは切る前の全文から選ぶので、本文に無い答えを持つことがある）ときだけ
    const whole = !xTimelineCovered && !highlightsReferenced && options.maxTotalChars === undefined && item.isTruncated !== true
      ? wholePageInsteadOfHighlights(item, query)
      : undefined;
    if (whole) {
      item.markdown = squeezeMarkdown(whole);
      delete item.highlights;
    } else {
      delete item.markdown;
    }
  }

  if (!markdownWasExplicitlyRequested && typeof item.markdown === 'string') {
    if (item.isSnippetFallback === true && item.snippet && item.markdown.endsWith(item.snippet)) {
      delete item.markdown; // 見出し・URL・抜粋の写し
    } else if (item.contentStatus === 'unavailable' && item.markdown.length > UNREADABLE_PAGE_CHARS) {
      item.markdown = `${squeezeMarkdown(truncateMarkdownWithin(item.markdown, UNREADABLE_PAGE_CHARS))}…`;
    }
  }
  // 抜粋から作ったハイライトは、抜粋と同じ文
  if (Array.isArray(item.highlights) && typeof item.snippet === 'string' && item.highlights[0] === `${SNIPPET_EVIDENCE_PREFIX}${item.snippet.trim()}`) delete item.snippet;

  for (const key of EVIDENCE_OMITTED_FIELDS) delete item[key];
  if (item.source === 'web') delete item.source;
  if (item.contentStatus === 'body') delete item.contentStatus;
  if (options.includeMedia !== true) {
    delete item.ogImage;
    delete item.media;
  }
  if (Array.isArray(item.highlights)) item.highlights = item.highlights.map((h: unknown) => (typeof h === 'string' ? squeezeMarkdown(h) : h));
  // 説明文は、ページの本文の根拠が無いときだけ返す。検索結果の抜粋から作ったハイライトと、本文を読めなかったページの Markdown は、根拠に数えない
  const hasPageEvidence = !hasFallbackRisk && item.contentStatus !== 'metadata_only' && item.contentStatus !== 'unavailable' &&
    (item.markdown || item.highlightsSameAs || (hasCanonicalHighlights(item) && !isSnippetEvidence(item.highlights)));
  if (hasPageEvidence) {
    delete item.description;
    if (typeof item.snippet === 'string' && typeof item.highlightsSameAs !== 'string') {
      // 本文は、合計の上限（maxTotalChars）で後から切れることがあるので、そのときはハイライトとだけ比べる
      const evidence = [...(item.highlights ?? []), options.maxTotalChars === undefined ? item.markdown : ''].join('\n');
      item.snippet = snippetBeyondEvidence(item.snippet, evidence, item.publishedTime);
      if (!item.snippet) delete item.snippet;
    }
  } else if (item.description && item.description.trim() === item.snippet?.trim()) {
    delete item.description;
  }

  return item;
}

/** 投稿に付いた画像・動画の実体の URL（YouTube などのページの URL は含まない） */
const POST_MEDIA_FILE = /^https:\/\/(?:rts-pctr\.c\.yimg\.jp|(?:pbs|video)\.twimg\.com)\//;

/**
 * evidence の X の投稿。`url` から読める値（id・author_handle）、いつも "x" の source、本文の末尾の短縮 URL のうち付いた画像・動画を指すもの
 * を外す（2 つ並ぶときは、片方が本文のリンクか引用した投稿で、どちらが画像か決められないので、両方残す）。時刻は日本時間にする。
 * 画像・動画の実体の URL は 1 本が本文より長いので、allMedia でなければ 1 つ目だけにし、全部の数を mediaCount に書く。
 */
function projectPost(source: Record<string, any>, allMedia: boolean): Record<string, any> {
  if (!source || typeof source !== 'object') return source;
  const { source: _x, ...post } = source;
  const [, handle, id] = /^https:\/\/(?:x|twitter)\.com\/(\w+)\/status\/(\d+)$/.exec(post.url ?? '') ?? [];
  if (post.id === id) delete post.id;
  if (handle && post.author_handle?.toLowerCase() === handle.toLowerCase()) delete post.author_handle;
  if (typeof post.publishedTime === 'string') post.publishedTime = utcToJst(post.publishedTime);
  const media: unknown[] = Array.isArray(post.media) ? post.media : [];
  const isFile = (url: unknown) => POST_MEDIA_FILE.test(String(url));
  const files = media.filter(isFile).length;
  if (typeof post.text === 'string' && files > 0 && files === media.length) {
    post.text = post.text.replace(/(?<!\s|t\.co\/\w{1,20})\s*https:\/\/t\.co\/\w+\s*$/, '');
  }
  if (!allMedia && files > 1) {
    const first = media.findIndex(isFile);
    post.media = media.filter((url, i) => i === first || !isFile(url));
    post.mediaCount = media.length;
  }
  return post;
}

/**
 * evidence の予定の一覧。時刻は日本時間にし、開始と同じ終わりと、既定の値（予定どおり・会場で開催）は外す。いちばん多くの予定に共通の出典（2 件以上）は scheduleSources に 1 度だけ書き、
 * その予定の sources は外す。
 */
function projectSchedule(schedule: Array<Record<string, any>>): Record<string, any> {
  const counts = new Map<string, number>();
  for (const { sources } of schedule) {
    if (sources?.length) counts.set(JSON.stringify(sources), (counts.get(JSON.stringify(sources)) ?? 0) + 1);
  }
  const [common, count] = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a), ['', 1]);
  return {
    ...(count > 1 ? { scheduleSources: schedule.find(({ sources }) => JSON.stringify(sources) === common)!.sources } : {}),
    schedule: schedule.map((source) => {
      const event = { ...source };
      if (count > 1 && JSON.stringify(event.sources) === common) delete event.sources;
      if (event.endDate === event.startDate) delete event.endDate;
      // schema.org の既定値。中止・延期・オンラインだけを書く
      if (event.eventStatus === 'EventScheduled') delete event.eventStatus;
      if (event.eventAttendanceMode === 'OfflineEventAttendanceMode') delete event.eventAttendanceMode;
      for (const key of ['startDate', 'endDate']) if (typeof event[key] === 'string') event[key] = utcToJst(event[key]);
      return event;
    }),
  };
}

/** 予定 1 件の出典と、その項目の文（lineKey の形） */
interface ScheduledEvent {
  sources?: string[];
  lines: string[];
}

/** 行が同じ文かを比べる形: リンクの URL・見出しと箇条書きの印・Markdown の逃がし・空白の違いを除く */
const lineKey = (line: string) =>
  stripMarkdownLinks(line).normalize('NFKC').toLowerCase().replace(/^\s*(?:#{1,6}|[-*+>])\s+/, '').replace(/\*\*|\\(?=[\p{P}\p{S}])|\s+/gu, '');

/** 予定の項目の文: 元の形と応答に載せる形の、値の全部・1 行ずつ・「項目: 値」と、カレンダーの表の「名前＋時刻」 */
function scheduledLines(raw: Record<string, any>, projected: Record<string, any>): string[] {
  const lines: string[] = [];
  for (const [key, value] of [raw, projected].flatMap((event) => Object.entries(event))) {
    if (typeof value === 'string') for (const line of [value, ...value.split('\n')]) lines.push(line, `${key}: ${line}`);
  }
  for (const at of [projected.startDate, projected.endDate]) {
    const time = /T(\d{2}:\d{2})/.exec(at ?? '')?.[1];
    if (time) lines.push(`${raw.name}${time}`, `${raw.name}${time.replace(/^0/, '')}`);
  }
  return lines.map(lineKey);
}

/** それだけでは何も伝えない行: 記号だけ・カレンダーの表のマス（曜日・日にち・「ほか 3 件」の +3） */
const EMPTY_LINE = /^(?:[\p{P}|~]*|[月火水木金土日]|sun|mon|tue|wed|thu|fri|sat|\d{1,2}|\+\d{1,2})$/u;

/** どの行も、予定の項目の文のどれかと同じか。ハイライトのつなぎ目（ ... ）で切れた行は、前なら文の始まり、後なら文の終わりと同じかを見る。all は、項目の文を改行で並べたもの */
function isInSchedule(text: string, known: ReadonlySet<string>, all: string): boolean {
  const pieces = text.split(' ... ');
  return pieces.every((piece, p) => piece.split('\n').every((line, i, lines) => {
    const key = lineKey(line);
    if (EMPTY_LINE.test(key) || known.has(key)) return true;
    const [startCut, endCut] = [p > 0 && i === 0, p < pieces.length - 1 && i === lines.length - 1];
    return (startCut || endCut) && pieces.length <= 10 && all.includes(`${startCut ? '' : '\n'}${key}${endCut ? '' : '\n'}`);
  }));
}

/** 予定の一覧の出典のページ（カレンダー）から、中身がすべて予定の一覧にある根拠を外す。根拠が残らなければ、予定の一覧を指す */
function withoutScheduled(source: Record<string, any>, schedule: readonly ScheduledEvent[], keepMarkdown: boolean): Record<string, any> {
  const known = new Set(schedule.filter((event) => event.sources?.includes(source?.url || source?.link)).flatMap((event) => event.lines));
  if (known.size === 0) return source;
  const all = `\n${[...known].join('\n')}\n`;
  const item = { ...source };
  if (!keepMarkdown && typeof item.markdown === 'string' && isInSchedule(item.markdown, known, all)) delete item.markdown;
  if (hasCanonicalHighlights(item)) item.highlights = item.highlights.filter((h: string) => !isInSchedule(h, known, all));
  if (!item.highlights?.length) delete item.highlights;
  if (!item.markdown && !item.highlights && (source.markdown || source.highlights)) item.highlightsSameAs = 'schedule';
  return item;
}

/** 画像・動画の URL を省く。本文中の画像記法は alt があれば「[画像: alt]」に置き換える。images（formats で明示要求）・highlights は触らない。 */
function stripMedia(result: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...result };
  if (Array.isArray(out.results)) {
    out.results = out.results.map((item: Record<string, any>) => {
      if (!item || typeof item !== 'object') return item;
      const { ogImage: _og, media: _media, ...rest } = item;
      if (typeof rest.markdown === 'string') {
        rest.markdown = replaceMarkdownImages(rest.markdown);
      }
      return rest;
    });
  }
  if (out.realtime && Array.isArray(out.realtime.items)) {
    out.realtime = {
      ...out.realtime,
      items: out.realtime.items.map((item: Record<string, any>) => {
        if (!item || typeof item !== 'object') return item;
        const { media: _media, ...rest } = item;
        return rest;
      }),
    };
  }
  return out;
}

/**
 * 切り詰めるとき、本文の塊を先に残してナビの塊を先に落とす。
 * blocks 全体から取り分 quota に収まるよう、先に本文（非ナビ）の塊を先頭から詰め、
 * 残りに余裕があればナビの塊を足す。ナビの塊は削除ではなく「後回し」で、
 * 全文が収まる場合や quota が大きい場合は本文の後に付いて残る。
 * ただしページ先頭のナビの塊は動かさない（先頭切り取りで最初に落ちるため）。
 * 先頭のフロントマターは先頭に固定する。コードフェンスを含む Markdown は動かさない。
 * ponytail: ラベルが短いリンクだけの塊＝ナビとみなす。ラベルの短いニュース一覧は誤ってナビ扱いになりうる
 * （落ちる順が後ろになるだけで消えはしない）。ハイライト位置を優先する窓選択に置き換え可能。
 */
function dropNavBlocksFirst(markdown: string, quota: number): string {
  if (markdown.includes('```')) return markdown;
  const { front } = splitFrontMatter(markdown);
  const restLen = quota - front.length;
  const blocks = markdown.slice(front.length).split(/\n{2,}/);
  let leadNav = 0;
  while (leadNav < blocks.length && isNavBlock(blocks[leadNav])) leadNav++;
  const rest = blocks.slice(leadNav);
  const body = rest.filter((b) => !isNavBlock(b));
  const nav = rest.filter((b) => isNavBlock(b));
  // ナビしかない結果（本文の塊が無い）は従来どおり先頭側を残して切る
  if (nav.length === 0 || body.length === 0) return markdown;
  // 本文の塊を先頭から詰める。本文が空か、最小のかたまり（見出し1行など）しか残らない場合は、
  // 本文が何も無い応答になるため、従来どおり先頭側を残して切る
  let kept = '';
  const fits = (text: string) => (kept ? kept.length + 2 + text.length : text.length) <= restLen;
  for (const b of body) {
    if (!fits(b)) break;
    kept = kept ? `${kept}\n\n${b}` : b;
  }
  if (!kept.trim() || kept.length < 80) return markdown;
  for (const b of nav) {
    if (!fits(b)) break;
    kept = kept ? `${kept}\n\n${b}` : b;
  }
  return front + [...blocks.slice(0, leadNav), kept].join('\n\n');
}

/**
 * 結果の markdown 合計を maxTotalChars に収める。順位 i に重み 1/(i+1) で配分し、
 * 取り分より短いページは全文を残して、余りを残りのページへ再配分する（重み付き max-min）。
 * highlights は触らない。切り詰めた結果には markdownTruncated を付け、段落境界（無ければ文字境界）で切る。
 * ponytail: 先頭側を残す単純切り詰め。ハイライト位置を優先する窓選択は必要になれば追加。
 */
function applyMarkdownBudget(
  results: Record<string, any>[],
  maxTotalChars: number,
): Record<string, any>[] {
  const len = results.map((it) => (typeof it?.markdown === 'string' ? it.markdown.length : 0));
  const w = len.map((n, i) => (n > 0 ? 1 / (i + 1) : 0));
  const quota: number[] = len.map(() => Infinity);
  let open = len.map((n, i) => i).filter((i) => len[i] > 0);
  let remaining = maxTotalChars;

  for (let moved = true; moved && open.length > 0; ) {
    moved = false;
    const wSum = open.reduce((a, i) => a + w[i], 0);
    for (const i of open) {
      const share = (remaining * w[i]) / wSum;
      if (len[i] <= share) {
        quota[i] = len[i];
        moved = true;
      }
    }
    if (moved) {
      remaining -= open.filter((i) => quota[i] !== Infinity).reduce((a, i) => a + len[i], 0);
      open = open.filter((i) => quota[i] === Infinity);
    } else {
      for (const i of open) quota[i] = Math.floor((remaining * w[i]) / wSum);
    }
  }

  return results.map((it, i) => {
    if (len[i] === 0 || len[i] <= quota[i]) return it;
    const md: string = it.markdown;
    // ナビの塊を先に落として quota に収まればそれを返す。収まらなければ従来どおり先頭側を残して切る
    const ordered = dropNavBlocksFirst(md, quota[i]);
    let kept = truncateMarkdownWithin(ordered, quota[i]);
    const para = kept.lastIndexOf('\n\n');
    if (para > quota[i] * 0.5) kept = kept.slice(0, para).trimEnd();
    return { ...it, markdown: kept, markdownTruncated: { totalChars: md.length, keptChars: kept.length } };
  });
}

/**
 * Host-facing boundary for integrated search.
 *
 * `full` keeps each result's markdown (only includeMedia: false and maxTotalChars change it). `verbose` always forces full.
 * The MCP search_deep and the REST /search pass `evidence` when the caller omits responseMode
 * (INTEGRATED_SEARCH_INPUT_SHAPE); `full` is only this function's fallback.
 *
 * `evidence` is intentionally query-selective. It keeps the JSON envelope; what it removes from each result is
 * described at projectIntegratedSearchEvidenceItem.
 */
export function formatIntegratedSearchHostResponse(
  source: Record<string, any>,
  options: IntegratedSearchHostResponseOptions = {},
): Record<string, any> {
  const result = options.includeMedia === false ? stripMedia(source) : source;
  const mode = options.responseMode ?? 'full';
  const budget = options.maxTotalChars;
  const withBudget = (r: Record<string, any>) =>
    budget && Array.isArray(r?.results) ? { ...r, results: applyMarkdownBudget(r.results, budget) } : r;

  if (mode === 'full' || options.verbose === true) {
    return withBudget(result);
  }

  // compact が highlightsSameAs で指す先（先の結果の url または link）
  const referenced = new Set(
    Array.isArray(result?.results) ? result.results.map((item: Record<string, any>) => item?.highlightsSameAs).filter((u: unknown) => typeof u === 'string') : [],
  );
  const accounts = realtimeHandles(result);
  const schedule = Array.isArray(result?.schedule) ? projectSchedule(result.schedule) : undefined;
  const scheduled: ScheduledEvent[] = (schedule?.schedule ?? []).map((event: Record<string, any>, i: number) => ({ sources: result.schedule[i].sources, lines: scheduledLines(result.schedule[i], event) }));
  return withBudget({
    // 欄の順番は変えない（schedule は results の前）。scheduleSources は schedule の直前に置く
    ...Object.fromEntries(Object.entries(result).flatMap(([key, value]) => (key === 'schedule' && schedule ? Object.entries(schedule) : [[key, value]]))),
    responseMode: 'evidence',
    results: Array.isArray(result?.results)
      ? result.results.map((item: Record<string, any>) =>
          withoutScheduled(
            projectIntegratedSearchEvidenceItem(item, options, referenced.has(item?.url || item?.link || ''), accounts, typeof result.query === 'string' ? result.query : ''),
            scheduled,
            options.explicitFormats?.includes('markdown') === true,
          ),
        )
      : result?.results,
    ...(Array.isArray(result?.realtime?.items) ? { realtime: { ...result.realtime, items: result.realtime.items.map((post: Record<string, any>) => projectPost(post, options.includeMedia === true)) } } : {}),
  });
}

export function serializeIntegratedSearchMcpResponse(
  result: Record<string, any>,
  options: IntegratedSearchHostResponseOptions = {},
): string {
  const formatted = formatIntegratedSearchHostResponse(result, options);

  // 整形なしの JSON で返す（中身は同じで、整形ありより約10%少ないトークン）。
  // verbose は人が読む診断用なので整形する。
  return options.verbose === true
    ? JSON.stringify(formatted, null, 2)
    : JSON.stringify(formatted);
}
