/**
 * 文書（README・RELEASE_NOTES・docs/）に書いた数・参照・表が、コードとずれていないことを確かめる（v5 の前の 5 回目の再監査。
 * 毎回の監査で、直した所とは別の所で同じ種類のずれが見つかったので、正しい値はコード・ファイルから取り、文書の側も文の形で全部を拾う）。
 * 文を書き換えて形が変わり、拾う所が 0 になったときは、黙って通さずに落ちる。そのときは、ここの正規表現を新しい文に合わせる。
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { type ContextMeasurement, measureContext } from '../scripts/measure-context.js';
import { releaseBody } from '../scripts/release-body.js';
import { LEGACY } from './config.js';
import { createMcpServer, toolCatalogOf } from './mcp.js';
import { EXPLICIT_ONLY_MODULES } from './modules.js';

const ROOT = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const README = read('README.md');
const NOTES = read('RELEASE_NOTES.md');
/** リリースの本文になる最初の版の節 */
const V5 = NOTES.slice(0, NOTES.indexOf('\n# ') + 1);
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

/** コードの外の Markdown のリンクの先（行番号つき） */
function linksOf(md: string): Array<{ line: number; target: string }> {
  const out: Array<{ line: number; target: string }> = [];
  let fence = false;
  for (const [i, line] of md.split('\n').entries()) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    for (const m of line.replace(/``.+?``|`[^`]*`/g, '').matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) out.push({ line: i + 1, target: m[1]! });
  }
  return out;
}

const catalogOf = (modules: string[], deferTools: boolean) => toolCatalogOf(createMcpServer({ modules: modules as never, deferTools }));
/** 名前を挙げたときだけのモジュールも含めた、全部のツール（既定で見えるかも） */
const EVERY_TOOL = catalogOf(['all', ...EXPLICIT_ONLY_MODULES], true);
/** `all` のツール */
const ALL_TOOLS = catalogOf(['all'], true);

describe('(1) 文書に書いた数（文脈の大きさ・ツールの数・OpenAPI の操作の数）は、測った値と同じ', () => {
  let measured: ContextMeasurement;
  let operations: number;
  beforeAll(async () => {
    measured = await measureContext();
    const { app } = await import('./index.js');
    const doc = (await (await app.request('/openapi.json')).json()) as { paths: Record<string, Record<string, unknown>> };
    operations = Object.values(doc.paths).reduce((n, item) => n + ['get', 'post', 'put', 'delete', 'patch'].filter((m) => item[m]).length, 0);
  });

  const SOURCES: Record<string, string> = {
    'README.md': README,
    'RELEASE_NOTES.md の最初の節': V5,
    'docs/code-execution.md': read('docs/code-execution.md'),
    'glama.json': read('glama.json'),
  };
  /** 前の版の値として書いた数（場所ごと。目印はファイルの中でちょうど 1 か所に合うこと） */
  const HISTORICAL: Array<{ file: string; anchor: string; reason: string }> = [
    { file: 'docs/code-execution.md', anchor: '2026-11-11 の値は既定（14 ツール）22,273・全ツール（53 ツール）', reason: '統合の前の 2026-11-11 の測定' },
  ];

  function claims(): string[] {
    const tools = measured.allToolsList.tools;
    const core = measured.defaultToolsList.tools;
    const modules = new Set([...ALL_TOOLS.values()].map((e) => e.category)).size;
    const allowed = new Set([tools, core, core - 1, tools - core]);
    const wrong: string[] = [];
    let found = 0;
    for (const [file, text] of Object.entries(SOURCES)) {
      const skip: Array<[number, number]> = [];
      for (const h of HISTORICAL.filter((x) => x.file === file)) {
        const at = text.indexOf(h.anchor);
        if (at < 0 || text.indexOf(h.anchor, at + 1) >= 0) wrong.push(`${file}: 前の版の目印「${h.anchor}」が 1 か所に合わない`);
        else skip.push([at, at + h.anchor.length]);
      }
      const inSkip = (i: number) => skip.some(([a, b]) => i >= a && i < b);
      const check = (index: number, actual: number, expected: number | Set<number>, what: string) => {
        found++;
        if (inSkip(index)) return;
        const ok = typeof expected === 'number' ? actual === expected : expected.has(actual);
        if (!ok) wrong.push(`${file}:${lineAt(text, index)}: ${what} ${actual}（コード: ${typeof expected === 'number' ? expected : [...expected].join('・')}）`);
      };
      // モジュールごとの数（`lyrics` モジュール（歌詞全文、1 ツール））は、そのモジュールのツールの数
      const perModule = new Set<number>();
      for (const m of text.matchAll(/`([a-z-]+)` モジュール（[^）]*?(\d+) ツール）/g)) {
        const at = m.index + m[0].lastIndexOf(m[2]!);
        perModule.add(at);
        check(at, Number(m[2]), [...EVERY_TOOL.values()].filter((e) => e.category === m[1]).length, `${m[1]} のツールの数`);
      }
      for (const m of text.matchAll(/(\d+)\s*(?:個の)?(?:コア)?ツール|(\d+)\s*コア|(\d+) MCP tools/g)) {
        if (!perModule.has(m.index)) check(m.index, Number(m[1] ?? m[2] ?? m[3]), allowed, 'ツールの数');
      }
      // 「53 個を 33 個に」「14 個から 13 個」は、後ろ（いまの数）だけを比べる
      for (const m of text.matchAll(/(\d+) 個(?:から|を) (\d+) 個/g)) check(m.index + m[0].lastIndexOf(m[2]!), Number(m[2]), new Set([tools, core]), 'ツールの数');
      for (const m of text.matchAll(/(\d+)\s*(?:個の|の)(?:論理)?モジュール/g)) check(m.index, Number(m[1]), modules, '`all` のモジュールの数');
      for (const m of text.matchAll(/OpenAPI の操作の数は (\d+)/g)) check(m.index, Number(m[1]), operations, 'OpenAPI の操作の数');
    }
    if (found < 20) wrong.push(`数を書いた所が ${found} か所しか見つからない（文の形が変わったら、この検査の正規表現を合わせる）`);
    return wrong;
  }

  test('ツールの数・モジュールの数・OpenAPI の操作の数', () => {
    expect(claims()).toEqual([]);
  });

  test('scripts/measure-context.ts の値（RELEASE_NOTES の冒頭・docs/code-execution.md の表・README の概数）', () => {
    const { defaultToolsList, allToolsList, instructionsChars, searchTools } = measured;
    const docs = read('docs/code-execution.md');
    const must = (text: string, re: RegExp) => {
      const m = re.exec(text);
      if (!m) throw new Error(`文が見つからない: ${re}（文を変えたら、この検査も合わせる）`);
      return m.slice(1).map(num);
    };
    expect(must(V5, /`scripts\/measure-context\.ts` の値は、既定 ([\d,]+)・全ツール ([\d,]+)・`instructions` ([\d,]+) です/)).toEqual([
      defaultToolsList.chars,
      allToolsList.chars,
      instructionsChars,
    ]);
    expect([
      ...must(docs, /^\| 既定（\d+ ツール） \| ([\d,]+) \|$/m),
      ...must(docs, /^\| 全ツール（\d+ ツール） \| ([\d,]+) \|$/m),
      ...must(docs, /^\| `instructions` \| ([\d,]+) \|$/m),
    ]).toEqual([defaultToolsList.chars, allToolsList.chars, instructionsChars]);
    expect(must(docs, /`search_tools` の応答（クエリ「住所」）: 既定 ([\d,]+)、`names` ([\d,]+)、`summary` ([\d,]+)、`schema` ([\d,]+) 文字/)).toEqual([
      searchTools.default,
      searchTools.names,
      searchTools.summary,
      searchTools.schema,
    ]);
    // README の概数（約 N 字）は、1,000 字の中
    const [all] = must(README, /全 \d+ ツールで約 ([\d,]+) 字/);
    const [core] = must(README, /初期公開の \d+ ツールは約 ([\d,]+) 字/);
    expect({ all: Math.abs(all! - allToolsList.chars) < 1000, core: Math.abs(core! - defaultToolsList.chars) < 1000 }).toEqual({ all: true, core: true });
  });
});

describe('(2) GitHub のリリースの本文（切ったあとに残る部分）の参照', () => {
  const URL_FULL = 'https://github.com/ikenokazuki/Sora/blob/v9.9.9/RELEASE_NOTES.md';
  const body = releaseBody(NOTES, URL_FULL);
  const cut = body.lastIndexOf('\n（GitHub のリリースの本文は');
  const kept = cut < 0 ? body : body.slice(0, cut);

  /** 項目の太字の書き出しと見出し（参照の先） */
  function targets(md: string): Array<{ text: string; index: number }> {
    const out: Array<{ text: string; index: number }> = [];
    for (const m of md.matchAll(/^(?:#{1,6}\s+(.+)|\s*- (?:<a [^>]*><\/a>)?\*\*(.+?)\*\*)/gm)) out.push({ text: (m[1] ?? m[2]!).trim(), index: m.index });
    return out;
  }
  /** 「下の「…」」「上の項目の「…」」「RELEASE_NOTES.md の「…」」の形の参照 */
  const REF = /(?:([下後次上前])の(?:項目の|項の)?|RELEASE_NOTES(?:\.md)?\s*の\s*)「([^」]+)」/g;
  const plain = (s: string) => s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');

  /** text の中の参照のうち、参照の先が無いもの（位置の参照は text の中の向きの合う所、RELEASE_NOTES の参照は RELEASE_NOTES.md 全体） */
  function unresolved(name: string, text: string): string[] {
    const local = targets(text);
    const whole = targets(NOTES);
    const bad: string[] = [];
    for (const m of text.matchAll(REF)) {
      const quote = plain(m[2]!);
      const dir = m[1];
      const pool = dir === undefined ? whole : local.filter((t) => ('下後次'.includes(dir) ? t.index > m.index : t.index < m.index));
      if (!pool.some((t) => plain(t.text).startsWith(quote))) bad.push(`${name}:${lineAt(text, m.index)}: ${m[0]}`);
    }
    return bad;
  }

  test('本文に残る部分の `](#…)` は、残る部分のアンカーを指す', () => {
    const anchors = anchorsOf(kept);
    const links = linksOf(kept).filter((l) => l.target.startsWith('#'));
    expect(links.length).toBeGreaterThan(0);
    expect(links.filter((l) => !anchors.has(decodeURIComponent(l.target.slice(1)))).map((l) => `本文:${l.line} ${l.target}`)).toEqual([]);
  });

  test('「下の「…」」などの参照は、項目の太字の書き出しか見出しと、字面で同じ（位置の参照は、その向きの、残る部分の中）', () => {
    expect([...kept.matchAll(REF)].length).toBeGreaterThan(0);
    // 行の番号は、本文でも RELEASE_NOTES.md でも同じ（本文はリンクの先だけを書き換える）
    expect([...new Set([...unresolved('RELEASE_NOTES.md', kept), ...unresolved('RELEASE_NOTES.md', V5)])]).toEqual([]);
  });

  test('README・docs の「RELEASE_NOTES.md の「…」」も、項目の太字の書き出しか見出しと、字面で同じ', () => {
    const files = ['README.md', ...new Bun.Glob('docs/**/*.md').scanSync({ cwd: ROOT })];
    expect(files.flatMap((file) => unresolved(file, read(file)).filter((line) => line.includes('RELEASE_NOTES')))).toEqual([]);
  });
});

describe('(3) README §2 のモジュールの表は、ツールの登録と同じ', () => {
  /** Module の節ごとの表の行（ツール名・節のモジュール・行が名指すモジュール・状態） */
  const rows = README.split(/\n(?=### )/)
    .filter((s) => /^### .*Module \d+:/.test(s))
    .flatMap((section) => {
      const module = /`SORA_MODULES=(?:all,)?([a-z-]+)`/.exec(section.split('\n')[0]!)?.[1] ?? '?';
      return [...section.matchAll(/^\| (?:\*\*)?`([a-z_]+)`(?:\*\*)?([^|]*)\|([^|]*)\|/gm)].map((m) => ({
        tool: m[1]!,
        module: /モジュールは `([a-z-]+)`/.exec(m[2]!)?.[1] ?? module,
        status: /CORE|DEFERRED/.exec(`${m[2]} ${m[3]}`)?.[0],
      }));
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
      const block = README.slice(README.indexOf(from), README.indexOf(to, README.indexOf(from)));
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
  test('例外とした理由の主語（「…は」の前）の語が、どれも一覧の文にある', () => {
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
    const missing = reasons.flatMap((reason) => {
      const subject = reason.split('は')[0]!.replace(/（[^）]*）|\([^)]*\)/g, '').replaceAll('`', '');
      const words = subject.split(/\s+|の/).filter(Boolean);
      return words.every((w) => list.includes(w)) ? [] : [`${reason}（一覧に無い語: ${words.filter((w) => !list.includes(w)).join('・')}）`];
    });
    expect(missing).toEqual([]);
  });
});

describe('(6) README・RELEASE_NOTES・CONTRIBUTING・docs/ の、リポジトリの中へのリンクとアンカー', () => {
  /** 壊れたままにする履歴のリンク（「ファイル -> 先」と、その数） */
  const HISTORY: Record<string, { count: number; reason: string }> = {
    'RELEASE_NOTES.md -> docs/rho_select.md': { count: 2, reason: 'v2.19.0 の節（同じ節が 2 回ある）の履歴。文書は rho-select の廃止（v3.0.0）で消した' },
    'RELEASE_NOTES.md -> docs/rho_select_v2_llm_handover.md': { count: 2, reason: '同上' },
    'RELEASE_NOTES.md -> docs/rho_select_v2_audit_response.md': { count: 2, reason: '同上' },
    'docs/evaluations/rakuten-travel/feasibility.md -> ../../../scripts/probe-rakuten-travel.ts': { count: 1, reason: '楽天トラベルの調査の記録。調査の CLI は、ホテル検索の廃止（2b1a97da）で消した' },
  };

  test('リンクの先のファイルとアンカーがある（履歴の例外は、件数もちょうど同じ）', () => {
    const files = ['README.md', 'RELEASE_NOTES.md', 'CONTRIBUTING.md', ...new Bun.Glob('docs/**/*.md').scanSync({ cwd: ROOT })];
    const anchors = new Map<string, Set<string>>();
    const broken = new Map<string, string[]>();
    let checked = 0;
    for (const file of files) {
      for (const { line, target } of linksOf(read(file))) {
        if (/^([a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;
        checked++;
        const [path, fragment] = target.split('#') as [string, string | undefined];
        const abs = path === '' ? join(ROOT, file) : resolve(ROOT, dirname(file), decodeURIComponent(path));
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
