import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import ts from 'typescript';
import { BrowserDeadlineError } from '../browser_deadline.js';
import { AccessDeniedError, BlockedDestinationError } from '../errors.js';
import { BodyTimeoutError } from '../net/safe_transport.js';
import * as scraper from '../scraper.js';
import { project, REPO_ROOT } from '../test_fixtures/ast_calls.js';
import { browserRoutes } from './browser.js';
import { scrapeRoutes } from './scrape.js';

/**
 * 種類の検査「REST の誤りのコードを、誤りの文から探して決める」（v5 の前の 6 回目の再監査 B N6）。
 * 誤りの文には呼び出し側の URL が入るので、URL のパスに語（permission・timeout・Forbidden など）を置くだけで、つながらないだけの失敗が
 * 403（やり直し不可）や 408 になっていた。REST のコードは、例外の種類で決める（failureClass）。
 * 検査: src/routes の中で、誤りの文（errorMessage(…)・x.message・String(…)、それを入れた変数）を、文字列の検索（includes・startsWith・match・
 * 正規表現の test/exec など）にかける場所を、型検査器で全部数え、無いことを求める（変数・関数の引数に入れて渡したものも、2 段まで）。
 * 数えないもの: src/routes の外（取得・ブラウザの中の文の検査。puppeteer の誤りは種類が無いので net::ERR_* を文から読む）、
 * src/routes の外の関数に文を渡して、そこで検索するもの、3 段より深い受け渡し
 */

const SEARCH = new Set(['includes', 'startsWith', 'endsWith', 'match', 'matchAll', 'search', 'indexOf', 'lastIndexOf']);

test('src/routes は、誤りの文を検索して REST のコードを決めない', () => {
  const p = project();
  const found: string[] = [];
  const errorMessageDecls = new Set(p.references({ file: 'src/errors.ts', name: 'errorMessage' }).map((s) => s.node));
  /** 関数 fn を呼ぶ式（src/routes の中。名前で呼ぶもの） */
  const routeCalls: ts.CallExpression[] = [];
  for (const file of p.files.filter((f) => f.startsWith('src/routes/'))) {
    const collect = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) routeCalls.push(n);
      ts.forEachChild(n, collect);
    };
    collect(p.program.getSourceFile(`${REPO_ROOT}/${file}`)!);
  }
  const callsOf = (fn: ts.SignatureDeclaration) =>
    routeCalls.filter((call) => {
      const decl = p.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression)?.valueDeclaration;
      return decl === fn || (!!decl && ts.isVariableDeclaration(decl) && decl.initializer === fn);
    });
  for (const file of p.files.filter((f) => f.startsWith('src/routes/'))) {
    const sf = p.program.getSourceFile(`${REPO_ROOT}/${file}`);
    if (!sf) continue;
    /** 誤りの文か（errorMessage(…)・x.message・String(…)・それを入れた変数。|| ?? 三項・テンプレートの中も） */
    const tainted = (e: ts.Node, depth = 0): boolean => {
      if (depth > 2) return false;
      if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) return tainted(e.expression, depth);
      if (ts.isBinaryExpression(e)) return tainted(e.left, depth) || tainted(e.right, depth);
      if (ts.isConditionalExpression(e)) return tainted(e.whenTrue, depth) || tainted(e.whenFalse, depth);
      if (ts.isTemplateExpression(e)) return e.templateSpans.some((span) => tainted(span.expression, depth));
      if (ts.isCallExpression(e)) {
        if (errorMessageDecls.has(e)) return true;
        if (ts.isIdentifier(e.expression) && e.expression.text === 'String') return true;
        if (ts.isPropertyAccessExpression(e.expression) && ['toLowerCase', 'toUpperCase', 'trim', 'slice'].includes(e.expression.name.text)) return tainted(e.expression.expression, depth);
        return false;
      }
      if ((ts.isPropertyAccessExpression(e) || ts.isPropertyAccessChain(e)) && e.name.text === 'message') return true;
      if (ts.isIdentifier(e)) {
        const decl = p.checker.getSymbolAtLocation(e)?.valueDeclaration;
        if (decl && ts.isVariableDeclaration(decl)) return !!decl.initializer && tainted(decl.initializer, depth + 1);
        // 引数: 同じ組のどこかの呼び出しが、その位置に誤りの文を渡している
        if (decl && ts.isParameter(decl) && ts.isFunctionLike(decl.parent)) {
          const fn = decl.parent;
          const index = fn.parameters.indexOf(decl);
          return callsOf(fn).some((call) => call.arguments[index] !== undefined && tainted(call.arguments[index], depth + 1));
        }
      }
      return false;
    };
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const name = n.expression.name.text;
        const hit = (SEARCH.has(name) && tainted(n.expression.expression)) || ((name === 'test' || name === 'exec') && n.arguments[0] !== undefined && tainted(n.arguments[0]));
        if (hit) found.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} ${n.getText(sf).replace(/\s+/g, ' ').slice(0, 80)}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  expect(found).toEqual([]);
});

/** 以前の分類が探していた語。どれも、URL のパスに置ける */
const KEYWORDS = ['Forbidden', 'permission', 'private or blocked', '遮断', 'セキュリティ上の理由', 'DNS Rebinding', 'timeout', 'タイムアウト', 'timed out'];
/** つながらないだけの失敗の文（呼び出し側の URL が入る） */
const refusedWith = (keyword: string) => new Error(`ブラウザでページを開けませんでした（net::ERR_CONNECTION_REFUSED）: http://127.0.0.1:9/${keyword}`);
const TYPED: Array<[string, Error, { code: string; status: number; retryable: boolean }]> = [
  ['断った宛先', new BlockedDestinationError('遮断されました: 10.0.0.1'), { code: 'SSRF_BLOCKED', status: 403, retryable: false }],
  ['権限が無い', new AccessDeniedError('Forbidden: You do not have permission to access this browser session'), { code: 'FORBIDDEN', status: 403, retryable: false }],
  ['puppeteer・fetch の時間切れ', Object.assign(new Error('Navigation timeout of 1 ms exceeded'), { name: 'TimeoutError' }), { code: 'TIMEOUT', status: 408, retryable: true }],
  ['本文の読み込みの時間切れ', new BodyTimeoutError('本文の読み込みがタイムアウトしました'), { code: 'TIMEOUT', status: 408, retryable: true }],
  ['ブラウザの全体の時間切れ', new BrowserDeadlineError(1000), { code: 'TIMEOUT', status: 408, retryable: true }],
];

describe('REST の誤りのコードは、例外の種類で決まり、URL のパスの語では変わらない', () => {
  const app = new Hono().route('/', scrapeRoutes).route('/', browserRoutes);
  const spies: Array<{ mockRestore(): void }> = [];
  let failure: Error = new Error('x');
  beforeEach(() => {
    const reject = () => Promise.reject(failure);
    spies.push(spyOn(scraper, 'scrapeUrl').mockImplementation(reject), spyOn(scraper, 'mapSiteUrl').mockImplementation(reject), spyOn(scraper, 'crawlSiteUrl').mockImplementation(reject));
    spies.push(spyOn(scraper, 'scrapeBatchUrls').mockImplementation(reject), spyOn(scraper, 'executeBrowserActions').mockImplementation(reject));
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  /** 入口（REST の経路）ごとの、ふつうの失敗のコード */
  const ROUTES: Array<[string, unknown, string]> = [
    ['/browser/action', { url: 'http://127.0.0.1:9/' }, 'BROWSER_ERROR'],
    ['/scrape', { url: 'http://127.0.0.1:9/', mode: 'fast' }, 'SCRAPE_ERROR'],
    ['/map', { url: 'http://127.0.0.1:9/' }, 'MAP_ERROR'],
    ['/crawl', { url: 'http://127.0.0.1:9/' }, 'CRAWL_ERROR'],
  ];
  const call = async (path: string, body: unknown) => {
    const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const json = (await res.json()) as { code?: string; retryable?: boolean };
    return { code: json.code, status: res.status, retryable: json.retryable };
  };

  test('つながらないだけの失敗は、URL のパスにどの語があっても、500・やり直せる', async () => {
    const wrong: string[] = [];
    for (const [path, body, code] of ROUTES) {
      for (const keyword of KEYWORDS) {
        failure = refusedWith(keyword);
        const got = await call(path, body);
        if (got.code !== code || got.status !== 500 || got.retryable !== true) wrong.push(`${path} ${keyword}: ${JSON.stringify(got)}`);
      }
    }
    failure = refusedWith('Forbidden/permission/timeout');
    const batch = await call('/scrape/batch', { urls: ['http://127.0.0.1:9/'] });
    if (batch.code !== 'BATCH_SCRAPE_ERROR' || batch.status !== 500) wrong.push(`/scrape/batch: ${JSON.stringify(batch)}`);
    expect(wrong).toEqual([]);
  });

  test('断った宛先・権限が無い・時間切れは、種類で 403・408', async () => {
    const wrong: string[] = [];
    for (const [path, body] of ROUTES) {
      for (const [what, error, want] of TYPED) {
        failure = error;
        const got = await call(path, body);
        if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${path} ${what}: ${JSON.stringify(got)}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

// 本物の経路（REST → scrapeUrl → 静的な取得）。閉じたポートの URL のパスに語を置く
describe('本物の経路: /scrape（mode: "fast"）がつながらない URL', () => {
  const prev = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  let closed = '';
  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') });
    closed = `http://127.0.0.1:${server.port}`;
    server.stop(true);
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prev;
  });

  test('パスに Forbidden・permission・timeout があっても、500 SCRAPE_ERROR・やり直せる', async () => {
    const app = new Hono().route('/', scrapeRoutes);
    const res = await app.request('/scrape', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: `${closed}/Forbidden/permission/timeout`, mode: 'fast', noCache: true }) });
    const body = (await res.json()) as { code?: string; retryable?: boolean };
    expect([res.status, body.code, body.retryable]).toEqual([500, 'SCRAPE_ERROR', true]);
  });
});
