import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { closeSharedBrowser, resolveChromiumPath } from './browser_engine.js';
import * as stealth from './browser_stealth.js';
import * as cache from './cache.js';
import { browserRoutes } from './routes/browser.js';
import { scrapeUrl } from './scraper.js';
import { within } from './test_fixtures/wait.js';

/**
 * 種類の検査「移動の失敗を成功として返さない」（v5 の前の 5 回目の再監査。3 回続けて、別の入口・別の行き先で見つかった）。
 * 入口（scrape の browser・auto・renderJs、browser_action の 1 回きり・セッションの最初と次・navigate のアクション）×
 * 主のフレームの行き先（つながらない・名前を引けない・本文の無い 404/500・本文のある 404・ダウンロード・204）を、直接と JavaScript の移動の両方で、
 * 本物の Chromium で回す。決まりは 1 つ:
 * - 開けなかったら、失敗か unavailable（scrape）。browser_action は失敗（本文のある 404 は、サイトが返したページなので成功）
 * - 成功の url が、Chrome の誤りの画面（chrome-error://）や空のページ（about:）にならない
 * - 開けなかった結果を、長く（1 分を超えて）キャッシュしない
 * - セッションは止まったままにならない（次の呼び出しが 200 で、url を渡せばまた開ける）
 * JavaScript の移動がダウンロード・204 なら、ページは元のまま（元のページの本文が正しい答え）
 */

type Outcome = 'refused' | 'unresolved' | 'empty404' | 'empty500' | 'body404' | 'download' | 'noContent';
const OUTCOMES: Outcome[] = ['refused', 'unresolved', 'empty404', 'empty500', 'body404', 'download', 'noContent'];
const ENTRIES = ['scrape:browser', 'scrape:auto', 'scrape:renderJs', 'action:oneShot', 'action:session', 'action:navigate'] as const;
type Entry = (typeof ENTRIES)[number];

const FILLER = '本文です。'.repeat(60);
const html = (body: string, status = 200) => new Response(`<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

describe.skipIf(!resolveChromiumPath())('移動の失敗を成功として返さない（入口 × 行き先）', () => {
  const keys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'SORA_FETCH_ALLOW_PRIVATE_NETWORK'];
  let saved: Record<string, string | undefined> = {};
  let server: ReturnType<typeof Bun.serve>;
  let base = '';
  let refused = '';
  let setToCache: ReturnType<typeof spyOn<typeof cache, 'setToCache'>>;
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
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => {
        const { pathname, searchParams } = new URL(req.url);
        if (pathname === '/ok') return html(`<main><h1>見出し</h1><p>${FILLER}</p></main>`);
        if (pathname === '/empty404') return new Response(null, { status: 404 });
        if (pathname === '/empty500') return new Response(null, { status: 500 });
        if (pathname === '/body404') return html(`<main><h1>見つかりません</h1><p>${'そのページはありません。'.repeat(30)}</p></main>`, 404);
        if (pathname === '/download') return new Response('x'.repeat(10_000), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="a.bin"' } });
        if (pathname === '/noContent') return new Response(null, { status: 204 });
        // JavaScript で行き先へ移るページ（本文は元のページのもの。auto でもブラウザに切り替わるよう、静的な HTML には本文を置かない）
        if (pathname === '/js') return html(`<main id="m"></main><script>document.getElementById('m').innerHTML = '<p>${FILLER}</p>'; setTimeout(() => { location.href = ${JSON.stringify(searchParams.get('to'))}; }, 30);</script>`);
        return new Response('not found', { status: 404 });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    server.stop(true);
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

    // auto の直接の行き先のうち、静的な取得が答えるもの（ファイルのダウンロード）は、ブラウザの移動ではない（静的な取得が、届いたファイルを読む）
    const staticFile = entry === 'scrape:auto' && !viaJs && outcome === 'download';
    if (entry.startsWith('scrape:')) {
      const mode = entry === 'scrape:browser' ? { mode: 'browser' as const } : entry === 'scrape:renderJs' ? { renderJs: true } : {};
      const result = await within(40_000, scrapeUrl({ tenantId: `name:${row}`, url, ...mode })).catch((e: Error) => e);
      const writes = setToCache.mock.calls.filter(([key]) => String(key).includes(`r=${row}`)).map(([, , ttl]) => ttl ?? cache.CACHE_TTL_DEFAULT);
      if (result instanceof Error) {
        if (stays) fail(`元のページが残るのに失敗した（${result.message.slice(0, 120)}）`);
        if (writes.length > 0) fail(`失敗なのにキャッシュに書いた（${writes.join(',')}）`);
        return bad;
      }
      if (!realUrl(result.url)) fail(`成功の url が ${result.url}`);
      if (staticFile) return bad;
      if (stays) {
        if (result.contentStatus !== 'body' || !result.content?.includes('本文です')) fail(`元のページの本文でない（${result.contentStatus}）`);
      } else {
        if (result.contentStatus !== 'unavailable') fail(`開けなかったのに contentStatus: ${result.contentStatus}`);
        if (writes.some((ttl) => ttl > cache.CACHE_TTL_EMPTY)) fail(`開けなかった結果を長くキャッシュした（${writes.join(',')}）`);
      }
      return bad;
    }

    const asPage = stays || outcome === 'body404';
    const read = async (res: Response) => ({ status: res.status, body: (await res.json()) as { url?: string; success?: boolean; markdown?: string; error?: string; retryable?: boolean } });
    const judge = async (what: string, res: Response, expectPage: boolean) => {
      const { status, body } = await read(res);
      if (status === 200 && !realUrl(body.url)) fail(`${what}: 200 の url が ${body.url}`);
      if (expectPage && (status !== 200 || body.success === false)) fail(`${what}: サイトのページなのに ${status} ${body.error ?? ''}`.slice(0, 200));
      if (!expectPage && status === 200 && body.success !== false) fail(`${what}: 開けなかったのに 200 で成功（url ${body.url}）`);
      // 本文の無い 404 は、やり直しても同じ（500 はやり直せる）
      if (status !== 200 && outcome.startsWith('empty') && body.retryable !== (outcome === 'empty500')) fail(`${what}: ${outcome} の retryable が ${body.retryable}`);
    };
    if (entry === 'action:oneShot') await judge('1 回きり', await post({ url }), asPage);
    if (entry === 'action:navigate') await judge('navigate', await post({ url: `${base}/ok?r=${row}`, actions: [{ type: 'navigate', url }] }), asPage);
    if (entry === 'action:session') {
      const sessionId = `sess_${row.replace(/[^a-z0-9]/gi, '').slice(-40)}`;
      try {
        await judge('セッションの最初', await post({ url, sessionId, createSession: true }), asPage);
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
    // renderJs は mode: "browser" と同じ経路（scraper.ts の browserRequested）なので、直接の行き先だけ回す（時間の予算）
    const rows = ENTRIES.flatMap((entry) => OUTCOMES.flatMap((outcome) => (entry === 'scrape:renderJs' ? [false] : [false, true]).map((viaJs) => [entry, outcome, viaJs] as const)));
    const violations: string[] = [];
    // ブラウザの枠（既定で 1〜5。足りなければ待つ）を並べて使う。行ごとに別の URL なので、並べても互いのキャッシュに当たらない
    const queue = [...rows];
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) violations.push(...(await check(...next)));
      }),
    );
    expect(violations.sort()).toEqual([]);
  }, 120_000);
});
