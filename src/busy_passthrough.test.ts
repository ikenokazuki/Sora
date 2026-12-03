import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ResourceBusyError } from './errors.js';
import * as httpFetcher from './http_fetcher.js';
import { app } from './index.js';
import { bodyBudget } from './net/body_budget.js';
import { getLyrics } from './services/lyrics.js';
import { searchYahooRealtimePage } from './services/yahoo_realtime_api.js';
import { attachVideoTranscripts } from './services/youtube.js';
import { busyOf, within } from './test_fixtures/browser_slots.js';

/**
 * Sora の側の混み合い（ResourceBusyError。ここでは読み込み中の本文の予算）は、サービスの中の catch で、上流の失敗や「使えない」の結果に書き換えない。
 * REST は、本物の経路（app.request → サービス → 取得）で 429・Retry-After・RESOURCE_BUSY になる。上流（気象庁・P2P・YouTube・LRCLIB・FxTwitter）の応答だけを作り物にする。
 * 以前は、/realtime/post が 502、/disaster/earthquake が 500、/youtube/* が 502、/lyrics が 200 の search-unavailable、YouTube の scrape が unavailable のページだった
 */

const BIG = 'x'.repeat(256 * 1024);
let jmaDown = false;
let bigPart: 'none' | 'page' | 'caption' = 'none';
/** 出口のゲートウェイの接続の上限（fetchWithSafeRedirects が、取得の前に投げる） */
let egressBusy: ResourceBusyError | undefined;

/** 上流の応答（中身は作り物）。予算が埋まっていれば、本文を読むところ（readBodyWithLimit）で断られる */
function upstream(href: string): Response {
  const url = new URL(href);
  if (url.hostname === 'www.jma.go.jp') return jmaDown ? new Response('down', { status: 503 }) : Response.json([]);
  if (url.hostname === 'api.p2pquake.net' || url.hostname === 'lrclib.net') return Response.json([]);
  if (url.hostname === 'www.youtube.com') {
    if (url.pathname === '/youtubei/v1/player') {
      return Response.json({
        playabilityStatus: { status: 'OK' },
        videoDetails: { title: 'テストの動画', lengthSeconds: '60' },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=ja', languageCode: 'ja' }] } },
      });
    }
    if (url.pathname === '/api/timedtext') return new Response(bigPart === 'caption' ? BIG : JSON.stringify({ events: [{ tStartMs: 0, segs: [{ utf8: 'てすと' }] }] }));
    if (url.pathname === '/feeds/videos.xml') return new Response('<feed></feed>', { headers: { 'content-type': 'application/atom+xml' } });
    return new Response(bigPart === 'page' ? BIG : '<html><body>watch page (test)</body></html>', { headers: { 'content-type': 'text/html' } });
  }
  if (url.pathname.startsWith('/2/status/')) return Response.json({ tweet: { id: url.pathname.split('/').at(-1), text: 'テストの投稿' } });
  throw new Error(`unexpected upstream in test: ${href}`);
}

const cleanups: Array<() => void> = [];
const previousModules = process.env.SORA_MODULES;
beforeEach(() => {
  process.env.SORA_MODULES = 'all,lyrics';
  jmaDown = false;
  bigPart = 'none';
  egressBusy = undefined;
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) =>
    upstream(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)) as never);
  const safeSpy = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
    if (egressBusy) throw egressBusy;
    return { finalUrl: url, response: upstream(url) };
  }) as never);
  cleanups.push(() => fetchSpy.mockRestore(), () => safeSpy.mockRestore());
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  if (previousModules === undefined) delete process.env.SORA_MODULES; else process.env.SORA_MODULES = previousModules;
});

/** 本文の予算を、headroom バイトを残して埋める（ほかの取得が使っている状態） */
function holdBudget(headroom = 0) {
  const hold = bodyBudget['totalBytes']() - bodyBudget.used() - headroom;
  bodyBudget.reserve('name:filler', hold);
  cleanups.push(() => bodyBudget.release('name:filler', hold));
}

async function expectBusy(path: string, body: unknown) {
  const res = await within(Promise.resolve(app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })), 10_000);
  expect(await res.json()).toMatchObject({ code: 'RESOURCE_BUSY', status: 429, retryable: true });
  expect(res.status).toBe(429);
  expect(res.headers.get('retry-after')).toBe('5');
}

describe('本文の予算が埋まっていたら、本物の経路でも 429・Retry-After・RESOURCE_BUSY', () => {
  test('POST /realtime/post（FxTwitter の本文）', async () => {
    holdBudget();
    await expectBusy('/realtime/post', { statusId: '1900000000000000001' });
  });

  test('POST /disaster/earthquake（気象庁の本文。P2P へは退避しない）', async () => {
    holdBudget();
    await expectBusy('/disaster/earthquake', { noCache: true });
  });

  test('POST /disaster/earthquake（気象庁が落ちていて、退避先の P2P の本文）', async () => {
    jmaDown = true;
    holdBudget();
    await expectBusy('/disaster/earthquake', { noCache: true });
  });

  test('POST /youtube/channel（チャンネルの feed の本文）', async () => {
    holdBudget();
    await expectBusy('/youtube/channel', { url: `UC${'a'.repeat(22)}`, noCache: true });
  });

  test('POST /youtube/transcript（player と動画のページの本文）', async () => {
    holdBudget();
    await expectBusy('/youtube/transcript', { url: 'busyTest001', noCache: true });
  });

  test.each(['page', 'caption'] as const)('POST /youtube/transcript（player は読めて、%s の本文で断られる）', async (part) => {
    bigPart = part;
    holdBudget(64 * 1024);
    await expectBusy('/youtube/transcript', { url: 'busyTest002', noCache: true });
  });

  test('POST /lyrics（LRCLIB の本文）', async () => {
    holdBudget();
    await expectBusy('/lyrics', { title: 'テストの曲', noCache: true });
  });

  test('POST /scrape の YouTube の動画（unavailable のページにして共有のキャッシュに入れない）', async () => {
    holdBudget();
    await expectBusy('/scrape', { url: 'https://www.youtube.com/watch?v=busyTest003' });
  });
});

describe('サービスの関数も、混み合いを書き換えずに投げる', () => {
  test('動画の検索に付ける字幕（attachVideoTranscripts）', async () => {
    holdBudget();
    await busyOf(within(attachVideoTranscripts({ items: [{ url: 'https://www.youtube.com/watch?v=busyTest004' }] }, 'テスト', { count: 1, maxChars: 500, noCache: true })));
  });

  test('X のリアルタイム検索の 1 ページ（外への接続の上限）', async () => {
    egressBusy = new ResourceBusyError('外への接続が上限に達しています', 'connection_limit', 5, 'egress');
    expect(await busyOf(within(searchYahooRealtimePage({ query: 'テスト' })))).toBe(egressBusy);
  });

  describe('歌詞の AWA・TuneCore（LRCLIB に無い曲）', () => {
    const busy = new ResourceBusyError('Web 検索の予算を使い切りました', 'tenant_budget', 5, 'yahoo');
    const lrclibNotFound = (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch;
    const noSeeds = async () => ({ items: [] });
    const rejectBusy = async (): Promise<never> => { throw busy; };
    const linkcoreSeed = async () => ({ items: [{ url: 'https://linkco.re/AbCd1234', title: 'テストの曲 by テストの人 | TuneCore Japan' }] });
    test.each([
      ['AWA の検索', { awa: { search: rejectBusy }, linkcore: { search: noSeeds } }],
      ['TuneCore の検索', { awa: { search: noSeeds }, linkcore: { search: rejectBusy } }],
      ['TuneCore のリリースページ', { awa: { search: noSeeds }, linkcore: { search: linkcoreSeed, fetchPage: rejectBusy } }],
    ] as const)('%s', async (_, deps) => {
      expect(await busyOf(within(getLyrics({ title: 'テストの曲', artist: 'テストの人', noCache: true }, { fetchFn: lrclibNotFound, ...deps })))).toBe(busy);
    });
  });
});
