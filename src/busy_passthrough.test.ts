import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ResourceBusyError } from './errors.js';
import * as httpFetcher from './http_fetcher.js';
import { app } from './index.js';
import { bodyBudget } from './net/body_budget.js';
import { egressBusyError } from './net/egress.js';
import { integratedSearch } from './scraper.js';
import * as tenantCache from './security/tenant_cache.js';
import { getLyrics } from './services/lyrics.js';
import * as yahoo from './services/yahoo.js';
import { searchYahooRealtime } from './services/yahoo.js';
import * as browserTrack from './services/tracking/carriers/browser_track.js';
import { DATA_URI_PREFIX, signatureUri } from './services/shazam_signature.js';
import { searchYahooRealtimePage } from './services/yahoo_realtime_api.js';
import { toneBursts } from './test_fixtures/audio.js';
import { attachVideoTranscripts } from './services/youtube.js';
import { busyOf, within } from './test_fixtures/browser_slots.js';

/**
 * Sora の側の混み合い（ResourceBusyError。ここでは読み込み中の本文の予算）は、サービスの中の catch で、上流の失敗や「使えない」の結果に書き換えない。
 * REST は、本物の経路（app.request → サービス → 取得）で 429・Retry-After・RESOURCE_BUSY になる。上流（気象庁・P2P・YouTube・LRCLIB・FxTwitter）の応答だけを作り物にする。
 * 以前は、/realtime/post が 502、/disaster/earthquake が 500、/youtube/* が 502、/lyrics が 200 の search-unavailable、YouTube の scrape が unavailable のページだった
 */

const BIG = 'x'.repeat(256 * 1024);
let jmaDown = false;
/** 気象庁の一覧は読めて、各報の詳細の本文が大きい */
let jmaDetailBig = false;
let bigPart: 'none' | 'page' | 'caption' | 'overview' = 'none';
/** 出口のゲートウェイの接続の上限（fetchWithSafeRedirects が、取得の前に投げる） */
let egressBusy: ResourceBusyError | undefined;
/** Bun の fetch（固定の提供元への取得）が、ゲートウェイの混雑で断られる宛先（net/egress_fetch.ts と同じ egressBusyError） */
let fetchBusy: RegExp | undefined;

const law = (id: string, title: string) => ({ law_info: { law_id: id, law_num: 'x' }, revision_info: { law_title: title } });
const SHAZAM_HIT = { matches: [{ id: '900001', offset: 61.25, timeskew: 0.0001, frequencyskew: 0 }], track: { key: '900001', title: 'テスト曲', subtitle: 'テスト歌手', trackadamid: '1700000001', sections: [] } };

/** 上流の応答（中身は作り物）。予算が埋まっていれば、本文を読むところ（readBodyWithLimit）で断られる */
function upstream(href: string): Response {
  const url = new URL(href);
  if (url.hostname === 'www.jma.go.jp') {
    if (jmaDown) return new Response('down', { status: 503 });
    if (bigPart === 'overview' && url.pathname.includes('/overview_forecast/')) return new Response(BIG);
    if (!jmaDetailBig) return Response.json([]);
    return url.pathname.endsWith('/list.json')
      ? Response.json([{ eid: '20261203000000', ttl: '震源・震度情報', at: '2026-12-03T00:00:00+09:00', anm: 'テストの震源', cod: '+35.0+139.0-10000/', mag: '3.0', maxi: '3', json: 'detail.json' }])
      : new Response(BIG);
  }
  if (url.hostname === 'audio.example') return new Response(new Uint8Array(4096), { headers: { 'content-type': 'audio/mpeg' } });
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
  if (url.hostname === 'laws.e-gov.go.jp') return Response.json(url.pathname === '/api/2/keyword' ? { items: [law('KW1', '民法施行法')] } : { laws: [law('129AC0000000089', '民法')] });
  if (url.hostname === 'msearch.gsi.go.jp') return Response.json([{ geometry: { coordinates: [139.7671, 35.6812] }, properties: { title: '東京都千代田区丸の内一丁目' } }]);
  if (url.hostname === 'nominatim.openstreetmap.org') return Response.json([{ lat: '35.70', lon: '139.80', display_name: '丸の内, 千代田区, 東京都', address: {} }]);
  if (url.hostname === 'cyberjapandata2.gsi.go.jp') return Response.json({ elevation: 3, hsrc: '5m' });
  if (url.hostname === 'api.openpoiapi.com') return Response.json({ count: 0, results: [] });
  if (url.hostname === 'amp.shazam.com') return Response.json(SHAZAM_HIT);
  if (url.hostname === 'itunes.apple.com') return Response.json({ resultCount: 0, results: [] });
  if (url.hostname === 'example.com') return new Response('<html><body><p>watched page (test)</p></body></html>', { headers: { 'content-type': 'text/html' } });
  // UPS・FedEx・DHL の API（鍵を設定した運用）。DHL の 404 は、見つからない番号
  if (url.hostname === 'onlinetools.ups.com' || url.hostname === 'apis.fedex.com') return Response.json({ access_token: 't', expires_in: 3600 });
  if (url.hostname === 'api-eu.dhl.com') return Response.json({ detail: 'No shipment with given tracking number found.' }, { status: url.searchParams.get('trackingNumber') === '9999999999' ? 404 : 200 });
  if (/(^|\.)(kuronekoyamato\.co\.jp|sagawa-exp\.co\.jp|japanpost\.jp|seino\.co\.jp|fukutsu\.co\.jp)$/.test(url.hostname)) return new Response('<html><body>tracking (test)</body></html>', { headers: { 'content-type': 'text/html' } });
  throw new Error(`unexpected upstream in test: ${href}`);
}

const cleanups: Array<() => void> = [];
const previousModules = process.env.SORA_MODULES;
beforeEach(() => {
  process.env.SORA_MODULES = 'all,lyrics,shazam';
  jmaDown = false;
  jmaDetailBig = false;
  bigPart = 'none';
  egressBusy = undefined;
  fetchBusy = undefined;
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (fetchBusy?.test(href)) throw egressBusyError();
    return upstream(href);
  }) as never);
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

  test('POST /disaster/earthquake（一覧は読めて、報の詳細の本文。津波「不明」の地震にしてキャッシュに入れない）', async () => {
    jmaDetailBig = true;
    holdBudget(64 * 1024);
    await expectBusy('/disaster/earthquake', {});
  });

  test('POST /music/recognize（音声の URL の本文）', async () => {
    holdBudget();
    await expectBusy('/music/recognize', { url: 'https://audio.example/a.mp3', noCache: true });
  });

  test('POST /music/recognize（外への接続の上限）', async () => {
    egressBusy = new ResourceBusyError('外への接続が上限に達しています', 'connection_limit', 5, 'egress');
    await expectBusy('/music/recognize', { url: 'https://audio.example/b.mp3', noCache: true });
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

  // 運送会社を指定した照会は、混み合いを status: 'error' の 200 にしない（自動判別は、候補ごとの誤りにする。docs/reference.md のとおり）
  test.each([
    ['yamato', '123456789012'],
    ['sagawa', '123456789013'],
    ['japanpost', '123456789014'],
    ['seino', '1234567890'],
    ['fukutsu', '1234567890'],
  ])('POST /tracking（%s の本文）', async (carrier, trackingNumber) => {
    holdBudget();
    await expectBusy('/tracking', { trackingNumber, carrier, noCache: true });
  });

  // 鍵を設定した UPS・FedEx・DHL の API の混み合いを、ブラウザ・案内（番号ごとの共有キャッシュに 5 分）に退避しない
  describe('運送会社の API（鍵を設定した運用）', () => {
    const KEYS = { SORA_TRACKING_UPS_CLIENT_ID: 'id', SORA_TRACKING_UPS_CLIENT_SECRET: 'secret', SORA_TRACKING_FEDEX_CLIENT_ID: 'id', SORA_TRACKING_FEDEX_CLIENT_SECRET: 'secret', SORA_TRACKING_DHL_API_KEY: 'key' };
    beforeEach(() => {
      const previous = Object.fromEntries(Object.keys(KEYS).map((k) => [k, process.env[k]]));
      Object.assign(process.env, KEYS);
      // 公式ページはブラウザで読めなかったことにする（直す前は、ここから案内に退避していた）
      const render = spyOn(browserTrack, 'renderTrackingPage').mockResolvedValue(undefined);
      cleanups.push(() => render.mockRestore(), () => {
        for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      });
    });
    test.each([
      ['ups', '1Z999AA10123456784'],
      ['fedex', '123456789012'],
      ['dhl', '1234567890'],
      ['dhl', '9999999999'], // 404 の本文（見つからない理由）を読むところ
    ])('POST /tracking（%s の API の本文 %s）', async (carrier, trackingNumber) => {
      holdBudget();
      await expectBusy('/tracking', { trackingNumber, carrier });
    });
  });

  test('POST /scrape の YouTube の動画（unavailable のページにして共有のキャッシュに入れない）', async () => {
    holdBudget();
    await expectBusy('/scrape', { url: 'https://www.youtube.com/watch?v=busyTest003' });
  });

  test('POST /weather（予報は読めて、概況の本文で断られる。概況の欠けた予報にして共有のキャッシュに入れない）', async () => {
    bigPart = 'overview';
    holdBudget(64 * 1024);
    await expectBusy('/weather', { city: '東京', noCache: true });
  });

  test('POST /watch/check（id なしの一括）は、全体を止めず、その対象に混み合いの errorCode と retryAfterSec を付ける', async () => {
    const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const { target } = (await (await post('/watch/register', { url: 'https://example.com/watch-busy' })).json()) as { target: { id: string } };
    holdBudget();
    const res = await within(Promise.resolve(post('/watch/check', {})), 10_000);
    expect(res.status).toBe(200);
    const { results } = (await res.json()) as { results: Array<Record<string, unknown>> };
    expect(results.find((r) => r.targetId === target.id)).toMatchObject({ changed: false, errorCode: 'RESOURCE_BUSY', retryAfterSec: 5 });
  });
});

describe('Bun の fetch（固定の提供元への取得）が外への接続の上限で断られても、本物の経路で 429・Retry-After・RESOURCE_BUSY', () => {
  test('POST /gov/laws（法令名の補完検索。キーワードだけの結果にして 24 時間キャッシュしない）', async () => {
    fetchBusy = /\/api\/2\/laws\?law_title=/;
    await expectBusy('/gov/laws', { keyword: '民法', noCache: true });
  });

  test('POST /weather（概況。予報だけの結果にして共有のキャッシュに入れない）', async () => {
    fetchBusy = /\/overview_forecast\//;
    await expectBusy('/weather', { city: '東京', noCache: true });
  });

  test('POST /geo/elevation（番地まである住所の国土地理院。Nominatim の答えにして 24 時間キャッシュしない）', async () => {
    fetchBusy = /^https:\/\/msearch\.gsi\.go\.jp\//;
    await expectBusy('/geo/elevation', { address: '東京都千代田区丸の内1-9-1', noCache: true });
  });

  test('POST /geo/poi（OpenPOI。500 GEO_ERROR に包まない）', async () => {
    fetchBusy = /^https:\/\/api\.openpoiapi\.com\//;
    await expectBusy('/geo/poi', { query: 'ラーメン', lat: 35.68, lon: 139.76 });
  });

  describe('POST /music/recognize/signature（502 に包まない）', () => {
    const { uri, sampleMs } = signatureUri(toneBursts(1000, 5));
    test.each([['Shazam', /^https:\/\/amp\.shazam\.com\//], ['iTunes（Shazam は当たった）', /^https:\/\/itunes\.apple\.com\//]])('%s', async (_, busyAt) => {
      fetchBusy = busyAt;
      await expectBusy('/music/recognize/signature', { signature: uri.slice(DATA_URI_PREFIX.length), sampleMs });
    });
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

  describe('X の投稿の全文の取得（FxTwitter。長い投稿の本文を補う）', () => {
    // Yahoo の X の検索が返した、途中で切れていそうな長い投稿（中身は作り物）
    const longPost = { id: '1900000000000000009', author_handle: 'test_user', author_name: 'テストの人', text: `ウィジェット${'の新しい発表です。'.repeat(30)}`, url: 'https://x.com/test_user/status/1900000000000000009', created_at: 1764720000 };
    const busy = () => new ResourceBusyError('外への接続が上限に達しています', 'connection_limit', 5, 'egress');

    test('search_realtime（searchYahooRealtime）は、混み合いを握って補わない結果にせず、投げる（REST は 429）', async () => {
      egressBusy = busy();
      const callMcp = async () => ({ content: [{ text: JSON.stringify({ items: [longPost] }) }] });
      const error = await busyOf(within(searchYahooRealtime({ query: 'ウィジェット', _callMcp: callMcp, _termTotals: async () => ({}) } as never)));
      expect(error).toBe(egressBusy as ResourceBusyError);
    });

    test('search_deep（integratedSearch）は、補わない投稿のまま返し、degraded に realtime を付けて、キャッシュに入れない', async () => {
      egressBusy = busy();
      const web = spyOn(yahoo, 'searchYahooWeb').mockResolvedValue({ items: [{ title: 'ウィジェット', url: 'https://example.com/widget', snippet: 'ウィジェット' }], count: 1 } as never);
      const rt = spyOn(yahoo, 'searchYahooRealtime').mockResolvedValue({ items: [longPost], count: 1 } as never);
      const set = spyOn(tenantCache, 'setToTenantCache');
      cleanups.push(() => web.mockRestore(), () => rt.mockRestore(), () => set.mockRestore());
      const result: any = await within(integratedSearch({ tenantId: 'name:A', query: 'ウィジェット 発表 busy', limit: 1, includeRealtime: true, scrapeContent: false }), 10_000);
      expect(result.realtime.items.map((item: any) => item.url)).toEqual([longPost.url]);
      expect(result.degraded).toContain('realtime');
      expect((set.mock.calls as unknown[][]).filter((call) => String(call[1]).startsWith('search:integrated:'))).toEqual([]);
    });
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
