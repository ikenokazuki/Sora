import { expect, test } from 'bun:test';
import ts from 'typescript';

/**
 * 外への取得を囲む catch が、Sora の側の混み合い（ResourceBusyError）を握りつぶす・別の失敗に包むのを防ぐ検査（v5 の前の 4 回目・5 回目の再監査）。
 * 取得を呼ぶ try（同じファイルの、取得を呼ぶ関数を通るものも）の catch と、取得に付けた .catch(…) は、次のどれかであること:
 * - 混み合いを扱う（`instanceof ResourceBusyError` か、混み合いの部品 BUSY_CALLS の呼び出しがある。コメントは数えない）
 * - 受けた例外をそのまま投げ直す（最初の文が `throw e`、または return が無く最後の文が `throw e`）
 * - 下の ALLOWED にある（見直して、設計どおりと決めた catch。catch ごとに、その catch の中の文の一部 anchor で 1 か所だけを指す）
 * 新しい catch で落ちたら、まず `if (err instanceof ResourceBusyError) throw err;` を足す。結果の中で知らせる設計なら、
 * RELEASE_NOTES.md の例外の一覧（「結果の中で知らせる次の経路」）にも書いてから ALLOWED に足す。
 * ファイルをまたぐ呼び出し・注入された取得・.then の第 2 引数は、ここでは見ない（振る舞いの総当たり busy_sweep.test.ts が見る）。
 */

/** 取得そのもの（と、本文の読み込み・取得を包む共通の関数）の名前 */
const UPSTREAM = ['fetch', 'fetchFn', 'fetchImpl', 'runFetch', 'readBodyWithLimit', 'readTextWithLimit', 'readJsonWithLimit', 'fetchWithSafeRedirects', 'fetchProviderResponse', 'scrapeUrl'];
/** 混み合いを扱う部品（投げ直す・429 にする・印を付ける・呼んだ側へ知らせる） */
const BUSY_CALLS = new Set(['rethrowIfBusy', 'rethrowBusy', 'busyResponse', 'busyEventFields', 'egressBusyError', 'noteBusy']);

/**
 * 見直して、設計どおりと決めた catch。at は「ファイル 囲む関数の名前」、anchor は、その catch の中の文の一部（コメントを含む。空白は 1 つに詰めて比べる）で、
 * at の中の 1 か所だけに当たること。当たらない・2 か所以上に当たる行は落ちる。中身の無い catch は、理由のコメントを書いて、それを anchor にする
 */
const ALLOWED: Array<{ at: string; anchor: string; why: string }> = [
  { at: 'src/enrichment.ts deliverWebhook', anchor: 'Error sending webhook', why: 'Webhook の送信の失敗は webhookSent: false で知らせる（結果は送る前に保存済み）' },
  { at: 'src/mcp/tools_web.ts registerWebTools', anchor: 'Scrape error:', why: 'MCP の isError で返す（混み合いの文のまま）' },
  { at: 'src/mcp/tools_web.ts registerWebTools', anchor: 'Social fetch error:', why: 'MCP の isError で返す（混み合いの文のまま）' },
  { at: 'src/scraper.ts scrapeTask', anchor: 'RESPONSE_TOO_LARGE', why: '大きすぎる動画・音声のファイル（RESPONSE_TOO_LARGE）のほかは投げ直す' },
  { at: 'src/scraper.ts worker', anchor: 'errors.push(failedItem(targetUrl, e))', why: '/scrape/batch は、その URL を errors に入れ、混み合いには errorCode・retryAfterSec を付ける（RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts crawlSiteUrlCore', anchor: 'return { item, error }', why: 'crawl の起点以外のページは warnings と errors（混み合いには errorCode・retryAfterSec）で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts integratedSearchTracked', anchor: 'scrapeError: errorMessage(e)', why: 'search_deep の結果のページは、その項目の scrapeError。scrapeTracked が混み合いを覚え、応答を共有のキャッシュに入れない（RELEASE_NOTES の例外）' },
  { at: 'src/scraper.ts integratedSearchTracked', anchor: '() => null', why: '動画のページの読み取りの失敗。その動画を除き、degraded に videos を付ける。混み合いは scrapeTracked が覚え、応答を共有のキャッシュに入れない' },
  { at: 'src/scraper.ts integratedSearchTracked', anchor: '補充の 1 件の失敗', why: '補充（予備の結果のページ）の 1 件の失敗。その項目は足さない。混み合いは scrapeTracked が覚え、応答を共有のキャッシュに入れない（結果の中の印は無い）' },
  { at: 'src/scraper.ts integratedSearchTracked', anchor: '補充失敗時は初回結果をそのまま返す', why: '同上（補充の全体）' },
  { at: 'src/scraper.ts integratedSearchTracked', anchor: '追加取得の 1 件の失敗', why: '同上（根拠が足りないときの追加取得の 1 件）' },
  { at: 'src/scraper.ts integratedSearchTracked', anchor: '追加取得の失敗', why: '同上（追加取得の全体）' },
  { at: 'src/services/address_http.ts request', anchor: 'lastError = new AddressHttpError', why: '住所データの構築は別プロセス（address_build_main.ts）で動き、Sora の混み合いの例外は出ない' },
  { at: 'src/services/address_http.ts resolveLink', anchor: '既知の直 URL に落とす', why: '同上（住所データの構築の別プロセス）' },
  { at: 'src/services/country_intel/providers/feeds.ts run', anchor: 'outcomes[index] =', why: '配信ごとに集め、あとで rethrowIfBusy で投げ直す' },
  { at: 'src/services/cross_index.ts searchCrossIndex', anchor: '() => {}', why: '待つ人のいない裏の用意。混み合いは ensureCrossIndex が覚えないので、次の呼び出しで取り直す' },
  { at: 'src/services/gcc.ts readItemPage', anchor: '商品ページを読めませんでした', why: 'GCC の商品ページ（url）は warnings で知らせる（RELEASE_NOTES の例外）' },
  { at: 'src/services/health.ts probeEndpoint', anchor: "status: 'error'", why: '外部の疎通の確認。失敗は status: error として返す（結果のデータではない）' },
  { at: 'src/services/hts_archive.ts run', anchor: 'check failed', why: '起動時に始める裏の確認（呼び出した利用者がいない）。失敗は lastError に残す' },
  { at: 'src/services/hts_archive.ts runCheck', anchor: 'index.lastError =', why: '同上（HTS の版の保存の裏の確認）' },
  { at: 'src/services/trade.ts checkProductCompliance', anchor: 'pageUnread(', why: '総合判定の商品ページ（url）は warnings で知らせる（RELEASE_NOTES の例外）' },
];

function nameOf(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) return node.name.getText();
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent))) return node.parent.name.getText();
  return undefined;
}

const calleeName = (node: ts.CallExpression) => (ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined);

function calls(node: ts.Node, names: Set<string>): boolean {
  if (ts.isCallExpression(node)) {
    const name = calleeName(node);
    if (name && names.has(name)) return true;
  }
  return ts.forEachChild(node, (child) => calls(child, names) || undefined) ?? false;
}

/** 混み合いを扱うか（構文木で見るので、コメント・文字列の中の名前は数えない） */
function handlesBusy(node: ts.Node): boolean {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && ts.isIdentifier(node.right) && node.right.text === 'ResourceBusyError') return true;
  if (ts.isCallExpression(node) && BUSY_CALLS.has(calleeName(node) ?? '')) return true;
  return ts.forEachChild(node, (child) => handlesBusy(child) || undefined) ?? false;
}

/** ResourceBusyError がその型でもある名前（instanceof で除いても、混み合いを除いたことにならない） */
const BUSY_ANCESTORS = new Set(['Error', 'Object']);

/**
 * 受けた例外 v を、そのまま投げ直すか（最初の文、または return の無い最後の文）。最初の文が `if (!(v instanceof X)) throw v` なら、
 * X が ResourceBusyError の祖先（Error など）でないときだけ（混み合いは X でないので投げ直される）
 */
function rethrows(block: ts.Block, v: string | undefined): boolean {
  if (!v) return false;
  const isThrowV = (s: ts.Statement | undefined) => !!s && ts.isThrowStatement(s) && s.expression?.getText() === v;
  const first = block.statements[0];
  if (isThrowV(first)) return true;
  const guard = first && ts.isIfStatement(first) && !first.elseStatement && /^!\((\w+) instanceof (\w+)\)$/.exec(first.expression.getText());
  if (guard && guard[1] === v && !BUSY_ANCESTORS.has(guard[2] as string)) {
    if (isThrowV(ts.isBlock(first.thenStatement) ? first.thenStatement.statements[0] : first.thenStatement)) return true;
  }
  const hasReturn = (n: ts.Node): boolean => ts.isReturnStatement(n) || (!ts.isFunctionLike(n) && (ts.forEachChild(n, (c) => hasReturn(c) || undefined) ?? false));
  return isThrowV(block.statements.at(-1)) && !hasReturn(block);
}

const squash = (text: string) => text.replace(/\s+/g, ' ');

interface Site { at: string; line: number; code: string }

/** 取得を囲んで、混み合いを扱わない catch の一覧（at・行・catch の中身の文。コメントを含む） */
async function unhandledCatches(root = `${import.meta.dir}/..`, pattern = 'src/**/*.ts'): Promise<Site[]> {
  const found: Site[] = [];
  for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) {
    if (/\.test\.ts$|^src\/test_fixtures\/|^src\/test_preload\.ts$/.test(file)) continue;
    const source = ts.createSourceFile(file, await Bun.file(`${root}/${file}`).text(), ts.ScriptTarget.Latest, true);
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
    const report = (n: ts.Node, body: ts.Node) => found.push({
      at: `${file} ${owner(n)}`,
      line: source.getLineAndCharacterOfPosition(n.getStart()).line + 1,
      code: squash(body.getText()),
    });
    const visit = (n: ts.Node) => {
      if (ts.isTryStatement(n) && n.catchClause && calls(n.tryBlock, names)) {
        const { block, variableDeclaration } = n.catchClause;
        if (!handlesBusy(block) && !rethrows(block, variableDeclaration?.name.getText())) report(n.catchClause, block);
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'catch' && calls(n.expression.expression, names)) {
        const handler = n.arguments[0];
        // .catch(名前) は、その名前の関数の中身で見る
        const body = handler && ts.isIdentifier(handler) ? bodies.get(handler.text) : handler;
        const ok = !!body && (handlesBusy(body)
          || ((ts.isArrowFunction(body) || ts.isFunctionExpression(body)) && ts.isBlock(body.body) && rethrows(body.body, body.parameters[0]?.name.getText())));
        if (!ok) report(n, body ?? n);
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return found.sort((a, b) => a.at.localeCompare(b.at) || a.line - b.line);
}

/** 許可に当たらない catch と、1 か所だけに当たらない許可 */
function judge(found: Site[], allowedList = ALLOWED): { unallowed: string[]; badEntries: string[] } {
  const hits = (entry: (typeof ALLOWED)[number]) => found.filter((site) => site.at === entry.at && site.code.includes(squash(entry.anchor)));
  const allowed = new Set(allowedList.flatMap((entry) => (hits(entry).length === 1 ? hits(entry) : [])));
  return {
    unallowed: found.filter((site) => !allowed.has(site)).map((site) => `${site.at} :${site.line}`),
    badEntries: allowedList.filter((entry) => hits(entry).length !== 1).map((entry) => `${entry.at} 「${entry.anchor}」: ${hits(entry).length} か所`),
  };
}

test('外への取得を囲む catch は、混み合いを握りつぶさず・包まない（見直した例外は ALLOWED。catch ごと）', async () => {
  const found = await unhandledCatches();
  const { unallowed, badEntries } = judge(found);
  expect(unallowed.map((line) => `${line} ${found.find((site) => line === `${site.at} :${site.line}`)?.code.slice(0, 120)}`)).toEqual([]);
  // 一覧を正しく保つ: 当たる catch の無くなった許可・2 か所以上に当たる許可は直す
  expect(badEntries).toEqual([]);
});

test('検査そのもの: コメントの中の名前・ほかの型の instanceof では通らず、許可の 1 行は 1 か所だけを覆う', async () => {
  const found = await unhandledCatches(`${import.meta.dir}/test_fixtures/busy_catch_guard`);
  // comment: コメントに ResourceBusyError と書いただけ。otherType: Error の instanceof で投げ直す。handled: 混み合いを投げ直す（報告しない）
  expect(found.map((site) => `${site.at} :${site.line}`)).toEqual(['src/canary.ts comment :5', 'src/canary.ts otherType :14', 'src/canary.ts twoCatches :23', 'src/canary.ts twoCatches :28']);
  const one = { at: 'src/canary.ts twoCatches', anchor: "'fallback a'", why: '試験' };
  const both = { at: 'src/canary.ts twoCatches', anchor: 'fallback', why: '試験' };
  expect(judge(found, [one]).unallowed).toEqual(['src/canary.ts comment :5', 'src/canary.ts otherType :14', 'src/canary.ts twoCatches :28']);
  // 2 か所に当たる許可は、どちらも覆わず、許可の誤りとして落ちる
  expect(judge(found, [both])).toEqual({
    unallowed: ['src/canary.ts comment :5', 'src/canary.ts otherType :14', 'src/canary.ts twoCatches :23', 'src/canary.ts twoCatches :28'],
    badEntries: ['src/canary.ts twoCatches 「fallback」: 2 か所'],
  });
});
