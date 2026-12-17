import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { GoToOptions } from 'puppeteer-core';
import { Page } from 'puppeteer-core/internal/api/Page.js';
import ts from 'typescript';
import { closeSharedBrowser, resolveChromiumPath } from './browser_engine.js';
import * as stealth from './browser_stealth.js';
import * as cache from './cache.js';
import { browserRoutes } from './routes/browser.js';
import { scrapeUrl } from './scraper.js';
import { project } from './test_fixtures/ast_calls.js';
import { within } from './test_fixtures/wait.js';

/**
 * 種類の検査「移動の失敗を成功として返さない」（v5 の前の 5 回目の再監査。3 回続けて、別の入口・別の行き先で見つかった）。
 * 入口（scrape の browser・auto・renderJs、browser_action の 1 回きり・セッションの最初と次・navigate のアクション）×
 * 主のフレームの行き先（つながらない・名前を引けない・本文の無い 404/500・本文のある 404・ダウンロード・204・文書が確定したあとで本文が切れる
 * （Content-Length に足りない・chunked の終わりが無い）・空のページ（JavaScript の移動だけ）・Sora の撮影の前のスクロールで移る）を、直接と JavaScript の移動の両方で、
 * 本物の Chromium で回す。決まりは 1 つ:
 * - 開けなかったら、失敗か unavailable（scrape）。browser_action は失敗（本文のある 404 は、サイトが返したページなので成功）
 * - 成功の url が、Chrome の誤りの画面（chrome-error://）や空のページ（about:）にならない
 * - 開けなかった結果を、長く（1 分を超えて）キャッシュしない
 * - セッションは止まったままにならない（次の呼び出しが 200 で、url を渡せばまた開ける）
 * JavaScript の移動がダウンロード・204 なら、ページは元のまま（元のページの本文が正しい答え）
 * 本文が切れた文書のあとの、確定しない移動（転送のあとのダウンロード・204）と同じ文書の中の移動（pushState・#）は、切れた文書のまま（失敗）。
 * 読み取りのあとで開けるページへ移ったら、失敗か、url・本文・画像がどれも同じ文書（読んだページ）のもの。同じ文書の中の移動だけなら、成功。
 * 戻る・進むのキャッシュから前のページを戻す移動（history.back()）も、別の文書への移動に数える（読んだあとなら失敗、読む前なら戻したページの状態）
 * 本文のある 404 のページ・開けるページが、あとで確定しない移動（204・PDF のダウンロード・ほかのダウンロード）をしても、HTTP の状態・種類は読んだページのもの
 * （contentStatus・警告・キャッシュの長さが、確定しなかった移動の応答で変わらない）
 * 入口の一覧は手で書くが、ページを移動させる呼び出し（goto など）は、下の試験が src から数え、この表の入口か、理由のある例外に当たることを求める
 */

type Outcome =
  | 'refused' | 'unresolved' | 'empty404' | 'empty500' | 'body404' | 'download' | 'noContent' | 'truncated' | 'chunkCut' | 'aboutBlank' | 'lateNav'
  | 'cutThenDownload' | 'cutThenNoContent' | 'cutThenPush' | 'lateNavOk' | 'latePush'
  | 'body404ThenNoContent' | 'body404ThenPdf' | 'body404ThenDownload' | 'okThenNoContent' | 'okThenPdf' | 'okThenDownload' | 'lateBack' | 'backBeforeRead';
const OUTCOMES: Outcome[] = ['refused', 'unresolved', 'empty404', 'empty500', 'body404', 'download', 'noContent', 'truncated', 'chunkCut', 'aboutBlank', 'lateNav', 'cutThenDownload', 'cutThenNoContent', 'cutThenPush', 'lateNavOk', 'latePush', 'body404ThenNoContent', 'body404ThenPdf', 'body404ThenDownload', 'okThenNoContent', 'okThenPdf', 'okThenDownload', 'lateBack', 'backBeforeRead'];
/** 本文が切れた文書が、そのあとで自分で動く（転送のあとのダウンロード・204、同じ文書の中の移動）。行き先は、切れた文書のスクリプトが決める */
const CUT_THEN: Partial<Record<Outcome, string>> = { cutThenDownload: '/download', cutThenNoContent: '/noContent', cutThenPush: 'push' };
/**
 * 本文のあるページ（その HTTP の状態）が、そのあとで確定しない移動（行き先）をする。ページは元のまま。
 * backBeforeRead は、本文のある 404 のページへ移り、そのページが読み取りの前に history.back() で元のページを戻す（戻る・進むのキャッシュ。読むのは元のページ）
 */
const PAGE_THEN: Partial<Record<Outcome, [status: number, to: string]>> = {
  body404ThenNoContent: [404, '/noContent'], body404ThenPdf: [404, '/pdf'], body404ThenDownload: [404, '/download'],
  okThenNoContent: [200, '/noContent'], okThenPdf: [200, '/pdf'], okThenDownload: [200, '/download'], backBeforeRead: [200, '/back404'],
};
const ENTRIES = ['scrape:browser', 'scrape:auto', 'scrape:renderJs', 'action:oneShot', 'action:session', 'action:navigate'] as const;
type Entry = (typeof ENTRIES)[number];
/** 行（入口 × 行き先）の、直接（false）と JavaScript の移動（true）。時間の予算のため、同じ経路の重なる行は回さない */
function variants(entry: Entry, outcome: Outcome): boolean[] {
  // 空のページへは、JavaScript でしか移れない（url は http・https だけ）
  if (outcome === 'aboutBlank') return entry === 'scrape:renderJs' ? [] : [true];
  // 撮影の前のスクロールで移るページは、画像を撮る入口だけ（auto は、静的に取れた本文を返し、撮れなかった画像を省く）
  if (outcome === 'lateNav' || outcome === 'lateNavOk' || outcome === 'lateBack') return ['scrape:browser', 'action:oneShot', 'action:session'].includes(entry) ? [false] : [];
  // 同じ文書の中の移動は、失敗にしないことを確かめる（代表の入口だけ）
  if (outcome === 'latePush') return ['scrape:browser', 'action:oneShot'].includes(entry) ? [false] : [];
  // 本文が切れた文書のあとの移動は、browser_action（scrape は、失敗の知らせですぐに確かめる）。同じ文書の中の移動は、1 回きりだけ
  if (outcome in CUT_THEN) return entry === 'action:oneShot' || (entry === 'action:session' && outcome !== 'cutThenPush') ? [false] : [];
  // ページの HTTP の状態・種類を結果に使うのは scrape だけ（auto・renderJs も同じ renderWithStealthBrowser）
  if (outcome in PAGE_THEN) return entry === 'scrape:browser' ? [false] : [];
  // chunked の切れは、Content-Length の切れと同じ経路（主のフレームの失敗）。代表の入口だけ
  if (outcome === 'chunkCut') return ['scrape:browser', 'action:oneShot', 'action:session'].includes(entry) ? [false, true] : [];
  // renderJs は mode: "browser" と同じ経路（scraper.ts の browserRequested）なので、直接の行き先だけ
  return entry === 'scrape:renderJs' ? [false] : [false, true];
}

const FILLER = '本文です。'.repeat(60);
const html = (body: string, status = 200) => new Response(`<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

describe.skipIf(!resolveChromiumPath())('移動の失敗を成功として返さない（入口 × 行き先）', () => {
  const keys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'SORA_FETCH_ALLOW_PRIVATE_NETWORK'];
  let saved: Record<string, string | undefined> = {};
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let refused = '';
  /** 文書を送り始めてから切る（Content-Length に足りない・chunked の終わりが無い）。Chromium は途中まで描いたページを残す */
  let cut: Bun.TCPSocketListener<undefined>;
  let cutBase = '';
  let setToCache: ReturnType<typeof spyOn<typeof cache, 'setToCache'>>;
  /** 行ごとの、返した 204 の数 */
  const served = new Map<string, number>();
  let turnstile: ReturnType<typeof spyOn<typeof stealth, 'bypassCloudflareTurnstile'>>;

  beforeAll(async () => {
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    // 名前を引けない宛先は、ブラウザが手元で名前を引いて失敗する形にする（この試験は外へ出られない場所で動かす）
    for (const key of keys) delete process.env[key];
    process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
    await closeSharedBrowser(); // 上の環境で起動し直す
    const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') });
    refused = `http://127.0.0.1:${closed.port}/gone`;
    closed.stop(true);
    cut = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data(socket, data) {
          const path = data.toString().split('\r\n')[0]?.split(' ')[1] ?? '/';
          const chunked = path.startsWith('/chunked');
          // then があれば、切れたあとで（切るのは 50ms 後）、文書が自分で動く: その URL へ移るか、同じ文書の中で移る
          const then = new URL(path, 'http://x').searchParams.get('then');
          const move = then === 'push' ? `history.pushState(null, '', '/pushed'); location.hash = 'x';` : then ? `location.href = ${JSON.stringify(then)};` : '';
          const script = move ? `<script>setTimeout(() => { ${move} }, 150);</script>` : '';
          const head = Buffer.from(`<!doctype html><html><head><title>t</title>${script}</head><body><main><h1>見出し</h1><p>${FILLER}</p>`);
          const framing = chunked ? 'transfer-encoding: chunked' : `content-length: ${head.length * 2}`;
          socket.write(`HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\n${framing}\r\nconnection: close\r\n\r\n`);
          socket.write(chunked ? Buffer.concat([Buffer.from(`${head.length.toString(16)}\r\n`), head, Buffer.from('\r\n')]) : head);
          setTimeout(() => socket.end(), 50);
        },
      },
    });
    cutBase = `http://127.0.0.1:${cut.port}`;
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        const { pathname, searchParams } = new URL(req.url);
        if (pathname === '/ok') return html(`<main><h1>見出し</h1><p>${FILLER}</p></main>`);
        // 高いページ（はじめのページ）。Sora の自動スクロール（8 画面）では届かず、全体の撮影の前のスクロールで届く位置で、つながらない宛先・開けるページ（低い）へ移るか、
        // 同じ文書の中で移る
        // lateBackTall は、前のページ（/lateBack）へ戻る（戻る・進むのキャッシュから、前の文書をそのまま戻す）
        const late = ({ lateNav: `location.href = ${JSON.stringify(refused)}`, lateNavOk: `location.href = '/ok?r=' + Math.random()`, latePush: `history.pushState(null, '', '/pushed'); location.hash = 'x'`, lateBackTall: 'history.back()' } as Record<string, string>)[pathname.slice(1)];
        // scroll の知らせは、次の描画のときに届く。負荷の下では、Sora が下にいる 60ms の間に描画が無く、知らせが上に戻ってから届いて、ページが移らなかった
        // （2026-12-10、全件の試験で lateNav が本文になった。移る要求も無かった）。5ms ごとの時計は、Sora の 60ms の時計より先に動くので、下にいる間に見る
        if (late) return html(`<main style="height:12000px"><h1>はじめのページ</h1><p>${FILLER}</p></main><script>let moved = false; const move = () => { if (scrollY > 9500 && !moved) { moved = true; ${late}; } }; addEventListener('scroll', move); setInterval(move, 5);</script>`);
        // 低いページが、すぐに高いページ（lateBackTall）へ移る。戻されたとき（キャッシュが使えず読み直したときも）は、もう移らない
        if (pathname === '/lateBack') return html(`<main><h1>戻り先のページ</h1><p>${FILLER}</p></main><script>if (!sessionStorage.moved) { sessionStorage.moved = 1; setTimeout(() => { location.href = '/lateBackTall?r=${searchParams.get('r')}'; }, 50); }</script>`);
        // 本文のある 404 のページが、すぐに前のページへ戻る
        if (pathname === '/back404') return html(`<main><h1>見つかりません</h1><p>${FILLER}</p></main><script>setTimeout(() => history.back(), 50);</script>`, 404);
        if (pathname === '/redirect') return new Response(null, { status: 302, headers: { location: searchParams.get('to') ?? '/' } });
        if (pathname === '/empty404') return new Response(null, { status: 404 });
        if (pathname === '/empty500') return new Response(null, { status: 500 });
        if (pathname === '/body404') return html(`<main><h1>見つかりません</h1><p>${'そのページはありません。'.repeat(30)}</p></main>`, 404);
        // 本文のあるページが、すぐに確定しない移動をする。204 へは 12 回（Sora が文書ごとに覚える応答の数（いまの文書を含めて 8 件）を超える）。
        // 前の 204 を返し終えてから次へ移る（続けて移ると、前の移動が取り消されて応答が届かない）
        if (pathname === '/then') {
          const to = searchParams.get('to') ?? '/';
          const r = searchParams.get('r');
          const move = to === '/noContent' ? `for (let i = 1; i <= 12; i++) { location.href = '/noContent?r=${r}&i=' + i; await fetch('/served?r=${r}&n=' + i); }` : `location.href = ${JSON.stringify(to)};`;
          // 戻されたとき（backBeforeRead。キャッシュが使えず読み直したときも）は、もう移らない
          return html(`<main><h1>読んだページ</h1><p>${FILLER}</p></main><script>if (!sessionStorage.moved) { sessionStorage.moved = 1; setTimeout(async () => { ${move} }, 50); }</script>`, Number(searchParams.get('status')));
        }
        if (pathname === '/served') {
          for (let i = 0; i < 500 && (served.get(searchParams.get('r') ?? '') ?? 0) < Number(searchParams.get('n')); i++) await Bun.sleep(10);
          return new Response(null, { status: 204 });
        }
        if (pathname === '/pdf') return new Response('%PDF-1.4\n%%EOF\n', { headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="a.pdf"' } });
        if (pathname === '/download') return new Response('x'.repeat(10_000), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="a.bin"' } });
        if (pathname === '/noContent') {
          const r = searchParams.get('r') ?? '';
          served.set(r, (served.get(r) ?? 0) + 1);
          return new Response(null, { status: 204 });
        }
        // JavaScript で行き先へ移るページ（本文は元のページのもの。auto でもブラウザに切り替わるよう、静的な HTML には本文を置かない）
        if (pathname === '/js') return html(`<main id="m"></main><script>document.getElementById('m').innerHTML = '<p>${FILLER}</p>'; setTimeout(() => { location.href = ${JSON.stringify(searchParams.get('to'))}; }, 30);</script>`);
        return new Response('not found', { status: 404 });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    server.stop(true);
    cut.stop(true);
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await closeSharedBrowser();
  });
  beforeEach(() => {
    setToCache = spyOn(cache, 'setToCache');
    // Cloudflare の確認の枠を待つ 5 秒（browser_action の移動のたび）は、移動の結果に関わらないので待たない（時間の予算）
    turnstile = spyOn(stealth, 'bypassCloudflareTurnstile').mockResolvedValue(false);
  });
  afterEach(() => {
    setToCache.mockRestore();
    turnstile.mockRestore();
  });

  /** 行き先の URL（行ごとに別の URL にして、キャッシュの書き込みを行に結び付ける） */
  const target = (outcome: Outcome, row: string): string => {
    if (outcome === 'refused') return `${refused}?r=${row}`;
    if (outcome === 'unresolved') return `http://sora-nonexistent.invalid/?r=${row}`;
    if (outcome === 'truncated') return `${cutBase}/length?r=${row}`;
    if (outcome === 'chunkCut') return `${cutBase}/chunked?r=${row}`;
    const then = CUT_THEN[outcome];
    if (then) return `${cutBase}/length?then=${encodeURIComponent(then === 'push' ? then : `${base}/redirect?to=${then}`)}&r=${row}`;
    if (outcome === 'aboutBlank') return 'about:blank';
    const pageThen = PAGE_THEN[outcome];
    if (pageThen) return `${base}/then?status=${pageThen[0]}&to=${encodeURIComponent(pageThen[1])}&r=${row}`;
    return `${base}/${outcome}?r=${row}`;
  };
  const post = (body: unknown) => browserRoutes.request('/browser/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  /** 1 行を回して、決まりに反したことを文で返す */
  async function check(entry: Entry, outcome: Outcome, viaJs: boolean): Promise<string[]> {
    const row = `${entry.replace(':', '-')}-${outcome}-${viaJs ? 'js' : 'direct'}`;
    const dest = target(outcome, row);
    const url = viaJs ? `${base}/js?to=${encodeURIComponent(dest)}&r=${row}` : dest;
    // ページが元のまま残る（JavaScript の移動がダウンロード・204）。それ以外は開けなかった（本文のある 404 は、サイトが返したページ）
    const stays = viaJs && (outcome === 'download' || outcome === 'noContent');
    const bad: string[] = [];
    const fail = (why: string) => bad.push(`${row}: ${why}`);
    const realUrl = (u: unknown) => typeof u === 'string' && /^https?:/.test(u);
    // 撮影の前のスクロールで移るページは、画像を求めたときだけ移る
    const shot = outcome === 'lateNav' || outcome === 'lateNavOk' || outcome === 'latePush' || outcome === 'lateBack';
    // 読み取りのあとで、開けるページ（低い /ok）へ移る・同じ文書の中で移る・前の低いページ（/lateBack）へ戻る。
    // 成功なら、url・本文・画像が、どれも読んだページ（はじめのページ。高さ 12000px）のもの
    const oneDocument = outcome === 'lateNavOk' || outcome === 'latePush' || outcome === 'lateBack';
    const sameDocument = (url: unknown, content: unknown, screenshot: unknown) => {
      if (typeof url !== 'string' || ['/ok', '/lateBack'].includes(new URL(url).pathname)) fail(`url が読んだページのものでない（${url}）`);
      if (!String(content).includes('はじめのページ')) fail('本文が読んだページのものでない');
      const png = Buffer.from(typeof screenshot === 'string' ? screenshot : '', 'base64');
      const height = png.length >= 24 ? png.readUInt32BE(20) : 0;
      if (height < 5000) fail(`画像が読んだページのものでない（高さ ${height}）`);
    };
    // 本文が切れた文書があとで動く行は、動くのを待ってから確かめる（browser_action の確かめは、操作のあと）
    const waitMove = outcome in CUT_THEN ? { actions: [{ type: 'wait', ms: 300 }] } : {};

    // auto の直接の行き先のうち、静的な取得が答えるもの（ファイルのダウンロード）は、ブラウザの移動ではない（静的な取得が、届いたファイルを読む）
    const staticFile = entry === 'scrape:auto' && !viaJs && outcome === 'download';
    if (entry.startsWith('scrape:')) {
      const mode = entry === 'scrape:browser' ? { mode: 'browser' as const } : entry === 'scrape:renderJs' ? { renderJs: true } : {};
      const formats = shot ? { formats: ['markdown' as const, 'screenshot' as const] } : {};
      const result = await within(120_000, scrapeUrl({ tenantId: `name:${row}`, url, ...mode, ...formats })).catch((e: Error) => e);
      const writes = setToCache.mock.calls.filter(([key]) => String(key).includes(`r=${row}`)).map(([, , ttl]) => ttl ?? cache.CACHE_TTL_DEFAULT);
      if (result instanceof Error) {
        if (stays || outcome === 'latePush' || outcome in PAGE_THEN) fail(`元のページが残るのに失敗した（${result.message.slice(0, 120)}）`);
        if (writes.length > 0) fail(`失敗なのにキャッシュに書いた（${writes.join(',')}）`);
        return bad;
      }
      if (!realUrl(result.url)) fail(`成功の url が ${result.url}`);
      if (staticFile) return bad;
      const pageThen = PAGE_THEN[outcome];
      if (pageThen) {
        // 読んだページ（本文のある 404 か、開けるページ）の状態・警告・キャッシュの長さ。あとの確定しない移動の応答のものではない
        const ok = pageThen[0] === 200;
        if (result.contentStatus !== (ok ? 'body' : 'unavailable')) fail(`読んだページが ${pageThen[0]} なのに contentStatus: ${result.contentStatus}`);
        if (!result.content?.includes('読んだページ')) fail('本文が読んだページのものでない');
        if ((result.warnings ?? []).length > 0) fail(`読んだページに無い警告（${result.warnings?.join(' / ').slice(0, 120)}）`);
        if (writes.length === 0 || writes.some((ttl) => (ttl > cache.CACHE_TTL_EMPTY) !== ok)) fail(`キャッシュの長さが読んだページのものでない（${writes.join(',')}）`);
      } else if (oneDocument) sameDocument(result.url, result.content, result.screenshot);
      else if (stays) {
        if (result.contentStatus !== 'body' || !result.content?.includes('本文です')) fail(`元のページの本文でない（${result.contentStatus}）`);
      } else {
        if (result.contentStatus !== 'unavailable') fail(`開けなかったのに contentStatus: ${result.contentStatus}`);
        if (writes.some((ttl) => ttl > cache.CACHE_TTL_EMPTY)) fail(`開けなかった結果を長くキャッシュした（${writes.join(',')}）`);
      }
      return bad;
    }

    const asPage = stays || outcome === 'body404' || outcome === 'latePush';
    const read = async (res: Response) => ({ status: res.status, body: (await res.json()) as { url?: string; success?: boolean; markdown?: string; screenshot?: string; error?: string; retryable?: boolean } });
    const judge = async (what: string, res: Response, expectPage: boolean) => {
      const { status, body } = await read(res);
      const ok = status === 200 && body.success !== false;
      if (status === 200 && !realUrl(body.url)) fail(`${what}: 200 の url が ${body.url}`);
      if (expectPage && !ok) fail(`${what}: サイトのページなのに ${status} ${body.error ?? ''}`.slice(0, 200));
      if (oneDocument) {
        if (ok) sameDocument(body.url, body.markdown, body.screenshot);
      } else if (!expectPage && ok) fail(`${what}: 開けなかったのに 200 で成功（url ${body.url}）`);
      // 本文の無い 404 は、やり直しても同じ（500 はやり直せる）
      if (status !== 200 && outcome.startsWith('empty') && body.retryable !== (outcome === 'empty500')) fail(`${what}: ${outcome} の retryable が ${body.retryable}`);
    };
    const extract = shot ? { extract: { markdown: true, screenshot: true } } : {};
    if (entry === 'action:oneShot') await judge('1 回きり', await post({ url, ...extract, ...waitMove }), asPage);
    if (entry === 'action:navigate') await judge('navigate', await post({ url: `${base}/ok?r=${row}`, actions: [{ type: 'navigate', url }] }), asPage);
    if (entry === 'action:session') {
      const sessionId = `sess_${row.replace(/[^a-z0-9]/gi, '').slice(-40)}`;
      try {
        await judge('セッションの最初', await post({ url, sessionId, createSession: true, ...extract, ...waitMove }), asPage);
        // 次の呼び出し（移動しない）は止まらない。url を渡せば、また開ける
        const next = await read(await post({ sessionId, extract: { markdown: true } }));
        if (next.status !== 200) fail(`セッションの次の呼び出しが ${next.status}（${next.body.error ?? ''}）`.slice(0, 200));
        else if (next.body.url?.startsWith('chrome-error:')) fail(`セッションの次の呼び出しの url が ${next.body.url}`);
        const again = await read(await post({ sessionId, url: `${base}/ok?r=${row}-again` }));
        if (again.status !== 200 || !again.body.markdown?.includes('本文です')) fail(`セッションで、また開けない（${again.status}）`);
      } finally {
        await post({ sessionId, closeSession: true });
      }
    }
    return bad;
  }

  test('どの入口・どの行き先でも、開けなかったページを成功にしない', async () => {
    const rows = ENTRIES.flatMap((entry) => OUTCOMES.flatMap((outcome) => variants(entry, outcome).map((viaJs) => [entry, outcome, viaJs] as const)));
    const violations: string[] = [];
    // ブラウザの枠（既定で 1〜5。足りなければ待つ）を並べて使う。行ごとに別の URL なので、並べても互いのキャッシュに当たらない
    const queue = [...rows];
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) violations.push(...(await check(...next)));
      }),
    );
    expect(violations.sort()).toEqual([]);
    // 時間: 軽い負荷で約 30 秒。load average 14（6 CPU）で 46〜94 秒、全件の試験（同じく 15）では 120 秒を超えた。
    // 8 回目の再監査で 6 行（約 5%）を足し、load average 21 で約 100 秒。全件の試験の 120 秒の 5% 増しの 3 倍を超える
  }, 400_000);

  test('セッションの url が開けず、Chrome が誤りの画面を確定する前に goto が失敗を返しても、次の呼び出しは誤りの画面を返さない', async () => {
    // goto が、Chrome の誤りの画面の確定（と失敗の知らせ）より先に失敗を返す競争を、毎回起こす偽（本物の移動は、そのまま続く）
    const realGoto = Page.prototype.goto;
    const goto = spyOn(Page.prototype, 'goto').mockImplementation(function (this: Page, url: string, options?: GoToOptions) {
      const navigation = realGoto.call(this, url, options);
      if (!url.startsWith(refused)) return navigation;
      navigation.catch(() => {});
      return Promise.reject(new Error(`net::ERR_CONNECTION_REFUSED at ${url}`));
    });
    const sessionId = 'sess_navrace';
    try {
      // 作ったセッション（作った呼び出しが失敗したら閉じる）で、開けない url へ移る
      expect((await post({ url: `${base}/ok?r=race`, sessionId, createSession: true })).status).toBe(200);
      const first = await post({ url: `${refused}?r=race`, sessionId });
      expect(first.status).not.toBe(200);
      await Bun.sleep(300); // 誤りの画面が確定するまで
      const next = await post({ sessionId, extract: { markdown: true } });
      const body = (await next.json()) as { url?: string; error?: string; warnings?: string[] };
      // 同じセッション（作り直していない）
      expect([next.status, body.url?.startsWith('chrome-error:'), body.error, body.warnings]).toEqual([200, false, undefined, undefined]);
    } finally {
      goto.mockRestore();
      await post({ sessionId, closeSession: true });
    }
    // 単独で約 3 秒。負荷の下の 3 倍を超える
  }, 90_000);
});

/**
 * ページを移動させる呼び出し（puppeteer の型の受け手）の場所 → [同じ関数で watchMainFrameFailure を作るか, 上の表のどの入口で確かめるか、または確かめない理由]。
 * 鍵は「ファイル 囲む関数 呼び出しの一部の字」で、どれも 1 か所だけに当たること
 */
const NAVIGATIONS: Record<string, [watched: boolean, reason: string]> = {
  'src/browser_stealth.ts renderWithStealthBrowser page.goto(url,': [true, '表: scrape:browser・scrape:auto・scrape:renderJs（goto の直後と、読み取り・撮影のあとに確かめる）'],
  'src/browser_session.ts handleBrowserSessionAction page.goto(targetUrl,': [true, '表: action:oneShot・action:session'],
  'src/browser_session.ts runActionsOnPage page.goto(navigateTo,': [false, '表: action:navigate（runActionsOnPage は、handleBrowserSessionAction の watchMainFrameFailure の中で動く）'],
  "src/browser_session.ts handleBrowserSessionAction page.goto('about:blank')": [true, 'セッションのページを空のページに戻す（開けなかった呼び出しの後片付け。本文を読まない）'],
  'src/browser_stealth.ts bypassCloudflareTurnstile page.waitForNavigation(': [false, '確認の枠をクリックしたあとの移動を待つだけ。browser_action の中で動き、そこで watchMainFrameFailure が確かめる'],
  "src/services/social/transport.ts openWeiboSession page.goto('https://m.weibo.cn/',": [false, 'Cookie を受け取るためだけに開く（ページの本文を読まない）'],
  'src/services/social/transport.ts readPage page.goto(target,': [true, '読み取りのあとに確かめる（開けなければ描画の失敗）'],
  'src/services/tracking/carriers/browser_track.ts renderTrackingPage page.goto(url,': [true, '読み取りのあとに確かめる（開けなければ goto の失敗と同じに投げる）'],
};

test('ページを移動させる呼び出しは、どれも上の表の入口か、理由のある例外（NAVIGATIONS）に当たり、見張ると書いたものは同じ関数で watchMainFrameFailure を作る', () => {
  const p = project();
  const sites = p
    .methodCalls(['goto', 'reload', 'goBack', 'goForward', 'waitForNavigation'])
    .filter((s) => s.kind === 'computed' || p.checker.getTypeAtLocation(s.receiver).getSymbol()?.declarations?.some((d) => d.getSourceFile().fileName.includes('/puppeteer-core/')));
  const matches = (key: string, s: (typeof sites)[number]) => key.startsWith(`${s.at} `) && s.text.includes(key.slice(s.at.length + 1));
  expect(sites.filter((s) => !Object.keys(NAVIGATIONS).some((key) => matches(key, s))).map((s) => `${s.at} :${s.line} [${s.kind}] ${s.text.slice(0, 70)}`)).toEqual([]);
  // 当たる場所の無くなった例外・広すぎる例外は直す
  expect(Object.keys(NAVIGATIONS).map((key) => [key, sites.filter((s) => matches(key, s)).length]).filter(([, n]) => n !== 1)).toEqual([]);
  // 見張ると書いた場所は、同じ関数で watchMainFrameFailure を呼ぶ
  const watchers = new Set(p.references({ file: 'src/browser_stealth.ts', name: 'watchMainFrameFailure' }).filter((r) => r.kind === 'call' || r.kind === 'alias-call').map((r) => r.at));
  expect(Object.entries(NAVIGATIONS).filter(([key, [watched]]) => watched && !watchers.has(sites.find((s) => matches(key, s))?.at ?? '')).map(([key]) => key)).toEqual([]);
  // 型の検査器を作って型を引く: 単独で約 10 秒。負荷の下では 20 秒を超える組み立てに、型の検査が足される。その 3 倍を超える
}, 300_000);

/**
 * 移動の要求（isNavigationRequest）を見る場所 → 文書の ID で覚えない理由。表に無い場所は、同じいちばん外の関数で navigationDocumentId を呼ぶ
 * （応答・失敗の値を、どの文書のものかで覚え、確定しない移動（204・ダウンロード）の値を、読んだ文書のものにしない。8 回目の再監査 A）。
 * 鍵は「ファイル いちばん外の関数 その行の一部の字」で、どれも 1 か所だけに当たること
 */
const NAVIGATION_EVENTS: Record<string, string> = {
  'src/browser_engine.ts setupPageSecurity ? navigationHeaders : undefined': '要求ごとに、付けるヘッダーを決めるだけ（値を覚えない）',
  'src/browser_engine.ts setupPageSecurity const isMainDocument =': '要求ごとに、止めるかを決めるだけ（値を覚えない）',
  'src/services/audio_decode.ts lockPageOffline const local =': '要求ごとに、通すかを決めるだけ（値を覚えない）',
};

test('移動の要求の値を覚える場所は、文書の ID で覚える（NAVIGATION_EVENTS の例外のほか）', () => {
  const p = project();
  /** いちばん外の関数（ファイルの最上位の宣言）の名前 */
  const outermost = (node: ts.Node): string => {
    let n = node;
    while (n.parent && !ts.isSourceFile(n.parent)) n = n.parent;
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
    return ts.isVariableStatement(n) ? (n.declarationList.declarations[0]?.name.getText() ?? '(top)') : '(top)';
  };
  const at = (s: { file: string; node: ts.Node }) => `${s.file} ${outermost(s.node)}`;
  const sites = p.methodCalls(['isNavigationRequest']).map((s) => ({ at: at(s), line: s.node.getSourceFile().text.split('\n')[s.line - 1] ?? '', where: `${s.file}:${s.line}` }));
  const keyed = new Set(p.references({ file: 'src/browser_stealth.ts', name: 'navigationDocumentId' }).filter((r) => r.kind === 'call').map(at));
  const matches = (key: string, s: (typeof sites)[number]) => key.startsWith(`${s.at} `) && s.line.includes(key.slice(s.at.length + 1));
  expect(sites.filter((s) => !keyed.has(s.at) && !Object.keys(NAVIGATION_EVENTS).some((key) => matches(key, s))).map((s) => `${s.where} ${s.line.trim().slice(0, 100)}`)).toEqual([]);
  expect(Object.keys(NAVIGATION_EVENTS).map((key) => [key, sites.filter((s) => matches(key, s)).length]).filter(([, n]) => n !== 1)).toEqual([]);
  // 型の検査器は上の試験と共有する。単独で約 10 秒（組み立て）。負荷の下の 3 倍を超える
}, 300_000);

test('主のフレームの文書の ID（mainDocumentId）は、どの種類の確定（戻る・進むのキャッシュからの復元も）の loaderId から取り、見張りはどれもそれを付ける', () => {
  // puppeteer の Frame._loaderId は、新しい文書の読み込み（lifecycle の init）でだけ変わり、復元（type BackForwardCacheRestore）では前の文書のまま。
  // 読んだ文書の決まり（読んだあとの移動・読んだ文書の HTTP の状態）が復元で抜けた（9 回目の再監査 B F1）
  const p = project();
  const file = 'src/browser_stealth.ts';
  // Page.frameNavigated を聞くのは 1 か所（trackMainDocument）。その処理は、種類（type）で選ばずに、確定した文書の loaderId を置き場 mainDocuments に書く
  const subscriptions = p
    .methodCalls(['on', 'once', 'addListener', 'prependListener'])
    .filter((s) => ts.isCallExpression(s.node) && s.node.arguments[0] !== undefined && p.stringValues(s.node.arguments[0])?.includes('Page.frameNavigated'));
  expect(subscriptions.map((s) => s.at)).toEqual([`${file} trackMainDocument`]);
  const call = subscriptions[0]?.node;
  const handler = call && ts.isCallExpression(call) ? call.arguments[1] : undefined;
  if (!handler) throw new Error('Page.frameNavigated の処理が無い');
  const inside = (node: ts.Node) => node.getSourceFile() === handler.getSourceFile() && node.pos >= handler.pos && node.end <= handler.end;
  const store = p.moduleStores([file]).find((s) => s.name === 'mainDocuments');
  expect(store?.writes.filter((w) => w.how === 'set' && inside(w.node) && /\.frame\.loaderId\b/.test(w.text)).length).toBe(1);
  const typeReads: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'type') typeReads.push(node.getText());
    ts.forEachChild(node, visit);
  };
  visit(handler);
  expect(typeReads).toEqual([]);
  // mainDocumentId は、その置き場を読む。puppeteer の _loaderId を読むのは、置き場の側の puppeteerDocumentId だけ（ほかの読み手が復元を見落とさない）
  if (!store) throw new Error('置き場 mainDocuments が無い');
  expect(p.references({ declaration: store.node }).some((r) => r.at === `${file} mainDocumentId`)).toBe(true);
  expect([...new Set(p.methodCalls(['_loaderId']).map((s) => s.at))]).toEqual([`${file} puppeteerDocumentId`]);
  expect([...new Set(p.references({ file, name: 'puppeteerDocumentId' }).map((r) => `${r.at} ${r.kind}`))].sort()).toEqual([`${file} mainDocumentId call`, `${file} trackMainDocument call`]);
  // 文書の ID を使う見張り（watchMainFrameFailure）は、作るたびに trackMainDocument を呼ぶ（ページごとに 1 回だけ付き、ページを閉じるまで覚える）
  expect(p.references({ file, name: 'trackMainDocument' }).map((r) => `${r.at} ${r.kind}`)).toEqual([`${file} watchMainFrameFailure call`]);
  // 型の検査器は上の試験と共有する。単独で約 10 秒（組み立て）。負荷の下の 3 倍を超える
}, 300_000);
