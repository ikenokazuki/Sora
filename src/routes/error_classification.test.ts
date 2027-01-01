import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import dns from 'node:dns';
import { relative } from 'node:path';
import { Hono } from 'hono';
import { TimeoutError as PuppeteerTimeoutError } from 'puppeteer-core';
import ts from 'typescript';
import { BrowserDeadlineError, browserDeadlineSettings } from '../browser_deadline.js';
import { closeSharedBrowser, resolveChromiumPath } from '../browser_engine.js';
import { BrowserHttpError } from '../browser_stealth.js';
import { clearCache } from '../cache.js';
import { AccessDeniedError, BlockedDestinationError, ResourceBusyError } from '../errors.js';
import * as htmlConvert from '../html_convert.js';
import { ConvertLimitError } from '../html_convert.js';
import * as httpFetcher from '../http_fetcher.js';
import { fetchWithSafeRedirects } from '../http_fetcher.js';
import { app } from '../index.js';
import { clearDnsValidationCache, validateHostIpDns } from '../net/precheck.js';
import { BodyTimeoutError } from '../net/safe_transport.js';
import * as pdf from '../pdf.js';
import { PdfParseLimitError } from '../pdf.js';
import { startupProbePdf } from '../pdf_probe.js';
import { clearYahooSearchCache } from '../retrieval/yahoo_cache.js';
import * as scraper from '../scraper.js';
import * as tracking from '../services/tracking/index.js';
import { trackingPageUrl } from '../services/tracking/page.js';
import * as yahoo from '../services/yahoo.js';
import { project, REPO_ROOT } from '../test_fixtures/ast_calls.js';
import { withEnv } from '../test_fixtures/env.js';
import { within } from '../test_fixtures/wait.js';
import { browserRoutes } from './browser.js';
import { mediaRoutes } from './media.js';
import { scrapeRoutes } from './scrape.js';
import * as utils from './utils.js';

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
const TIMEOUT = { code: 'TIMEOUT', status: 408, retryable: true } as const;
/** 誤りの種類ごとの、REST の答え（'fallback' は、その経路のふつうの失敗: 500・やり直せる）。時間切れの誤りは、本物の部品が作るもの（名前を真似た物は使わない） */
const typed = (real: { timeout: unknown; abort: unknown }): Array<[string, unknown, { code: string; status: number; retryable: boolean } | 'fallback']> => [
  ['断った宛先', new BlockedDestinationError('遮断されました: 10.0.0.1'), { code: 'SSRF_BLOCKED', status: 403, retryable: false }],
  ['権限が無い', new AccessDeniedError('Forbidden: You do not have permission to access this browser session'), { code: 'FORBIDDEN', status: 403, retryable: false }],
  ['puppeteer の時間切れ', new PuppeteerTimeoutError('Navigation timeout of 1 ms exceeded'), TIMEOUT],
  ['静的な取得の時間切れ（wreq-js が止めた本物）', real.timeout, TIMEOUT],
  ['静的な取得の、呼び出し側の中止（wreq-js が止めた本物）', real.abort, 'fallback'],
  ['本文の読み込みの時間切れ', new BodyTimeoutError('本文の読み込みがタイムアウトしました'), TIMEOUT],
  ['ブラウザの全体の時間切れ', new BrowserDeadlineError(1000), TIMEOUT],
  ['PDF の解析の時間の上限', new PdfParseLimitError('PDF の解析がタイムアウトしました', 'time'), TIMEOUT],
  ['PDF の解析のメモリの上限', new PdfParseLimitError('PDF の解析が中止されました', 'memory'), 'fallback'],
  ['ページの変換の時間の上限', new ConvertLimitError('ページの変換がタイムアウトしました', 'time'), TIMEOUT],
  ['ページの変換のメモリの上限', new ConvertLimitError('ページの変換が中止されました', 'memory'), 'fallback'],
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

  test('断った宛先・権限が無い・時間切れは、種類で 403・408（呼び出し側の中止・時間でない上限は、ふつうの失敗）', async () => {
    // 静的な取得の本物の誤り（返事をしない 127.0.0.1 のサーバーへ、wreq-js で取る）: 時間切れと、呼び出し側の中止
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise<Response>(() => {}) });
    const prev = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    let real: { timeout: unknown; abort: unknown };
    try {
      const url = `http://127.0.0.1:${server.port}/`;
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 100);
      real = {
        timeout: await within(10_000, fetchWithSafeRedirects(url, 100).then(() => undefined, (e: unknown) => e)),
        abort: await within(10_000, fetchWithSafeRedirects(url, 30_000, 0, undefined, undefined, undefined, stop.signal).then(() => undefined, (e: unknown) => e)),
      };
    } finally {
      server.stop(true);
      if (prev === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
      else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prev;
    }
    const wrong: string[] = [];
    for (const [path, body, fallbackCode] of ROUTES) {
      for (const [what, error, want] of typed(real)) {
        failure = error as Error;
        const got = await call(path, body);
        const expected = want === 'fallback' ? { code: fallbackCode, status: 500, retryable: true } : want;
        if (JSON.stringify(got) !== JSON.stringify(expected)) wrong.push(`${path} ${what}: ${JSON.stringify(got)}`);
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

// ---- 時間切れは REST で 408（v5 の前の 7 回目の再監査 E 1・B M4・F F7-1）----
/**
 * 6 回目の分類（種類で決める）は、時間切れを名前 TimeoutError でしか見ず、試験も名前を真似た誤りを使っていたので、本物の時間切れ（wreq-js が AbortError に
 * 替えて投げる静的な取得の timeoutMs・PDF の解析と、ページの変換の別プロセスの時間の上限）が、文書の 408 でなく 500 になっていた。
 * ここでは、本物の経路（REST → scrapeUrl → 127.0.0.1 のサーバー・本物の別プロセス・本物の Chromium）で時間切れを起こし、REST の答えと、分類に渡った誤りの種類を見る。
 * 上限の値だけを小さくする（別プロセスの時間の上限は 1 ミリ秒・ブラウザの猶予は 0.5 秒。ページを開く時間〔timeoutMs〕は、負荷のある機械でも足りる 3 秒）
 */
const chromePath = resolveChromiumPath();
interface RealTimeout {
  what: string;
  /** 分類（failureClass）に渡る誤りの種類（クラスの名前。DOMException は name） */
  produces: string;
  path: '/scrape' | '/scrape/stream';
  body: (base: string) => Record<string, unknown>;
  /** 上限を小さくする（戻す関数を返す） */
  tighten?: () => () => void;
  skip?: boolean;
}
const REAL_TIMEOUTS: RealTimeout[] = [
  { what: '静的な取得のヘッダーの待ち（timeoutMs）', produces: 'TimeoutError', path: '/scrape', body: (b) => ({ url: `${b}/hang`, mode: 'fast', timeoutMs: 300 }) },
  { what: '静的な取得のヘッダーの待ち（auto）', produces: 'TimeoutError', path: '/scrape', body: (b) => ({ url: `${b}/hang`, mode: 'auto', timeoutMs: 300 }) },
  { what: '静的な取得のヘッダーの待ち（stream）', produces: 'TimeoutError', path: '/scrape/stream', body: (b) => ({ url: `${b}/hang`, mode: 'fast', timeoutMs: 300 }) },
  { what: '静的な取得の本文の読み込み（timeoutMs）', produces: 'BodyTimeoutError', path: '/scrape', body: (b) => ({ url: `${b}/stall`, mode: 'fast', timeoutMs: 300 }) },
  {
    what: 'PDF の解析の別プロセスの時間の上限',
    produces: 'PdfParseLimitError',
    path: '/scrape',
    body: (b) => ({ url: `${b}/doc.pdf`, mode: 'fast' }),
    tighten: () => {
      const real = pdf.pdfChildLimits;
      const spy = spyOn(pdf, 'pdfChildLimits').mockImplementation((overrides) => ({ ...real(overrides), hardMs: 1 }));
      return () => spy.mockRestore();
    },
  },
  {
    what: 'ページの変換の別プロセスの時間の上限',
    produces: 'ConvertLimitError',
    path: '/scrape',
    body: (b) => ({ url: `${b}/big`, mode: 'fast' }),
    tighten: () => {
      const real = htmlConvert.convertChildLimits;
      const spy = spyOn(htmlConvert, 'convertChildLimits').mockImplementation((overrides) => ({ ...real(overrides), hardMs: 1 }));
      return () => spy.mockRestore();
    },
  },
  {
    what: 'ブラウザの全体の時間（timeoutMs と猶予）',
    produces: 'BrowserDeadlineError',
    path: '/scrape',
    body: (b) => ({ url: `${b}/busy`, mode: 'browser', timeoutMs: 3000 }),
    tighten: () => {
      const prev = browserDeadlineSettings.graceMs;
      browserDeadlineSettings.graceMs = 500;
      return () => { browserDeadlineSettings.graceMs = prev; };
    },
    skip: !chromePath,
  },
];

describe('本物の経路: 時間切れは REST で 408 TIMEOUT・やり直せる', () => {
  const prevAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let usedBrowser = false;
  let warn: { mockRestore(): void } | undefined;
  // 止めた別プロセスの記録（運用者向けの警告）は、試験の出力に出さない
  beforeEach(() => { warn = spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => warn?.mockRestore());
  beforeAll(() => {
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    const html = (body: string) => new Response(`<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        // ヘッダーを返さない
        if (path === '/hang') return new Promise<Response>(() => {});
        // ヘッダーと最初の塊のあと、本文が止まる
        if (path === '/stall') return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('<html><body>')) }), { headers: { 'content-type': 'text/html' } });
        if (path === '/doc.pdf') return new Response(startupProbePdf() as Uint8Array<ArrayBuffer>, { headers: { 'content-type': 'application/pdf' } });
        // standard でも別プロセスで変換する、要素が 1 万を超えるページ
        if (path === '/big') return html('<p>x</p>'.repeat(htmlConvert.STANDARD_CHILD_MIN_TAGS + 1));
        // 読み込みのあとに JavaScript が回り続ける（ページを読む呼び出しが返らない）
        return html('<p>busy</p><script>addEventListener("load",()=>setTimeout(()=>{for(;;){}},50))</script>');
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    server.stop(true);
    if (prevAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prevAllow;
    if (usedBrowser) await within(10_000, closeSharedBrowser()).catch(() => {});
  });

  for (const row of REAL_TIMEOUTS) {
    test.skipIf(!!row.skip)(`${row.what}: ${row.produces} → 408`, async () => {
      const seen: unknown[] = [];
      const realFailureClass = utils.failureClass;
      const spy = spyOn(utils, 'failureClass').mockImplementation((err) => {
        seen.push(err);
        return realFailureClass(err);
      });
      let loosen: (() => void) | undefined;
      try {
        loosen = row.tighten?.();
        if (row.body(base).mode === 'browser') usedBrowser = true;
        const app = new Hono().route('/', scrapeRoutes);
        const res = await within(20_000, Promise.resolve(app.request(row.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...row.body(base), noCache: true }) })));
        const text = await within(20_000, res.text());
        // stream は、200 のあとの error の事象
        const json = JSON.parse(row.path === '/scrape/stream' ? (/event: error\ndata: (.*)/.exec(text)?.[1] ?? '{}') : text) as { code?: string; status?: number; retryable?: boolean };
        const status = row.path === '/scrape/stream' ? json.status : res.status;
        const kinds = seen.map((e) => (e instanceof DOMException ? e.name : (e as object | null)?.constructor?.name));
        expect({ status, code: json.code, retryable: json.retryable, kinds }).toEqual({ status: 408, code: 'TIMEOUT', retryable: true, kinds: [row.produces] });
      } finally {
        loosen?.();
        spy.mockRestore();
      }
    }, 40_000);
  }
});

/**
 * 時間・期限の理由を持つ、src の export した Error の派生（名前に Timeout・Deadline があるか、欄 reason の型に 'time'・'timeout'・'deadline' があるもの）。
 * どれも REAL_TIMEOUTS に、本物の経路で起こす行が要る（足した種類を、分類が 408 にするかを、本物の誤りで確かめる）
 */
test('時間・期限の理由を持つ誤りの種類は、どれも本物の経路の行で 408 を確かめている', () => {
  const p = project();
  const found = new Set<string>();
  const isError = (type: ts.Type, depth = 0): boolean => {
    if (depth > 8) return false;
    return (p.checker.getBaseTypes(type as ts.InterfaceType) ?? []).some((base) => {
      const decl = base.symbol?.declarations?.[0];
      if (base.symbol?.name === 'Error' && decl && !decl.getSourceFile().fileName.startsWith(`${REPO_ROOT}/src/`)) return true;
      return isError(base, depth + 1);
    });
  };
  const literals = (type: ts.Type): string[] => (type.isUnion() ? type.types : [type]).flatMap((t) => (t.isStringLiteral() ? [t.value] : []));
  for (const file of p.files) {
    const sf = p.program.getSourceFile(`${REPO_ROOT}/${file}`);
    const mod = sf && p.checker.getSymbolAtLocation(sf);
    if (!mod) continue;
    for (const exported of p.checker.getExportsOfModule(mod)) {
      const sym = exported.flags & ts.SymbolFlags.Alias ? p.checker.getAliasedSymbol(exported) : exported;
      if (!(sym.flags & ts.SymbolFlags.Class)) continue;
      const type = p.checker.getDeclaredTypeOfSymbol(sym);
      if (!isError(type)) continue;
      const reason = type.getProperty('reason');
      const timed = /Timeout|Deadline/.test(sym.name) || (!!reason && literals(p.checker.getTypeOfSymbol(reason)).some((v) => /^(time|timeout|deadline)$/.test(v)));
      if (timed) found.add(sym.name);
    }
  }
  // 列挙が崩れて、何も数えなくなったら気づく（2026-12-09 は BodyTimeoutError・BrowserDeadlineError・PdfParseLimitError・ConvertLimitError）
  expect(found.size).toBeGreaterThanOrEqual(4);
  const covered = new Set(REAL_TIMEOUTS.map((row) => row.produces));
  expect([...found].filter((name) => !covered.has(name))).toEqual([]);
});

// ---- 経路の catch の 500 は、種類での分類を通す（v5 の前の 7 回目の再監査 E 9・8 回目の再監査 E 2）----
/**
 * /media/inspect-image は、断った宛先を 500 MEDIA_ERROR で返していた（/scrape・/map・/crawl は 403 SSRF_BLOCKED）。
 * 検査: src の formatError のうち、状態が 500 になりうるもの（引数を省く・型に 500 を含む）を型検査器で全部数え、囲む catch（または、誤りを引数で
 * 受け取る関数）が、受けた誤りを分類（failureResponse・failureClass、それを呼ぶ src/routes の関数）に渡し、その答えを返すことを求める。
 * 8 回目の再監査で、分類を呼ぶだけで答えを捨てる・一部だけ使う形（X1）、分類より前に 500 を返す形（X2）、catch から投げ直して、経路の外の
 * app.onError の 500 になる形（X3）を足した。500 の場所は、次のどれかのときだけ、分類の答えを返すとみる:
 *  (a) `分類(err) ?? …` の右側にある（failureResponse(c, err) ?? formatError(…)）
 *  (b) 状態の引数が、分類の答え（`const { status } = 分類(err) ?? 既定`・`答え.status`）
 *  (c) 囲むブロックの、前の文が `if (答え) return …`（const failed = failureResponse(c, err); if (failed) return failed;）
 * src/routes の catch から投げる場所（同じ関数の try の中を除く）は app.onError に届くので、その場所ごとに、app.onError の 500 が (a)〜(c) を満たすことを求める。
 * 渡さない・返さない場所は CATCH_500_ALLOWED に、場所ごとに理由を書く（当たらない行・2 か所に当たる行は落ちる）。
 * 数えないもの: c.json(…, 500) などの formatError でない 500（今のコードに無い）、src/routes の外の関数・ストリームの中から投げる場所
 */
const CATCH_500_ALLOWED: Array<{ at: string; anchor: string; why: string }> = [
  { at: 'src/routes/scrape.ts (top)', anchor: 'BATCH_SCRAPE_ERROR', why: '/scrape/batch は、断った宛先だけを 403 に分ける（URL ごとの失敗は結果の errors に入り、一括の全体の失敗は入力の誤り・クォータ・混み合いだけで、時間切れは届かない）' },
];

test('src の 500 の応答は、受けた誤りを種類で分類し、その答えを返す（断った宛先は 403・時間切れは 408。投げ直した誤りは app.onError で）', () => {
  const p = project();
  const declOf = (e: ts.Expression) => {
    const sym = p.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e);
    return sym && sym.flags & ts.SymbolFlags.Alias ? p.checker.getAliasedSymbol(sym).valueDeclaration : sym?.valueDeclaration;
  };
  // 分類する関数: failureResponse・failureClass と、それを呼ぶ src/routes の関数（classifyFetchError など）
  const classifiers = new Set<ts.Node | undefined>(['failureResponse', 'failureClass'].flatMap((name) => p.references({ file: 'src/routes/utils.ts', name }).filter((s) => s.kind === 'call')
    .flatMap((s) => [declOf((s.node as ts.CallExpression).expression), s.file.startsWith('src/routes/') ? ts.findAncestor(s.node, ts.isFunctionDeclaration) : undefined])));
  classifiers.delete(undefined);
  const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) ? unwrap(e.expression) : e);
  /** 誤り（記号 err）を分類する関数に渡す呼び出しか */
  const isClassify = (n: ts.Node, err: ts.Symbol) => ts.isCallExpression(n) && classifiers.has(declOf(n.expression)) && n.arguments.some((a) => ts.isIdentifier(a) && p.checker.getSymbolAtLocation(a) === err);
  const contains = (n: ts.Node, err: ts.Symbol) => {
    let hit = false;
    const visit = (x: ts.Node): void => {
      if (isClassify(x, err)) hit = true;
      if (!hit) ts.forEachChild(x, visit);
    };
    visit(n);
    return hit;
  };
  /** 分類の答えの式: 分類の呼び出しか、`分類 ?? 既定` */
  const isAnswer = (e: ts.Expression | undefined, err: ts.Symbol) => !!e && (isClassify(unwrap(e), err)
    || (ts.isBinaryExpression(unwrap(e)) && (unwrap(e) as ts.BinaryExpression).operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && isClassify(unwrap((unwrap(e) as ts.BinaryExpression).left), err)));
  /** 分類の答え（か、それを分けた欄）を入れた変数か */
  const holdsAnswer = (e: ts.Expression, err: ts.Symbol) => {
    if (!ts.isIdentifier(e)) return false;
    let decl: ts.Node | undefined = p.checker.getSymbolAtLocation(e)?.valueDeclaration;
    while (decl && ts.isBindingElement(decl)) decl = decl.parent.parent;
    return !!decl && ts.isVariableDeclaration(decl) && isAnswer(decl.initializer, err);
  };
  const returns = (s: ts.Statement) => ts.isReturnStatement(s) || (ts.isBlock(s) && !!s.statements.at(-1) && ts.isReturnStatement(s.statements.at(-1)!));
  /** 500 の場所 call が、分類の答えを返すか（(a)〜(c)） */
  const returnsAnswer = (call: ts.CallExpression, body: ts.Node, err: ts.Symbol) => {
    const status = call.arguments[3] && unwrap(call.arguments[3]);
    if (status && (holdsAnswer(status, err) || (ts.isPropertyAccessExpression(status) && status.name.text === 'status' && holdsAnswer(unwrap(status.expression), err)))) return true;
    for (let n: ts.Node = call; n !== body && n.parent; n = n.parent) {
      const parent = n.parent;
      if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && parent.right === n && contains(parent.left, err)) return true;
      if (ts.isBlock(parent) && parent.statements.slice(0, parent.statements.indexOf(n as ts.Statement))
        .some((s) => ts.isIfStatement(s) && holdsAnswer(unwrap(s.expression), err) && returns(s.thenStatement))) return true;
    }
    return false;
  };
  /** 500 の場所が、分類の答えを返すか（囲む catch か、誤りを引数で受け取る関数で） */
  const classified = (call: ts.CallExpression) => {
    const handler = ts.findAncestor(call, (n) => ts.isCatchClause(n) || ts.isFunctionLike(n));
    const err = handler && ts.isCatchClause(handler) ? handler.variableDeclaration && p.checker.getSymbolAtLocation(handler.variableDeclaration.name)
      : handler && ts.isFunctionLike(handler) ? handler.parameters.map((param) => p.checker.getSymbolAtLocation(param.name)).find((sym) => sym && /^err(or)?$/.test(sym.name)) : undefined;
    const body = handler && (ts.isCatchClause(handler) ? handler.block : (handler as ts.FunctionLikeDeclaration).body);
    return !!err && !!body && returnsAnswer(call, body, err);
  };
  const may500 = (call: ts.CallExpression) => {
    const status = call.arguments[3];
    const statusType = status && p.checker.getTypeAtLocation(status);
    return !status || (statusType!.isUnion() ? statusType!.types : [statusType!]).some((t) => !t.isNumberLiteral() || t.value === 500);
  };
  const sites = p.references({ file: 'src/routes/utils.ts', name: 'formatError' }).filter((s) => s.kind === 'call');
  const bad: string[] = [];
  const allowedHits = new Map<(typeof CATCH_500_ALLOWED)[number], number>();
  const where = (n: ts.Node) => `${relative(REPO_ROOT, n.getSourceFile().fileName)}:${n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  for (const site of sites) {
    const call = site.node as ts.CallExpression;
    if (!may500(call) || classified(call)) continue;
    const allowed = CATCH_500_ALLOWED.find((a) => a.at === site.at && site.text.includes(a.anchor));
    if (allowed) {
      allowedHits.set(allowed, (allowedHits.get(allowed) ?? 0) + 1);
      continue;
    }
    bad.push(`${where(call)} ${site.at}: ${site.text.replace(/\s+/g, ' ').slice(0, 90)}`);
  }
  // catch から投げ直した誤りは、app.onError の 500 になる（X3）。app.onError が分類の答えを返さないなら、投げ直す場所ごとに落とす
  const onError: Array<ts.Expression | undefined> = [];
  for (const file of p.files) {
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'onError'
        && /^Hono\b/.test(p.checker.typeToString(p.checker.getTypeAtLocation(n.expression.expression)))) onError.push(n.arguments[0]);
      ts.forEachChild(n, visit);
    };
    visit(p.program.getSourceFile(`${REPO_ROOT}/${file}`)!);
  }
  const inside = (n: ts.Node, outer: ts.Node) => n.getSourceFile() === outer.getSourceFile() && n.getStart() >= outer.getStart() && n.getEnd() <= outer.getEnd();
  const globalClassifies = onError.length > 0 && onError.every((h) => !!h && ts.isFunctionLike(h) && sites.some((s) => inside(s.node, h))
    && sites.filter((s) => inside(s.node, h)).every((s) => !may500(s.node as ts.CallExpression) || classified(s.node as ts.CallExpression)));
  const rethrows: ts.ThrowStatement[] = [];
  for (const file of p.files.filter((f) => f.startsWith('src/routes/'))) {
    const visit = (n: ts.Node): void => {
      if (ts.isThrowStatement(n) && ts.findAncestor(n, (x) => ts.isCatchClause(x) || ts.isFunctionLike(x)) && ts.isCatchClause(ts.findAncestor(n, (x) => ts.isCatchClause(x) || ts.isFunctionLike(x))!)) {
        // 同じ関数の try の中なら、その catch が受ける
        const caught = ts.findAncestor(n, (x) => ts.isFunctionLike(x) || (ts.isTryStatement(x.parent) && x.parent.tryBlock === x && !!x.parent.catchClause));
        if (caught && !ts.isFunctionLike(caught)) return;
        rethrows.push(n);
      }
      ts.forEachChild(n, visit);
    };
    visit(p.program.getSourceFile(`${REPO_ROOT}/${file}`)!);
  }
  if (!globalClassifies) for (const t of rethrows) bad.push(`${where(t)} 投げ直した誤りが、分類しない app.onError の 500 になる: ${t.getText().slice(0, 60)}`);
  expect(bad).toEqual([]);
  // 当たらない許可の行・2 か所に当たる行は落ちる
  expect(CATCH_500_ALLOWED.filter((a) => allowedHits.get(a) !== 1).map((a) => `${a.at} ${a.anchor}: ${allowedHits.get(a) ?? 0} か所`)).toEqual([]);
  // 列挙が崩れて、何も数えなくなったら気づく（2026-12-10 は 500 になりうる場所が 50 か所ほど、投げ直す場所が 5 か所、app.onError が 1 つ）
  expect(sites.filter((s) => may500(s.node as ts.CallExpression)).length).toBeGreaterThan(40);
  expect([rethrows.length > 0, onError.length]).toEqual([true, 1]);
});

// 分類の前に 500 を返していた形（X2）を直したあとも、サイトが本文の無い HTTP の誤りを返したページは、これまでどおり 500（4xx はやり直せない）
test('/browser/action: 本文の無い HTTP の誤りのページは 500 BROWSER_ERROR（4xx はやり直せない・5xx はやり直せる）', async () => {
  const app = new Hono().route('/', browserRoutes);
  const got: unknown[] = [];
  for (const status of [404, 503]) {
    const spy = spyOn(scraper, 'executeBrowserActions').mockRejectedValue(new BrowserHttpError(status, 'http://127.0.0.1:9/'));
    try {
      const res = await app.request('/browser/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:9/' }) });
      const json = (await res.json()) as { code?: string; retryable?: boolean };
      got.push([res.status, json.code, json.retryable]);
    } finally {
      spy.mockRestore();
    }
  }
  expect(got).toEqual([[500, 'BROWSER_ERROR', false], [500, 'BROWSER_ERROR', true]]);
});

// 本物の app.onError（経路が投げ直した誤り。8 回目の再監査 E 2 の X3）。/t/ の照会（trackPackage）だけを作り物にし、投げる誤りは本物の部品が作ったもの
test('経路が投げ直した誤りも、app.onError が種類で分類する（断った宛先は 403・時間切れは 408・混み合いは 429・ほかは中の文を出さない 500）', async () => {
  await withEnv({ SORA_FETCH_ALLOW_PRIVATE_NETWORK: undefined, SORA_TRACKING_PAGE_SECRET: 'tracking-page-secret-for-test', SORA_PUBLIC_URL: 'https://sora.example.com' }, async () => {
    const blocked = await validateHostIpDns('10.0.0.1').then(() => undefined, (e: unknown) => e);
    const signal = AbortSignal.timeout(1);
    await Bun.sleep(30);
    const cases: Array<[string, unknown, [number, string, boolean]]> = [
      ['断った宛先', blocked, [403, 'SSRF_BLOCKED', false]],
      ['時間切れ', signal.reason, [408, 'TIMEOUT', true]],
      ['混み合い', new ResourceBusyError('混み合っています', 'queue_full', 5), [429, 'BROWSER_BUSY', true]],
      ['ほかの失敗', new Error('/var/lib/sora/secret.db を開けない'), [500, 'INTERNAL_ERROR', false]],
    ];
    const page = new URL(trackingPageUrl('ups', '1Z999AA10123456784') as string);
    const got: unknown[] = [];
    for (const [what, error] of cases) {
      const spy = spyOn(tracking, 'trackPackage').mockRejectedValue(error);
      // 分類しない失敗は、運用者向けにサーバーのログへ書く（試験の出力には出さない）
      const log = spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await app.request(page.pathname + page.search);
        const json = (await res.json()) as { code?: string; retryable?: boolean; error?: string };
        got.push([what, res.status, json.code, json.retryable, json.error?.includes('secret.db') ?? false]);
      } finally {
        spy.mockRestore();
        log.mockRestore();
      }
    }
    expect([(blocked as object)?.constructor?.name, (signal.reason as Error)?.name]).toEqual(['BlockedDestinationError', 'TimeoutError']);
    expect(got).toEqual(cases.map(([what, , [status, code, retryable]]) => [what, status, code, retryable, false]));
  });
});

// 本物の経路（REST → inspectImage → 静的な取得の宛先の検査）。内部の IP の宛先は、つなぐ前に断る（外へは出ない）
test('/media/inspect-image の断った宛先は、/scrape と同じ 403 SSRF_BLOCKED・やり直せない', async () => {
  const prev = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  try {
    const app = new Hono().route('/', mediaRoutes);
    const res = await app.request('/media/inspect-image', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://10.0.0.1/a.png' }) });
    const body = (await res.json()) as { code?: string; retryable?: boolean };
    expect([res.status, body.code, body.retryable]).toEqual([403, 'SSRF_BLOCKED', false]);
  } finally {
    if (prev !== undefined) process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = prev;
  }
});


// ---- Sora が選んだ宛先の取得の失敗は、呼び出し側の宛先を断った 403 にしない（v5 の前の 8 回目の再監査 E 1）----
/**
 * 7 回目の分類（断った宛先は種類で 403）のあと、Sora が選んだ宛先（Yahoo のトレンド・動画の検索のページ）の名前を引けないとき（手元の宛先の検査が、
 * 確かめられない宛先として断る）も、やり直せない 403 SSRF_BLOCKED になっていた。呼び出し側の宛先を断ったのではないので、提供元の失敗（やり直せる 5xx）にする。
 * 検査: 静的な取得（fetchWithSafeRedirects）の呼び出しを型検査器で全部数え、どれも FETCH_SITES に、宛先を選ぶのが誰かを書く（当たらない行・2 か所に当たる行は落ちる）。
 * Sora が選ぶもののうち REST の依頼（row）のあるものは、その呼び出しだけを本物の誤り（名前を引けない宛先を断った誤り・時間切れ）にして呼び、
 * 403 にならず、やり直せる 5xx か 408、または結果の中の失敗（200）で返ることを確かめる。その呼び出しに届いたかは、作り物の取得で取ったスタックの行で見る。
 * 同じ呼び出しが上流の 503 と 429（Retry-After つき）を受けたときは、やり直せる 502（403・やり直せない 500 にしない）か結果の中の失敗（200）で返し、
 * 502 には上流の Retry-After 以上の Retry-After を付けることも確かめる（9 回目の再監査 E 1）。
 * 見ないもの: 大域の fetch（手元の宛先の検査を通らないので、断った宛先の誤りを投げない。時間切れは種類で 408）、ブラウザで開くページ、
 * 依頼の無い行（ブラウザのあとの取得。理由を書く）、取得の失敗の文の中身
 */
interface FetchSite {
  at: string;
  anchor: string;
  /** 宛先を選ぶのは誰か（caller: 呼び出し側か、呼び出し側が頼んだページ。断った宛先は 403 のまま） */
  chooser: 'sora' | 'caller';
  why: string;
  /** Sora が選ぶ宛先を、REST で呼ぶ依頼 */
  row?: { path: string; body: Record<string, unknown> };
}
const FETCH_SITES: FetchSite[] = [
  { at: 'src/scraper.ts fetchRealtimeTrends', anchor: "'https://search.yahoo.co.jp/realtime'", chooser: 'sora', why: 'Yahoo のトレンドのページ', row: { path: '/search/trend', body: {} } },
  { at: 'src/services/yahoo.ts fetchYahooWebDirect', anchor: 'fetchWithSafeRedirects(url', chooser: 'sora', why: 'Yahoo の Web 検索のページ', row: { path: '/search/web', body: { query: '作り物の話題' } } },
  { at: 'src/services/yahoo.ts fetchYahooVideoDirect', anchor: 'buildYahooVideoSearchUrl', chooser: 'sora', why: 'Yahoo の動画の検索のページ（期間・動画サイトの指定）', row: { path: '/search/video', body: { query: '作り物の話題', updated: 'day' } } },
  { at: 'src/services/yahoo_realtime_api.ts searchYahooRealtimePage', anchor: 'String(input)', chooser: 'sora', why: 'Yahoo のリアルタイム検索の API', row: { path: '/search/realtime', body: { query: '作り物の話題' } } },
  { at: 'src/services/x_detail.ts fetchStatus', anchor: 'fetchWithSafeRedirects(url', chooser: 'sora', why: 'FxTwitter の API', row: { path: '/realtime/post', body: { statusId: '1900000000000000003' } } },
  { at: 'src/services/x_detail.ts isMissingOnX', anchor: 'fetchWithSafeRedirects(url', chooser: 'sora', why: 'X の公式の埋め込み（oEmbed）。依頼なし: FxTwitter が 404 のときだけ呼び、失敗は握って、FxTwitter の失敗（やり直せる 502）にする（混み合いは投げる。x_detail.test.ts で確かめる）' },
  { at: 'src/services/youtube.ts defaultFetchWatchPage', anchor: 'fetchWithSafeRedirects(url', chooser: 'sora', why: '動画の ID から作る YouTube の動画のページ', row: { path: '/youtube/transcript', body: { url: 'abcdefghijk' } } },
  { at: 'src/services/youtube.ts defaultFetchChannelPage', anchor: 'fetchWithSafeRedirects(url', chooser: 'sora', why: 'ハンドルから作る YouTube のチャンネルのページ', row: { path: '/youtube/channel', body: { url: 'https://www.youtube.com/@soracheck' } } },
  { at: 'src/services/lyrics_awa.ts defaultFetchPage', anchor: 'fetchWithSafeRedirects(url', chooser: 'sora', why: 'Web 検索で見つけた AWA の曲のページ（s.awa.fm に限る）', row: { path: '/lyrics', body: { title: '作り物の曲', artist: '作り物の歌手' } } },
  { at: 'src/services/lyrics_linkcore.ts defaultFetchPage', anchor: 'fetchWithSafeRedirects(url', chooser: 'sora', why: 'Web 検索で見つけた TuneCore のリリースのページ（linkco.re に限る）', row: { path: '/lyrics', body: { title: '作り物の曲', artist: '作り物の歌手' } } },
  { at: 'src/services/social/transport.ts getJson', anchor: 'cookies.length', chooser: 'sora', why: 'Weibo の API（m.weibo.cn）', row: { path: '/social/fetch', body: { url: 'https://m.weibo.cn/status/AbCdEfGh1' } } },
  { at: 'src/services/social/transport.ts getJson', anchor: "Accept: 'application/json'", chooser: 'sora', why: 'Meta の oEmbed。依頼なし: 静的な取得のあとに呼び、失敗は握って本文なしにする（fetchOembedText の catch。混み合いだけ failures に書く）' },
  { at: 'src/services/tiktok.ts fetchCaptionText', anchor: 'fetchWithSafeRedirects(url', chooser: 'sora', why: 'TikTok の字幕（TikTok の配信のホストに限る）。依頼なし: ブラウザで描画したページのあと（この検査はブラウザを起動しない）。失敗は字幕の取得の失敗として本文に書く（tiktok.ts の catch）' },
  { at: 'src/scraper.ts scrapeTask', anchor: 'defaultReferrerHeaders', chooser: 'caller', why: '呼び出し側の URL（と、呼び出し側が頼んだ検索の結果・転送の先）' },
  { at: 'src/scraper.ts fetchSitemapEntries', anchor: 'sitemapUrl', chooser: 'caller', why: '呼び出し側のサイトのサイトマップ' },
  { at: 'src/scraper.ts mapSiteTracked', anchor: 'robots.txt', chooser: 'caller', why: '呼び出し側のサイトの robots.txt' },
  { at: 'src/services/image_inspect.ts fetchImageBuffer', anchor: 'imageUrl', chooser: 'caller', why: '呼び出し側の画像の URL' },
  { at: 'src/services/song_recognition.ts downloadAudio', anchor: "Accept: '*/*'", chooser: 'caller', why: '呼び出し側の音声の URL' },
  { at: 'src/services/social/transport.ts getPage', anchor: 'fetchWithSafeRedirects(url', chooser: 'caller', why: '呼び出し側の投稿の URL' },
];

test('静的な取得の呼び出しは、どれも FETCH_SITES に、宛先を選ぶのが誰かを書いている（当たらない行・2 か所に当たる行は落ちる）', () => {
  const sites = project().references({ file: 'src/http_fetcher.ts', name: 'fetchWithSafeRedirects' });
  const hits = (entry: FetchSite) => sites.filter((s) => s.at === entry.at && s.text.includes(entry.anchor));
  expect(FETCH_SITES.filter((entry) => hits(entry).length !== 1).map((entry) => `${entry.at} 「${entry.anchor}」: ${hits(entry).length} か所`)).toEqual([]);
  const listed = new Set(FETCH_SITES.flatMap(hits));
  expect(sites.filter((s) => !listed.has(s)).map((s) => `${s.at} :${s.line} ${s.kind} ${s.text.slice(0, 60)}`)).toEqual([]);
});

/** プロキシを使わない運用（Sora が手元で名前を引く。試験の始めに、外へ出ないよう閉じたポートをプロキシにしている: test_preload.ts） */
const NO_PROXY_ENV = Object.fromEntries(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'].map((k) => [k, undefined]));
/** 本物の誤り: 名前を引けない宛先を、手元の宛先の検査が断った誤り（つながない）と、返事をしない 127.0.0.1 の時間切れ */
async function realFetchFailures(): Promise<{ dns: unknown; hang: unknown }> {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise<Response>(() => {}) });
  const lookup = spyOn(dns.promises, 'lookup').mockRejectedValue(Object.assign(new Error('getaddrinfo EAI_AGAIN (作り物)'), { code: 'EAI_AGAIN' }));
  try {
    const dnsFailure = await withEnv({ ...NO_PROXY_ENV, SORA_FETCH_ALLOW_PRIVATE_NETWORK: undefined }, () => fetchWithSafeRedirects('https://fixed-upstream-check.invalid/', 3000).then(() => undefined, (e: unknown) => e));
    const hang = await withEnv({ SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true' }, () => within(10_000, fetchWithSafeRedirects(`http://127.0.0.1:${server.port}/`, 100).then(() => undefined, (e: unknown) => e)));
    return { dns: dnsFailure, hang };
  } finally {
    server.stop(true);
    lookup.mockRestore();
  }
}

/** 上流の失敗の答え（Sora が選んだ宛先が、503 と、Retry-After つきの 429 を返す） */
interface UpstreamAnswer { status: number; retryAfter?: string }
const UPSTREAM_ANSWERS: Record<string, UpstreamAnswer> = { 'upstream 503': { status: 503 }, 'upstream 429': { status: 429, retryAfter: '30' } };

/** 作り物の Web 検索の結果のページ（歌詞の 2 つの取得元の入口が、1 件ずつ載る） */
const LYRICS_SERP = '<html><head><title>作り物 - Yahoo!検索</title></head><body>'
  + [['https://s.awa.fm/track/0123456789abcdef0123', '”作り物の曲” by 作り物の歌手 - トラック・歌詞情報'], ['https://linkco.re/AbCd1234', '作り物の曲 by 作り物の歌手 | TuneCore Japan']]
    .map(([url, title]) => `<a href="${url}" class="sw-Card__titleInner"><br/><h3 class="t"><span>${title}</span></h3></a><p class="sw-Card__summary">概要</p>`).join('')
  + '</body></html>';


describe('Sora が選んだ宛先の、名前を引けない失敗と時間切れは、403 にしない（やり直せる 5xx か 408、または結果の中の失敗）', () => {
  const spies: Array<{ mockRestore(): void }> = [];
  let failures: { dns: unknown; hang: unknown };
  /** いま壊す呼び出し（その行の範囲）と、そこへ投げる誤り */
  let target: { file: string; lines: [number, number]; failure?: unknown; answer?: UpstreamAnswer } | undefined;
  let reached = false;
  const resetYahoo = () => {
    clearCache();
    clearYahooSearchCache();
    yahoo.resetYahooBreaker();
    yahoo.resetYahooCallGate();
    yahoo.resetYahooWebPressure();
  };
  /** スタックに、いま壊す呼び出しの行があるか */
  const fromTarget = () => !!target && (new Error().stack ?? '').split('\n').some((line) => {
    const m = /\(?(\/[^()]+?\.ts):(\d+):\d+\)?$/.exec(line.trim());
    return !!m && m[1] === `${REPO_ROOT}/${target!.file}` && Number(m[2]) >= target!.lines[0] && Number(m[2]) <= target!.lines[1];
  });
  beforeAll(async () => {
    failures = await realFetchFailures();
  });
  beforeEach(() => {
    resetYahoo();
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
      if (fromTarget()) {
        reached = true;
        const answer = target!.answer;
        if (answer) return { finalUrl: url, response: new Response('作り物の上流の失敗', { status: answer.status, headers: answer.retryAfter ? { 'retry-after': answer.retryAfter } : {} }) };
        throw target!.failure;
      }
      const u = new URL(url);
      const serp = u.hostname === 'search.yahoo.co.jp' && u.pathname === '/search';
      return { finalUrl: url, response: serp ? new Response(LYRICS_SERP, { headers: { 'content-type': 'text/html; charset=utf-8' } }) : new Response('作り物の上流は止まっている', { status: 503 }) };
    }) as never));
    // 大域の fetch（YouTube の player・LRCLIB など）: LRCLIB は 0 件、ほかは 503
    spies.push(spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return u.hostname === 'lrclib.net' ? Response.json([]) : new Response('作り物の上流は止まっている', { status: 503 });
    }) as never));
    spies.push(spyOn(yahoo, 'callYahooMcp').mockRejectedValue(new Error('作り物: 同梱のバイナリは使わない')));
    const snapshot = yahoo.yahooWebPressure.snapshot.bind(yahoo.yahooWebPressure);
    spies.push(spyOn(yahoo.yahooWebPressure, 'snapshot').mockImplementation(() => ({ ...snapshot(), spacingMs: 0 })));
  });
  afterEach(() => {
    for (const spy of spies.splice(0).reverse()) spy.mockRestore();
    target = undefined;
    resetYahoo();
  });

  test('本物の誤りを作れている（名前を引けない宛先は BlockedDestinationError、返事をしない宛先は時間切れ）', () => {
    expect([failures.dns instanceof BlockedDestinationError, (failures.hang as Error | undefined)?.name]).toEqual([true, 'TimeoutError']);
  });

  test('Sora が選ぶ宛先の呼び出しを 1 つずつ壊した REST の答え', async () => {
    const sites = project().references({ file: 'src/http_fetcher.ts', name: 'fetchWithSafeRedirects' });
    const lineOf = (n: ts.Node, end = false) => n.getSourceFile().getLineAndCharacterOfPosition(end ? n.getEnd() : n.getStart()).line + 1;
    const wrong: string[] = [];
    await withEnv({ SORA_MODULES: 'all,lyrics', SORA_YAHOO_MIN_INTERVAL_MS: '1' }, async () => {
      for (const entry of FETCH_SITES.filter((e) => e.row)) {
        const site = sites.find((s) => s.at === entry.at && s.text.includes(entry.anchor))!;
        const modes: Array<{ mode: string; failure?: unknown; answer?: UpstreamAnswer }> = [...Object.entries(failures).map(([mode, failure]) => ({ mode, failure })), ...Object.entries(UPSTREAM_ANSWERS).map(([mode, answer]) => ({ mode, answer }))];
        for (const { mode, failure, answer } of modes) {
          resetYahoo();
          target = { file: site.file, lines: [lineOf(site.node), lineOf(site.node, true)], failure, answer };
          reached = false;
          const res = await within(20_000, Promise.resolve(app.request(entry.row!.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...entry.row!.body, noCache: true }) })));
          const json = (await res.json()) as { code?: string; retryable?: boolean };
          const retryAfter = res.headers.get('retry-after');
          const ok = answer
            ? res.status === 200 || (res.status === 502 && json.retryable === true && (!answer.retryAfter || Number(retryAfter) >= Number(answer.retryAfter)))
            : res.status === 200 || res.status === 408 || (res.status >= 500 && json.retryable === true);
          if (!reached) wrong.push(`${entry.at} ${mode}: 依頼 ${entry.row!.path} が、この呼び出しに届かなかった（${res.status} ${json.code ?? ''}）`);
          else if (!ok) wrong.push(`${entry.at} ${mode}: ${entry.row!.path} → ${res.status} ${json.code ?? ''} retryable=${json.retryable} Retry-After=${retryAfter}`);
        }
      }
    });
    expect(wrong).toEqual([]);
  }, 120_000);
});

// Yahoo の Retry-After を落とさない（9 回目の再監査 E 1）。#226 で動画の検索の Yahoo の失敗を 502 にしたとき、リアルタイム検索と違い、Retry-After を付けなかった。
// 検査: YahooProviderError を種類で見る catch（catch 節と .catch(…) に渡す関数）を型検査器で全部数え、どれも retryAfterMs を読むことを求める
test('YahooProviderError を種類で見る catch は、どれも retryAfterMs を読む', () => {
  const tests = project().references({ file: 'src/services/yahoo.ts', name: 'YahooProviderError' })
    .filter((s) => ts.isBinaryExpression(s.node.parent) && s.node.parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && s.node.parent.right === s.node);
  const isCatch = (n: ts.Node) => ts.isCatchClause(n)
    || (ts.isFunctionLike(n) && ts.isCallExpression(n.parent) && ts.isPropertyAccessExpression(n.parent.expression) && n.parent.expression.name.text === 'catch');
  const inCatch = tests.flatMap((s) => {
    let n: ts.Node | undefined = s.node;
    while (n && !isCatch(n)) n = n.parent;
    return n ? [{ s, n }] : [];
  });
  expect(inCatch.length).toBeGreaterThan(0);
  expect(inCatch.filter(({ n }) => !/\.retryAfterMs\b/.test(n.getText())).map(({ s }) => `${s.at} :${s.line} ${s.text}`)).toEqual([]);
});

// 本物の経路（REST → 取得 → 手元の宛先の検査）。名前の解決だけを失敗させる（どこへもつながない）
test('名前を引けないとき、Sora が選んだ Yahoo のページは 502・やり直せる。呼び出し側の宛先は 403 SSRF_BLOCKED のまま', async () => {
  const lookup = spyOn(dns.promises, 'lookup').mockRejectedValue(Object.assign(new Error('getaddrinfo EAI_AGAIN (作り物)'), { code: 'EAI_AGAIN' }));
  // プロキシを外す間、大域の fetch は外へ出さない
  const globalFetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('作り物: 外へは出さない'));
  const call = async (path: string, body: unknown) => {
    const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const json = (await res.json()) as { code?: string; retryable?: boolean };
    return [res.status, json.code, json.retryable];
  };
  try {
    await withEnv({ ...NO_PROXY_ENV, SORA_FETCH_ALLOW_PRIVATE_NETWORK: undefined, SORA_YAHOO_MIN_INTERVAL_MS: '1' }, async () => {
      // 前の試験が確かめた名前・トレンドの答えを使わない
      clearDnsValidationCache();
      clearCache();
      expect(await call('/search/trend', {})).toEqual([502, 'SEARCH_UPSTREAM_ERROR', true]);
      expect(await call('/search/video', { query: '作り物の話題', updated: 'day', noCache: true })).toEqual([502, 'SEARCH_UPSTREAM_ERROR', true]);
      expect(await call('/search/video', { query: '作り物の話題', platform: 'youtube', noCache: true })).toEqual([502, 'SEARCH_UPSTREAM_ERROR', true]);
      expect(await call('/scrape', { url: 'https://caller-chosen.invalid/', mode: 'fast', noCache: true })).toEqual([403, 'SSRF_BLOCKED', false]);
    });
  } finally {
    lookup.mockRestore();
    globalFetch.mockRestore();
    clearCache();
    yahoo.resetYahooBreaker();
    yahoo.resetYahooCallGate();
  }
});
