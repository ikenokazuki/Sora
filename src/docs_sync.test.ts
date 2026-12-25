/**
 * 文書（README・RELEASE_NOTES・docs/）に書いた数・参照・表が、コードとずれていないことを確かめる（v5 の前の 5 回目の再監査。
 * 毎回の監査で、直した所とは別の所で同じ種類のずれが見つかったので、正しい値はコード・ファイルから取り、文書の側も文の形で全部を拾う）。
 * 文を書き換えて形が変わり、拾う所が 0 になったときは、黙って通さずに落ちる。そのときは、ここの正規表現を新しい文に合わせる。
 * 6 回目の再監査で、数は「どれかの正しい数」でなく文脈の数と比べ、全部の文書を読み、位置の参照は語の形を問わず拾い、表の読めない行で落ちるようにした。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { type ContextMeasurement, measureContext } from '../scripts/measure-context.js';
import { releaseBody } from '../scripts/release-body.js';
import { LEGACY } from './config.js';
import { createMcpServer, type ToolCatalogEntry, toolCatalogOf } from './mcp.js';
import { EXPLICIT_ONLY_MODULES } from './modules.js';
import { createBaiduHotProvider } from './services/country_intel/providers/baidu_hot.js';
import { GOOGLE_NEWS_MAX_ITEMS } from './services/country_intel/providers/google_news.js';
import { createSo360SearchProvider, SO360_MAX_ITEMS } from './services/country_intel/providers/so360_search.js';
import { WIKI_CURRENT_MAX_ITEMS } from './services/country_intel/providers/wiki_current.js';
import { LIMITS } from './services/country_intel/query_planner.js';
import { defaultCountryIntelProviderIds } from './services/country_intel/runtime.js';

const ROOT = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

/**
 * 手元の SORA_*（Bun が読む .env を含む）に左右されないよう、文書が書く既定の設定で数える（SORA_DB_PATH は置き場なので残す）。
 * ファイルの終わりに、環境の全部の名前を写しから戻す（消す名前は手元の環境しだいで、一覧に書けない）
 */
let savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith('SORA_') && key !== 'SORA_DB_PATH') delete process.env[key];
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[key] = value;
});

/** .gitignore の置き場（と node_modules・.git）を除いた、リポジトリのファイル（pattern は '**\/*.md' の形） */
const IGNORED_TOP = new Set(['node_modules', '.git', 'data', 'scratch', 'dist', 'wreq-native-update']);
function repoFiles(pattern: string): string[] {
  const top = new Bun.Glob(pattern.replace(/^\*\*\//, ''));
  return readdirSync(ROOT, { withFileTypes: true })
    .filter((e) => !IGNORED_TOP.has(e.name))
    .flatMap((e) => (e.isDirectory() ? [...new Bun.Glob(`${e.name}/${pattern}`).scanSync({ cwd: ROOT, dot: true })] : top.match(e.name) ? [e.name] : []))
    .filter((f) => !f.split('/').includes('node_modules'))
    .sort();
}
/** 過去の記録（書き換えない） */
const HISTORY_DIRS = ['docs/superpowers/', 'docs/evaluations/'];
/** 詳しい手引き（以前の README.md。README.md は短い入口で、数・リンクだけを確かめる） */
const REFERENCE = read('docs/reference.md');
const NOTES = read('RELEASE_NOTES.md');
/** リリースの本文になる最初の版の節（次に出す版。数は、この節だけを今のコードと比べる） */
const LATEST = NOTES.slice(0, NOTES.indexOf('\n# ') + 1);
/** v5.0.0 の節（旧い環境変数の名前の表・例外の一覧・参照。数は v5.0.0 の時点の記録なので、今のコードとは比べない） */
const V5 = ((from) => NOTES.slice(from, NOTES.indexOf('\n# ', from) + 1))(NOTES.indexOf('# Sora v5.0.0'));
const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;
const num = (s: string) => Number(s.replaceAll(',', ''));

/** GitHub の見出しのアンカー */
function slug(heading: string): string {
  return heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** 文書の中のアンカー（見出し・`<a name|id>`） */
function anchorsOf(md: string): Set<string> {
  const set = new Set<string>();
  const seen = new Map<string, number>();
  let fence = false;
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const h = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      const base = slug(h[1]!);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      set.add(n === 0 ? base : `${base}-${n}`);
    }
    for (const m of line.matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) set.add(m[1]!);
  }
  return set;
}

/** コードの外のリンクの先（行番号つき）: `](先)`・参照形式の定義 `[名]: 先`・HTML の `href="先"` */
function linksOf(md: string): Array<{ line: number; target: string }> {
  const out: Array<{ line: number; target: string }> = [];
  let fence = false;
  for (const [i, line] of md.split('\n').entries()) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const text = line.replace(/``.+?``|`[^`]*`/g, '');
    for (const m of text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)|^\s{0,3}\[[^\]]+\]:\s*<?([^>\s]+)>?|\bhref\s*=\s*["']([^"']*)["']/g)) out.push({ line: i + 1, target: (m[1] ?? m[2] ?? m[3])! });
  }
  return out;
}

/** このリポジトリの GitHub の URL（blob・tree の main）は、リポジトリの中のパス（'/README.md#…' の形）にして確かめる */
const REPO_URL = /^https:\/\/github\.com\/ikenokazuki\/Sora\/(?:blob|tree)\/main(\/[^?]*)?$/i;

const catalogOf = (modules: string[], deferTools: boolean) => toolCatalogOf(createMcpServer({ modules: modules as never, deferTools }));
/** 名前を挙げたときだけのモジュールも含めた、全部のツール（既定で見えるかも） */
let EVERY_TOOL: ReadonlyMap<string, ToolCatalogEntry>;
/** `all` のツール */
let ALL_TOOLS: ReadonlyMap<string, ToolCatalogEntry>;
beforeAll(() => {
  EVERY_TOOL = catalogOf(['all', ...EXPLICIT_ONLY_MODULES], true);
  ALL_TOOLS = catalogOf(['all'], true);
});

describe('(1) 文書に書いた数（文脈の大きさ・ツールの数・OpenAPI の操作の数）は、測った値と同じ', () => {
  let measured: ContextMeasurement;
  let operations: number;
  beforeAll(async () => {
    measured = await measureContext();
    const { app } = await import('./index.js');
    const doc = (await (await app.request('/openapi.json')).json()) as { paths: Record<string, Record<string, unknown>> };
    operations = Object.values(doc.paths).reduce((n, item) => n + ['get', 'post', 'put', 'delete', 'patch'].filter((m) => item[m]).length, 0);
  });

  /**
   * 数を書く全部の文書（Markdown・JSON・YAML。RELEASE_NOTES.md は最初の版の節だけ）。全角の数字・括弧は NFKC で半角にしてから読む。
   * 除くもの: 履歴（HISTORY_DIRS）と、文書でないデータ（src・eval・test・vendor の下の JSON・試験の部品）。
   */
  const SOURCES: Record<string, string> = Object.fromEntries(
    repoFiles('**/*.{md,json,yml,yaml}')
      .filter((f) => !HISTORY_DIRS.some((d) => f.startsWith(d)) && !/^(src|eval|test|vendor)\//.test(f))
      .map((f) => [f, (f === 'RELEASE_NOTES.md' ? LATEST : read(f)).normalize('NFKC')]),
  );
  /** 前の版の値として書いた数（場所ごと。目印はファイルの中でちょうど 1 か所に合うこと） */
  const HISTORICAL: Array<{ file: string; anchor: string; reason: string }> = [
    { file: 'docs/code-execution.md', anchor: '2026-11-11 の値は既定（14 ツール）22,273・全ツール（53 ツール）', reason: '統合の前の 2026-11-11 の測定' },
  ];

  type Kind = 'total' | 'default' | 'feature' | 'deferred';
  const KIND_NAME: Record<Kind, string> = { total: '全部のツールの数', default: '初期公開（CORE）のツールの数', feature: '機能の数（初期公開から search_tools を除く）', deferred: '遅延（DEFERRED）のツールの数' };
  /**
   * 数が何の数かを、数の直前の語（同じ行）と、数の後ろの語から決める。語の無い数（「Sora は N ツールです」「(N tools)」）は、全部のツールの数。
   * 全 N・全ツール（N・N MCP tools → 全部、機能 N・N コアツール（docs/reference.md は「CORE 13 ツール: 機能 12 + search_tools」と書く）→ 機能、
   * DEFERRED・遅延・残りの N → 遅延、CORE・初期公開・初期有効・最初に（N・N コア → 初期公開。「4 つのコア設計原則」のように「つ」で数えるものは、ツールの数でない
   */
  function kindOf(before: string, word: string): Kind {
    if (word === 'コアツール' || /機能\s*$/.test(before)) return 'feature';
    if (/(?:DEFERRED|遅延|残りの?)[\s(:]*$/i.test(before)) return 'deferred';
    if (/(?:全|全ツール\s*\()\s*$/.test(before) || /^MCP/i.test(word)) return 'total';
    if (word === 'コア' || /(?:CORE|初期公開[のはを]?|初期有効|最初[はに]?)[\s(:★]*$/i.test(before)) return 'default';
    return 'total';
  }

  function claims(): string[] {
    const expected: Record<Kind, number> = {
      total: measured.allToolsList.tools,
      default: measured.coreToolsList.tools,
      feature: measured.coreToolsList.tools - 1,
      deferred: measured.allToolsList.tools - measured.coreToolsList.tools,
    };
    const modules = new Set([...ALL_TOOLS.values()].map((e) => e.category)).size;
    const wrong: string[] = [];
    const found = new Map<string, number>();
    for (const [file, text] of Object.entries(SOURCES)) {
      const skip: Array<[number, number]> = [];
      for (const h of HISTORICAL.filter((x) => x.file === file)) {
        const anchor = h.anchor.normalize('NFKC');
        const at = text.indexOf(anchor);
        if (at < 0 || text.indexOf(anchor, at + 1) >= 0) wrong.push(`${file}: 前の版の目印「${h.anchor}」が 1 か所に合わない`);
        else skip.push([at, at + anchor.length]);
      }
      const inSkip = (i: number) => skip.some(([a, b]) => i >= a && i < b);
      const seen = new Set<number>();
      const check = (index: number, actual: number, want: number, what: string) => {
        if (seen.has(index)) return;
        seen.add(index);
        found.set(what, (found.get(what) ?? 0) + 1);
        if (!inSkip(index) && actual !== want) wrong.push(`${file}:${lineAt(text, index)}: ${what} ${actual}（コード: ${want}）`);
      };
      const lineBefore = (i: number) => text.slice(text.lastIndexOf('\n', i - 1) + 1, i);
      const tool = (index: number, actual: number, kind: Kind) => check(index, actual, expected[kind], KIND_NAME[kind]);
      // モジュールごとの数（`lyrics` モジュール（歌詞全文、1 ツール））は、そのモジュールのツールの数
      for (const m of text.matchAll(/`([a-z-]+)` モジュール\([^)]*?(\d+) ツール\)/g)) {
        check(m.index + m[0].lastIndexOf(m[2]!), Number(m[2]), [...EVERY_TOOL.values()].filter((e) => e.category === m[1]).length, `\`${m[1]}\` のツールの数`);
      }
      // 「53 個を 33 個に」「初期公開は 14 個から 13 個」は、後ろ（いまの数）を、前の数の前の語で比べる
      for (const m of text.matchAll(/(?<![\d.,])(\d+) 個(?:から|を) (\d+) 個/g)) tool(m.index + m[0].lastIndexOf(m[2]!), Number(m[2]), kindOf(lineBefore(m.index), ''));
      // 「N ツール」「N 個のコアツール」「N コア」「(N MCP tools)」「(N tools)」
      for (const m of text.matchAll(/(?<![\d.,])(\d+)\s*(?:個の?|の)?\s*(MCP\s*tools?\b|MCP\s*ツール|コアツール|コア|ツール|tools?\b)/gi)) tool(m.index, Number(m[1]), kindOf(lineBefore(m.index), m[2]!));
      // 「MCP のツールは N 個」「ツールの数は N」「tools: N」
      for (const m of text.matchAll(/(?:ツール|\btools?)(?:の数)?\s*(?:は|が|:)\s*(全\s*)?(\d+)(?![\d.,])/gi)) {
        tool(m.index + m[0].lastIndexOf(m[2]!), Number(m[2]), m[1] ? 'total' : kindOf(lineBefore(m.index), ''));
      }
      // 「機能 12 + search_tools」
      for (const m of text.matchAll(/機能\s*(\d+)(?![\d.,])/g)) tool(m.index + m[0].lastIndexOf(m[1]!), Number(m[1]), 'feature');
      for (const m of text.matchAll(/(?<![\d.,])(\d+)\s*(?:個の|の)(?:論理)?モジュール|(?<![\d.,])(\d+) (?:logical )?modules\b/g)) check(m.index, Number(m[1] ?? m[2]), modules, '`all` のモジュールの数');
      for (const m of text.matchAll(/OpenAPI の操作の数は (\d+)/g)) check(m.index, Number(m[1]), operations, 'OpenAPI の操作の数');
    }
    for (const h of HISTORICAL) if (!SOURCES[h.file]) wrong.push(`${h.file}: 前の版の目印のファイルが無い`);
    // 文の形が変わって拾えなくなったら落ちる（どの種類の数も、今の文書に 1 つ以上ある）
    const total = [...found.values()].reduce((a, b) => a + b, 0);
    // OpenAPI の操作の数は、v5.0.0 の節（その時点の記録）にしか無いので、必須にしない（書いてあれば比べる）
    const missing = [...Object.values(KIND_NAME), '`all` のモジュールの数'].filter((what) => !found.get(what));
    if (total < 20 || missing.length > 0) wrong.push(`数を書いた所が ${total} か所しか見つからない・拾えない種類がある（${missing.join('・')}）。文の形が変わったら、この検査の正規表現を合わせる`);
    return wrong;
  }

  test('ツールの数・モジュールの数・OpenAPI の操作の数', () => {
    expect(claims()).toEqual([]);
  });

  test('scripts/measure-context.ts の値（docs/code-execution.md の表・docs/reference.md の概数）', () => {
    const { coreToolsList, allToolsList, instructionsChars, searchTools } = measured;
    const docs = read('docs/code-execution.md');
    const must = (text: string, re: RegExp) => {
      const m = re.exec(text);
      if (!m) throw new Error(`文が見つからない: ${re}（文を変えたら、この検査も合わせる）`);
      return m.slice(1).map(num);
    };
    expect([
      ...must(docs, /^\| 既定（全 \d+ ツール） \| ([\d,]+) \|$/m),
      ...must(docs, /^\| `SORA_MCP_DEFER_TOOLS=true`（初期公開の \d+ ツール） \| ([\d,]+) \|$/m),
      ...must(docs, /^\| `instructions` \| ([\d,]+) \|$/m),
    ]).toEqual([allToolsList.chars, coreToolsList.chars, instructionsChars]);
    expect(must(docs, /`search_tools` の応答（クエリ「住所」）: 既定 ([\d,]+)、`names` ([\d,]+)、`summary` ([\d,]+)、`schema` ([\d,]+) 文字/)).toEqual([
      searchTools.default,
      searchTools.names,
      searchTools.summary,
      searchTools.schema,
    ]);
    // docs/reference.md の概数（約 N 字）は、1,000 字の中
    const [all] = must(REFERENCE, /全 \d+ ツールで約 ([\d,]+) 字/);
    const [core] = must(REFERENCE, /初期公開の \d+ ツールは約 ([\d,]+) 字/);
    expect({ all: Math.abs(all! - allToolsList.chars) < 1000, core: Math.abs(core! - coreToolsList.chars) < 1000 }).toEqual({ all: true, core: true });
    // docs/reference.md の概数の測った日は、docs/code-execution.md の測り直した日と同じ
    const date = (text: string, re: RegExp) => re.exec(text)?.[1] ?? `文が見つからない: ${re}`;
    expect(date(REFERENCE, /`bun scripts\/measure-context\.ts`、(\d{4}-\d{2}-\d{2})）/)).toBe(date(docs, /^(\d{4}-\d{2}-\d{2}) に測り直した/m));
  });
});

describe('(2) GitHub のリリースの本文（切ったあとに残る部分）の参照', () => {
  const URL_FULL = 'https://github.com/ikenokazuki/Sora/blob/v9.9.9/RELEASE_NOTES.md';
  /** 参照が多く、本文が切られる v5.0.0 の節で、検査が効いていることも確かめる（次の版の節は短く、参照が無いことがある） */
  const body = releaseBody(NOTES.slice(NOTES.indexOf(V5)), URL_FULL);
  const latestBody = releaseBody(NOTES, URL_FULL);
  const cut = body.lastIndexOf('\n（GitHub のリリースの本文は');
  const kept = cut < 0 ? body : body.slice(0, cut);

  /** 項目と段落の太字の書き出しと見出し（参照の先。docs/reference.md は「**DB の書き込みの計数。**」のように段落を太字で始める） */
  function targets(md: string): Array<{ text: string; index: number }> {
    const out: Array<{ text: string; index: number }> = [];
    for (const m of md.matchAll(/^(?:#{1,6}\s+(.+)|\s*(?:- )?(?:<a [^>]*><\/a>)?\*\*(.+?)\*\*)/gm)) out.push({ text: (m[1] ?? m[2]!).trim(), index: m.index });
    return out;
  }
  const plain = (s: string) => s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  /** 「RELEASE_NOTES.md の「…」」の形の参照（先は RELEASE_NOTES.md 全体） */
  const NOTES_REF = /RELEASE_NOTES(?:\.md)?\s*の\s*「([^」]+)」/g;
  /** 位置の語（下の向き・上の向き） */
  const DOWN = ['以下', '後述', '下記', '直後', '下', '後', '次'];
  const UP = ['上記', '前述', '上述', '先述', '直前', '上', '前'];
  /**
   * 位置の参照: 位置の語（漢字の語の途中の「以上」「今後」などは除く）のあとに、「の」「N 項・」「項目の」などを挟んで「…」か `…` が続くもの、
   * または位置の語のあとの項目・項・節（「下の項」「次の項目」「次項」）。「…」は、その向きの項目の太字の書き出しか見出しの始まりと比べる。
   * `…` は、その向きの本文にあればよい（「下の `accounts.google.com` の 1 つ」のように、項目の中の字を指すことがある）。
   */
  const POS = new RegExp(`(?<!\\p{Script=Han})(${[...DOWN, ...UP].join('|')})(の)?\\s*(\\d+\\s*)?(項目|項|節)?(?:の|・|、)?\\s*(?:「([^」]+)」|(\`[^\`]+\`))?`, 'gu');
  /**
   * 「…」も `…` も無い位置の参照の先（anchor は RELEASE_NOTES.md の最初の節でちょうど 1 か所に合い、参照を含むこと。target はその向きの項目か見出しの始まり）
   */
  const POSITIONAL: Array<{ anchor: string; target: string; why: string }> = [
    { anchor: '静的な取得でも外します。下の項', target: '静的な取得も、`headers` の `Proxy-` で始まるヘッダーと hop-by-hop のヘッダー', why: 'headers の警告の項から、静的な取得でも外す項を指す' },
    { anchor: 'リポジトリの `client/` も消しました（次の項目）', target: '型付きクライアント（`client/`）を削除しました。', why: '`GET /client` の廃止の項から、すぐ下の `client/` の削除の項を指す' },
    { anchor: 'pdf.js を別プロセスで動かすこと（次の項目で足しました）', target: 'PDF の解析を、1 件ごとに別プロセスで動かし', why: 'PDF の上限の項から、すぐ下の別プロセスの項を指す' },
  ];
  type Ref = { index: number; text: string; down: boolean; quote?: string; code?: string };
  /** text の中の位置の参照 */
  function positionalRefs(text: string): Ref[] {
    const refs: Ref[] = [];
    for (const m of text.matchAll(POS)) {
      const [whole, word, particle, count, item, quote, code] = m as unknown as string[];
      const linked = Boolean(particle || count || item);
      if (!(item || ((quote || code) && linked))) continue;
      refs.push({ index: m.index!, text: whole!, down: DOWN.includes(word!), quote, code: code?.slice(1, -1) });
    }
    return refs;
  }

  /** text の中の参照のうち、先が無いもの（位置の参照は text の中の向きの合う所、RELEASE_NOTES の参照は RELEASE_NOTES.md 全体） */
  function unresolved(name: string, text: string): string[] {
    const local = targets(text);
    const bad: string[] = [];
    for (const m of text.matchAll(NOTES_REF)) {
      if (!targets(NOTES).some((t) => plain(t.text).startsWith(plain(m[1]!)))) bad.push(`${name}:${lineAt(text, m.index)}: ${m[0]}`);
    }
    for (const ref of positionalRefs(text)) {
      const pool = local.filter((t) => (ref.down ? t.index > ref.index : t.index < ref.index));
      const entry = POSITIONAL.find((p) => {
        const at = text.indexOf(p.anchor);
        return at >= 0 && at <= ref.index && ref.index < at + p.anchor.length;
      });
      const ok = ref.quote !== undefined
        ? pool.some((t) => plain(t.text).startsWith(plain(ref.quote!)))
        : ref.code !== undefined
          ? (ref.down ? text.slice(ref.index + ref.text.length) : text.slice(0, ref.index)).includes(`\`${ref.code}\``)
          : entry !== undefined && pool.some((t) => t.text.startsWith(entry.target));
      if (!ok) bad.push(`${name}:${lineAt(text, ref.index)}: ${ref.text}${ref.quote === undefined && ref.code === undefined && !entry ? '（先を「…」で書くか、POSITIONAL に足す）' : ''}`);
    }
    return bad;
  }

  test('本文に残る部分の `](#…)`・`[名]: #…`・`href="#…"` は、残る部分のアンカーを指す', () => {
    const anchors = anchorsOf(kept);
    const links = linksOf(kept).filter((l) => l.target.startsWith('#'));
    expect(links.length).toBeGreaterThan(0);
    expect(links.filter((l) => !anchors.has(decodeURIComponent(l.target.slice(1)))).map((l) => `本文:${l.line} ${l.target}`)).toEqual([]);
    const latestAnchors = anchorsOf(latestBody);
    expect(linksOf(latestBody).filter((l) => l.target.startsWith('#') && !latestAnchors.has(decodeURIComponent(l.target.slice(1)))).map((l) => `次の版の本文:${l.line} ${l.target}`)).toEqual([]);
  });

  test('位置の参照（下・後述・以下・上記・次の項目・…）は、その向きの、残る部分の中の項目か見出しを指す', () => {
    expect(positionalRefs(kept).length).toBeGreaterThan(5);
    // 行の番号は、節の先頭からの数（本文はリンクの先だけを書き換えるので、本文と節で同じ）
    expect([...new Set([...unresolved('v5.0.0 の節', kept), ...unresolved('v5.0.0 の節', V5), ...unresolved('次の版の節', LATEST)])]).toEqual([]);
    // 表の目印は、ちょうど 1 か所に合い、「…」の無い位置の参照を含む
    const sites = positionalRefs(V5).filter((r) => r.quote === undefined && r.code === undefined);
    expect(POSITIONAL.filter((p) => {
      const at = V5.indexOf(p.anchor);
      return at < 0 || V5.indexOf(p.anchor, at + 1) >= 0 || !sites.some((r) => at <= r.index && r.index < at + p.anchor.length);
    }).map((p) => p.anchor)).toEqual([]);
  });

  test('README・docs の「RELEASE_NOTES.md の「…」」と、docs/reference.md の位置の参照（下の「…」・上の「…」）も、項目・段落の太字の書き出しか見出しと、字面で同じ', () => {
    const files = repoFiles('**/*.md').filter((f) => f !== 'RELEASE_NOTES.md');
    // docs/reference.md は位置の参照も全部（RELEASE_NOTES の行だけを見ていたので、先の無い「下の「LLM に渡る量の目安」」が漏れた）。
    // docs/ の位置の参照は、表の行・コード・一覧を指すもの（「上の「判例を要約した文」」「次の項目」）や、ディレクトリの「下の `hts`」で、見出しと比べられない
    expect(files.flatMap((file) => unresolved(file, read(file)).filter((line) => file === 'docs/reference.md' || line.includes('RELEASE_NOTES')))).toEqual([]);
    expect(positionalRefs(REFERENCE).length).toBeGreaterThan(0);
  });
});

describe('(3) docs/reference.md §2 のモジュールの表は、ツールの登録と同じ', () => {
  /** 表の行のセル（前後の | を外す） */
  const cellsOf = (line: string) => line.replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
  /** ツールの行の 1 つ目のセル: 目印（★・☆・・・*）や太字のあとの `名前` */
  const TOOL_CELL = /^(?:[★☆・*\s]|\*\*)*`([a-z_]+)`/;
  /** 「ツール名」の表の、ツール名を読めない行と、ほかの表の 1 つ目のセルの `名前`（ツールの名前なら、ツールの表に書く） */
  const unreadable: string[] = [];
  const stray: string[] = [];
  /** Module の節ごとの表の行（ツール名・節のモジュール・行が名指すモジュール・状態） */
  const rows = REFERENCE.split(/\n(?=### )/)
    .filter((s) => /^### .*Module \d+:/.test(s))
    .flatMap((section) => {
      const module = /`SORA_MODULES=(?:all,)?([a-z-]+)`/.exec(section.split('\n')[0]!)?.[1] ?? '?';
      const lines = section.split('\n');
      const out: Array<{ tool: string; module: string; status: string | undefined }> = [];
      let toolTable = false;
      for (const [i, line] of lines.entries()) {
        if (!line.startsWith('|')) {
          toolTable = false;
          continue;
        }
        const separator = (l: string | undefined) => l !== undefined && /^\|[\s:|-]+$/.test(l.trim());
        if (separator(line)) continue;
        const cells = cellsOf(line);
        if (separator(lines[i + 1])) {
          toolTable = /ツール名/.test(cells[0]!);
          continue;
        }
        const m = TOOL_CELL.exec(cells[0]!);
        if (m) out.push({ tool: m[1]!, module: /モジュールは `([a-z-]+)`/.exec(cells[0]!)?.[1] ?? module, status: /CORE|DEFERRED/.exec(`${cells[0]} ${cells[1] ?? ''}`)?.[0] });
        else if (toolTable) unreadable.push(line.slice(0, 80));
        else stray.push(...[...cells[0]!.matchAll(/`([a-z_]+)`/g)].map((n) => n[1]!));
      }
      return out;
    });

  test('「ツール名」の表の行は、どれもツール名を読める（目印・太字のあとの `名前`）。ほかの表の 1 つ目のセルにツールの名前が無い', () => {
    expect(unreadable).toEqual([]);
    expect(stray.filter((name) => name === 'search_tools' || EVERY_TOOL.has(name))).toEqual([]);
  });

  test('行のツールは、その節（行がモジュールを名指すときはそのモジュール）のツール', () => {
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.filter((r) => r.tool !== 'search_tools' && EVERY_TOOL.get(r.tool)?.category !== r.module).map((r) => `${r.tool}: 表は ${r.module}、コードは ${EVERY_TOOL.get(r.tool)?.category}`)).toEqual([]);
  });

  test('登録したツールは、どれもちょうど 1 つの表にある', () => {
    const count = (name: string) => rows.filter((r) => r.tool === name).length;
    expect([...EVERY_TOOL.keys()].filter((name) => count(name) !== 1).map((name) => `${name}: ${count(name)} 行`)).toEqual([]);
  });

  test('表の「★ CORE」「・ DEFERRED」と、§2 の初期有効・動的有効化の一覧は、既定で見えるかと同じ', () => {
    const enabled = (name: string) => name === 'search_tools' || EVERY_TOOL.get(name)?.handle.enabled === true;
    expect(rows.filter((r) => r.status && (r.status === 'CORE') !== enabled(r.tool)).map((r) => `${r.tool}: ${r.status}`)).toEqual([]);
    const list = (from: string, to: string) => {
      const block = REFERENCE.slice(REFERENCE.indexOf(from), REFERENCE.indexOf(to, REFERENCE.indexOf(from)));
      return block.split('\n').flatMap((line) => (/^ {2}- `[a-z_]+`(?:, `[a-z_]+`)+$/.test(line) ? [...line.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!) : (/^ {2}- `([a-z_]+)`/.exec(line)?.slice(1) ?? [])));
    };
    const core = list('- **初期有効 (★ CORE', '- **動的有効化');
    const deferred = list('- **動的有効化', '```');
    expect(core.toSorted()).toEqual(['search_tools', ...[...ALL_TOOLS.keys()].filter(enabled)].toSorted());
    expect(deferred.toSorted()).toEqual([...ALL_TOOLS.keys()].filter((name) => !enabled(name)).toSorted());
  });
});

describe('(4) RELEASE_NOTES の旧い環境変数の名前の表と数は、LEGACY（src/config.ts）と同じ', () => {
  /** v5 の開発中にだけあった名前（リリースしていないので、v4.2.0 からの表には載せない。v5 の節のほかの所に書いてあること） */
  const UNRELEASED = ['SORA_AUTH_LOOPBACK_NO_KEY', 'SORA_AUTH_TRUST_PROXY', 'SORA_AUTH_PROXY_HOPS'];
  const legacy = Object.entries(LEGACY).filter(([old]) => !UNRELEASED.includes(old));
  const header = V5.indexOf('| 旧名 | 新名 | 旧名だけのとき |');
  const table = V5.slice(header).split('\n').slice(2);
  const rows = table.slice(0, table.findIndex((line) => !line.startsWith('|'))).map((line) => line.split('|').map((c) => c.trim()));
  const doc = new Map(rows.flatMap((r) => [...r[1]!.matchAll(/`([A-Z0-9_]+)`/g)].map((m) => [m[1]!, { to: /^`([A-Z0-9_]+)`$/.exec(r[2]!)?.[1] ?? r[2]!, refused: r[3]!.includes('拒否') }] as const)));

  test('表の名前・新しい名前・拒否か警告かが、LEGACY と同じ', () => {
    expect(header).toBeGreaterThan(0);
    const code = Object.fromEntries(legacy.map(([old, v]) => [old, { to: v.to ?? '（廃止）', refused: v.policy === 'error' }]));
    expect(Object.fromEntries(doc)).toEqual(code);
    // 表に載せない名前は、LEGACY にあり、v5 の節のほかの所に書いてある
    expect(UNRELEASED.filter((old) => !(old in LEGACY) || doc.has(old) || !V5.includes(`\`${old}\``))).toEqual([]);
  });

  test('本文の数（旧名・名前を変えた・まとめた・廃止・拒否・警告）', () => {
    const entries = legacy.map(([, v]) => v);
    const byTarget = new Map<string, number>();
    for (const { to } of entries) if (to) byTarget.set(to, (byTarget.get(to) ?? 0) + 1);
    const merged = [...byTarget.values()].filter((n) => n > 1);
    const refused = entries.filter((v) => v.policy === 'error').length;
    const counts = /旧名 (\d+) 個のうち、(\d+) 個は名前を変え、(\d+) 個は (\d+) つの名前にまとめ、(\d+) 個は廃止しました/.exec(V5);
    const policy = /(\d+) 個(?:（[^）]*）)?は起動を拒否し、残りの (\d+) 個は警告/.exec(V5);
    expect({ counts: counts?.slice(1).map(Number), policy: policy?.slice(1).map(Number) }).toEqual({
      counts: [entries.length, byTarget.size - merged.length, merged.reduce((a, b) => a + b, 0), merged.length, entries.filter((v) => !v.to).length],
      policy: [refused, entries.length - refused],
    });
  });
});

describe('(5) 混み合いの検査（busy_catch_guard.test.ts）で「RELEASE_NOTES の例外」とした経路は、RELEASE_NOTES の例外の一覧にある', () => {
  test('例外とした理由の主語（括弧を除いた「…は」の前）が、一覧の文の字面の一部', () => {
    const marker = '結果の中で知らせる次の経路';
    const start = V5.indexOf(marker);
    expect(start).toBeGreaterThan(0);
    // 一覧の文（括弧の外の「。」まで）
    let depth = 0;
    let end = start;
    for (; end < V5.length; end++) {
      const c = V5[end]!;
      if (c === '（' || c === '(') depth++;
      else if (c === '）' || c === ')') depth--;
      else if (c === '。' && depth === 0) break;
    }
    const list = V5.slice(start, end).replaceAll('`', '');
    const file = 'src/busy_catch_guard.test.ts';
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const reasons: string[] = [];
    const visit = (node: ts.Node) => {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.includes('RELEASE_NOTES の例外')) reasons.push(node.text);
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (reasons.length === 0) throw new Error(`${file} に、RELEASE_NOTES の例外の印（文字列の中の「RELEASE_NOTES の例外」）が見つからない。印の形が変わったら、この検査を合わせる`);
    // 印の形（busy_catch_guard の許可の表の why など、どこの文字列でもよい）: 「<主語>は …（RELEASE_NOTES の例外）」。主語は一覧の字面のまま書く（`…` は外して比べる）
    const subjectOf = (reason: string) => {
      let text = reason.replaceAll('`', '');
      for (let prev = ''; prev !== text; ) [prev, text] = [text, text.replace(/（[^（）]*）|\([^()]*\)/g, '')];
      return text.split('は')[0]!.trim();
    };
    expect(reasons.filter((reason) => subjectOf(reason).length < 4 || !list.includes(subjectOf(reason))).map((reason) => `${reason}（主語「${subjectOf(reason)}」）`)).toEqual([]);
  });
});

describe('(6) リポジトリの全部の Markdown（plugins・packages も）の、リポジトリの中へのリンクとアンカー', () => {
  /** 壊れたままにする履歴のリンク（「ファイル -> 先」と、その数） */
  const HISTORY: Record<string, { count: number; reason: string }> = {
    'RELEASE_NOTES.md -> docs/rho_select.md': { count: 2, reason: 'v2.19.0 の節（同じ節が 2 回ある）の履歴。文書は rho-select の廃止（v3.0.0）で消した' },
    'RELEASE_NOTES.md -> docs/rho_select_v2_llm_handover.md': { count: 2, reason: '同上' },
    'RELEASE_NOTES.md -> docs/rho_select_v2_audit_response.md': { count: 2, reason: '同上' },
    'docs/evaluations/rakuten-travel/feasibility.md -> ../../../scripts/probe-rakuten-travel.ts': { count: 1, reason: '楽天トラベルの調査の記録。調査の CLI は、ホテル検索の廃止（2b1a97da）で消した' },
    'docs/superpowers/plans/2026-11-11-hts-release-archive.md -> ../../../README.md#-module-15-hts-release-archive-sora_modulesallhts-archive': { count: 1, reason: 'HTS の版の保存の計画の記録。機能と README の節は v5.1.0 で消した' },
  };

  test('リンクの先のファイルとアンカーがある（履歴の例外は、件数もちょうど同じ）', () => {
    const files = repoFiles('**/*.md');
    const anchors = new Map<string, Set<string>>();
    const broken = new Map<string, string[]>();
    let checked = 0;
    for (const file of files) {
      for (const { line, target } of linksOf(read(file))) {
        const repo = REPO_URL.exec(target);
        if (!repo && /^([a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;
        checked++;
        const [path, fragment] = (repo ? (repo[1] ?? '/') : target).split('#') as [string, string | undefined];
        const abs = path === '' ? join(ROOT, file) : resolve(path.startsWith('/') ? ROOT : join(ROOT, dirname(file)), decodeURIComponent(path.replace(/^\/+/, '')));
        let ok = existsSync(abs);
        if (ok && fragment && abs.endsWith('.md') && statSync(abs).isFile() && !/^L\d+/.test(fragment)) {
          if (!anchors.has(abs)) anchors.set(abs, anchorsOf(readFileSync(abs, 'utf8')));
          ok = anchors.get(abs)!.has(decodeURIComponent(fragment));
        }
        if (!ok) broken.set(`${file} -> ${target}`, [...(broken.get(`${file} -> ${target}`) ?? []), `${file}:${line}`]);
      }
    }
    expect(checked).toBeGreaterThan(200);
    const counts = Object.fromEntries([...broken].map(([key, sites]) => [key, HISTORY[key] ? sites.length : sites.join(', ')]));
    expect(counts).toEqual(Object.fromEntries(Object.entries(HISTORY).map(([key, h]) => [key, h.count])));
  });
});

describe('(7) docs/reference.md の国の情報（§3.26 の英語の要約）の数は、コードの定数と同じ', () => {
  test('取得先の数・件数の上限・時間の上限・二段の上限', () => {
    const section = REFERENCE.slice(REFERENCE.indexOf('### 3.26 '), REFERENCE.indexOf('\n### ', REFERENCE.indexOf('### 3.26 ') + 1));
    const must = (re: RegExp) => {
      const m = re.exec(section);
      if (!m) throw new Error(`文が見つからない: ${re}（文を変えたら、この検査も合わせる）`);
      return m.slice(1).map(Number);
    };
    const seconds = (ms: number | undefined) => (ms ?? NaN) / 1000;
    expect({
      pass1Providers: must(/Pass1 covers up to (\d+) providers/),
      caps: must(/bounded two-pass caps \((\d+) \+ (\d+)\)/),
      googleNews: must(/Google News country-edition RSS \([^)]*\bmax (\d+)\)/),
      wikipedia: must(/Wikipedia Current Events region bullets \([^)]*\bmax (\d+)/),
      baidu: must(/Baidu realtime hot list \([^)]*?\ba (\d+)s provider cap/),
      so360: must(/so360 query search \([^)]*?\bmax (\d+), (\d+)s cap/),
    }).toEqual({
      pass1Providers: [Math.min(defaultCountryIntelProviderIds.length, LIMITS.maxPass1Queries)],
      caps: [LIMITS.maxPass1Queries, LIMITS.maxPass2Queries],
      googleNews: [GOOGLE_NEWS_MAX_ITEMS],
      wikipedia: [WIKI_CURRENT_MAX_ITEMS],
      baidu: [seconds(createBaiduHotProvider().timeoutMs)],
      so360: [SO360_MAX_ITEMS, seconds(createSo360SearchProvider().timeoutMs)],
    });
  });
});
