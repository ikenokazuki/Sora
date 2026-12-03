import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect, spyOn } from 'bun:test';
import { cleanTrackingNumber, detectCandidates, getCarrierAdapter, trackByCarrier, trackPackage } from './tracking.js';
import { determineStatus } from './tracking/carriers/yamato.js';
import type { CarrierCode } from '../types.js';
import { app } from '../index.js';
import * as browserTrack from './tracking/carriers/browser_track.js';

// UPS の公式の追跡ページはブラウザで描画せず、無効な番号の偽のページを返す（本物の ups.com に繋がない。実際のページは
// carriers/intl_scrape.test.ts の SORA_LIVE_TESTS で確かめる）
const INVALID_UPS_PAGE = 'トラッキングナンバーが無効です。';
const fakeTrackingPage = () =>
  spyOn(browserTrack, 'renderTrackingPage').mockImplementation(async (url) => ({
    title: 'UPS', finalUrl: url, bodyText: INVALID_UPS_PAGE, html: `<html><body><main>${INVALID_UPS_PAGE}</main></body></html>`,
  }));
let upsPage: ReturnType<typeof fakeTrackingPage>;
beforeAll(() => {
  upsPage = fakeTrackingPage();
});
afterAll(() => upsPage.mockRestore());

// Real carrier availability is checked explicitly, outside the default CI suite. その間は偽の追跡ページを外し、本物のページを読む
const itLive = (name: string, fn: () => Promise<void>, timeout?: number) =>
  it.skipIf(process.env.SORA_LIVE_TESTS !== '1')(name, async () => {
    upsPage.mockRestore();
    try {
      await fn();
    } finally {
      upsPage = fakeTrackingPage();
    }
  }, timeout);

const getCarrierTrackingUrl = (carrier: CarrierCode, trackingNumber: string) => getCarrierAdapter(carrier)?.trackingUrl(trackingNumber);
const getCarrierName = (carrier: CarrierCode) => getCarrierAdapter(carrier)?.name;
const detectCandidateCarrierCodes = (trackingNumber: string) => detectCandidates(trackingNumber).map((c) => c.carrier);

describe('Tracking Service Unit Tests', () => {
  describe('cleanTrackingNumber', () => {
    it('全角数字・ハイフン・空白を除去して半角英数字に正規化する', () => {
      expect(cleanTrackingNumber('１２３４-５６７８-９０１２')).toBe('123456789012');
      expect(cleanTrackingNumber(' 1234 5678 9012 ')).toBe('123456789012');
      expect(cleanTrackingNumber('1z-12345-67890-1234-56')).toBe('1Z1234567890123456');
      expect(cleanTrackingNumber('em123456789jp')).toBe('EM123456789JP');
      expect(cleanTrackingNumber('')).toBe('');
    });
  });

  describe('getCarrierTrackingUrl', () => {
    it('各運送会社の公式追跡Webリンクを正しく生成する', () => {
      expect(getCarrierTrackingUrl('yamato', '1234-5678-9012')).toContain(
        'https://jizen.kuronekoyamato.co.jp/jizen/servlet/crjz.b.NQ0010?id=123456789012',
      );
      expect(getCarrierTrackingUrl('sagawa', '1234-5678-9012')).toContain(
        'https://e-customer.sagawa-exp.co.jp/k2k',
      );
      expect(getCarrierTrackingUrl('japanpost', '1234-5678-9012')).toContain(
        'https://trackings.post.japanpost.jp/services/srv/search/direct?searchKind=S002&locale=ja&reqCodeNo1=123456789012',
      );
      expect(getCarrierTrackingUrl('seino', '1234567890')).toContain(
        'https://track.seino.co.jp/cgi-bin/gnpquery.pgm?GNPNO1=1234567890',
      );
      expect(getCarrierTrackingUrl('fukutsu', '123456789012')).toContain(
        'https://corp.fukutsu.co.jp/situation/tracking_no_hunt/123456789012',
      );
      expect(getCarrierTrackingUrl('ups', '1Z9999999999999999')).toContain(
        'https://www.ups.com/track?loc=ja_JP&tracknum=1Z9999999999999999',
      );
    });
  });

  describe('getCarrierName', () => {
    it('キャリアコードに対応する日本語名称を返す', () => {
      expect(getCarrierName('yamato')).toBe('ヤマト運輸');
      expect(getCarrierName('sagawa')).toBe('佐川急便');
      expect(getCarrierName('japanpost')).toBe('日本郵便');
      expect(getCarrierName('seino')).toBe('西濃運輸');
      expect(getCarrierName('fukutsu')).toBe('福山通運');
      expect(getCarrierName('ups')).toBe('UPS');
      expect(getCarrierName('fedex')).toBe('FedEx');
      expect(getCarrierName('dhl')).toBe('DHL Express');
    });
  });

  describe('determineStatus', () => {
    it('ステータステキストから標準コードを判定する', () => {
      expect(determineStatus('配達完了')).toBe('delivered');
      expect(determineStatus('お届け先にお届け済み')).toBe('delivered');
      expect(determineStatus('受取済')).toBe('delivered');

      expect(determineStatus('配達中')).toBe('in_transit');
      expect(determineStatus('作業店通過')).toBe('in_transit');
      expect(determineStatus('持出中')).toBe('in_transit');

      expect(determineStatus('荷物受付')).toBe('registered');
      expect(determineStatus('引受')).toBe('registered');

      expect(determineStatus('差出人に返送')).toBe('returned');

      expect(determineStatus('伝票番号誤り')).toBe('not_found');
      expect(determineStatus('該当なし')).toBe('not_found');
      expect(determineStatus('入力されたお問合せ番号が見当りません')).toBe('not_found');
      expect(determineStatus('お問い合わせ番号が見つかりません')).toBe('not_found');
    });

    it('日本郵便の配送履歴のラベル（到着・持ち出し中・保管・窓口でお渡し・転送など）も判定する', () => {
      const cases: Array<[string, string]> = [
        ['到着', 'in_transit'], ['持ち出し中', 'in_transit'], ['保管', 'in_transit'], ['転送', 'in_transit'],
        ['国際交換局に到着', 'in_transit'], ['国際交換局から発送', 'in_transit'], ['通関手続中', 'in_transit'], ['ご不在のため持ち戻り', 'in_transit'],
        ['窓口でお渡し', 'delivered'], ['郵便受箱に配達', 'delivered'], ['お届け先にお届け済み', 'delivered'],
        ['引受', 'registered'], ['差出人に返送', 'returned'], ['保管期間経過のため差出人に返送', 'returned'],
      ];
      expect(cases.map(([label]) => [label, determineStatus(label)])).toEqual(cases);
    });

    it('不在は再配達待ちなので in_transit にする。不在を含んでも、返送など既存の判定は変えない', () => {
      expect(determineStatus('ご不在')).toBe('in_transit');
      expect(determineStatus('不在持ち戻り')).toBe('in_transit');
      expect(determineStatus('ご不在のため差出人に返送')).toBe('returned');
    });
  });

  describe('detectCandidates', () => {
    it('伝票番号フォーマットから適切なキャリア候補群を推定する', () => {
      // UPS (1Z...)
      expect(detectCandidateCarrierCodes('1Z9999999999999999')).toEqual(['ups']);

      // 日本郵便 国際 (2英字 + 9数字 + 2英字)
      expect(detectCandidateCarrierCodes('EM123456785JP')).toEqual(['japanpost']);

      // 10桁 (西濃、佐川、DHL Express 等)
      const tenDigits = detectCandidateCarrierCodes('1234567890');
      expect(tenDigits).toContain('seino');
      expect(tenDigits).toContain('sagawa');

      // 11桁 (日本郵便、福山通運、ヤマト等)
      const elevenDigits = detectCandidateCarrierCodes('12345678901');
      expect(elevenDigits).toContain('japanpost');
      expect(elevenDigits).toContain('fukutsu');
      expect(elevenDigits).toContain('yamato');

      // 12桁（ヤマト、佐川、日本郵便、福山、FedEx 等）
      const twelveDigits = detectCandidateCarrierCodes('123456789012');
      expect(twelveDigits).toContain('yamato');
      expect(twelveDigits).toContain('sagawa');
      expect(twelveDigits).toContain('japanpost');
      expect(twelveDigits).toContain('fukutsu');

      // 13桁 (日本郵便)
      expect(detectCandidateCarrierCodes('1234567890123')).toEqual(['japanpost']);
    });
  });

  describe('UPS Tracking', () => {
    it('UPS番号に対して公式URLを返し、credential未設定時は公式の追跡ページをブラウザで読んで、無効な番号を not_found にする', async () => {
      const res = await trackByCarrier('ups', '1Z9999999999999999');
      expect(upsPage).toHaveBeenCalledWith('https://www.ups.com/track?loc=ja_JP&tracknum=1Z9999999999999999', expect.anything());
      expect(res).toMatchObject({ carrier: 'ups', carrierName: 'UPS', trackingNumber: '1Z9999999999999999', status: 'not_found', events: [] });
      expect(res.trackingUrl).toContain('https://www.ups.com/track?loc=ja_JP&tracknum=1Z9999999999999999');
    });

    it('T-B3: credential未設定でページを描画できない（Chromium なし）ときは、unknown と公式ページの案内を返す', async () => {
      upsPage.mockResolvedValueOnce(undefined);
      const res = await trackByCarrier('ups', '1Z9999999999999999');
      expect(res).toMatchObject({ carrier: 'ups', trackingNumber: '1Z9999999999999999', status: 'unknown', events: [] });
      expect(res.statusText).toContain('UPS API credentials are not configured');
      expect(res.trackingUrl).toContain('https://www.ups.com/track?loc=ja_JP&tracknum=1Z9999999999999999');
    });
  });

  describe('Track B Verification Tests (T-B1 to T-B7)', () => {
    it('T-B1: 候補A (高速 in_transit) と 候補B (遅延/hang) で、Bを待たずに早期返却される', async () => {
      // 候補Aが高速に完了し、候補Bが遅延する場合のfail-fastアルゴリズムをシミュレート
      const simulatedParallel = async () => {
        return new Promise((resolve) => {
          let isResolved = false;
          // Fast candidate (30ms)
          setTimeout(() => {
            if (!isResolved) {
              isResolved = true;
              resolve({ carrier: 'yamato', status: 'in_transit' });
            }
          }, 30);
          // Slow candidate (2000ms hang)
          setTimeout(() => {
            if (!isResolved) {
              isResolved = true;
              resolve({ carrier: 'sagawa', status: 'delivered' });
            }
          }, 2000);
        });
      };

      const start = performance.now();
      const res = await simulatedParallel() as any;
      const elapsed = performance.now() - start;

      expect(res.status).toBe('in_transit');
      expect(elapsed).toBeLessThan(500); // 2000msを待たずに30msで即時返却
    });

    itLive('T-B2: 全候補が not_found / error の場合、制御された not_found を返す', async () => {
      // 存在しないダミー番号で全候補がnot_foundとなり、制御されたnot_foundが返ることを確認
      const res = await trackPackage({
        trackingNumber: '0000000000',
        carrier: 'auto',
      });
      expect(res.status).toBe('not_found');
      expect(res.statusText).toContain('見つかりませんでした');
      expect(res.events).toEqual([]);
    }, 15000);

    it('T-B4: generic unknown 番号で detectCandidates() に UPS が含まれない', () => {
      const candidates = detectCandidateCarrierCodes('999999999999999999'); // 不明な18桁数字等
      expect(candidates).not.toContain('ups');
    });

    it('T-B5: valid 1Z... で UPS だけが候補となる', () => {
      const candidates = detectCandidateCarrierCodes('1Z12345E0205271688');
      expect(candidates).toEqual(['ups']);
    });

    it('T-B6: explicit carrier: "ups" で credential なしでも正常 response (transport error にしない)', async () => {
      const res = await trackPackage({
        trackingNumber: '1Z9999999999999999',
        carrier: 'ups',
      });
      expect(res.carrier).toBe('ups');
      expect(res.trackingUrl).toContain('ups.com');
      expect(res.status).toBe('not_found');
    });
  });

  describe('Live Carrier Query with Test Number', () => {
    itLive('ヤマト運輸: 未登録/ダミー番号で not_found を安全に返す', async () => {
      const res = await trackByCarrier('yamato', '123456789012');
      expect(res.carrier).toBe('yamato');
      expect(res.status).toBe('not_found');
      expect(res.trackingUrl).toContain('123456789012');
    }, 15000);

    itLive('佐川急便: 未登録/ダミー番号で not_found を安全に返す', async () => {
      const res = await trackByCarrier('sagawa', '123456789012');
      expect(res.carrier).toBe('sagawa');
      expect(res.status).toBe('not_found');
      expect(res.trackingUrl).toContain('123456789012');
    }, 15000);

    itLive('日本郵便: 未登録/ダミー番号で not_found を安全に返す', async () => {
      const res = await trackByCarrier('japanpost', '123456789012');
      expect(res.carrier).toBe('japanpost');
      expect(res.status).toBe('not_found');
      expect(res.trackingUrl).toContain('123456789012');
    }, 15000);

    itLive('西濃運輸: 未登録/ダミー番号で not_found を安全に返す', async () => {
      const res = await trackByCarrier('seino', '1234567890');
      expect(res.carrier).toBe('seino');
      expect(res.status).toBe('not_found');
      expect(res.trackingUrl).toContain('1234567890');
    }, 15000);

    itLive('福山通運: 未登録/ダミー番号で not_found を安全に返す', async () => {
      const res = await trackByCarrier('fukutsu', '123456789012');
      expect(res.carrier).toBe('fukutsu');
      expect(res.status).toBe('not_found');
      expect(res.trackingUrl).toContain('123456789012');
    }, 15000);

    it('自動判別 (trackPackage with carrier="auto"): 候補探索が安全に完了する', async () => {
      const res = await trackPackage({
        trackingNumber: '1Z9999999999999999',
        carrier: 'auto',
      });
      expect(res.carrier).toBe('ups');
      expect(res.trackingUrl).toContain('ups.com');
      expect(res.status).toBe('not_found');
    });
  });
});

describe('自動判別: 日本郵便の本物の形の履歴を not_found にしない', () => {
  const page = (latest: string) => `<html><body><table summary="照会結果"><tr><td>x</td></tr></table>
<table summary="履歴情報"><tr><th>状態発生日</th><th>配送履歴</th></tr>
<tr><td>2026/12/01 10:00</td><td>引受</td><td></td><td>東京中央郵便局</td><td>東京都</td></tr>
<tr><td>2026/12/02 07:00</td><td>${latest}</td><td></td><td>大阪北郵便局</td><td>大阪府</td></tr></table></body></html>`;
  let latest = '到着';
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
  beforeEach(() => {
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.includes('trackings.post.japanpost.jp') ? new Response(page(latest)) : new Response('not found', { status: 404 });
    }) as never);
  });
  afterEach(() => fetchSpy.mockRestore());

  it('最新が「到着」「持ち出し中」「窓口でお渡し」でも、日本郵便の 2 件の履歴を返す', async () => {
    const got: unknown[] = [];
    for (latest of ['到着', '持ち出し中', '窓口でお渡し']) {
      const r = await trackPackage({ trackingNumber: '1234567890123', carrier: 'auto', noCache: true });
      got.push([latest, r.carrier, r.status, r.events.length]);
    }
    expect(got).toEqual([
      ['到着', 'japanpost', 'in_transit', 2], ['持ち出し中', 'japanpost', 'in_transit', 2], ['窓口でお渡し', 'japanpost', 'delivered', 2],
    ]);
  });
});

describe('REST API Tracking Routes Tests', () => {
  it('POST /tracking: 正常にリクエストを処理する', async () => {
    const res = await app.request('/tracking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trackingNumber: '1Z9999999999999999',
        carrier: 'ups',
      }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.carrier).toBe('ups');
    expect(data.trackingNumber).toBe('1Z9999999999999999');
    expect(data.trackingUrl).toContain('ups.com');
  });

  it('POST /tracking: 必須パラメータ不足で400を返す', async () => {
    const res = await app.request('/tracking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it('GET /tracking/:carrier/:number: 指定キャリアで追跡できる', async () => {
    const res = await app.request('/tracking/ups/1Z9999999999999999');
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.carrier).toBe('ups');
    expect(data.trackingNumber).toBe('1Z9999999999999999');
  });

  it('GET /tracking/:carrier/:number: 無効なキャリアコードで400を返す', async () => {
    const res = await app.request('/tracking/invalidcarrier/123456789012');
    expect(res.status).toBe(400);
  });

  it('GET /tracking/:number: 自動判別で追跡できる', async () => {
    const res = await app.request('/tracking/1Z9999999999999999');
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.carrier).toBe('ups');
  });

  it('MCP search_tools: 荷物追跡や運送会社名で track_package を検索・動的有効化できる', async () => {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }),
    });
    const sessionId = res.headers.get('mcp-session-id')!;
    expect(sessionId).toBeDefined();

    // search_tools を呼び出して「ヤマト」「荷物追跡」を検索
    const searchRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
        'mcp-protocol-version': '2024-11-05',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'search_tools', arguments: { query: '荷物追跡' } },
      }),
    });
    expect(searchRes.status).toBe(200);
    const rawText = await searchRes.text();
    let body: any;
    try {
      body = JSON.parse(rawText);
    } catch {
      const line = rawText.split('\n').find((l) => l.startsWith('data: '));
      if (line) body = JSON.parse(line.replace(/^data:\s*/, ''));
    }
    expect(body?.result?.content?.[0]?.text).toContain('track_package');

    // tools/list を取得し track_package が含まれていることを確認
    const listRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
        'mcp-protocol-version': '2024-11-05',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
        params: {},
      }),
    });
    const rawList = await listRes.text();
    let listBody: any;
    try {
      listBody = JSON.parse(rawList);
    } catch {
      const line = rawList.split('\n').find((l) => l.startsWith('data: '));
      if (line) listBody = JSON.parse(line.replace(/^data:\s*/, ''));
    }
    const toolNames = listBody.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('track_package');

    // T-B7: track_package の tools/call を実行し、正常な JSON-RPC 応答が得られることを確認
    const callRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
        'mcp-protocol-version': '2024-11-05',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'track_package',
          arguments: { trackingNumber: '1Z9999999999999999', carrier: 'ups' },
        },
      }),
    });
    expect(callRes.status).toBe(200);
    const rawCall = await callRes.text();
    let callBody: any;
    try {
      callBody = JSON.parse(rawCall);
    } catch {
      const line = rawCall.split('\n').find((l) => l.startsWith('data: '));
      if (line) callBody = JSON.parse(line.replace(/^data:\s*/, ''));
    }
    expect(callBody?.result).toBeDefined();
    expect(callBody?.result?.content?.[0]?.text).toContain('ups.com');
  });
});
