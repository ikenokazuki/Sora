import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import ts from 'typescript';
import * as enrichment from '../enrichment.js';
import { closeDb, dbGetWatchTarget } from '../db.js';
import { checkWatchTarget, computeContentHash, registerWatchTarget } from './watch.js';

/**
 * 種類の検査「同時の書き込みの競争」（再監査 3〜5 回目。ウォッチ）。
 * 1. 構文木: src のどの SQL の文も、ウォッチの前回値（watch_targets の last_hash）を書くなら、確認の順番（stored_seq）も見る・書く。
 * 2. 前回値が A（または B）のウォッチに、A・B・A のページを見る 3 つの確認を同時に走らせ、始めと終わりの並べ方を全部（90 通り × ページの割り当て 3 通り
 *    × 前回値 2 通り）試す。正しい動きの手本: 確認は終わった順に、自分より後に始めた確認がまだ保存していないときだけ保存する（後に始めた確認ほど
 *    新しいページを見ている）。保存した前回値の並びの変化の数（本物の変化）と Webhook の数が同じで、最後の前回値は最後に始めた確認のページで、
 *    そのページをもう一度確認しても変化にならない
 */

const TENANT = 'name:watch-order';
const PAGES: Record<string, string> = { A: 'Sold out. '.repeat(5).trim(), B: 'Tickets on sale now. '.repeat(5).trim() };

let deliver: ReturnType<typeof spyOn<typeof enrichment, 'deliverWebhook'>>;
beforeEach(() => {
  closeDb();
  deliver = spyOn(enrichment, 'deliverWebhook').mockImplementation(async () => true);
});
afterEach(() => {
  deliver.mockRestore();
  closeDb();
});

test('ウォッチの前回値を書く SQL は、どれも確認の順番（stored_seq）を見る・書く', async () => {
  const writes: string[] = [];
  for await (const file of new Bun.Glob('src/**/*.ts').scan({ cwd: `${import.meta.dir}/../..` })) {
    if (file.endsWith('.test.ts')) continue;
    const source = ts.createSourceFile(file, await Bun.file(`${import.meta.dir}/../../${file}`).text(), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
        const sql = node.getText();
        if (/watch_targets/.test(sql) && /\blast_hash\s*=/.test(sql)) writes.push(`${file}: ${/stored_seq/.test(sql) ? 'ok' : sql.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.filter((w) => !w.endsWith(': ok'))).toEqual([]);
});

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
