import { CACHE_TTL_EMPTY, getFromCache, setToCache } from '../cache.js';
import { rerankSearchResults } from '../enrichment.js';
import { ResourceBusyError } from '../errors.js';
import { DEFAULT_MAX_BODY_BYTES, readTextWithLimit } from '../net/safe_transport.js';
import { kanjiToNumber } from './address_normalize.js';

export const CACHE_TTL_LAW = 24 * 60 * 60 * 1000; // 法令データは24時間キャッシュ

export interface LawSearchResultItem {
  id: string;             // 法令ID (例: "131AC0000000011")
  title: string;          // 法令名 (例: "民法")
  lawNum: string;         // 法令番号 (例: "明治三十一年法律第十一号")
  promulgationDate?: string; // 公布年月日
  category?: string;      // 法令種別 (法律, 政令, 府省令等)
}

export interface LawDataResult {
  id: string;
  title: string;
  lawNum: string;
  era?: string;
  lawType?: string;
  enforcementDate?: string;
  /** 条を指定したときの、その条の番号（e-Gov の形。例: "398_2"） */
  article?: string;
  markdown: string;
  articleCount?: number;
  source: 'e-gov';
}

/** 1〜9999 までのアラビア数字を法令用漢数字に変換するヘルパー */
export function arabicToKanjiNumber(n: number): string {
  if (n <= 0 || !Number.isInteger(n)) return String(n);
  const digits = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const units = [
    { value: 1000, unit: '千' },
    { value: 100, unit: '百' },
    { value: 10, unit: '十' },
  ];
  let res = '';
  let rem = n;
  for (const { value, unit } of units) {
    const q = Math.floor(rem / value);
    if (q > 0) {
      if (q > 1) res += digits[q];
      res += unit;
      rem %= value;
    }
  }
  if (rem > 0) {
    res += digits[rem];
  }
  return res;
}

/**
 * 検索キーワード内の条数指定（例: 「第14条」「30条の2」「第３条」等）を
 * 法令本文で使われる漢数字表記（「第十四条」「第三十条の二」等）に正規化
 */
export function normalizeLawKeyword(kw: string): string {
  if (!kw) return '';
  // 全角数字を半角数字に変換
  let s = kw.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  // 第(\d+)条 or (\d+)条 or 第(\d+)項 or 第(\d+)号 or の(\d+) を漢数字に変換
  s = s.replace(/第?(\d+)条(?:の(\d+))?/g, (_, art, sub) => {
    const kanjiArt = '第' + arabicToKanjiNumber(parseInt(art, 10)) + '条';
    if (sub) {
      return kanjiArt + 'の' + arabicToKanjiNumber(parseInt(sub, 10));
    }
    return kanjiArt;
  });
  return s;
}

/** e-Gov API から JSON データを取得（404 は検索結果0件として null 返却） */
async function fetchGovApiJson(url: string): Promise<any> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Sora-Gov-Law-Fetcher/1.0',
      'Accept': 'application/json, text/plain, */*',
    },
    signal: AbortSignal.timeout(10000),
  });

  if (res.status === 404) {
    // e-Gov 法令API v2 では該当結果0件のときに HTTP 404 {"code":"404001","message":"取得結果が０件です。"} が返る
    return null;
  }

  if (!res.ok) {
    throw new Error(`e-Gov 法令APIへのアクセスに失敗しました (HTTP ${res.status}): ${url}`);
  }

  const rawText = await readTextWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 10000 });
  try {
    return JSON.parse(rawText);
  } catch {
    // 万が一 XML が返ってきた場合のフォールバック
    const { XMLParser } = await import('fast-xml-parser');
    const parser = new XMLParser({ ignoreAttributes: false });
    const parsed = parser.parse(rawText);
    // JSON でも法令一覧の XML でもない本文（保守のページなど）は、上流の失敗（0 件にしない。法令本文の取得と同じ）
    if (!parsed?.Data_Root) throw new Error(`e-Gov 法令APIの応答が想定の形ではありません（JSON でも法令一覧の XML でもありません）: ${url}`);
    const list = parsed.Data_Root.Appl_Data?.LawNameListInfo;
    return Array.isArray(list) ? list : list ? [list] : [];
  }
}

/** e-Gov 法令レスポンス JSON を LawSearchResultItem 配列に正規化 */
function parseGovLawList(json: any): LawSearchResultItem[] {
  if (!json) return [];
  const list: any[] | undefined = Array.isArray(json) ? json : Array.isArray(json.items) ? json.items : Array.isArray(json.laws) ? json.laws : json.law_info ? [json] : undefined;
  // 0 件は 404 で返る。法令の一覧の欄の無い 200 の JSON（{"message": …} など）は、上流の失敗（0 件にしてキャッシュしない）
  if (!list) throw new Error('e-Gov 法令APIの応答に法令の一覧がありません');
  const items: LawSearchResultItem[] = [];

  for (const entry of list) {
    const info = entry.law_info || entry;
    const rev = entry.revision_info || entry;
    const lawId = info.law_id || info.LawId;
    if (!lawId) continue;

    items.push({
      id: String(lawId),
      title: String(rev.law_title || rev.law_title_kana || info.LawName || info.law_title || '名称不明')
        .replace(/<span>|<\/span>/g, ''),
      lawNum: String(info.law_num || info.LawNo || ''),
      promulgationDate: (info.promulgation_date || info.PromulgationDate) ? String(info.promulgation_date || info.PromulgationDate) : undefined,
      category: (rev.category || info.law_type || info.LawType) ? String(rev.category || info.law_type || info.LawType) : undefined,
    });
  }
  // 一覧はあるのに法令を 1 つも読めない答えは、形の変化（0 件にしない）
  if (list.length > 0 && items.length === 0) throw new Error('e-Gov 法令APIの応答の法令を読めません');
  return items;
}

/** e-Gov 法令 API v2 キーワード法令検索 (JSON レスポンス) */
export async function searchLaws(options: {
  keyword: string;
  limit?: number;
  noCache?: boolean;
}): Promise<{ count: number; items: LawSearchResultItem[]; source: 'e-gov'; warnings?: string[] }> {
  const keyword = options.keyword?.trim();
  if (!keyword) {
    throw new Error('keyword is required for law search');
  }

  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
  const cacheKey = `gov:laws:${keyword}:${limit}`;

  if (!options.noCache) {
    const cached = getFromCache<{ count: number; items: LawSearchResultItem[]; source: 'e-gov' }>(cacheKey);
    if (cached) return cached;
  }

  const normalizedKeyword = normalizeLawKeyword(keyword);

  // 1. 正規化キーワードで条文・キーワード検索 (/api/2/keyword)
  const keywordUrl = `https://laws.e-gov.go.jp/api/2/keyword?keyword=${encodeURIComponent(normalizedKeyword)}`;
  const keywordJson = await fetchGovApiJson(keywordUrl);
  let rawItems = parseGovLawList(keywordJson);

  // 2. もし正規化キーワードと元キーワードが異なり、かつ0件だった場合は元キーワードでも試行
  if (rawItems.length === 0 && normalizedKeyword !== keyword) {
    const origUrl = `https://laws.e-gov.go.jp/api/2/keyword?keyword=${encodeURIComponent(keyword)}`;
    const origJson = await fetchGovApiJson(origUrl);
    rawItems = parseGovLawList(origJson);
  }

  // 3. 法令名（law_title）フォールバック / 補完検索
  // クエリ内に法令名（「政党助成法」「著作権法」「民法」等の先頭単語）が含まれる場合、
  // /api/2/laws?law_title=... でも直接検索して結果をマージ
  const firstWord = keyword.split(/\s+/)[0];
  let titleFailed = false;
  if (firstWord && (firstWord.length >= 2 || firstWord.match(/(?:法|令|規則|憲法|条約)$/))) {
    try {
      const titleUrl = `https://laws.e-gov.go.jp/api/2/laws?law_title=${encodeURIComponent(firstWord)}`;
      const titleJson = await fetchGovApiJson(titleUrl);
      const titleItems = parseGovLawList(titleJson);
      if (titleItems.length > 0) {
        const existingIds = new Set(rawItems.map((it) => it.id));
        const newTitleItems = titleItems.filter((it) => !existingIds.has(it.id));
        // 完全一致する法令本則があれば優先配置
        const exactMatch = newTitleItems.filter((it) => it.title === firstWord);
        const otherTitleItems = newTitleItems.filter((it) => it.title !== firstWord);
        rawItems = [...exactMatch, ...rawItems, ...otherTitleItems];
      }
    } catch (error) {
      // Sora の側の混み合いは、法令名の一致の欠けた結果にしない（24 時間、共有のキャッシュに入れない）
      if (error instanceof ResourceBusyError) throw error;
      // 法令名の検索の失敗は、キーワードの結果だけを返し、warnings で知らせる（下で短くだけキャッシュする）
      titleFailed = true;
    }
  }

  const reranked = rerankSearchResults(rawItems, keyword);
  const finalItems = reranked.slice(0, limit);

  const result = {
    count: finalItems.length,
    items: finalItems,
    source: 'e-gov' as const,
    ...(titleFailed ? { warnings: ['法令名の検索（law_title）に失敗したため、法令名が一致する法令が一覧に無いことがあります'] } : {}),
  };

  // 法令名の検索が欠けた一覧は、一時的な不調を全員に 24 時間残さないよう、短くだけキャッシュする
  if (!options.noCache) {
    setToCache(cacheKey, result, titleFailed ? CACHE_TTL_EMPTY : CACHE_TTL_LAW);
  }

  return result;
}

/** e-Gov 法令 JSON AST ノードからプレーンテキストを再帰抽出 */
function extractNodeText(node: any): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  // 列記（号の中の Column）は、続くセルの間を全角の空白で区切る（e-Gov の表示と同じ。区切らないと「見本試験のために…」と語がつながる）
  if (Array.isArray(node)) return node.map((child, i) => (child?.tag === 'Column' && node[i - 1]?.tag === 'Column' ? '　' : '') + extractNodeText(child)).join('');
  if (node.children) return extractNodeText(node.children);
  return '';
}

/** 号の細分の要素（Subitem1〜Subitem10） */
const SUBITEM_TAG = /^Subitem\d+$/;
/** 1 行の文にする要素（中の Sentence・Column をつなぐ） */
const SENTENCE_LINE_TAG = /^(?:ParagraphSentence|ListSentence|Sublist\d+Sentence)$/;
/** 別表など（附則の別表も）の題名。見出しにする */
const APPENDIX_TITLE_TAG = /^(?:SupplProvision)?Appdx\w*Title$/;
/** そのまま 1 行にする、文字だけの要素（表・図・様式の題名、備考の見出し、別表の関係条文） */
const TEXT_LINE_TAG = /^(?:\w+StructTitle|RemarksLabel|RelatedArticleNum)$/;

/** e-Gov 法令 JSON AST を Markdown 形式に構造化変換するヘルパー */
export function convertLawJsonAstToMarkdown(lawRoot: any): { markdown: string; title: string; lawNum: string; articleCount: number } {
  let lines: string[] = [];
  let articleCount = 0;
  let lawTitle = '';
  let lawNum = '';

  function walk(node: any, depth = 0) {
    if (!node || typeof node !== 'object') return;

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth);
      return;
    }

    const tag = node.tag;
    const attr = node.attr || {};
    const children = node.children || [];

    if (tag === 'Law') {
      lawNum = attr.Num || attr.LawNum || '';
      for (const child of children) walk(child, depth + 1);
      return;
    }

    if (tag === 'LawNum') {
      const numText = extractNodeText(children).trim();
      if (numText) lawNum = numText;
      return;
    }

    if (tag === 'LawTitle') {
      lawTitle = extractNodeText(children).trim();
      lines.push(`# ${lawTitle}\n`);
      if (lawNum) lines.push(`**法令番号:** ${lawNum}\n`);
    } else if (tag === 'ChapterTitle' || tag === 'PartTitle') {
      const text = extractNodeText(children).trim();
      lines.push(`\n## ${text}\n`);
    } else if (tag === 'SectionTitle') {
      const text = extractNodeText(children).trim();
      lines.push(`\n### ${text}\n`);
    } else if (tag === 'SubsectionTitle' || tag === 'DivisionTitle') {
      const text = extractNodeText(children).trim();
      lines.push(`\n#### ${text}\n`);
    } else if (tag === 'Article') {
      articleCount++;
      let artTitle = '';
      let artCaption = '';

      for (const child of children) {
        if (child?.tag === 'ArticleTitle') artTitle = extractNodeText(child).trim();
        if (child?.tag === 'ArticleCaption') artCaption = extractNodeText(child).trim();
      }

      const captionText = artCaption ? ` (${artCaption})` : '';
      lines.push(`\n### ${artTitle || `第${attr.Num || ''}条`}${captionText}\n`);

      for (const child of children) {
        if (child?.tag !== 'ArticleTitle' && child?.tag !== 'ArticleCaption') {
          walk(child, depth + 1);
        }
      }
      return;
    } else if (tag === 'Paragraph') {
      // 項。2 項め以降は、項の番号（ParagraphNum の ２・３…）を文の頭に付ける。表・号などはその後ろ
      const num = extractNodeText(children.find((child: any) => child?.tag === 'ParagraphNum')).trim();
      const sentence = extractNodeText(children.find((child: any) => child?.tag === 'ParagraphSentence')).trim();
      if (num || sentence) lines.push([num, sentence].filter(Boolean).join('　'));
      for (const child of children) {
        if (child?.tag !== 'ParagraphNum' && child?.tag !== 'ParagraphSentence') walk(child, depth + 1);
      }
      return;
    } else if (SENTENCE_LINE_TAG.test(tag)) {
      const text = extractNodeText(children).trim();
      if (text) lines.push(`${text}`);
    } else if (APPENDIX_TITLE_TAG.test(tag)) {
      lines.push(`\n## ${extractNodeText(children).trim()}\n`);
    } else if (TEXT_LINE_TAG.test(tag)) {
      const text = extractNodeText(children).trim();
      if (text) lines.push(text);
    } else if (tag === 'Table') {
      // 表は Markdown の表にする。見出しの行（TableHeaderRow）が無ければ、最初の行を見出しにする。結合（rowspan・colspan）は広げない
      const rows = children.filter((row: any) => row?.tag === 'TableHeaderRow' || row?.tag === 'TableRow');
      const outer = lines;
      const cells: string[][] = rows.map((row: any) => (row.children || [])
        .filter((cell: any) => cell?.tag === 'TableHeaderColumn' || cell?.tag === 'TableColumn')
        .map((cell: any) => {
          // セルの中（文・号など）は、本文と同じに読んで 1 つのセルにまとめる。文字だけのセル（TableHeaderColumn）はそのまま
          lines = [];
          walk(cell.children || [], depth + 1);
          const text = lines.length > 0 ? lines.join(' ') : extractNodeText(cell);
          return text.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
        }));
      lines = outer;
      const width = Math.max(0, ...cells.map((row) => row.length));
      if (width > 0) {
        const headerRows = Math.max(1, rows.filter((row: any) => row.tag === 'TableHeaderRow').length);
        const line = (row: string[]) => `| ${row.join(' | ')} |`;
        lines.push('');
        cells.forEach((row, i) => {
          lines.push(line(i === 0 ? [...row, ...Array(width - row.length).fill('')] : row));
          if (i === headerRows - 1) lines.push(line(Array(width).fill('---')));
        });
        lines.push('');
      }
      return;
    } else if (tag === 'Item' || SUBITEM_TAG.test(tag)) {
      // 号（Item）と、その下の細分（Subitem1〜。イ・ロ・ハ、（１）など）。細分は段ごとに字下げした入れ子の箇条にする
      const level = tag === 'Item' ? 0 : Number(tag.slice('Subitem'.length));
      let itemTitle = '';
      let itemSentence = '';
      for (const child of children) {
        if (child?.tag === `${tag}Title`) itemTitle = extractNodeText(child).trim();
        if (child?.tag === `${tag}Sentence`) itemSentence = extractNodeText(child).trim();
      }
      if (itemTitle || itemSentence) {
        lines.push(`${'  '.repeat(level)}- **${itemTitle}** ${itemSentence}`.trimEnd());
      }
      // 細分のほか、号の中の表・列記なども（題名と文は上で出した）
      for (const child of children) {
        if (child?.tag !== `${tag}Title` && child?.tag !== `${tag}Sentence`) walk(child, depth + 1);
      }
      return;
    } else if (tag === 'SupplProvision') {
      let label = '';
      for (const child of children) {
        if (child?.tag === 'SupplProvisionLabel') label = extractNodeText(child).trim();
      }
      lines.push(`\n## 附則 ${label || ''}\n`);
      for (const child of children) {
        if (child?.tag !== 'SupplProvisionLabel') walk(child, depth + 1);
      }
      return;
    } else if (tag === 'Sentence') {
      // 文の要素（ParagraphSentence など）の外にある文: 表のセル・備考・改め文など
      const text = extractNodeText(children).trim();
      if (text) lines.push(text);
    } else {
      if (children.length > 0) {
        walk(children, depth + 1);
      }
    }
  }

  walk(lawRoot);

  return {
    markdown: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    title: lawTitle,
    lawNum,
    articleCount,
  };
}

/**
 * 法令の本文（law_data）の大きさの上限。長い法令は JSON で 10MB を超える（2026-12-01 の実測: 所得税法 16.4MB・租税特別措置法 14.5MB・地方税法 12.2MB）。
 * ほかの応答の上限（30MB）では余裕が 2 倍に満たないので、4 倍ほどにする
 */
const LAW_DATA_MAX_BYTES = 64 * 1024 * 1024;

const ARTICLE_NUMBER = '(?:\\d{1,4}|[一二三四五六七八九十百千]+)';
const ARTICLE = new RegExp(`^第?(${ARTICLE_NUMBER})条?((?:[のノ_-]${ARTICLE_NUMBER})*)条?$`);

/** 条の指定（709・第709条・第三十条の二・398-2 など）を、e-Gov の番号（398_2）にする。読めなければ入力の誤り */
export function lawArticleNum(input: string): string {
  const [, main, branches] = ARTICLE.exec(input.normalize('NFKC').replace(/\s+/g, '')) ?? [];
  const numbers = main ? [main, ...branches!.split(/[のノ_-]/).slice(1)].map((n) => (/^\d/.test(n) ? Number(n) : kanjiToNumber(n))) : [];
  if (numbers.length === 0 || numbers.includes(0)) {
    throw new GovInputError(`article は、本則の条の番号を 1 つだけ指定してください（例: "709"、"30条の2"、"第三十条の二"。項・号・範囲・附則は指定できません）: ${input}`);
  }
  return numbers.join('_');
}

/**
 * e-Gov 法令 API v2 法令本文・条文詳細取得。article があれば、本則のその条だけを取る
 * （全文は長い。2026-12-26 の実測: 民法は約 25 万字、所得税法は約 142 万字）
 */
export async function getLawData(options: {
  lawId: string;
  article?: string;
  noCache?: boolean;
}): Promise<LawDataResult> {
  const rawId = options.lawId?.trim();
  if (!rawId) {
    throw new Error('lawId is required for law data');
  }

  const article = options.article?.trim() ? lawArticleNum(options.article) : undefined;
  // 法令 ID は自由な文字列なので、条つきのキーは JSON の配列にする（全文のキーと重ならない）
  const cacheKey = article ? `gov:law_article:v1:${JSON.stringify([rawId, article])}` : `gov:law_data:${rawId}`;
  if (!options.noCache) {
    const cached = getFromCache<LawDataResult>(cacheKey);
    if (cached) return cached;
  }

  const url = `https://laws.e-gov.go.jp/api/2/law_data/${encodeURIComponent(rawId)}${article ? `?elm=MainProvision-Article_${article}` : ''}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Sora-Gov-Law-Fetcher/1.0',
      'Accept': 'application/json, text/plain, */*',
    },
    signal: AbortSignal.timeout(15000),
  });

  // 400021: 法令はあるが、elm の要素（条）が無い
  if (article && res.status === 400 && (await readTextWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 15000 })).includes('"400021"')) {
    const [main, ...branches] = article.split('_');
    throw new GovInputError(`第${main}条${branches.map((n) => `の${n}`).join('')} は、この法令（${rawId}）の本則にありません。削除された条は「第三十八条から第八十四条まで」のようにまとめて載ることがあり、附則の条は指定できません。article を省くと全文を返します`);
  }

  if (res.status === 404 || res.status === 400) {
    throw new Error(`指定された法令が見つかりません (HTTP ${res.status}): ${rawId}`);
  }

  if (!res.ok) {
    throw new Error(`e-Gov 法令本文の取得に失敗しました (HTTP ${res.status}): ${rawId}`);
  }

  const rawText = await readTextWithLimit(res, LAW_DATA_MAX_BYTES, { timeoutMs: 15000 });
  let jsonAst: any = null;
  try {
    jsonAst = JSON.parse(rawText);
  } catch {}

  // 保守のページ（HTML）や law_full_text の無い JSON は、上流の失敗（偽の成功にしない。キャッシュもしない）
  const root = jsonAst?.law_full_text;
  if (!root || typeof root !== 'object') {
    throw new Error(`e-Gov 法令本文の応答が想定の形ではありません（law_full_text がありません）: ${rawId}`);
  }
  const parsed = convertLawJsonAstToMarkdown(root);
  // 条だけの応答には、法令の題名・番号の要素が無い
  const lawTitle = parsed.title || jsonAst.revision_info?.law_title || rawId;
  const enforcementDate = jsonAst.revision_info?.amendment_enforcement_date;

  const result: LawDataResult = {
    id: rawId,
    title: lawTitle,
    lawNum: parsed.lawNum || jsonAst.law_info?.law_num || '',
    era: root.attr?.Era ?? jsonAst.law_info?.law_num_era,
    lawType: root.attr?.LawType ?? jsonAst.law_info?.law_type,
    ...(typeof enforcementDate === 'string' && enforcementDate ? { enforcementDate } : {}),
    ...(article ? { article } : {}),
    markdown: parsed.markdown || `${lawTitle} (法令条文テキスト)`,
    articleCount: parsed.articleCount,
    source: 'e-gov',
  };

  if (!options.noCache) {
    setToCache(cacheKey, result, CACHE_TTL_LAW);
  }

  return result;
}

export const CACHE_TTL_DIET = 60 * 60 * 1000; // 国会会議録は1時間キャッシュ

export interface DietSpeechRecord {
  speechId: string;
  issueId?: string;
  session?: number;
  house: string;
  meeting: string;
  issue?: string;
  date: string;
  speaker: string;
  speakerPosition?: string;
  speakerGroup?: string;
  speakerRole?: string;
  speech: string;
  speechUrl: string;
  meetingUrl?: string;
  pdfUrl?: string;
}

export interface DietMinutesSearchResult {
  count: number;
  totalHits: number;
  items: DietSpeechRecord[];
  source: 'kokkai-ndl';
}

/** 入力の誤り（REST では 400） */
export class GovInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GovInputError';
  }
}

/** 国会会議録検索 API (kokkai.ndl.go.jp) */
export async function searchDietMinutes(options: {
  keyword?: string;
  speaker?: string;
  nameOfHouse?: '衆議院' | '参議院';
  nameOfMeeting?: string;
  from?: string;
  until?: string;
  limit?: number;
  noCache?: boolean;
}): Promise<DietMinutesSearchResult> {
  const keyword = options.keyword?.trim();
  const speaker = options.speaker?.trim();
  const nameOfHouse = options.nameOfHouse?.trim() as '衆議院' | '参議院' | undefined;
  const nameOfMeeting = options.nameOfMeeting?.trim();
  const from = options.from?.trim();
  const until = options.until?.trim();
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 30);

  if (!keyword && !speaker && !nameOfMeeting) {
    throw new GovInputError('keyword, speaker, または nameOfMeeting のいずれかを指定してください');
  }

  // 自由な文字列が並ぶので、項目は JSON の配列にする（`:` でつなぐと、区切りの位置を変えた別の指定が同じキーになる）
  const cacheKey = `gov:diet:v2:${JSON.stringify([keyword || '', speaker || '', nameOfHouse || '', nameOfMeeting || '', from || '', until || '', limit])}`;

  if (!options.noCache) {
    const cached = getFromCache<DietMinutesSearchResult>(cacheKey);
    if (cached) return cached;
  }

  const params = new URLSearchParams();
  if (keyword) params.set('any', keyword);
  if (speaker) params.set('speaker', speaker);
  if (nameOfHouse) params.set('nameOfHouse', nameOfHouse);
  if (nameOfMeeting) params.set('nameOfMeeting', nameOfMeeting);
  if (from) params.set('from', from);
  if (until) params.set('until', until);
  params.set('maximumRecords', String(limit));
  params.set('recordPacking', 'json');

  const url = `https://kokkai.ndl.go.jp/api/speech?${params.toString()}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Sora-Diet-Minutes-Fetcher/1.0',
      'Accept': 'application/json, text/plain, */*',
    },
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`国会会議録 API へのアクセスに失敗しました (HTTP ${res.status}): ${url}`);
  }

  const rawText = await readTextWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 15000 });
  let json: any = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    throw new Error('国会会議録 API のレスポンスのパースに失敗しました');
  }

  // 0 件でも numberOfRecords は返る。件数の欄の無い 200 の JSON（誤りの知らせなど）と、件数があるのに発言の一覧の無い答えは、上流の失敗（0 件にしてキャッシュしない）
  const totalHits = Number(json?.numberOfRecords);
  if (json?.numberOfRecords === undefined || json?.numberOfRecords === null || !Number.isFinite(totalHits) || (totalHits > 0 && !Array.isArray(json?.speechRecord))) {
    throw new Error('国会会議録 API の応答に件数・発言の一覧がありません');
  }
  const speechRecords: any[] = Array.isArray(json.speechRecord) ? json.speechRecord : [];
  const items: DietSpeechRecord[] = speechRecords.map((r: any) => ({
    speechId: r.speechID || r.speechId || '',
    issueId: r.issueID || r.issueId,
    session: r.session ? Number(r.session) : undefined,
    house: r.nameOfHouse || '',
    meeting: r.nameOfMeeting || '',
    issue: r.issue,
    date: r.date || '',
    speaker: (r.speaker || '').trim(),
    speakerPosition: r.speakerPosition || undefined,
    speakerGroup: r.speakerGroup || undefined,
    speakerRole: r.speakerRole || undefined,
    speech: (r.speech || '').trim(),
    speechUrl: r.speechURL || '',
    meetingUrl: r.meetingURL || undefined,
    pdfUrl: r.pdfURL || undefined,
  }));
  // 発言はあるのに、発言の ID と本文の欄のある発言が 1 つも無い答えは、形の変化（空の発言を答えにしない）
  if (speechRecords.length > 0 && !speechRecords.some((r) => (r?.speechID ?? r?.speechId) !== undefined && typeof r?.speech === 'string')) throw new Error('国会会議録 API の応答の発言を読めません');

  const result: DietMinutesSearchResult = {
    count: items.length,
    totalHits,
    items,
    source: 'kokkai-ndl',
  };

  if (!options.noCache) {
    setToCache(cacheKey, result, CACHE_TTL_DIET);
  }

  return result;
}

