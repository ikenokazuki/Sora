import { describe, expect, test } from 'bun:test';
import ts from 'typescript';
import { SEARCH_CACHE_SCOPE } from './test_fixtures/cache_scope_search.js';
import { DATA_CACHE_SWEEP_SCOPE } from './test_fixtures/data_cache_scope.js';

/**
 * 共有のキャッシュへの書き込み（setToCache・setToTenantCache・dbSetCache）は、どれも、上流の失敗のあとに失敗の結果を返し続けないことを
 * 確かめる 2 つの検査（データの側 src/data_cache_failure_sweep.test.ts、検索・取得・メディアの側 src/cache_failure_sweep.test.ts）の
 * どちらかの範囲に入る（v5 の前の 5 回目の再監査）。範囲の外に新しい書き込みを足したら、ここで落ちる（どちらかの範囲と表に足す）。
 */

const WRITERS = new Set(['setToCache', 'setToTenantCache', 'dbSetCache']);

/** 範囲の外でよい書き込み（「ファイル 囲む関数」）。書き込みの関数そのもの（呼ぶ側が範囲で確かめられる） */
const HELPERS: Record<string, string> = {
  'src/cache.ts setToCache': 'setToCache の中身（メモリに入れたあと、SQLite へ保存する）。呼ぶ側が範囲で確かめられる',
  'src/security/tenant_cache.ts setToTenantCache': 'setToTenantCache の中身（利用者ごとの鍵にして setToCache を呼ぶ）。呼ぶ側が範囲で確かめられる',
};

function nameOf(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) return node.name.getText();
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent))) return node.parent.name.getText();
  return undefined;
}
function ownerName(n: ts.Node): string {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    const name = nameOf(p);
    if (name) return name;
  }
  return '(top)';
}

/** src の中（試験・試験の部品を除く）の書き込みの場所（「ファイル 囲む関数」） */
async function cacheWriteSites(): Promise<string[]> {
  const sites: string[] = [];
  for await (const file of new Bun.Glob('src/**/*.ts').scan({ cwd: `${import.meta.dir}/..` })) {
    if (/\.test\.ts$|^src\/test_fixtures\//.test(file)) continue;
    const text = await Bun.file(`${import.meta.dir}/../${file}`).text();
    if (![...WRITERS].some((w) => text.includes(w + '('))) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && WRITERS.has(n.expression.text)) sites.push(`${file} ${ownerName(n)}`);
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return sites.sort();
}

const inScope = (file: string, scope: readonly string[]) => scope.some((prefix) => file.startsWith(prefix));

describe('共有のキャッシュへの書き込みは、どれも失敗のキャッシュの検査のどちらかの範囲に入る', () => {
  test('範囲の外の書き込みが無い（書き込みの関数そのものを除く）', async () => {
    const sites = await cacheWriteSites();
    expect(sites.length).toBeGreaterThan(20);
    const outside = sites.filter((site) => {
      const file = site.split(' ')[0] as string;
      return !inScope(file, DATA_CACHE_SWEEP_SCOPE) && !inScope(file, SEARCH_CACHE_SCOPE) && !(site in HELPERS);
    });
    expect(outside).toEqual([]);
  });

  test('除外はちょうど 1 つの場所に当たる（使われない除外を残さない）', async () => {
    const sites = await cacheWriteSites();
    const counts = Object.keys(HELPERS).map((key) => [key, sites.filter((site) => site === key).length] as const);
    expect(counts.filter(([, n]) => n !== 1)).toEqual([]);
  });

  test('2 つの範囲は重ならない（1 つのファイルは 1 つの検査が受け持つ）', () => {
    const both = DATA_CACHE_SWEEP_SCOPE.filter((a) => SEARCH_CACHE_SCOPE.some((b) => a.startsWith(b) || b.startsWith(a)));
    expect(both).toEqual([]);
  });
});
