import { expect, test } from 'bun:test';
import ts from 'typescript';

/**
 * 外への取得を囲む catch が、Sora の側の混み合い（ResourceBusyError）を握りつぶす・別の失敗に包むのを防ぐ検査（v5 の前の 4 回目の再監査）。
 * 取得を呼ぶ try（同じファイルの、取得を呼ぶ関数を通るものも）の catch と、取得に付けた .catch(…) は、次のどれかであること:
 * - 混み合いを扱う名前（ResourceBusyError・rethrowIfBusy・rethrowBusy・busyResponse・busyEventFields・egressBusyError）がある
 * - 受けた例外をそのまま投げ直す（最初の文が `throw e` か `if (!(e instanceof X)) throw e`、または return が無く最後の文が `throw e`）
 * - 下の ALLOWED にある（見直して、設計どおりと決めた catch）
 * 新しい catch で落ちたら、まず `if (err instanceof ResourceBusyError) throw err;` を足す。結果の中で知らせる設計なら、
 * RELEASE_NOTES.md の例外の一覧（「結果の中で知らせる次の経路」）にも書いてから ALLOWED に足す。
 */

/** 取得そのもの（と、本文の読み込み・取得を包む共通の関数）の名前 */
const UPSTREAM = ['fetch', 'fetchFn', 'fetchImpl', 'runFetch', 'readBodyWithLimit', 'readTextWithLimit', 'readJsonWithLimit', 'fetchWithSafeRedirects', 'fetchProviderResponse', 'scrapeUrl'];
const BUSY = /\b(?:ResourceBusyError|rethrowIfBusy|rethrowBusy|busyResponse|busyEventFields|egressBusyError)\b/;

/** 「ファイル 囲む関数の名前」→ 設計どおりの理由（同じ関数の中の catch は、まとめて 1 つ） */
const ALLOWED: Record<string, string> = {
  'src/enrichment.ts deliverWebhook': 'Webhook の送信の失敗は webhookSent: false で知らせる（結果は送る前に保存済み）',
  'src/mcp/tools_web.ts registerWebTools': 'MCP の isError で返す（混み合いの文のまま）',
  'src/scraper.ts scrapeTask': '大きすぎる動画・音声のファイル（RESPONSE_TOO_LARGE）のほかは投げ直す',
  'src/scraper.ts worker': '/scrape/batch は、その URL を errors に入れる（RELEASE_NOTES の例外）',
  'src/scraper.ts crawlSiteUrlCore': 'crawl の起点以外のページは warnings で知らせる（RELEASE_NOTES の例外）',
  'src/scraper.ts integratedSearchTracked': 'search_deep の結果のページは、その項目の scrapeError。scrapeTracked が混み合いを覚え、応答を共有のキャッシュに入れない（RELEASE_NOTES の例外）',
  'src/services/address_http.ts request': '住所データの構築は別プロセス（address_build_main.ts）で動き、Sora の混み合いの例外は出ない',
  'src/services/address_http.ts resolveLink': '同上（住所データの構築の別プロセス）',
  'src/services/country_intel/providers/feeds.ts run': '配信ごとに集め、あとで rethrowIfBusy で投げ直す',
  'src/services/cross_index.ts searchCrossIndex': '待つ人のいない裏の用意。混み合いは ensureCrossIndex が覚えないので、次の呼び出しで取り直す',
  'src/services/gcc.ts readItemPage': 'GCC の商品ページ（url）は warnings で知らせる（RELEASE_NOTES の例外）',
  'src/services/health.ts probeEndpoint': '外部の疎通の確認。失敗は status: error として返す（結果のデータではない）',
  'src/services/hts_archive.ts run': '起動時に始める裏の確認（呼び出した利用者がいない）。失敗は lastError に残す',
  'src/services/hts_archive.ts runCheck': '同上（HTS の版の保存の裏の確認）',
  'src/services/trade.ts checkProductCompliance': '総合判定の商品ページ（url）は warnings で知らせる（RELEASE_NOTES の例外）',
};

function nameOf(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) return node.name.getText();
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent))) return node.parent.name.getText();
  return undefined;
}

function calls(node: ts.Node, names: Set<string>): boolean {
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
    if (name && names.has(name)) return true;
  }
  return ts.forEachChild(node, (child) => calls(child, names) || undefined) ?? false;
}

/** 受けた例外 v を、そのまま投げ直すか（最初の文、または return の無い最後の文） */
function rethrows(block: ts.Block, v: string | undefined): boolean {
  if (!v) return false;
  const isThrowV = (s: ts.Statement | undefined) => !!s && ts.isThrowStatement(s) && s.expression?.getText() === v;
  const first = block.statements[0];
  if (isThrowV(first)) return true;
  if (first && ts.isIfStatement(first) && !first.elseStatement && first.expression.getText().startsWith(`!(${v} instanceof `)) {
    if (isThrowV(ts.isBlock(first.thenStatement) ? first.thenStatement.statements[0] : first.thenStatement)) return true;
  }
  const hasReturn = (n: ts.Node): boolean => ts.isReturnStatement(n) || (!ts.isFunctionLike(n) && (ts.forEachChild(n, (c) => hasReturn(c) || undefined) ?? false));
  return isThrowV(block.statements.at(-1)) && !hasReturn(block);
}

/** 取得を囲んで、混み合いを扱わない catch の一覧（「ファイル 関数名 行」） */
async function unhandledCatches(): Promise<string[]> {
  const found: string[] = [];
  for await (const file of new Bun.Glob('src/**/*.ts').scan({ cwd: `${import.meta.dir}/..` })) {
    if (/\.test\.ts$|^src\/test_fixtures\/|^src\/test_preload\.ts$/.test(file)) continue;
    const source = ts.createSourceFile(file, await Bun.file(`${import.meta.dir}/../${file}`).text(), ts.ScriptTarget.Latest, true);
    // 同じファイルの中で、取得を呼ぶ関数も取得として扱う（例: fetchGovApiJson・viaGsi・itunesResults）
    const names = new Set(UPSTREAM);
    const bodies = new Map<string, ts.Node>();
    const collect = (n: ts.Node) => {
      const name = nameOf(n);
      if (name) bodies.set(name, n);
      ts.forEachChild(n, collect);
    };
    collect(source);
    for (let grew = true; grew;) {
      grew = false;
      for (const [name, body] of bodies) {
        if (names.has(name) || !calls(body, names)) continue;
        names.add(name);
        grew = true;
      }
    }
    const owner = (n: ts.Node) => {
      for (let p: ts.Node | undefined = n; p; p = p.parent) if (nameOf(p)) return nameOf(p);
      return '(top)';
    };
    const report = (n: ts.Node) => found.push(`${file} ${owner(n)} :${source.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
    const visit = (n: ts.Node) => {
      if (ts.isTryStatement(n) && n.catchClause && calls(n.tryBlock, names)) {
        const { block, variableDeclaration } = n.catchClause;
        if (!BUSY.test(block.getText()) && !rethrows(block, variableDeclaration?.name.getText())) report(n.catchClause);
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'catch' && calls(n.expression.expression, names)) {
        const handler = n.arguments[0];
        // .catch(名前) は、その名前の関数の中身で見る
        const body = handler && ts.isIdentifier(handler) ? bodies.get(handler.text) : handler;
        const ok = !!body && (BUSY.test(body.getText())
          || ((ts.isArrowFunction(body) || ts.isFunctionExpression(body)) && ts.isBlock(body.body) && rethrows(body.body, body.parameters[0]?.name.getText())));
        if (!ok) report(n);
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return found.sort();
}

test('外への取得を囲む catch は、混み合いを握りつぶさず・包まない（見直した例外は ALLOWED）', async () => {
  const found = await unhandledCatches();
  const key = (line: string) => line.replace(/ :\d+$/, '');
  expect(found.filter((line) => !(key(line) in ALLOWED))).toEqual([]);
  // 一覧を正しく保つ: 当てはまる catch の無くなった許可は消す
  expect(Object.keys(ALLOWED).filter((allowed) => !found.some((line) => key(line) === allowed))).toEqual([]);
});
