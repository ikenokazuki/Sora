import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import * as enrichment from '../enrichment.js';
import { closeDb, dbGetWatchTarget, getDb, initDatabase, setDbOpenHookForTest } from '../db.js';
import { enclosingName, project, REPO_ROOT } from '../test_fixtures/ast_calls.js';
import { installWatchSeqGuard, WATCH_SEQ_GUARD_MESSAGE } from '../test_fixtures/watch_seq_guard.js';
import { checkWatchTarget, computeContentHash, registerWatchTarget } from './watch.js';

/**
 * 種類の検査「同時の書き込みの競争」（再監査 3〜6 回目。ウォッチ）。
 * 1. 型検査器: src の SQL の文（文字列・テンプレート・連結を、定数の値を差し込んで読んだ字）のうち、watch_targets に書くものは、
 *    last_hash を書く SET（行の値の SET も）が stored_seq も書く。REPLACE INTO（生きている行の置き換え）と、差し込みが定数でない文は落とす。
 * 2. 試験の DB に、last_hash を変えるのに stored_seq を進めない書き込みを取り消す TRIGGER を置き（src/test_fixtures/watch_seq_guard.ts）、
 *    このファイルとウォッチの試験をその上で回す（SQL の書き方を問わず、実際に流れた書き込みで止まる）。
 * 3. 前回値が A（または B）のウォッチに、A・B・A のページを見る 3 つの確認を同時に走らせ、始めと終わりの並べ方を全部（90 通り × ページの割り当て 3 通り
 *    × 前回値 2 通り）試す。正しい動きの手本: 確認は終わった順に、自分より後に始めた確認がまだ保存していないときだけ保存する（後に始めた確認ほど
 *    新しいページを見ている）。保存した前回値の並びの変化の数（本物の変化）と Webhook の数が同じで、最後の前回値は最後に始めた確認のページで、
 *    そのページをもう一度確認しても変化にならない。
 * 4. 2 つのプロセスが、同じ DB の同じウォッチを続けて確認する（読んで比べて書くまでが、別のプロセスの書き込みと重ならない。TRIGGER の上で）
 */

const TENANT = 'name:watch-order';
const PAGES: Record<string, string> = { A: 'Sold out. '.repeat(5).trim(), B: 'Tickets on sale now. '.repeat(5).trim() };

let deliver: ReturnType<typeof spyOn<typeof enrichment, 'deliverWebhook'>>;
beforeAll(() => {
  closeDb();
  setDbOpenHookForTest(installWatchSeqGuard);
});
afterAll(() => {
  setDbOpenHookForTest(undefined);
  closeDb();
});
beforeEach(() => {
  closeDb();
  deliver = spyOn(enrichment, 'deliverWebhook').mockImplementation(async () => true);
});
afterEach(() => {
  deliver.mockRestore();
  closeDb();
});

// ---- 1. SQL の文 ----

/** 分からない部分の印 */
const UNKNOWN = '⟦?⟧';
/** 文字列の式を、定数（文字列の literal の型）を差し込んだ字にする。分からない部分は UNKNOWN */
function sqlText(e: ts.Expression): string {
  const p = project();
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
  if (ts.isStringLiteralLike(e)) return e.text;
  if (ts.isTemplateExpression(e)) return e.head.text + e.templateSpans.map((span) => sqlText(span.expression) + span.literal.text).join('');
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return sqlText(e.left) + sqlText(e.right);
  // 文字列の literal の合併（'domain_cookies' | 'domain_storage' など）は、候補を全部並べる（どれかが watch_targets なら、その表の文として読む）
  const values = p.stringValues(e);
  return values?.length ? values.join(' | ') : UNKNOWN;
}
const isStringish = (n: ts.Node): n is ts.Expression => ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)
  || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken && (isStringish(n.left) || isStringish(n.right)));

/** ウォッチの前回値の書き込みの決まりを破る理由（当てはまらなければ undefined） */
function watchWriteProblem(sql: string): string | undefined {
  const t = sql.replace(/\s+/g, ' ');
  if (!/\b(?:UPDATE|INSERT|REPLACE)\b/i.test(t)) return undefined;
  const unknown = t.includes(UNKNOWN);
  const relevant = /\bwatch_targets\b/i.test(t) || /\b(?:UPDATE|INTO)\s*⟦\?⟧/i.test(t) || (unknown && /\blast_hash\b/i.test(t));
  if (!relevant) return undefined;
  if (unknown) return '文の一部が定数でない（どの表・列に書くか分からない）';
  if (/\b(?:INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO\b/i.test(t)) return 'REPLACE INTO（生きている行を、確認の順番を見ずに置き換える）';
  for (const m of t.matchAll(/\bSET\b(.*?)(?=\bWHERE\b|\bRETURNING\b|\bFROM\b|$)/gi)) {
    if (/\blast_hash\b/i.test(m[1]) && !/\bstored_seq\b/i.test(m[1])) return 'SET が last_hash を書くのに stored_seq を書かない';
  }
  return undefined;
}

test('ウォッチの前回値を書く SQL は、どれも確認の順番（stored_seq）も書く（行の値の SET・定数の差し込み・連結・REPLACE も読む）', () => {
  const p = project();
  const writes: string[] = [];
  const problems: string[] = [];
  for (const file of p.files) {
    const visit = (node: ts.Node): void => {
      if (isStringish(node)) {
        const sql = sqlText(node);
        if (/\bwatch_targets\b/i.test(sql) && /\blast_hash\b/i.test(sql) && /\b(?:UPDATE|INSERT|REPLACE)\b/i.test(sql)) writes.push(`${file} ${enclosingName(node)}`);
        const problem = watchWriteProblem(sql);
        if (problem) problems.push(`${file} ${enclosingName(node)}: ${problem}: ${sql.replace(/\s+/g, ' ').slice(0, 120)}`);
        if (ts.isTemplateExpression(node)) for (const span of node.templateSpans) visit(span.expression);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(p.program.getSourceFile(`${REPO_ROOT}/${file}`)!);
  }
  expect(writes.length).toBeGreaterThanOrEqual(2);
  expect(problems).toEqual([]);
});

// ---- 2. TRIGGER ----

test('試験の DB の TRIGGER は、前回値を順番なしに書く文を、どの書き方でも取り消す（行の値の SET・差し込み・連結・REPLACE・番号を戻す）', async () => {
  const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/p', initialFetch: false });
  await checkWatchTarget(target.id, TENANT, (async () => ({ url: target.url, content: PAGES.A, contentStatus: 'ok' })) as never);
  const db = getDb();
  const table = 'watch_targets';
  const shapes = [
    'UPDATE watch_targets SET (last_hash, last_content) = (NULL, NULL) WHERE id = ?1',
    `UPDATE ${table} SET last_hash = 'x' WHERE id = ?1`,
    'UPDATE watch_targets ' + "SET last_hash = 'y' WHERE id = ?1",
    "INSERT OR REPLACE INTO watch_targets (id, tenant_id, url, created_at, last_hash) VALUES (?1, 'name:watch-order', 'https://example.com/p', 1, 'z')",
    "UPDATE watch_targets SET last_hash = 'w', stored_seq = stored_seq WHERE id = ?1",
    'UPDATE watch_targets SET stored_seq = stored_seq - 1 WHERE id = ?1',
  ];
  const passed = shapes.filter((sql) => {
    try {
      db.query(sql).run(target.id);
      return true;
    } catch (err) {
      return !String(err).includes(WATCH_SEQ_GUARD_MESSAGE);
    }
  });
  expect(passed).toEqual([]);
  expect(dbGetWatchTarget(target.id, TENANT)?.last_hash).toBe(computeContentHash(PAGES.A));
});

// ---- 3. 1 つのプロセスの中の並べ方 ----

/** 3 つの確認の始め（s）と終わり（f）の並べ方（それぞれ始めが先）。6!/2^3 = 90 通り */
function interleavings(): Array<Array<[kind: 's' | 'f', check: number]>> {
  const out: Array<Array<['s' | 'f', number]>> = [];
  const walk = (seq: Array<['s' | 'f', number]>, started: Set<number>, finished: Set<number>) => {
    if (seq.length === 6) { out.push(seq); return; }
    for (let i = 0; i < 3; i++) {
      if (!started.has(i)) walk([...seq, ['s', i]], new Set([...started, i]), finished);
      else if (!finished.has(i)) walk([...seq, ['f', i]], started, new Set([...finished, i]));
    }
  };
  walk([], new Set(), new Set());
  return out;
}

/** 手本: 終わった順に、自分より後に始めた確認がまだ保存していないときだけ保存する。保存した前回値の並び */
function expectedStored(order: Array<['s' | 'f', number]>, pages: string[], base: string): string[] {
  const ticket = new Map(order.filter(([k]) => k === 's').map(([, i], n) => [i, n + 1]));
  const stored = [base];
  let latest = 0;
  for (const [kind, i] of order) {
    if (kind !== 'f' || ticket.get(i)! <= latest) continue;
    latest = ticket.get(i)!;
    stored.push(pages[i]);
  }
  return stored;
}

test('A・B・A のページを見る 3 つの確認の、始めと終わりのどの並べ方でも、Webhook は本物の変化の数で、最後の前回値は最後に始めた確認のページ', async () => {
  const orders = interleavings();
  expect(orders).toHaveLength(90);
  const failures: string[] = [];
  for (const base of ['A', 'B']) {
    for (const pages of [['A', 'B', 'A'], ['B', 'A', 'A'], ['A', 'A', 'B']]) {
      for (const order of orders) {
        closeDb();
        const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/p', webhookUrl: 'https://hooks.example.com/x', initialFetch: false });
        await checkWatchTarget(target.id, TENANT, (async () => ({ url: target.url, content: PAGES[base], contentStatus: 'ok' })) as never);
        deliver.mockClear();
        const gates: Array<() => void> = [];
        const running: Array<Promise<unknown>> = [];
        for (const [kind, i] of order) {
          if (kind === 's') {
            const gate = new Promise<void>((resolve) => { gates[i] = resolve; });
            running[i] = checkWatchTarget(target.id, TENANT, (async () => { await gate; return { url: target.url, content: PAGES[pages[i]], contentStatus: 'ok' }; }) as never);
          } else {
            gates[i]();
            await running[i];
          }
        }
        const stored = expectedStored(order, pages, base);
        const realChanges = stored.slice(1).filter((page, n) => page !== stored[n]).length;
        const lastStarted = pages[order.filter(([k]) => k === 's').at(-1)![1]];
        const finalHash = dbGetWatchTarget(target.id, TENANT)?.last_hash;
        const webhooks = deliver.mock.calls.length;
        const next = await checkWatchTarget(target.id, TENANT, (async () => ({ url: target.url, content: PAGES[lastStarted], contentStatus: 'ok' })) as never);
        if (webhooks !== realChanges || finalHash !== computeContentHash(PAGES[lastStarted]) || next.changed) {
          failures.push(`base ${base} pages ${pages.join('')} order ${order.map(([k, i]) => k + i).join(' ')}: webhooks ${webhooks} (本物の変化 ${realChanges})、最後の前回値 ${finalHash === computeContentHash(PAGES.A) ? 'A' : 'B'}（最後に始めた確認 ${lastStarted}）、次の確認の変化 ${next.changed}`);
        }
      }
    }
  }
  expect(failures.slice(0, 10)).toEqual([]);
  expect(failures).toHaveLength(0);
});

// ---- 4. 2 つのプロセス ----

const ROUNDS = 2000;

test('2 つのプロセスが同じウォッチの確認の結果を続けて保存しても、前回値は順番どおりにだけ書かれる（読んで比べて書く取引が、別のプロセスと重ならない）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sora-watch-order-'));
  try {
    const path = join(dir, 'watch.db');
    closeDb();
    initDatabase(path);
    const { target } = await registerWatchTarget({ tenantId: TENANT, url: 'https://example.com/p', initialFetch: false });
    closeDb();
    const env = { ...process.env, NODE_ENV: 'test' };
    // 2 つのプロセスは、起動の時間の差に左右されないよう、同じ時刻に走り出す
    const startAt = String(Date.now() + 700);
    const child = (label: string) => Bun.spawn([process.execPath, join(REPO_ROOT, 'src/test_fixtures/watch_check_child.ts'), path, target.id, TENANT, label, String(ROUNDS), startAt], { env, stdout: 'pipe', stderr: 'pipe' });
    const children = [child('P'), child('Q')];
    const outputs = await Promise.all(children.map(async (c) => ({ code: await c.exited, out: (await new Response(c.stdout).text()).trim(), err: (await new Response(c.stderr).text()).trim().slice(0, 300) })));
    expect(outputs.map((o) => [o.code, o.out, o.err])).toEqual(outputs.map(() => [0, JSON.stringify({ writeFailures: 0, stored: true }), '']));
    const db = new Database(path, { readonly: true });
    try {
      const row = db.query<{ check_seq: number; stored_seq: number }, [string]>('SELECT check_seq, stored_seq FROM watch_targets WHERE id = ?').get(target.id);
      // 最後に保存した確認は、どちらかのプロセスの確認（番号は取った数まで進む）
      expect(row?.check_seq).toBeGreaterThanOrEqual(2 * ROUNDS);
      expect(row?.stored_seq).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
