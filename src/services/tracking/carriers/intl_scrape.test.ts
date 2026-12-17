import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { resolveChromiumPath } from '../../../browser_engine.js';
import * as browserTrack from './browser_track.js';
import {
  extractDatedEvents, findStatusHeadline, looksLikeChallenge, mentionsTrackingNumber, scopedBodyText, statusFromText,
} from './browser_track.js';
import { trackPackage } from '../../tracking.js';
import { parseUpsTrackPage } from './ups.js';
import { parseFedexTrackPage } from './fedex.js';
import { parseDhlTrackPage } from './dhl.js';

const UPS_INVALID_HTML = `<!DOCTYPE html><html><head><title>Tracking | UPS</title></head><body>
<header><nav>UPS tracking nav</nav></header>
<main><div role="alert">warning トラッキングナンバーが無効です このトラッキングナンバーは無効であるか、まだ有効になっていない可能性があります。</div></main>
<footer>Copyright UPS</footer></body></html>`;

const UPS_DELIVERED_HTML = `<!DOCTYPE html><html><head><title>Tracking | UPS</title></head><body>
<main><h1>Delivered</h1><p>Your package was delivered on January 5, 2026 at 10:30 AM.</p>
<table><tr><td>January 5, 2026, 10:30 AM</td><td>Delivered</td><td>Tokyo, JP</td></tr>
<tr><td>January 4, 2026, 8:00 PM</td><td>Departed Facility</td><td>Osaka, JP</td></tr></table></main></body></html>`;

const FEDEX_POSITIVE_HTML = `<!DOCTYPE html><html><head><title>Detailed Tracking</title></head><body>
<main><h1>Delivered</h1><p>January 5, 2026 at 10:30 AM - Delivered, Front door</p>
<p>January 4, 2026 at 8:00 PM - On FedEx vehicle for delivery</p></main></body></html>`;

const DHL_DELIVERED_HTML = `<!DOCTYPE html><html><head><title>Tracking - DHL</title></head><body>
<main><div class="c-tracking-result"><p>1234567890</p><p>DELIVERED</p><p>Origin: SALT LAKE CITY - United States of America</p><p>January 5, 2026 Shipment delivered</p></div></main></body></html>`;

const DHL_EMPTY_FORM_HTML = `<!DOCTYPE html><html><head><title>Tracking - DHL</title></head><body>
<main><h1>Track &amp; Trace</h1><p>Enter your tracking number(s)</p><p>Frequently Asked Questions</p></main></body></html>`;

describe('intl tracking page parsing (fixtures)', () => {
  test('ups invalid number is not_found', () => {
    expect(parseUpsTrackPage(UPS_INVALID_HTML, 'Tracking | UPS')).toEqual({ notFound: true });
  });
  test('ups delivered page keeps status and dated events', () => {
    const r = parseUpsTrackPage(UPS_DELIVERED_HTML, 'Tracking | UPS');
    expect(r).toMatchObject({ status: 'delivered' });
    if (r && !('notFound' in r) && !('challenge' in r)) {
      expect(r.events.length).toBeGreaterThan(0);
    }
  });
  test('fedex no-results url is not_found', () => {
    const r = parseFedexTrackPage('<html><body>Your tracking number can\'t be found.</body></html>', 'https://www.fedex.com/fedextrack/no-results-found?trknbr=1', 'x');
    expect(r).toEqual({ notFound: true });
  });
  test('fedex delivered page keeps status', () => {
    const r = parseFedexTrackPage(FEDEX_POSITIVE_HTML, 'https://www.fedex.com/fedextrack/', 'Detailed Tracking');
    expect(r).toMatchObject({ status: 'delivered' });
  });
  test('dhl delivered card is delivered', () => {
    const r = parseDhlTrackPage(DHL_DELIVERED_HTML, 'Tracking - DHL');
    expect(r).toMatchObject({ status: 'delivered' });
  });
  test('dhl empty form is unknown, never not_found', () => {
    expect(parseDhlTrackPage(DHL_EMPTY_FORM_HTML, 'Tracking - DHL')).toBeUndefined();
  });
  test('challenge pages are detected, not parsed', () => {
    const html = '<html><head><title>Access Denied</title></head><body>Access Denied reference id 123</body></html>';
    expect(looksLikeChallenge('Access Denied', 'Access Denied')).toBe(true);
    expect(parseUpsTrackPage(html, 'Access Denied')).toEqual({ challenge: true });
  });
  test('scoped text drops header/footer noise', () => {
    const scoped = scopedBodyText(UPS_INVALID_HTML);
    expect(scoped).not.toContain('Copyright');
    expect(scoped).toContain('トラッキングナンバーが無効');
  });
  test('status mapping covers EN/JA', () => {
    expect(statusFromText('Out for delivery')).toBe('in_transit');
    expect(statusFromText('配達完了しました')).toBe('delivered');
    expect(statusFromText('Shipment information received')).toBe('registered');
    expect(statusFromText('nothing here')).toBe('unknown');
  });
  test('dated extractor skips undated lines', () => {
    expect(extractDatedEvents('no dates\nJanuary 5, 2026 ok')).toHaveLength(1);
  });
  test('headline picks the status line', () => {
    expect(findStatusHeadline('foo\nDelivered today\nbar')).toContain('Delivered');
  });
});

// 本物のページは 300 字を超える（案内の文など）。本文を 1 行につぶすと、行ごとの履歴と状態の行を読めない
const FILLER = '<p>' + 'Track another package. Manage your deliveries, get alerts and change delivery options. '.repeat(4) + '</p>';
const LONG_UPS = `<html><body><main><h1>Delivered</h1>${FILLER}
<table><tr><td>January 5, 2026, 10:30 AM</td><td>Delivered</td><td>Tokyo, JP</td></tr>
<tr><td>January 4, 2026, 8:00 PM</td><td>Departed Facility</td><td>Osaka, JP</td></tr></table></main></body></html>`;
const LONG_FEDEX = `<html><body><main><h1>Delivered</h1>${FILLER}<p>January 5, 2026 at 10:30 AM - Delivered, Front door</p><p>January 4, 2026 at 8:00 PM - On FedEx vehicle for delivery</p></main></body></html>`;
const LONG_DHL = `<html><body><main><div class="c-tracking-result"><p>DELIVERED</p>${FILLER}<p>January 5, 2026 Shipment delivered</p><p>January 4, 2026 Arrived at Delivery Facility</p></div></main></body></html>`;

describe('ブラウザで読んだ追跡ページは、要素の区切りを行として読む', () => {
  test('300 字を超えるページでも、UPS・FedEx・DHL の状態の行と日付つきの履歴を返す', () => {
    const got = [
      parseUpsTrackPage(LONG_UPS, 'Tracking | UPS'),
      parseFedexTrackPage(LONG_FEDEX, 'https://www.fedex.com/fedextrack/', 'Detailed Tracking'),
      parseDhlTrackPage(LONG_DHL, 'Tracking - DHL'),
    ].map((r) => (r && 'status' in r ? [r.status, r.statusText, r.events.map((e) => e.date)] : r));
    expect(got).toEqual([
      ['delivered', 'Delivered', ['January 5, 2026', 'January 4, 2026']],
      ['delivered', 'Delivered', ['January 5, 2026', 'January 4, 2026']],
      ['delivered', 'DELIVERED', ['January 5, 2026', 'January 4, 2026']],
    ]);
  });

  test('scopedBodyText はブロックの要素ごとに改行し、表のセルは空白で区切る', () => {
    expect(scopedBodyText('<main><h1>Delivered</h1><table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table><p>x<br>y</p></main>')).toBe('Delivered\na b\nc\nx\ny');
  });

  describe('自動判別', () => {
    const KEYS = ['SORA_TRACKING_FEDEX_CLIENT_ID', 'SORA_TRACKING_FEDEX_CLIENT_SECRET'];
    const saved: Record<string, string | undefined> = {};
    let render: ReturnType<typeof spyOn<typeof browserTrack, 'renderTrackingPage'>>;
    let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
    beforeEach(() => {
      for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
      // 本物のページと同じく、尋ねた番号を（区切って）出す
      render = spyOn(browserTrack, 'renderTrackingPage').mockImplementation(async (url) => ({ title: 'Detailed Tracking', finalUrl: url, bodyText: 'TRACKING ID\n1234 5678 9012 345\nDelivered', html: LONG_FEDEX }));
      fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response('not found', { status: 404 })) as never);
    });
    afterEach(() => {
      render.mockRestore();
      fetchSpy.mockRestore();
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    });

    test('資格情報なしの FedEx で配達済みのページなら、not_found にせず配達済みを返す', async () => {
      const r = await trackPackage({ trackingNumber: '123456789012345', carrier: 'auto', noCache: true });
      expect([r.carrier, r.status, r.events.length]).toEqual(['fedex', 'delivered', 2]);
    });

    test('尋ねた番号の出ていないページは、配達済みのページでも荷物の答えにしない（保守の知らせなど。案内に戻る）', async () => {
      render.mockImplementation(async (url) => ({ title: 'Detailed Tracking', finalUrl: url, bodyText: 'TRACKING ID\n9999 5678 9012 345\nDelivered', html: LONG_FEDEX }));
      const r = await trackPackage({ trackingNumber: '123456789012345', carrier: 'fedex', noCache: true });
      expect([r.status, r.verification?.level, r.events.length]).toEqual(['unknown', 'none', 0]);
    });
  });

  test('ページに尋ねた番号が出ているか（区切りの空白・ハイフンも数え、長い番号の一部は数えない）', () => {
    expect(mentionsTrackingNumber('Tracking Number: 1Z 999 AA1 01 2345 6784', '1Z999AA10123456784')).toBe(true);
    expect(mentionsTrackingNumber('追跡番号 1z999aa10123456784', '1Z999AA10123456784')).toBe(true);
    expect(mentionsTrackingNumber('Waybill: 1234-5678-90', '1234567890')).toBe(true);
    expect(mentionsTrackingNumber('Reference 991234567890', '1234567890')).toBe(false);
    expect(mentionsTrackingNumber('2026/12/10 01:00 - 05:00 maintenance', '1234567890')).toBe(false);
    expect(mentionsTrackingNumber('a.b', 'a.b')).toBe(true);
    expect(mentionsTrackingNumber('ab', 'a.b')).toBe(false);
    expect(mentionsTrackingNumber('1'.repeat(65), '1'.repeat(65))).toBe(false);
  });
});

// 実サイトに問い合わせるため SORA_LIVE_TESTS=1 のときだけ実行する（通常は外部に出られず、失敗時の代替に頼って通るだけになる）
describe.skipIf(!process.env.SORA_LIVE_TESTS)('intl tracking live (bogus numbers, keyless)', () => {
  test('ups bogus number is not_found via browser', async () => {
    if (!resolveChromiumPath()) {
      console.log('Skipping intl tracking live test (Chromium not found on host)');
      return;
    }
    const { upsAdapter } = await import('./ups.js');
    const u = await upsAdapter.track('1Z9999999999999999');
    expect(u.trackingNumber).toBe('1Z9999999999999999');
    expect(['not_found', 'unknown']).toContain(u.status);
  }, 110000);
  test('fedex bogus number is not_found via browser', async () => {
    if (!resolveChromiumPath()) {
      console.log('Skipping intl tracking live test (Chromium not found on host)');
      return;
    }
    const { fedexAdapter } = await import('./fedex.js');
    const f = await fedexAdapter.track('999999999999');
    expect(f.trackingNumber).toBe('999999999999');
    expect(['not_found', 'unknown']).toContain(f.status);
  }, 110000);
  test('dhl bogus number returns a parsed result via browser', async () => {
    if (!resolveChromiumPath()) {
      console.log('Skipping intl tracking live test (Chromium not found on host)');
      return;
    }
    const { dhlAdapter } = await import('./dhl.js');
    const d = await dhlAdapter.track('1234567890');
    expect(d.trackingNumber).toBe('1234567890');
    expect(['delivered', 'in_transit', 'registered', 'returned', 'not_found', 'unknown']).toContain(d.status);
  }, 110000);
});

describe('UPS・FedEx・DHL の API の応答', () => {
  const KEYS = ['SORA_TRACKING_UPS_CLIENT_ID', 'SORA_TRACKING_UPS_CLIENT_SECRET', 'SORA_TRACKING_FEDEX_CLIENT_ID', 'SORA_TRACKING_FEDEX_CLIENT_SECRET', 'SORA_TRACKING_DHL_API_KEY'];
  const saved: Record<string, string | undefined> = {};
  let api: (url: string) => Response = () => new Response('x', { status: 404 });
  const spies: Array<{ mockRestore: () => void }> = [];
  beforeEach(() => {
    for (const k of KEYS) { saved[k] = process.env[k]; process.env[k] = 'test-key'; }
    // ブラウザは使えない（案内へ退避する経路）。API は手元の偽の応答
    spies.push(spyOn(browserTrack, 'renderTrackingPage').mockImplementation(async () => undefined));
    spies.push(spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => api(String(input instanceof Request ? input.url : input))) as never));
    spies.push(spyOn(console, 'warn').mockImplementation(() => {}));
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  test('FedEx が 200 の中で「見つからない」と答えたら not_found（in_transit にしない）', async () => {
    api = (url) => url.includes('/oauth/token')
      ? Response.json({ access_token: 't', expires_in: 3600 })
      : Response.json({ output: { completeTrackResults: [{ trackingNumber: '123456789012', trackResults: [{ trackingNumberInfo: { trackingNumber: '123456789012' }, error: { code: 'TRACKING.TRACKINGNUMBER.NOTFOUND', message: 'Tracking number cannot be found. Please correct the tracking number and try again.' } }] }] } });
    const r = await trackPackage({ trackingNumber: '123456789012', carrier: 'fedex', noCache: true });
    expect([r.status, r.statusText]).toEqual(['not_found', expect.stringContaining('cannot be found')]);
  });

  test('UPS が 200 で荷物を返さず warnings だけなら not_found', async () => {
    api = (url) => url.includes('/oauth/token')
      ? Response.json({ access_token: 't' })
      : Response.json({ trackResponse: { shipment: [{ inquiryNumber: '1Z999AA10123456784', warnings: [{ code: 'TW0001', message: 'Tracking Information Not Found' }] }] } });
    const r = await trackPackage({ trackingNumber: '1Z999AA10123456784', carrier: 'ups', noCache: true });
    expect([r.status, r.statusText]).toEqual(['not_found', expect.stringContaining('Tracking Information Not Found')]);
  });

  test('DHL の API が 404（No shipment with given tracking number found）と答えたら not_found', async () => {
    api = () => Response.json({ title: 'No result found', status: 404, detail: 'No shipment with given tracking number found.' }, { status: 404 });
    const r = await trackPackage({ trackingNumber: '1234567890', carrier: 'dhl', noCache: true });
    expect([r.status, r.statusText]).toEqual(['not_found', expect.stringContaining('No shipment with given tracking number found')]);
  });

  test('DHL の API が 200 で荷物の一覧を空（shipments: []）で答えたら not_found（「鍵が設定されていない」と言わない）', async () => {
    api = () => Response.json({ shipments: [] });
    const r = await trackPackage({ trackingNumber: '1234567890', carrier: 'dhl', noCache: true });
    expect([r.status, r.statusText]).toEqual(['not_found', expect.stringContaining('no shipment')]);
    expect(r.statusText).not.toContain('not configured');
  });

  test('鍵を断られたら（401）、「鍵が設定されていない」と言わず、API の失敗と理由を書く', async () => {
    api = () => new Response('{"errors":[{"code":"10401","message":"ClientId is Invalid"}]}', { status: 401 });
    const ups = await trackPackage({ trackingNumber: '1Z999AA10123456784', carrier: 'ups', noCache: true });
    const fedex = await trackPackage({ trackingNumber: '123456789012', carrier: 'fedex', noCache: true });
    const dhl = await trackPackage({ trackingNumber: '1234567890', carrier: 'dhl', noCache: true });
    for (const r of [ups, fedex, dhl]) {
      expect(r.status).toBe('unknown');
      expect(r.statusText).not.toContain('not configured');
      expect(r.statusText).toContain('HTTP 401');
    }
  });
});

describe('否定の delivered（undelivered・not delivered）を配達済みにしない（再監査 5 回目）', () => {
  const NEGATED = ['Undelivered', 'Not delivered - receiver not available', 'The package could not be delivered', "Shipment wasn't delivered", 'Has not yet been delivered'];
  // 名前を型で決めて、試験の状態の検査が戻す名前を数えられるようにする
  const ENV: Record<string, Partial<Record<'SORA_TRACKING_UPS_CLIENT_ID' | 'SORA_TRACKING_UPS_CLIENT_SECRET' | 'SORA_TRACKING_FEDEX_CLIENT_ID' | 'SORA_TRACKING_FEDEX_CLIENT_SECRET' | 'SORA_TRACKING_DHL_API_KEY', string>>> = {
    ups: { SORA_TRACKING_UPS_CLIENT_ID: 'id', SORA_TRACKING_UPS_CLIENT_SECRET: 'secret' },
    fedex: { SORA_TRACKING_FEDEX_CLIENT_ID: 'id', SORA_TRACKING_FEDEX_CLIENT_SECRET: 'secret' },
    dhl: { SORA_TRACKING_DHL_API_KEY: 'key' },
  };
  /** 各社の追跡 API の答え（状態の文だけを差し替える） */
  const answer = (url: URL, status: string): Response => {
    if (url.pathname.includes('oauth/token')) return Response.json({ access_token: 'fixture-token', expires_in: 3600 });
    if (url.hostname === 'onlinetools.ups.com') return Response.json({ trackResponse: { shipment: [{ package: [{ currentStatus: { description: status }, activity: [{ date: '20261201', time: '100000', status: { description: status } }] }] }] } });
    if (url.hostname === 'apis.fedex.com') return Response.json({ output: { completeTrackResults: [{ trackResults: [{ latestStatusDetail: { description: status }, scanEvents: [{ date: '2026-12-01T10:00:00Z', eventDescription: status }] }] }] } });
    return Response.json({ shipments: [{ status: { description: status }, events: [{ timestamp: '2026-12-01T10:00:00', description: status }] }] });
  };
  let status = '';
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  beforeEach(() => {
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => answer(new URL(String(input instanceof Request ? input.url : input)), status)) as never);
  });
  afterEach(() => fetchSpy.mockRestore());

  test('ページの文（statusFromText）', () => {
    for (const text of NEGATED) expect([text, statusFromText(text)]).not.toEqual([text, 'delivered']);
    expect(statusFromText('Delivered')).toBe('delivered');
    expect(statusFromText('Your package was delivered on January 5')).toBe('delivered');
  });

  test.each(['ups', 'fedex', 'dhl'])('%s の追跡 API の、ラベルを作っただけの状態の文は registered（ブラウザで読むページと同じ。trackPackage から）', async (carrier) => {
    const before = Object.fromEntries(Object.keys(ENV[carrier]).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ENV[carrier]);
    try {
      const number = carrier === 'ups' ? '1Z999AA10123456784' : '1234567890';
      for (status of ['Label created', 'Shipment information received', 'Order Processed: Ready for UPS', 'Shipper created a label, UPS has not received the package yet.', 'Shipment information sent to FedEx']) {
        const r = await trackPackage({ trackingNumber: number, carrier: carrier as never, noCache: true });
        expect([status, r.status, statusFromText(status)]).toEqual([status, 'registered', 'registered']);
      }
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test.each(['ups', 'fedex', 'dhl'])('%s の追跡 API の状態の文（trackPackage から）', async (carrier) => {
    const before = Object.fromEntries(Object.keys(ENV[carrier]).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ENV[carrier]);
    try {
      const number = carrier === 'ups' ? '1Z999AA10123456784' : '1234567890';
      for (status of NEGATED) {
        const r = await trackPackage({ trackingNumber: number, carrier: carrier as never, noCache: true });
        expect([status, r.status]).not.toEqual([status, 'delivered']);
      }
      status = 'Delivered';
      expect((await trackPackage({ trackingNumber: number, carrier: carrier as never, noCache: true })).status).toBe('delivered');
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
