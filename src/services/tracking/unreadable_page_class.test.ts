import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { clearCache } from '../../cache.js';
import { ALL_CARRIER_ADAPTERS, trackPackage } from './index.js';
import * as browserTrack from './carriers/browser_track.js';
import { DATE_RES } from './carriers/browser_track.js';
import { resetFedexTokenForTest } from './carriers/fedex.js';
import { trackingStatusTerms } from '../../test_fixtures/tracking_vocabulary.js';

/**
 * 種類の検査「読めないページを、正しい空の答え（荷物なし）にする」（再監査 4〜6 回目。運送会社）。
 * 登録した運送会社の全部（ALL_CARRIER_ADAPTERS）に、照会結果と関係のない 200 の答え（保守のページ・見つからないページ・{}・空の本文）を、
 * API の鍵が無いとき（公式ページを読む。ブラウザで描いたページも同じ答え）と、鍵があるとき（API）の両方で返す。どの会社も not_found
 * （「荷物なし」。会社を指定した照会では 1 分、自動判別では照会できた会社に数えて確度 strong になる）にしない。
 * 荷物を確かめた答え（verification が strong。全員向けに 5 分・配達済みは 24 時間キャッシュし、自動判別では勝つ）にもしない（再監査 7 回目）。
 * 保守の知らせは、状態の語（statusFromText が状態に数える語。コードから数える）と、履歴の日付の形（DATE_RES）の全部の組で作る。
 * 新しい会社は ALL_CARRIER_ADAPTERS に入れると、ここで回る
 */

const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const UNRELATED: Record<string, () => Response> = {
  maintenance: () => html('<!doctype html><html><head><title>メンテナンス中</title></head><body><main><h1>ただいまメンテナンス中です</h1><p>しばらくお待ちください。We are currently down for maintenance.</p></main></body></html>'),
  soft404: () => html('<!doctype html><html><head><title>404</title></head><body><main><h1>Page not found</h1><p>The page you requested was not found. お探しのページは見つかりませんでした。</p></main></body></html>'),
  json: () => Response.json({}),
  empty: () => new Response(''),
};
const KEYS: Record<string, string> = {
  SORA_TRACKING_UPS_CLIENT_ID: 'id', SORA_TRACKING_UPS_CLIENT_SECRET: 'secret',
  SORA_TRACKING_FEDEX_CLIENT_ID: 'id', SORA_TRACKING_FEDEX_CLIENT_SECRET: 'secret',
  SORA_TRACKING_DHL_API_KEY: 'key',
};
const NUMBER: Record<string, string> = { ups: '1Z999AA10123456784', dhl: '1234567890' };

let answer: () => Response;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
let renderSpy: ReturnType<typeof spyOn<typeof browserTrack, 'renderTrackingPage'>>;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of Object.keys(KEYS)) savedEnv[key] = process.env[key];
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => answer()) as never);
  // ブラウザで描いたページも、同じ関係のない答え
  renderSpy = spyOn(browserTrack, 'renderTrackingPage').mockImplementation(async (url) => {
    const body = await answer().text();
    return { title: /<title>([^<]*)/.exec(body)?.[1] ?? '', finalUrl: url, bodyText: body.replace(/<[^>]+>/g, '\n'), html: body };
  });
  resetFedexTokenForTest();
  clearCache();
});
afterEach(() => {
  fetchSpy.mockRestore();
  renderSpy.mockRestore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetFedexTokenForTest();
  clearCache();
});

test('どの運送会社も、照会結果と関係のない 200 の答えを「荷物なし」（not_found）にしない（API の鍵の有無の両方）', async () => {
  expect(ALL_CARRIER_ADAPTERS.length).toBeGreaterThanOrEqual(8);
  const notFound: string[] = [];
  for (const keys of [false, true]) {
    for (const key of Object.keys(KEYS)) {
      if (keys) process.env[key] = KEYS[key];
      else delete process.env[key];
    }
    for (const [name, make] of Object.entries(UNRELATED)) {
      answer = make;
      for (const adapter of ALL_CARRIER_ADAPTERS) {
        resetFedexTokenForTest();
        const num = NUMBER[adapter.code] ?? '123456789012';
        const result = await adapter.track(num);
        if (result.status === 'not_found' || adapter.verify(result, num).level === 'strong') notFound.push(`${adapter.code} ${name} ${keys ? 'API' : 'page'}: ${result.status} ${result.statusText}`);
      }
    }
  }
  expect(notFound).toEqual([]);
});

/** 履歴の日付の形の見本（下で、DATE_RES の形の全部に当たることを確かめる） */
const DATES = ['December 10, 2026', '2026/12/10', '12/10/2026', '12-10-2026'];
/** 保守の知らせ。echo を渡すと、尋ねた番号を見出しに出す（照会した番号を画面の上に残したまま、知らせを出すページ） */
const maintenance = (term: string, date: string, ja: boolean, echo = '') => html(ja
  ? `<!doctype html><html><head><title>メンテナンスのお知らせ</title></head><body><main>${echo && `<h2>追跡番号: ${echo}</h2>`}<h1>システムメンテナンスのお知らせ</h1><p>${date} 01:00〜05:00 ${term}</p></main></body></html>`
  : `<!doctype html><html><head><title>Maintenance</title></head><body><main>${echo && `<h2>Tracking Number: ${echo}</h2>`}<h1>Scheduled maintenance</h1><p>${date} 01:00 - 05:00 ET: ${term}</p></main></body></html>`);

test('日付の形の見本が、履歴の日付の形（DATE_RES）の全部に当たる', () => {
  expect(DATE_RES.filter((re) => !DATES.some((d) => re.test(d))).map(String)).toEqual([]);
});

test('どの運送会社も、日付と状態の語（「遅延」・"delayed"・"delivered" など）のある保守の知らせを、荷物を確かめた答え（strong）にしない（尋ねた番号を見出しに出す知らせも）', async () => {
  for (const key of Object.keys(KEYS)) delete process.env[key];
  const terms = trackingStatusTerms();
  expect(terms.length).toBeGreaterThan(20);
  const wrong: string[] = [];
  for (const echo of [false, true]) {
    for (const { term, lang } of terms) {
      for (const date of DATES) {
        for (const adapter of ALL_CARRIER_ADAPTERS) {
          const num = NUMBER[adapter.code] ?? '123456789012';
          answer = () => maintenance(term, date, lang === 'ja', echo ? num : '');
          resetFedexTokenForTest();
          const r = await trackPackage({ trackingNumber: num, carrier: adapter.code, noCache: true });
          if (r.status === 'not_found' || r.verification?.level === 'strong') wrong.push(`${adapter.code} 「${term}」${date}${echo ? '（番号つき）' : ''}: ${r.status} ${r.verification?.level}`);
        }
      }
    }
  }
  expect(wrong).toEqual([]);
});

test('自動判別: ヤマトが保守のページを返したら、503 のときと同じく「照会できなかった会社」に数え、確度 weak（1 分）にする', async () => {
  const sagawa = `0:{"a":"$@1","q":"","i":false,"b":"build"}\n1:${JSON.stringify({ ok: true, results: [{ trackingNumber: '123456789012', status: '輸送中', history: [{ status: '↓集荷', date: '12/01 16:37', office: '渋谷営業所' }] }] })}\n`;
  const run = async (yamato: () => Response) => {
    clearCache();
    answer = () => html('<p>no fixture</p>');
    fetchSpy.mockImplementation((async (input: string | URL | Request) => {
      const host = new URL(String(input instanceof Request ? input.url : input)).hostname;
      if (host === 'e-customer.sagawa-exp.co.jp') return new Response(sagawa, { headers: { 'content-type': 'text/x-component' } });
      if (host === 'toi.kuronekoyamato.co.jp') return yamato();
      return new Response('unavailable', { status: 503 });
    }) as never);
    const r = await trackPackage({ trackingNumber: '123456789012' });
    return { carrier: r.carrier, confidence: r.resolvedCarrier?.confidence };
  };
  const down = await run(() => new Response('unavailable', { status: 503 }));
  const maintenance = await run(UNRELATED.maintenance);
  expect(down).toEqual({ carrier: 'sagawa', confidence: 'weak' });
  expect(maintenance).toEqual(down);
});
