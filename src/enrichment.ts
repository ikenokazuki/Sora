import { validateHostIpDns } from './net/precheck.js';
import { scorePassage, extractTermsWithBigrams, dinkelbachOptimalWindow, type HeadingBlock, splitLongSentence } from './extractor/hierarchical_bm25.js';
import { parseMarkdownSections, tokenizeAndSelectTerms } from './extractor/markdown_sections.js';
import {
  analyzeFacetEvidence,
  associationMultiplier,
  dateYearMultiplier,
  detectCurrentIntent,
  entityTermsForQuery,
  extractDateRequirements,
  splitSentences,
  structuralMultiplier,
  temporalMultiplier,
} from './retrieval/answerability.js';
import { computeEvidenceDiagnostics } from './extractor/accessibility_compiler.js';
import { selectMaximalMarginalRelevance } from './extractor/information_retrieval.js';
import {
  extractTemporalAnchors,
  annotateTextWithTemporalAnchors,
  type TemporalAnchor,
} from './extractor/temporal_anchor.js';
export {
  computeEvidenceDiagnostics,
  selectMaximalMarginalRelevance,
  extractTemporalAnchors,
  annotateTextWithTemporalAnchors,
};
import type {
  FieldEvidence,
  HighlightItem,
  EvidenceDiagnostics,
} from './types.js';
import { INTENT_ATTRIBUTE_TERMS_LIST } from './retrieval/lexicons/temporal.js';

import { charScale, estimateTokens } from './text_tokens.js';
import { errorKind } from './errors.js';
import { condenseMarkdown, MD_DEST, markdownLinkChars, removeJsLinks, replaceDataImages, replaceMarkdownImages, replaceOutsideCode } from './markdown_links.js';
export { estimateTokens, replaceMarkdownImages };

/** ハイライトを選ぶ全文（maxChars で切る前の本文）の上限。docs/superpowers/specs/2026-11-04-v4-extraction-and-params-design.md の 4 */
export const HIGHLIGHT_SOURCE_MAX_CHARS = 200_000;

/** Markdown 構文（コードブロックやテーブル）を壊さずに安全に切り詰める */
export function safeTruncateMarkdown(markdown: string, maxChars: number): string {
  if (!markdown || markdown.length <= maxChars) return markdown;

  let sliced = markdown.slice(0, maxChars);

  // 1. コードブロック (```) の開始・終了バランスを調整
  const codeBlockCount = (sliced.match(/```/g) || []).length;
  if (codeBlockCount % 2 !== 0) {
    sliced += '\n```';
  }

  // 2. テーブル行の途中で切れた場合の補正
  const lines = sliced.split('\n');
  const lastLine = lines[lines.length - 1];
  if (lastLine.trim().startsWith('|') && !lastLine.trim().endsWith('|')) {
    lines.pop();
    sliced = lines.join('\n');
  }

  return sliced;
}

/** safeTruncateMarkdown は、開いたコードブロックを閉じる 4 字のぶん maxChars をはみ出しうる。その分だけ手前で切り直して、maxChars 字以内にする */
export function truncateMarkdownWithin(markdown: string, maxChars: number): string {
  const kept = safeTruncateMarkdown(markdown, maxChars);
  return kept.length > maxChars ? safeTruncateMarkdown(markdown, Math.max(0, 2 * maxChars - kept.length)) : kept;
}

const EMPTY_IMAGE_RE = new RegExp(String.raw`!\[(?:\s|&nbsp;)*\]\s*\(${MD_DEST}\)`, 'g');
const EMPTY_LINK_RE = new RegExp(String.raw`\[(?:\s|&nbsp;)*\]\(${MD_DEST}\)`, 'g');

/** 不要な空リンク、無効な JavaScript リンク、連続空行、巨大な base64 インライン画像をパージしてトークンを削減 */
export function cleanMarkdownTokens(markdown: string, keepDataImages = false): string {
  if (!markdown) return '';
  const withoutImages = replaceOutsideCode(
    markdown,
    // 1. 空の画像タグの除去: ![](url), ![] (url)。空のリンクより先に消す（先に [](url) を消すと ! だけが残り、後ろのリンクと画像の記法になる）。
    // 前後がどちらも空白でないときは、前後の語がくっつかないように空白 1 字にする（Cocktail![](url)Friendsgiving）。
    // 前が `[`、または後ろが `]` のとき（リンクの文字の端）は足さない（[![](url)Text](url) が [ Text](url) にならないように）
    EMPTY_IMAGE_RE,
    (m, offset: number, whole: string) => {
      const before = whole[offset - 1] ?? ' ';
      const after = whole[offset + m.length] ?? ' ';
      return /\S/.test(before) && /\S/.test(after) && before !== '[' && after !== ']' ? ' ' : '';
    },
  );
  // 2. 空の Markdown リンクの除去: [](url), [ ](url), [&nbsp;](url)
  const withoutEmpty = replaceOutsideCode(withoutImages, EMPTY_LINK_RE, () => '');
  // 3. javascript: 疑似リンクのテキスト化: [Click](javascript:void(0)) -> Click
  let cleaned = removeJsLinks(withoutEmpty);

  // 3.1. 巨大な base64 インライン画像の置換・パージ (LLM トークン浪費防止)
  // keepDataImages が false の場合、data:image/... を [画像: alt] に置換、alt が空なら完全除去
  if (!keepDataImages) cleaned = replaceDataImages(cleaned);

  // 7. 見えない字と制御トークンを無害にする
  return neutralizeControlTokens(cleaned
    // 4. 空白のみの行を完全な空行に統一
    .replace(/^[ \t]+$/gm, '')
    // 5. 3連続以上の空行を2行に圧縮
    .replace(/\n{3,}/g, '\n\n')
    // 6. 行末の不要な半角スペースを除去。(?<![ \t]) は空白の並びの先頭からだけ試すため（無いと、行の途中の長い空白で、並びの途中のすべての位置から読んで二乗の時間になる）
    .replace(/(?<![ \t])[ \t]+$/gm, ''))
    .trim();
}

/** 間接プロンプトインジェクションの緩和: ゼロ幅文字・不可視制御文字を除き、LLM の特殊制御トークン・擬似システム命令タグを、ただの字にする */
export function neutralizeControlTokens(text: string): string {
  return text
    .replace(/[\u200B-\u200D\uFEFF\u00AD\u2060]/g, '')
    .replace(/<\|(?:im_start|im_end|endoftext|system|user|assistant|startoftext)\|>/gi, (m) => `[${m.slice(1, -1)}]`)
    .replace(/\[\/?(?:INST|SYS)\]/gi, (m) => `\\[${m.slice(1, -1)}\\]`)
    .replace(/<<\/?SYS>>/gi, (m) => `\\<\\<${m.slice(2, -2)}\\>\\>`)
    .replace(/\[(?:SYSTEM|SYSTEM[ _]MESSAGE|INSTRUCTION|DEVELOPER[ _]INSTRUCTION|PROMPT):/gi, (m) => `\\[${m.slice(1)}`)
    .replace(/<\/?(?:system|instruction|developer_instruction)>/gi, (m) => `\\<${m.slice(1, -1)}\\>`);
}

/** Luhn アルゴリズムによるクレジットカード番号チェック */
function isValidCreditCardNumber(numStr: string): boolean {
  const digits = numStr.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let isEven = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = parseInt(digits.charAt(i), 10);
    if (isEven) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    isEven = !isEven;
  }
  return sum % 10 === 0;
}

/** PII (個人情報・機密情報) の自動マスキング */
export function maskPiiInText(text: string): string {
  if (!text) return text;
  let masked = text;

  // 1. メールアドレス。後読みで、ローカル部の字の並びの先頭からだけ試す（途中の字ごとに並びの最後まで読むと、長い英数字の並びで二乗の時間になる）。
  //    後ろの枝は、前の一致が `_` `+` の手前で終わり、そこから次のメールが続く形（a@b.c_d@e.f）も前と同じに読むため
  masked = masked.replace(/(?:(?<![a-zA-Z0-9_.+-])|(?=[_+])(?<=@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+))[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+/g, '[EMAIL]');

  // 2. クレジットカード番号 (13〜19桁, Luhn 検証または一般的な4桁x4ブロック)
  masked = masked.replace(/\b(?:\d{4}[ -]?){3}\d{4}\b|\b\d{4}[ -]?\d{6}[ -]?\d{5}\b/g, (match) => {
    return isValidCreditCardNumber(match) ? '[CREDIT_CARD]' : match;
  });

  // 3. 日本の電話番号 (携帯・固定)
  masked = masked.replace(/\b(?:\+?81[- ]?|0)(?:[789]0[- ]?\d{4}[- ]?\d{4}|[1-9]\d{0,3}[- ]?\d{1,4}[- ]?\d{4})\b/g, '[PHONE]');

  return masked;
}

/** 本文の文字数・単語数・推定読了時間 (分) の算出 */
export function calculateContentStats(text: string): {
  characterCount: number;
  wordCount: number;
  readingTimeMin: number;
} {
  if (!text) return { characterCount: 0, wordCount: 0, readingTimeMin: 1 };
  const characterCount = text.length;

  // 英単語と日本語文字をカウント
  const words = text.trim().split(/\s+/).filter(Boolean);
  const wordCount = words.length;

  // 日本語 500文字/分、英語 200単語/分換算
  const isMainlyJapanese = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/.test(text);
  const estimatedMin = isMainlyJapanese
    ? Math.ceil(characterCount / 500)
    : Math.ceil(wordCount / 200);

  return {
    characterCount,
    wordCount,
    readingTimeMin: Math.max(1, estimatedMin),
  };
}

/**
 * ログに出す webhook の宛先。URL のパス・クエリ・認証情報に、通知先のトークンが入りやすい（Slack・Discord など）ので、
 * ホスト名（とポート）だけを出す。URL として読めないときは、元の文字列も出さない。
 */
export function webhookLabel(webhookUrl: string): string {
  try {
    return new URL(webhookUrl).host;
  } catch {
    return '(不正な URL)';
  }
}

/** Webhook URL の SSRF 安全性検証 (ホスト名 & DNS 解決後 IP の二重チェック) */
async function isSafeWebhookUrl(urlStr: string): Promise<boolean> {
  try {
    const u = new URL(urlStr);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    // 取得と同じ事前検査（内部の宛先の名前と、その名前が内部の IP を指すものを断る）。宛先を確かめられないとき（解決の失敗・空の答え）も、断る
    await validateHostIpDns(u.hostname, { failClosed: true });
    return true;
  } catch {
    return false;
  }
}

/** Webhook を送り、2xx で受け取られたときだけ true を返す (SSRF Protected)。失敗は例外にせず false */
export async function deliverWebhook(webhookUrl?: string, payload?: any): Promise<boolean> {
  if (!webhookUrl || typeof webhookUrl !== 'string') return false;

  const isSafe = await isSafeWebhookUrl(webhookUrl);
  if (!isSafe) {
    // URL は出さない（Webhook の URL は秘密を含む。管理者のアラートの宛先など）。ホスト名（とポート）だけを出す。下の 2 つも同じ
    console.warn(`[web-fetcher/webhook] Blocked SSRF attempt to private/internal webhook destination: ${webhookLabel(webhookUrl)}`);
    return false;
  }

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      redirect: 'error', // SSRF: webhook先のリダイレクト追従を禁止 (redirect先の再検証なしに追従しない)

      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Sora-Webhook-Notifier/1.0',
      },
      body: JSON.stringify({
        event: 'scrape.completed',
        timestamp: new Date().toISOString(),
        data: payload,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.warn(`[web-fetcher/webhook] Failed to send webhook to ${webhookLabel(webhookUrl)}: HTTP ${res.status}`);
    }
    return res.ok;
  } catch (err) {
    // 例外の文にも宛先の URL が入る（Bun の UnexpectedRedirect など）ので、例外の種類だけを出す
    console.warn(`[web-fetcher/webhook] Error sending webhook to ${webhookLabel(webhookUrl)}:`, errorKind(err));
    return false;
  }
}

/** 長時間ジョブ完了時の Webhook コールバック非同期送信 (Fire-and-forget & SSRF Protected) */
export async function sendWebhookNotification(webhookUrl?: string, payload?: any): Promise<void> {
  await deliverWebhook(webhookUrl, payload);
}

// 長い節とみなす字数。これより長い節は、件数を指定しないとき塊に分けて選ぶ
const LONG_SECTION_CHARS = 1600;
// maxHighlights を指定しないときの選び方: 上位 MIN_HIGHLIGHTS 件の後、合計が chars 字に収まる限り、窓で切った節を丸ごとに戻し、後ろの候補を足す
// （MAX_HIGHLIGHTS 件まで）。候補は最高点の cut 倍以上の節。手順・比較の問いは、答えが多くの節に分かれて書かれるので、広く取る。
// 値は docs/evaluations/v4-highlights/results.md の「問いの種類と字数」
const MIN_HIGHLIGHTS = 2;
const MAX_HIGHLIGHTS = 20;
const ORDINARY_PICK = { chars: 1400, cut: 0.15 };
const WIDE_PICK = { chars: 2400, cut: 0.02 };
const WIDE_QUESTION = /手順(?![位番])|流れ(?![るてた星])|(?<!地)方法|やり方|仕方(?!が?な)|作り方|どうやって|(?<!な)どのように|どうすれば|\bhow (?:to|do|can)\b|\bsteps?\b|(?<!間|色|勘|すれ)違[いう]|比較(?!的)|どちら|\bvs\b|\bdifferences?\b|\bcompar(?:e|ison)\b/i;
// maxHighlights を指定したときの足切り（最高点に対する倍率）
const FIXED_COUNT_CUT = 0.35;
// 答えはページの前のほうにあることが多いので、点に 1 + exp(-前にある本文の字数 / この字数) を掛ける
const POSITION_DECAY_CHARS = 2000;
// 長い節を窓で切るとき、前に付ける節の書き出しの字数（返す文だけに付け、MMR の類似度には使わない）
const WINDOW_LEAD_CHARS = 350;
/** これを超える節（表・コード以外）は、窓で切る */
const WINDOW_MIN_CHARS = 800;
// 取りこぼした語を補う節を試す数の上限と、字数の目安を使い切っていても入れてよい字数
const FILL_MAX_TRIES = 5;
const FILL_MIN_CHARS = 400;
// 同じ検索の 2 件以上の結果に出る語の点に掛ける重みと、使う語の数の上限。値は docs/evaluations/v4-highlights/results.md の「ほかの検索結果にも出る語」
const SHARED_WORD_WEIGHT = 0.25;
const SHARED_WORDS_MAX = 20;
// maxHighlights を指定しないとき、長い節（LONG_SECTION_CHARS 字超。表・コード以外）は、窓に加えて、段落をこの字数までまとめた塊も
// 候補にする（長い段落は文でまとめる）。答えが窓の外の段落にあるのを拾う。選んだ窓と塊は節ごとに 1 つのハイライトにまとめる。
// 文で切れずにこの 2 倍を超えた塊（. や ．で文を終える英語・論文の段落など）は候補にしない（上位の節は字数を確かめないので、目安を大きく超える）
const SPLIT_CHUNK_CHARS = 300;
// 表とコードの節は窓で切らないが、この字数を超えたら、書き出しと、点の高い行・段落・コードだけにする（1 つの節が、応答の大半を使うことがあった）
const TABLE_MAX_CHARS = 1500;
const CODE_MAX_CHARS = 2000;
// ハイライトに残すリンクの URL の長さの上限（これより長い URL は、検索語を含むリンクでも外す）
const HIGHLIGHT_LINK_MAX_CHARS = 160;
// MMR の重み λ（1 に近いほど関連度を重んじ、0 に近いほど重複を避ける）
const MMR_LAMBDA = 0.7;

/** 手順・比較を聞く問いか（答えが多くの節に分かれて書かれる） */
export const needsWideEvidence = (query: string): boolean => WIDE_QUESTION.test(query);

/** 根拠として返す本文から、画像とリンクの URL を外す。続きを開く手がかりになる、検索語を含むリンクの URL は残す */
export function evidenceCondenser(query: string): (markdown: string) => string {
  const linkWords = coverageWords(query).filter((word) => word.length >= 2);
  const keepLink = (label: string, url: string) => url.length <= HIGHLIGHT_LINK_MAX_CHARS && linkWords.some((word) => label.toLowerCase().includes(word));
  return (markdown) => condenseMarkdown(markdown, keepLink);
}

export interface QueryHighlightDetailsOptions {
  publishedTime?: string;
  /** 指定すると、その件数まで選ぶ（字数の目安による追加・取りこぼしの補い・長い節の塊・前のほうの節の優先をしない） */
  maxHighlights?: number;
  /** 時刻の順に並ぶページ（動画の字幕）。答えが前のほうにあるとは限らないので、前のほうの節を優先しない */
  timeOrdered?: boolean;
  annotateTemporal?: boolean;
  /** 同じ検索の上位の結果の、題名と抜粋。2 件以上に出る語（検索語に無いもの）を、弱い検索語として節の点に足す（maxHighlights を指定したときは使わない） */
  related?: readonly string[];
}

export interface QueryHighlightDetailsResult {
  highlights: string[];
  highlightItems: HighlightItem[];
  diagnostics: EvidenceDiagnostics;
  temporalAnchors: TemporalAnchor[];
}

/** クエリ関連ハイライト詳細抽出 (文脈保持パッセージ・証拠観測量・時間的文脈アンカーを統合) */
export function extractQueryHighlightDetails(
  content: string,
  query: string,
  options: QueryHighlightDetailsOptions = {},
): QueryHighlightDetailsResult {
  // 件数を指定されなければ（null も省略と同じ）、上位 2 件の後に字数の目安まで足す。REST は件数を検査しないので、端数は切り上げ、1 未満は 1 にする
  const extend = options.maxHighlights == null;
  const maxHighlights = extend ? MIN_HIGHLIGHTS : Math.max(1, Math.ceil(options.maxHighlights as number)) || 1;

  if (!query || !content) {
    return {
      highlights: [],
      highlightItems: [],
      diagnostics: computeEvidenceDiagnostics(content || '', query || '', 0, 0),
      temporalAnchors: [],
    };
  }

  const terms = extractTermsWithBigrams(query);
  const shared = extend ? sharedResultWords(options.related ?? [], query) : [];
  // 節の切り分けは parseMarkdownSections（先頭のメタデータ・「📍 階層」「📅」の目印の行・リンク先のホストが多いリンクだけの段落（言語の一覧など）を外し、
  // リストの中の見出しも見出しとして扱う）
  // 点を付ける前に、画像とリンクの URL を外す（URL が字数の目安を使い、答えの節が外れていた）
  const condense = evidenceCondenser(query);
  const sections = parseMarkdownSections(content, (heading) => condenseMarkdown(heading))
    .map((sec) => ({ ...sec, fullText: condense(sec.fullText) }))
    .filter((sec) => sec.fullText);
  const blocks: HeadingBlock[] = sections.map((sec) => {
    const headingPath = sec.heading ? sec.heading.split(' > ') : [];
    return { headingPath, nearestHeading: headingPath[headingPath.length - 1] ?? '', depth: sec.headingLevel, body: sec.fullText };
  });
  if (terms.length === 0 || blocks.length === 0) {
    return {
      highlights: [],
      highlightItems: [],
      diagnostics: computeEvidenceDiagnostics(content, query, 0, 0),
      temporalAnchors: [],
    };
  }

  interface ScoredCandidate {
    block: HeadingBlock;
    score: number;
    snippet: string;
    /** MMR の類似度を測る文: 窓で切った節は書き出しを付けない窓（選ぶ節を書き出しで変えない） */
    rawSnippetBody: string;
    /** 窓で切ったときの、節を丸ごと出す形 */
    wholeSnippet?: string;
    /** 塊に分けた節の窓・塊: 本文の中の位置と、まとめるときの見出し・書き出しの終わり */
    part?: { span: [number, number]; chunk: boolean; prefix: string; leadEnd: number };
  }

  const scoredCandidates: ScoredCandidate[] = [];

  // 見出しのある節の道筋が、全部同じ題名から始まるときは、題名は 1 つのハイライトにだけ付ける（節ごとにくり返すと、字数の目安を使う）
  const paths = blocks.map((b) => b.headingPath).filter((path) => path.length > 0);
  const title = extend && paths.every((path) => path[0] === paths[0][0]) ? paths[0]?.[0] : undefined;
  const headingPrefixOf = (path: string[]) => (path.length > 0 ? `## ${(title !== undefined && path.length > 1 ? path.slice(1) : path).join(' > ')}\n\n` : '');

  // 答えの値の倍率: 要件の語の回答値（対象つき）・表の行・定義の組がある節を上げ、最新を問う問いでは古い値を、
  // 日付を問う問いでは年の合わない日付を下げる（倍率は retrieval/evidence_weights の一表）
  const requirements = tokenizeAndSelectTerms(query, sections, 6).terms;
  const entities = entityTermsForQuery(query);
  const currentIntent = detectCurrentIntent(query);
  const dateReqs = extractDateRequirements(query);
  const answerValueMultiplier = (block: HeadingBlock): number => {
    const text = `${block.nearestHeading}\n${block.body}`;
    const sentences = splitSentences(text);
    const lower = text.toLowerCase();
    let best = 1;
    let found = false;
    for (const r of requirements) {
      if (!lower.includes(r.toLowerCase())) continue;
      const m = Math.max(associationMultiplier(analyzeFacetEvidence(sentences, entities, r)), structuralMultiplier(text, r)) * temporalMultiplier(sentences, r, currentIntent);
      best = found ? Math.max(best, m) : m;
      found = true;
    }
    return best * dateYearMultiplier(sentences, dateReqs);
  };

  // ここから下の字数の定数は、英語とコードのページでは広げる
  const scale = charScale(blocks.map((b) => b.body).join('\n'));
  const windowSizes = { leadChars: WINDOW_LEAD_CHARS * scale, minChars: 80 * scale, maxChars: 350 * scale };
  const passageScore = (block: HeadingBlock, all = blocks) => scorePassage(block, terms, all) + (shared.length > 0 ? SHARED_WORD_WEIGHT * scorePassage(block, shared, all) : 0);
  // 節の中のどこを選ぶか（窓・表の行）では、語の珍しさを、長い節を分けた塊で数える。節で数えると、見出しの無いページは節が 1 つなので、どの語も同じ重みになる
  const chunksOf = new Map(blocks.filter((b) => b.body.length > WINDOW_MIN_CHARS * scale).map((b) => [b, chunkSpans(b.body, SPLIT_CHUNK_CHARS * scale)]));
  const units = blocks.flatMap((b) => chunksOf.get(b)?.map(([from, to]) => ({ ...b, body: b.body.slice(from, to) })) ?? [b]);
  let charsBefore = 0;
  for (const block of blocks) {
    // 時刻の順に並ぶページは、どの節も先頭と同じに扱う（点はページの間でも比べるので、倍率そのものは掛ける）
    const position = extend ? 1 + (options.timeOrdered ? 1 : Math.exp(-charsBefore / POSITION_DECAY_CHARS)) : 1;
    charsBefore += block.body.length;
    const score = passageScore(block) * answerValueMultiplier(block) * position;
    if (score <= 0) continue;

    let snippetBody = block.body;
    let similarityText = block.body;
    let win: ReturnType<typeof dinkelbachOptimalWindow> | undefined;
    const trimChars = (block.body.includes('```') ? CODE_MAX_CHARS : TABLE_MAX_CHARS) * scale;
    if (block.body.length > WINDOW_MIN_CHARS * scale && !isTableOrCode(block.body)) {
      win = dinkelbachOptimalWindow(block.body, terms, units, windowSizes);
      snippetBody = win.withLead;
      similarityText = win.passage;
    } else if (block.body.length > trimChars) {
      snippetBody = trimSection(block.body, trimChars, scale, (text) => passageScore({ ...block, body: text }, units));
      similarityText = snippetBody;
    }

    const headingPrefix = headingPrefixOf(block.headingPath);

    // 長い節は塊も候補にする（件数を指定しないときだけ）。窓は節の点のまま、塊は節の点 × 節の中での点の比
    const split = extend && win?.span && block.body.length > LONG_SECTION_CHARS * scale;
    const leadEnd = win?.leadEnd ?? 0;
    scoredCandidates.push({
      block,
      score,
      snippet: `${headingPrefix}${snippetBody}`.trim(),
      rawSnippetBody: similarityText,
      wholeSnippet: snippetBody !== block.body && !split ? `${headingPrefix}${block.body}`.trim() : undefined,
      part: split ? { span: win!.span!, chunk: false, prefix: headingPrefix, leadEnd } : undefined,
    });
    if (split) {
      const chunks = chunksOf.get(block)!.map(([a, b]) => {
        const chunk = { ...block, body: block.body.slice(a, b).trim() };
        return { span: [a, b] as [number, number], text: chunk.body, raw: passageScore(chunk) * answerValueMultiplier(chunk) };
      });
      const maxRaw = Math.max(...chunks.map((c) => c.raw));
      for (const c of chunks) {
        if (c.raw <= 0 || c.text.length > 2 * SPLIT_CHUNK_CHARS * scale) continue;
        scoredCandidates.push({ block, score: score * c.raw / maxRaw, snippet: `${headingPrefix}${c.text}`.trim(), rawSnippetBody: c.text, part: { span: c.span, chunk: true, prefix: headingPrefix, leadEnd } });
      }
    }
  }

  const topScore = scoredCandidates.length > 0
    ? Math.max(...scoredCandidates.map((c) => c.score))
    : 0;

  const diagnostics = computeEvidenceDiagnostics(
    content,
    query,
    scoredCandidates.filter((c) => !c.part?.chunk).length,
    topScore,
  );

  if (scoredCandidates.length === 0) {
    return {
      highlights: [],
      highlightItems: [],
      diagnostics,
      temporalAnchors: [],
    };
  }

  scoredCandidates.sort((a, b) => b.score - a.score);

  // 1. 足切り（最高点に対する倍率）を満たす候補にフィルタ。字数の目安まで足すときは、返す文が同じ候補を 1 つにする
  const { chars, cut } = needsWideEvidence(query) ? WIDE_PICK : ORDINARY_PICK;
  const budget = chars * scale;
  const snippets = new Set<string>();
  const validCandidates = scoredCandidates.filter((c, idx) => {
    if (idx > 0 && c.score < topScore * (extend ? cut : FIXED_COUNT_CUT)) return false;
    if (extend && snippets.has(c.snippet)) return false;
    snippets.add(c.snippet);
    return true;
  });

  // 2. MMR (Maximal Marginal Relevance) による多様性選択 (同一内容・言い換えの重複排除)。類似度は、書き出しを付けない窓で測る
  const mmrOrder = selectMaximalMarginalRelevance(validCandidates, {
    getScore: (c) => c.score,
    getText: (c) => c.rawSnippetBody,
    limit: extend ? MAX_HIGHLIGHTS : maxHighlights,
    lambda: MMR_LAMBDA,
  });
  const mmrCandidates = mmrOrder.slice(0, maxHighlights);
  if (extend) {
    let used = mergeSectionParts(mmrCandidates).reduce((n, c) => n + c.snippet.length, 0);
    // 1. 余りがあれば、窓で切った節を丸ごとに戻す（順位の高い順）
    for (const c of mmrCandidates) {
      if (!c.wholeSnippet || used + c.wholeSnippet.length - c.snippet.length > budget) continue;
      used += c.wholeSnippet.length - c.snippet.length;
      c.snippet = c.wholeSnippet;
    }
    // 2. 収まる候補を MMR の順に足す（同じ節の窓・塊はまとめた字数で数える）
    for (const c of mmrOrder.slice(maxHighlights)) {
      const next = c.part ? mergeSectionParts([...mmrCandidates, c]).reduce((n, x) => n + x.snippet.length, 0) : used + c.snippet.length;
      if (next > budget) continue;
      mmrCandidates.push(c);
      used = next;
    }
    // 3. 選んだハイライトに無い検索語（採点で外れる 1 字の語も含む）がページにあれば、それを最も多く含む節（同数なら点の高い節）を 1 つ足す。
    //    本文は max(目安の残り, FILL_MIN_CHARS) 字まで。収まらない節は飛ばして次の節を試す（試すのは FILL_MAX_TRIES 節まで。窓の計算は節ごとに全節の IDF を数えるため）
    //    題名は、見出しのあるハイライトが 1 つでもあれば、そこに付いて見えている
    const shownTitle = mmrCandidates.some((c) => c.block.headingPath.length > 0) ? title ?? '' : '';
    const covered = [shownTitle, ...mergeSectionParts(mmrCandidates).map((c) => c.snippet)].join('\n').toLowerCase();
    const missing = coverageWords(query).filter((w) => !covered.includes(w));
    if (missing.length > 0) {
      const chosen = new Set(mmrCandidates.map((c) => c.block));
      const scoreOf = new Map(scoredCandidates.filter((c) => !c.part?.chunk).map((c) => [c.block, c.score]));
      const cap = Math.max(budget - used, FILL_MIN_CHARS * scale);
      const fills = blocks
        .filter((b) => !chosen.has(b))
        .map((b) => ({ b, hits: missing.filter((w) => `${b.headingPath.join(' ')}\n${b.body}`.toLowerCase().includes(w)).length }))
        .filter((f) => f.hits > 0)
        .sort((x, y) => y.hits - x.hits || (scoreOf.get(y.b) ?? 0) - (scoreOf.get(x.b) ?? 0));
      for (const { b } of fills.slice(0, FILL_MAX_TRIES)) {
        const fillTerms = missing.filter((w) => b.body.toLowerCase().includes(w));
        const body = b.body.length > WINDOW_MIN_CHARS * scale && !isTableOrCode(b.body)
          ? dinkelbachOptimalWindow(b.body, fillTerms.length > 0 ? fillTerms : terms, units, windowSizes).withLead
          : b.body;
        if (body.length > cap) continue;
        mmrCandidates.push({ block: b, score: scoreOf.get(b) ?? 0, snippet: `${headingPrefixOf(b.headingPath)}${body}`.trim(), rawSnippetBody: body });
        break;
      }
    }
  }

  const selectedHighlights: string[] = [];
  const selectedItems: HighlightItem[] = [];
  const allTemporalAnchors: TemporalAnchor[] = [];

  const merged = mergeSectionParts(mmrCandidates);
  // 題名を付けるのは、見出しのある最初のハイライト（見出しの前の文が先に来ることがある）。それが題名の節なら、見出しがもう題名
  const titled = title === undefined ? undefined : merged.find((c) => c.block.headingPath.length > 0);
  for (const cand of merged) {
    let snippetText = cand === titled && cand.block.headingPath.length > 1 ? `## ${title} > ${cand.snippet.slice(3)}` : cand.snippet;
    const itemAnchors = extractTemporalAnchors(snippetText, options.publishedTime);
    if (itemAnchors.length > 0) {
      allTemporalAnchors.push(...itemAnchors);
    }

    // annotateTemporal オプション指定時は決定論的インライン注記を埋め込む
    if (options.annotateTemporal && itemAnchors.length > 0) {
      snippetText = annotateTextWithTemporalAnchors(snippetText, options.publishedTime);
    }

    selectedHighlights.push(snippetText);
    selectedItems.push({
      text: snippetText,
      score: Number(cand.score.toFixed(4)),
    });
  }

  return {
    highlights: selectedHighlights,
    highlightItems: selectedItems,
    diagnostics,
    temporalAnchors: allTemporalAnchors,
  };
}

/**
 * 同じ節から選んだ窓・塊を、その節で最初に選んだものの位置で 1 つのハイライトにまとめる: 書き出し・窓・塊を本文の順に並べ、
 * 離れたところは ... でつなぐ。窓だけなら窓の形（書き出し付き）のまま
 */
function mergeSectionParts<T extends { block: HeadingBlock; snippet: string; part?: { span: [number, number]; chunk: boolean; prefix: string; leadEnd: number } }>(sel: T[]): T[] {
  if (!sel.some((c) => c.part?.chunk)) return sel;
  const out: T[] = [];
  const done = new Set<HeadingBlock>();
  for (const c of sel) {
    if (!c.part) { out.push(c); continue; }
    if (done.has(c.block)) continue;
    done.add(c.block);
    const parts = sel.filter((x) => x.part && x.block === c.block).map((x) => x.part!);
    if (parts.length === 1 && !parts[0].chunk) { out.push(c); continue; }
    const text = joinSpans(c.block.body, [[0, parts[0].leadEnd], ...parts.map((p) => p.span)]);
    out.push({ ...c, snippet: `${c.part.prefix}${text.trim()}`.trim() });
  }
  return out;
}

/** 本文の区間を、本文の順につなぐ。重なりと空白だけの間はそのまま、離れたところは ...（後ろが表の行か、ownLine なら、... だけの行）でつなぐ */
function joinSpans(body: string, spans: Array<[number, number]>, ownLine = false): string {
  let text = '';
  let end = 0;
  for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
    if (b <= end) continue;
    if (a <= end || !body.slice(end, a).trim()) text += body.slice(end, b);
    else text = `${ownLine || body[a] === '|' ? `${text.trimEnd()}\n...\n` : `${text} ... `}${body.slice(a, b)}`;
    end = b;
  }
  return text;
}

/** 表の見出しの行と、その下の区切りの行 */
const TABLE_HEAD_RE = /^\|[^\n]*\n\|[ :|-]*\n/gm;

/**
 * 表かコードのある長い節を、書き出しと、点の高い行・段落・コードだけにする（maxChars 字まで。いちばん良いものは、長くても入れる）。
 * 表の行には、その表の見出しの行も付ける。コードは途中で切らない（1 つで maxChars 字を超えるコードだけは、行で分け、囲みの行を付ける）
 */
function trimSection(body: string, maxChars: number, scale: number, scoreOf: (text: string) => number): string {
  const heads = [...body.matchAll(TABLE_HEAD_RE)].map((m) => [m.index, m.index + m[0].length] as [number, number]);
  const fences = fenceSpans(body);
  const long = fences.filter(([a, b]) => b - a > maxChars).map(([a, b]) => ({ a, b, edges: [[a, body.indexOf('\n', a) + 1], [body.lastIndexOf('\n', b - 2) + 1, b]] as Array<[number, number]> }));
  const cut = body.lastIndexOf('\n', WINDOW_LEAD_CHARS * scale) + 1;
  const lead = fences.find(([a, b]) => a < cut && cut < b)?.[0] ?? cut;
  const kept: Array<[number, number]> = [[0, lead]];
  let used = lead;
  const chunks = chunkSpans(body, SPLIT_CHUNK_CHARS * scale, fences, maxChars).map((span) => ({ span, score: scoreOf(body.slice(...span).trim()) }));
  for (const { span } of chunks.sort((x, y) => y.score - x.score)) {
    const head = body[span[0]] === '|' ? heads.findLast(([start]) => start <= span[0]) : undefined;
    const edges = long.find(({ a, b }) => a < span[1] && span[0] < b)?.edges ?? (head ? [head] : []);
    const added = [...edges.filter((edge) => !kept.includes(edge)), span];
    const chars = added.reduce((n, [a, b]) => n + Math.max(0, b - Math.max(a, lead)), 0);
    if (kept.length > 1 && used + chars > maxChars) continue;
    used += chars;
    kept.push(...added);
  }
  const rest = body.slice(Math.max(...kept.map(([, end]) => end))).trim();
  return `${joinSpans(body, kept, fences.length > 0).trim()}${rest ? '\n...' : ''}`;
}

/** コードの囲みの行。1 行の中で閉じた ``` は囲みでない */
const CODE_FENCE = /^\s*(`{3,}(?=[^`]*$)|~{3,})(.*)$/;

/** この行を読んだあとの、開いている囲みの記号（囲みの外なら空）。閉じるのは、開いた行と同じ字が同じ数以上並び、ほかに何も無い行だけ */
export function nextFence(fence: string, line: string): string {
  const [, mark = '', info = ''] = CODE_FENCE.exec(line) ?? [];
  if (!fence) return mark;
  return mark.startsWith(fence) && !info.trim() ? '' : fence;
}

/** コードの囲みの [開始, 終了)。閉じていなければ本文の終わりまで */
function fenceSpans(body: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let fence = '';
  let pos = 0;
  for (const line of body.split('\n')) {
    const next = nextFence(fence, line);
    if (!fence && next) out.push([pos, body.length]);
    pos += line.length + 1;
    if (fence && !next) out[out.length - 1][1] = Math.min(pos, body.length);
    fence = next;
  }
  return out;
}

/** 文の区切り: 。！？!? と改行。表の行は 1 行のまま */
const TEXT_UNIT = /^\|[^\n]*\n?|[^。！？!?\r\n]+[。！？!?\r\n]*/gm;
/** コードの区切り: 改行だけ（! や ? は、文の終わりではない） */
const CODE_UNIT = /[^\n]+\n?/g;

/** 本文を [開始, 終了) の塊に分ける（textSpans）。コードの囲み（fences）は割らず、すぐ前の塊（コードの説明）と 1 つにする。maxFence 字を超えるコードだけは、行で分ける */
function chunkSpans(body: string, max: number, fences: Array<[number, number]> = [], maxFence = 0): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const spans = (from: number, to: number, unit?: RegExp) => textSpans(body.slice(from, to), max, unit).map(([a, b]) => [from + a, from + b] as [number, number]);
  let from = 0;
  for (const [fenceStart, fenceEnd] of [...fences, [body.length, body.length]]) {
    const texts = spans(from, fenceStart);
    if (fenceEnd - fenceStart > maxFence) out.push(...texts, ...spans(fenceStart, fenceEnd, CODE_UNIT));
    else out.push(...texts.slice(0, -1), [texts.at(-1)?.[0] ?? fenceStart, fenceEnd]);
    from = fenceEnd;
  }
  return out.filter(([a, b]) => body.slice(a, b).trim());
}

/** 本文を [開始, 終了) の塊に分ける: 空行で区切った段落を前から max 字までまとめる。max 字を超える段落は、文かコードの行（unit。長すぎれば splitLongSentence）を max 字までまとめてから */
function textSpans(body: string, max: number, unit = TEXT_UNIT): Array<[number, number]> {
  const pieces: Array<[number, number]> = [];
  let start = 0;
  for (const m of [...body.matchAll(/\n\s*\n/g), null]) {
    const end = m ? m.index! : body.length;
    const para = body.slice(start, end);
    if (para.length <= max) pieces.push([start, end]);
    else {
      const sentences: Array<[number, number]> = [];
      for (const { 0: sentence, index } of para.matchAll(unit)) {
        let at = start + index;
        for (const piece of sentence[0] === '|' ? [sentence] : splitLongSentence(sentence, max)) sentences.push([at, (at += piece.length)]);
      }
      pieces.push(...packSpans(sentences, max));
    }
    if (m) start = m.index! + m[0].length;
  }
  return packSpans(pieces, max).filter(([a, b]) => body.slice(a, b).trim());
}

/** 並んだ区間を、前から合わせて max 字以内になる限りまとめる */
function packSpans(spans: Array<[number, number]>, max: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, b] of spans) {
    const last = out[out.length - 1];
    if (last && b - last[0] <= max) last[1] = b;
    else out.push([a, b]);
  }
  return out;
}

/** 表・コードの節（窓で切らない） */
function isTableOrCode(body: string): boolean {
  return (body.includes('|') && body.includes('---')) || body.includes('```');
}

/** 取りこぼしを確かめる検索語: Segmenter の語（1 字の語も含む）。ひらがなだけの語と記号は除く */
export function coverageWords(query: string): string[] {
  const out = new Set<string>();
  for (const seg of new Intl.Segmenter('ja', { granularity: 'word' }).segment(query)) {
    const w = seg.segment.toLowerCase().trim();
    if (!seg.isWordLike || !w || /^[\p{Script=Hiragana}ー]+$/u.test(w) || !/[\p{L}\p{N}]/u.test(w)) continue;
    out.add(w);
  }
  return [...out];
}

/** 同じ検索の 2 件以上の結果に出る語（検索語に無いもの）を、多くの結果に出る順に。答えの近くに出やすい（「申込」「抽選」など） */
function sharedResultWords(texts: readonly string[], query: string): string[] {
  const lowerQuery = query.toLowerCase();
  const counts = new Map<string, number>();
  for (const text of texts) {
    for (const word of coverageWords(text)) {
      if (word.length >= 2 && !lowerQuery.includes(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  return [...counts].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1]).slice(0, SHARED_WORDS_MAX).map(([word]) => word);
}

/** ドメインフィルタリング (includeDomains / excludeDomains) */
export function filterByDomains(
  items: any[],
  includeDomains?: string[],
  excludeDomains?: string[],
): any[] {
  let filtered = items;

  if (includeDomains && includeDomains.length > 0) {
    const normalizedInc = includeDomains.map((d) => d.toLowerCase().trim());
    filtered = filtered.filter((item) => {
      const itemUrl = item.url || item.link;
      if (!itemUrl) return false;
      try {
        const host = new URL(itemUrl).hostname.toLowerCase();
        return normalizedInc.some((inc) => host === inc || host.endsWith('.' + inc));
      } catch {
        return false;
      }
    });
  }

  if (excludeDomains && excludeDomains.length > 0) {
    const normalizedExc = excludeDomains.map((d) => d.toLowerCase().trim());
    filtered = filtered.filter((item) => {
      const itemUrl = item.url || item.link;
      if (!itemUrl) return true;
      try {
        const host = new URL(itemUrl).hostname.toLowerCase();
        return !normalizedExc.some((exc) => host === exc || host.endsWith('.' + exc));
      } catch {
        return true;
      }
    });
  }

  return filtered;
}

/** 検索結果アイテムの BM25+ 多信号リランキング (Title BM25, Snippet BM25, Dynamic IDF, Bigram Matching, Exact Match, Domain Trust) */
export interface SearchCandidateScore {
  score: number;
  titleScore: number;
  snippetScore: number;
  exactMatchScore: number;
  sourceHintScore: number;
}

interface ScoredSearchCandidate<T> {
  item: T;
  originalIndex: number;
  score: number;
  breakdown: SearchCandidateScore;
}

// Shared lexical scoring core (RFC P0-WEB-02).
// rerankSearchResults() is a thin ordering wrapper over this core.
// The core is also exposed via scoreSearchCandidate() for diagnostics
// and deep-retrieval selection. Ranking callers must not use it to
// replace provider order on a single SERP.
function computeCandidateScores<T extends { title?: string; snippet?: string; description?: string; url?: string; content?: string }>(
  items: T[],
  query: string,
): Array<ScoredSearchCandidate<T>> {
  const terms = extractTermsWithBigrams(query);
  const N = items.length;
  const lowerQuery = query.toLowerCase().trim();
  const itemDocs = items.map((item) => ({
    title: (item.title || '').toLowerCase(),
    snippet: (item.snippet || item.description || item.content || '').toLowerCase(),
  }));
  let totalTitleLen = 0;
  let totalSnippetLen = 0;
  for (const doc of itemDocs) {
    totalTitleLen += doc.title.length;
    totalSnippetLen += doc.snippet.length;
  }
  const avgTitleLen = Math.max(1, totalTitleLen / Math.max(1, N));
  const avgSnippetLen = Math.max(1, totalSnippetLen / Math.max(1, N));
  const dfMap = new Map<string, number>();
  for (const term of terms) {
    let df = 0;
    for (const doc of itemDocs) {
      if (doc.title.includes(term) || doc.snippet.includes(term)) df++;
    }
    dfMap.set(term, df);
  }
  const countOccurrences = (text: string, sub: string): number => {
    if (!text || !sub) return 0;
    let count = 0;
    let pos = 0;
    while ((pos = text.indexOf(sub, pos)) !== -1) {
      count++;
      pos += sub.length;
    }
    return count;
  };
  const k1 = 1.2;
  const b = 0.75;
  const wTitle = 3.0;
  const wSnippet = 1.0;
  return items.map((item, originalIndex) => {
    const doc = itemDocs[originalIndex];
    let exactMatchScore = 0;
    if (doc.title.includes(lowerQuery)) exactMatchScore += 5.0;
    if (doc.snippet.includes(lowerQuery)) exactMatchScore += 2.5;
    if (doc.title.startsWith(lowerQuery)) exactMatchScore += 2.0;
    let titleScore = 0;
    let snippetScore = 0;
    const normTitle = 1 - b + b * (doc.title.length / avgTitleLen);
    const normSnippet = 1 - b + b * (doc.snippet.length / avgSnippetLen);
    for (const term of terms) {
      const df = dfMap.get(term) || 0;
      if (df === 0) continue;
      const termIdf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const tfTitle = countOccurrences(doc.title, term);
      const tfSnippet = countOccurrences(doc.snippet, term);
      if (tfTitle > 0 || tfSnippet > 0) {
        const bm25Title = tfTitle > 0 ? (tfTitle * (k1 + 1)) / (tfTitle + k1 * normTitle) : 0;
        const bm25Snippet = tfSnippet > 0 ? (tfSnippet * (k1 + 1)) / (tfSnippet + k1 * normSnippet) : 0;
        const lengthBonus = term.length >= 4 ? 1.4 : term.length >= 3 ? 1.2 : 1.0;
        titleScore += termIdf * wTitle * bm25Title * lengthBonus;
        snippetScore += termIdf * wSnippet * bm25Snippet * lengthBonus;
      }
    }
    let sourceHintScore = 0;
    try {
      const host = new URL(item.url || '').hostname.toLowerCase();
      if (host.endsWith('.go.jp') || host === 'go.jp' || host.endsWith('.gov') || host === 'gov') sourceHintScore += 2.0;
      if (host.endsWith('.ac.jp') || host.endsWith('.edu')) sourceHintScore += 1.5;
      if (host.endsWith('.org')) sourceHintScore += 0.5;
    } catch {
    }
    if (terms.length >= 2) {
      for (let i = 0; i < terms.length - 1; i++) {
        const t1 = terms[i];
        const t2 = terms[i + 1];
        const p1 = doc.title.indexOf(t1);
        const p2 = doc.title.indexOf(t2, p1 >= 0 ? p1 : 0);
        if (p1 >= 0 && p2 > p1 && (p2 - p1) < 40) titleScore += 2.0;
      }
    }
    const stabilityPrior = (N - originalIndex) * 0.05;
    const score = exactMatchScore + titleScore + snippetScore + sourceHintScore + stabilityPrior;
    return { item, originalIndex, score, breakdown: { score, titleScore, snippetScore, exactMatchScore, sourceHintScore } };
  });
}

/** Diagnostic candidate scoring (no reordering). Shares the core with rerankSearchResults. */
export function scoreSearchCandidate<T extends { title?: string; snippet?: string; description?: string; url?: string; content?: string }>(
  items: T[],
  query: string,
): Array<{ item: T; lexicalScore: number; originalIndex: number; breakdown: SearchCandidateScore }> {
  const zero = (): SearchCandidateScore => ({ score: 0, titleScore: 0, snippetScore: 0, exactMatchScore: 0, sourceHintScore: 0 });
  if (!items || items.length === 0 || !query) {
    return (items || []).map((item, originalIndex) => ({ item, lexicalScore: 0, originalIndex, breakdown: zero() }));
  }
  const terms = extractTermsWithBigrams(query);
  if (terms.length === 0) {
    return items.map((item, originalIndex) => ({ item, lexicalScore: 0, originalIndex, breakdown: zero() }));
  }
  return computeCandidateScores(items, query).map((s) => ({
    item: s.item,
    lexicalScore: s.score,
    originalIndex: s.originalIndex,
    breakdown: s.breakdown,
  }));
}

/** Legacy ordering wrapper over the shared scoring core. Do not use to replace provider order. */
export function rerankSearchResults<T extends { title?: string; snippet?: string; description?: string; url?: string; content?: string }>(
  items: T[],
  query: string,
): T[] {
  if (!items || items.length <= 1 || !query) return items;
  const terms = extractTermsWithBigrams(query);
  if (terms.length === 0) return items;
  const scored = computeCandidateScores(items, query);
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}
export function reciprocalRankFusion(docRanks: Array<{ key: string; rank: number }>, k = 60, weightOf?: (key: string) => number): number {
  let s = 0;
  for (const r of docRanks) {
    let w = 1;
    try {
      const v = weightOf ? weightOf(r.key) : 1;
      if (Number.isFinite(v) && v >= 0) w = v;
    } catch {}
    s += w / (k + r.rank + 1);
  }
  return s;
}

/** P2 answer-bearing: snippet/body contains answer-like signals (diagnostic, not ranking replacement) */
export function computeAnswerability(item: { title?: string; snippet?: string; description?: string; markdown?: string; content?: string }, query: string): { score: number; signals: string[] } {
  const signals: string[] = [];
  let score = 0;
  try {
    const q = (query || "").toLowerCase();
    const text = `${item.title || ""} ${item.snippet || item.description || ""} ${item.markdown || item.content || ""}`;
    const has = (re: RegExp) => re.test(text);
    const qHas = (...keys: string[]) => keys.some((k) => q.includes(k));
    if (qHas("\u4fa1\u683c", "\u6599\u91d1", "\u5024\u6bb5")) {
      // 数字と円の間は、最後の数字の後ろの , と空白だけを見る（\d[\d,]* は、長い数字の並びで二乗の時間になる。当たるかどうかは同じ）
      if (has(/[\u5186\uffe5$\uff04]/) || has(/\d,*\s*\u5186/)) { score += 2; signals.push("price"); }
    }
    if (has(/\d{1,2}:\d{2}/) || has(/\d{1,2}\u6642/) || has(/\d\/\d/)) { score += 0.5; if (!signals.includes("concrete")) signals.push("concrete"); }
    if (qHas("\u51fa\u6f14\u6642\u9593", "\u30bf\u30a4\u30c6", "\u55b6\u696d\u6642\u9593", "\u958b\u6f14")) {
      if (has(/\d{1,2}:\d{2}/) || has(/\d{1,2}\u6642/)) { score += 2; signals.push("time"); }
    }
    if (qHas("\u8f9e\u9000", "\u30ad\u30e3\u30f3\u30bb\u30eb", "\u4e2d\u6b62", "\u6b20\u5e2d")) {
      if (has(/\u8f9e\u9000|\u30ad\u30e3\u30f3\u30bb\u30eb|\u4e2d\u6b62|\u6b20\u5e2d|\u53d6\u308a\u6d88\u3057/)) { score += 2; signals.push("cancel"); }
    }
  } catch {} 
  return { score, signals };
}

export interface DeepEvidenceRerankOptions {
  requirements?: string[];
  enableHighlightFeature?: boolean;
}

/**
 * 意図・属性を表すキーフレーズ（Intent Attribute Terms）
 * ユーザーが具体的な事実やメタデータを求めていることを示す属性語群
 */
const INTENT_ATTRIBUTE_TERMS: Set<string> = new Set(INTENT_ATTRIBUTE_TERMS_LIST);

/**
 * 深層スクレイピング後のエビデンス駆動リランキング (Evidence-Aware Deep Reranking)
 *
 * 【位置づけ】
 * 本機能はハイライトの選択そのものではなく、
 * 「Production Retrieval-Verification Layer（検索検証レイヤー）」として動作する。
 *
 * 【解決する課題】
 * スニペット段階のBM25+リランキングでは、検索インデックスが合成した断片スニペットに
 * たまたま別文脈で単語（例: 「作詞」）が含まれていた場合、偽陽性（False Positive）として
 * 本文中にユーザーの求める回答根拠が一切存在しないページが上位に来てしまう。
 *
 * 【評価プロトコル v0.1 準拠の実装】
 * 1. 堅牢なターム分解: extractTermsWithBigrams により日本語無空白クエリでも正確にタームを抽出
 * 2. Intent Anchor: 固定末尾語依存を廃止し、属性語辞書の語から意図語を同定。辞書の語が無い問いでは置かない
 *    （以前は候補群で出現の最も少ない語で代用していたが、保存済みの検索結果で比べると、代用をやめたほうが
 *    1 位のページに答えがある割合が上がった）
 * 3. 有界な Rank Prior: (N-index) 依存を廃止し、alpha / sqrt(rank) による正規化事前確率を採用
 * 4. ハイライトのエビデンス: ハイライト存在基礎点と相対スケーリングによる頑健な証拠加算（Ablation対応）
 */
export function rerankByDeepEvidence<T extends {
  title?: string;
  snippet?: string;
  description?: string;
  url?: string;
  content?: string;
  markdown?: string;
  highlights?: string[];
  highlightItems?: Array<{ text: string; score: number }>;
  isSnippetFallback?: boolean;
  scrapeError?: string;
  rank?: number;
}>(items: T[], query: string, options?: DeepEvidenceRerankOptions): T[] {
  if (!items || items.length <= 1 || !query) return items;

  // 1. クエリタームの分解（P2重み付きcoverage）
  // Entity/要求属性 weight 3, 日付/場所 weight 2, 通常 1, 生成bigram 0.5
  let queryTerms: string[] = [];
  const termWeights = new Map<string, number>();
  if (options?.requirements && options.requirements.length > 0) {
    queryTerms = options.requirements.map((r) => r.toLowerCase().trim()).filter((r) => r.length > 0);
    for (const t of queryTerms) termWeights.set(t, 3.0);
  } else {
    // 共通の extractTermsWithBigrams を使用し、空白の有無に関わらず形態素・複合語・Bigram を抽出
    const extracted = extractTermsWithBigrams(query);
    const whitespaceWords = query.toLowerCase().trim().split(/[\s　]+/).map((w) => w.trim()).filter((w) => w.length > 0);
    const termSet = new Set<string>();
    const isDateLike = (t: string) => /\d.*[月日時/\-:：]/.test(t) || /\d{1,2}:\d{2}/.test(t);
    const isAttrTerm = (t: string) => {
      for (const attr of INTENT_ATTRIBUTE_TERMS) { if (t.includes(attr.toLowerCase())) return true; }
      return false;
    };
    // First whitespace token is the main entity (weight 3); later tokens
    // are support (1) unless they carry attribute (3) or date (2) intent.
    const contentWords = whitespaceWords.filter((t) => t.length >= 2);
    contentWords.forEach((t, idx) => {
      termSet.add(t);
      let w = idx === 0 ? 3.0 : 1.0;
      if (isAttrTerm(t)) w = 3.0;
      else if (isDateLike(t)) w = Math.max(w, 2.0);
      termWeights.set(t, w);
    });
    for (const t of extracted) {
      if (t.length >= 2 && !termSet.has(t)) {
        termSet.add(t);
        // Generated bigrams/composites start low; attribute or date signals promote them.
        let w = 0.5;
        if (isAttrTerm(t)) w = 3.0;
        else if (isDateLike(t)) w = 2.0;
        else w = 1.0;
        termWeights.set(t, w);
      }
    }
    queryTerms = Array.from(termSet);
  }

  if (queryTerms.length === 0) return items;

  // 2. Intent Anchor（意図アンカー語）の同定 (第4.2項)
  // 固定 lastWord を廃止し、属性語辞書合致語を選択（辞書の語が無ければ置かない）
  let intentAnchor: string | null = null;

  // 属性語辞書からクエリに含まれる最も具体的な属性語（最長一致）を探索
  const matchedAttrs: string[] = [];
  const normalizedQuery = query.toLowerCase();
  for (const attr of INTENT_ATTRIBUTE_TERMS) {
    if (normalizedQuery.includes(attr.toLowerCase())) {
      matchedAttrs.push(attr);
    }
  }
  if (matchedAttrs.length > 0) {
    // より具体的（文字数が長い）な属性語を優先（例: "作詞者" > "作詞"）
    matchedAttrs.sort((a, b) => b.length - a.length);
    intentAnchor = matchedAttrs[0].toLowerCase();
  }

  // P2: Entity Anchor (2軸化)
  const entityAnchor = query.toLowerCase().trim().split(/[\s　]+/).map((w) => w.trim()).find((w) => w.length >= 2) ?? null;

  // 3. 最大ハイライトスコアの取得（相対校正スケーリング用: 第4.4項）
  let maxHighlightScore = 0;
  for (const item of items) {
    if (item.highlightItems && item.highlightItems.length > 0) {
      const s = item.highlightItems[0]?.score ?? 0;
      if (s > maxHighlightScore) maxHighlightScore = s;
    }
  }

  const scored = items.map((item, originalIndex) => {
    let score = 0;

    const bodyText = (item.markdown || item.content || '').toLowerCase();
    const titleText = (item.title || '').toLowerCase();
    const highlightText = (item.highlights || []).join(' ').toLowerCase();

    // A. P2重み付きカバレッジ
    let coveredWeightBody = 0;
    let coveredWeightHl = 0;
    let totalWeight = 0;
    for (const term of queryTerms) {
      const w = termWeights.get(term) ?? 1.0;
      totalWeight += w;
      if (bodyText.includes(term) || titleText.includes(term)) coveredWeightBody += w;
      if (highlightText.includes(term)) coveredWeightHl += w;
    }
    const bodyCoverage = totalWeight > 0 ? coveredWeightBody / totalWeight : 0;
    const highlightCoverage = totalWeight > 0 ? coveredWeightHl / totalWeight : 0;

    score += bodyCoverage * 8.0;
    score += highlightCoverage * 12.0;

    // 全単語完全充足（100% coverage）ボーナス
    if (bodyCoverage >= 1.0) {
      score += 10.0;
    }
    if (highlightCoverage >= 1.0) {
      score += 6.0;
    }

    // B. P2 Entity+Intent 2軸anchor 近接評価
    if (entityAnchor && intentAnchor) {
      const body = bodyText + ' ' + titleText;
      const pe = body.indexOf(entityAnchor);
      const pi = intentAnchor ? body.indexOf(intentAnchor) : -1;
      if (pe >= 0 && pi >= 0 && Math.abs(pe - pi) < 200) score += 4.0;
      else if (pe >= 0 && pi >= 0) score += 1.0;
    } else if (entityAnchor) {
      if (bodyText.includes(entityAnchor) || titleText.includes(entityAnchor)) score += 1.0;
    }

    // B. Intent Anchor の検証 (第4.2項)
    if (intentAnchor) {
      if (highlightText.includes(intentAnchor)) {
        score += 6.0;
      } else if (bodyText.includes(intentAnchor) || titleText.includes(intentAnchor)) {
        score += 4.0;
      } else {
        // 本文にもハイライトにも意図アンカーが存在しない偽陽性へのペナルティ
        score -= 8.0;
      }
    }

    // C. ハイライトのエビデンス特徴量（Ablation 対応: 第4.4項）
    if (options?.enableHighlightFeature !== false) {
      const hasHighlights = (item.highlights && item.highlights.length > 0) || (item.highlightItems && item.highlightItems.length > 0);
      if (hasHighlights) {
        score += 3.0; // ハイライト存在基礎点
        if (maxHighlightScore > 0 && item.highlightItems && item.highlightItems.length > 0) {
          const topScore = item.highlightItems[0]?.score ?? 0;
          // ページの間の点数の尺度の違いを、最高点との比で吸収する
          score += Math.max(0, Math.min(1, topScore / maxHighlightScore)) * 3.0;
        }
      }
    }

    // D. 欠陥・エラーペナルティ
    if (item.scrapeError) {
      score -= 10.0;
    }
    if (item.isSnippetFallback) {
      score -= 5.0;
    }

    // E. 正規化された Rank Prior (第4.3項: N非依存の有界減衰関数)
    // alpha / sqrt(rank) により 1位: 2.0点, 2位: 1.41点, 10位: 0.63点と有界
    const origRank = originalIndex + 1;
    const rankPrior = 2.0 / Math.sqrt(origRank);
    score += rankPrior;

    return { item, score, originalIndex };
  });

  scored.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 0.001) {
      return b.score - a.score;
    }
    return a.originalIndex - b.originalIndex;
  });

  // rank の再付番
  return scored.map((s, idx) => {
    const updated = { ...s.item };
    if (typeof updated.rank === 'number' || 'rank' in updated) {
      updated.rank = idx + 1;
    }
    return updated;
  });
}


/**
 * 高速インメモリ品質スコアリング
 * - Bot/Challenge/JS 検出
 * - 本文量
 * - 見出し階層構造
 * - JSON-LD
 * - メタデータ
 * - リンク密度ペナルティ
 */
export function calculateContentQuality(params: {
  markdown: string;
  title?: string;
  description?: string;
  jsonLd?: any[];
  html?: string;
}): { score: number; reasons: string[] } {
  const { markdown = '', title = '', description = '', jsonLd = [], html = '' } = params;
  let score = 50; // 初期ベースライン
  const reasons: string[] = [];

  const lowerMd = markdown.toLowerCase();
  const lowerHtml = html ? html.toLowerCase() : '';

  const textLen = markdown.trim().length;

  // 1. Bot / Challenge / JS 必須ページの検出 (致命的低品質)
  // 本文が充実している正常なページで g-recaptcha 等のスクリプトが含まれるだけのケースでの誤検知を防止
  const isBotChallenge =
    (lowerMd.includes('cloudflare') && (lowerMd.includes('ray id') || lowerMd.includes('just a moment') || lowerMd.includes('verify you are human'))) ||
    lowerMd.includes('attention required! | cloudflare') ||
    lowerMd.includes('ddos-guard') ||
    (lowerMd.includes('access denied') && textLen < 500) ||
    (lowerMd.includes('bot detection') && textLen < 500) ||
    lowerHtml.includes('cf-browser-verification') ||
    (lowerHtml.includes('g-recaptcha') && textLen < 200);

  const isJsRequired =
    (lowerMd.includes('enable javascript') ||
      lowerMd.includes('please turn javascript on') ||
      lowerMd.includes('javascript is required') ||
      lowerMd.includes('javascript must be enabled')) &&
    textLen < 300;

  if (isBotChallenge || isJsRequired) {
    if (isBotChallenge) reasons.push('bot_challenge_detected');
    if (isJsRequired) reasons.push('js_required_detected');
    return { score: 10, reasons };
  }

  // 2. 本文コンテンツ量判定
  if (textLen < 50) {
    score -= 40;
    reasons.push('thin_content');
  } else if (textLen < 200) {
    score -= 15;
  } else if (textLen > 2000) {
    score += 25;
    reasons.push('substantial_content');
  } else if (textLen > 500) {
    score += 15;
    reasons.push('substantial_content');
  }

  // 3. 見出し階層構造 (H1, H2, H3 等の Markdown 見出し)
  if (/^#{1,6}\s+.+/m.test(markdown)) {
    score += 15;
    reasons.push('has_headings');
  }

  // 4. 構造化データ (Schema.org / JSON-LD)
  if (jsonLd && jsonLd.length > 0) {
    score += 15;
    reasons.push('has_json_ld');
  }

  // 5. メタデータ充実度 (タイトルと説明文)
  if (title.trim().length >= 3 && description.trim().length >= 10) {
    score += 10;
    reasons.push('has_rich_metadata');
  }

  // 6. リンク密度過多ペナルティ (本文がほぼリンク集・ナビゲーションの残り)
  if (textLen > 100) {
    const linkTextLen = markdownLinkChars(markdown);
    const linkDensity = linkTextLen / textLen;
    if (linkDensity > 0.6) {
      score -= 20;
      reasons.push('excessive_link_density');
    }
  }

  // 0 〜 100 にクランプ
  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  return { score: finalScore, reasons };
}

/**
 * ページ種別（Article, Product, Q&A, Generic）の高速判定
 */
export function detectPageType(params: {
  jsonLd?: any[];
  meta?: Record<string, string | undefined>;
  url?: string;
  markdown?: string;
}): 'article' | 'product' | 'qa' | 'generic' {
  const { jsonLd = [], meta = {}, url = '', markdown = '' } = params;

  // 1. JSON-LD の @type 検査
  for (const item of jsonLd) {
    const typeStr = Array.isArray(item['@type']) ? item['@type'].join(' ') : (item['@type'] || '');
    if (/Product|Offer|IndividualProduct|ProductModel/i.test(typeStr)) return 'product';
    if (/Article|NewsArticle|BlogPosting|TechArticle|Report/i.test(typeStr)) return 'article';
    if (/QAPage|Question|Answer/i.test(typeStr)) return 'qa';
  }

  // 2. OpenGraph / Twitter meta タグ
  const ogType = (meta['og:type'] || meta['ogType'] || '').toLowerCase();
  if (ogType.includes('article')) return 'article';
  if (ogType.includes('product')) return 'product';

  // 3. URL やコンテンツのヒューリスティクス
  const lowerUrl = url.toLowerCase();
  if (lowerUrl.includes('/item/') || lowerUrl.includes('/product/') || lowerUrl.includes('/goods/') || lowerUrl.includes('/p/')) {
    return 'product';
  }
  if (lowerUrl.includes('/blog/') || lowerUrl.includes('/news/') || lowerUrl.includes('/articles/') || lowerUrl.includes('/story/')) {
    return 'article';
  }
  if (lowerUrl.includes('/qa/') || lowerUrl.includes('/questions/') || lowerUrl.includes('/chiebukuro')) {
    return 'qa';
  }

  // 4. 価格・カート表記
  if (/(?:¥|￥|\$|€|税込|税別|カートに入れる|今すぐ購入|カートに追加)/.test(markdown) && /(?:在庫あり|在庫切れ|品切れ|価格)/.test(markdown)) {
    return 'product';
  }

  return 'generic';
}

/**
 * ページ種別ごとの抽出充足度（Completeness 0〜100）と欠損フィールドの算出
 */
export function calculateExtractionCompleteness(params: {
  pageType: 'article' | 'product' | 'qa' | 'generic';
  title?: string;
  content?: string;
  publishedTime?: string;
  author?: string;
  price?: string;
  availability?: string;
  images?: any[];
  description?: string;
}): { completeness: number; missingFields: string[] } {
  const { pageType, title, content, publishedTime, author, price, availability, images, description } = params;
  const missing: string[] = [];
  let score = 0;

  const hasTitle = !!(title && title.trim().length > 0);
  const hasContent = !!(content && content.trim().length >= 50);

  if (pageType === 'article') {
    if (hasTitle) score += 30; else missing.push('title');
    if (hasContent) score += 30; else missing.push('content');
    if (publishedTime) score += 20; else missing.push('publishedTime');
    if (author) score += 20; else missing.push('author');
  } else if (pageType === 'product') {
    if (hasTitle) score += 25; else missing.push('title');
    if (price) score += 25; else missing.push('price');
    if (availability) score += 25; else missing.push('availability');
    if ((images && images.length > 0) || description || hasContent) score += 25; else missing.push('description');
  } else if (pageType === 'qa') {
    if (hasTitle) score += 30; else missing.push('title');
    if (hasContent) score += 40; else missing.push('answers');
    if (author || publishedTime) score += 30; else missing.push('metadata');
  } else {
    // generic
    if (hasTitle) score += 40; else missing.push('title');
    if (hasContent) score += 60; else missing.push('content');
  }

  return { completeness: Math.min(100, score), missingFields: missing };
}

/**
 * フィールド取得元根拠（Evidence / Provenance）の追跡・集約
 */
export function collectFieldEvidence(params: {
  jsonLd?: any[];
  meta?: Record<string, string | undefined>;
  title?: string;
  description?: string;
  publishedTime?: string;
  author?: string;
  price?: string;
  availability?: string;
  siteName?: string;
}): Record<string, FieldEvidence> {
  const { jsonLd = [], meta = {}, title, description, publishedTime, author, price, availability, siteName } = params;
  const evidence: Record<string, FieldEvidence> = {};

  // JSON-LD から取得されたか確認するヘルパー
  const isInJsonLd = (val: string | undefined): boolean => {
    if (!val) return false;
    const s = JSON.stringify(jsonLd);
    return s.includes(val);
  };

  // Meta から取得されたか確認するヘルパー
  const isInMeta = (val: string | undefined): boolean => {
    if (!val) return false;
    return Object.values(meta).some((v) => typeof v === 'string' && (v === val || v.includes(val)));
  };

  if (title) {
    evidence.title = {
      value: title,
      source: isInJsonLd(title) ? 'jsonld' : (isInMeta(title) ? 'meta' : 'dom'),
    };
  }

  if (description) {
    evidence.description = {
      value: description,
      source: isInJsonLd(description) ? 'jsonld' : (isInMeta(description) ? 'meta' : 'dom'),
    };
  }

  if (publishedTime) {
    evidence.publishedTime = {
      value: publishedTime,
      source: isInJsonLd(publishedTime) ? 'jsonld' : (isInMeta(publishedTime) ? 'meta' : 'dom'),
    };
  }

  if (author) {
    evidence.author = {
      value: author,
      source: isInJsonLd(author) ? 'jsonld' : (isInMeta(author) ? 'meta' : 'dom'),
    };
  }

  if (price) {
    evidence.price = {
      value: price,
      source: isInJsonLd(price) ? 'jsonld' : (isInMeta(price) ? 'meta' : 'dom'),
    };
  }

  if (availability) {
    evidence.availability = {
      value: availability,
      source: isInJsonLd(availability) ? 'jsonld' : (isInMeta(availability) ? 'meta' : 'dom'),
    };
  }

  if (siteName) {
    evidence.siteName = {
      value: siteName,
      source: isInJsonLd(siteName) ? 'jsonld' : (isInMeta(siteName) ? 'meta' : 'dom'),
    };
  }

  return evidence;
}
