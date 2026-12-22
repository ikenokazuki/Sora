import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { ResourceBusyError } from '../errors.js';
import * as scraper from '../scraper.js';
import * as disaster from '../services/disaster.js';
import * as gcc from '../services/gcc.js';
import * as gov from '../services/gov.js';
import * as imageInspect from '../services/image_inspect.js';
import * as life from '../services/life.js';
import * as music from '../services/music.js';
import * as trade from '../services/trade.js';
import * as traffic from '../services/traffic.js';
import * as xDetail from '../services/x_detail.js';
import { createIntelligenceRoutes } from './intelligence.js';
import { createLyricsRoutes } from './lyrics.js';
import { mediaRoutes } from './media.js';
import { publicDataRoutes } from './public_data.js';
import { searchRoutes } from './search.js';
import { tradeRoutes } from './trade.js';
import { createWatchRoutes } from './watch.js';
import { createYoutubeRoutes } from './youtube.js';

/**
 * 読み込み中の本文の予算・外への接続の上限などで断られたとき（ResourceBusyError）は、どの経路も 429・Retry-After・RESOURCE_BUSY（busyResponse）。
 * 以前は、画像の確認・ウォッチ・国の情報・YouTube・歌詞・貿易・天気・警報・地震・道路・法令・空港などが、再試行できない 500 や Retry-After の無い 502 だった。
 */

const busy = () => new ResourceBusyError('読み込み中の本文の量が上限に達しました', 'memory_limit', 5, 'body');
const rejectBusy = async (): Promise<never> => {
  throw busy();
};

type Case = { method?: 'GET' | 'POST'; path: string; body?: unknown };
const SPIED: Array<{ mod: Record<string, unknown>; name: string; cases: Case[] }> = [
  { mod: life, name: 'fetchWeatherForecast', cases: [{ path: '/weather', body: { city: '東京' } }, { method: 'GET', path: '/weather?city=東京' }, { method: 'GET', path: '/weather/東京' }] },
  { mod: disaster, name: 'fetchWeatherWarnings', cases: [{ path: '/disaster/warnings', body: {} }] },
  { mod: disaster, name: 'fetchRecentEarthquakes', cases: [{ path: '/disaster/earthquake', body: {} }] },
  { mod: traffic, name: 'fetchRoadTraffic', cases: [{ path: '/traffic/road', body: { pref: '東京都' } }, { method: 'GET', path: '/traffic/road?pref=東京都' }, { method: 'GET', path: '/traffic/road/東京都' }] },
  { mod: traffic, name: 'fetchFlightStatus', cases: [{ path: '/traffic/flight', body: { airport: 'HND' } }, { method: 'GET', path: '/traffic/flight?airport=HND' }, { method: 'GET', path: '/traffic/flight/HND' }] },
  { mod: gov, name: 'searchLaws', cases: [{ path: '/gov/laws', body: { keyword: '民法' } }] },
  { mod: gov, name: 'getLawData', cases: [{ path: '/gov/law-text', body: { lawId: '129AC0000000089' } }] },
  { mod: gov, name: 'searchDietMinutes', cases: [{ path: '/gov/diet-minutes', body: { keyword: '予算' } }, { method: 'GET', path: '/gov/diet-minutes?keyword=予算' }] },
  { mod: trade, name: 'checkCpscCertificate', cases: [{ path: '/trade/cpsc-check', body: { htsCode: '9503.00.0073', targetAge: 'child' } }] },
  { mod: trade, name: 'verifyHsCode', cases: [{ path: '/trade/hs-verify', body: { hsCode: '9503.00.0073', productDescription: 'toy' } }, { path: '/trade/hs-verify', body: { hsCode: '6912.00.29.90', productDescription: 'mug', tariff: 'eu' } }] },
  { mod: trade, name: 'predictHtsCode', cases: [{ path: '/trade/hs-predict', body: { productName: 'toy' } }] },
  { mod: trade, name: 'checkProductCompliance', cases: [{ path: '/trade/compliance', body: { productName: 'toy' } }] },
  { mod: gcc, name: 'generateGccCertificate', cases: [{ path: '/trade/gcc-generate', body: { items: [{ htsCode: '9503000073', productName: 'toy' }] } }] },
  { mod: imageInspect, name: 'inspectImage', cases: [{ path: '/media/inspect-image', body: { url: 'http://127.0.0.1:9/a.png' } }] },
  { mod: xDetail, name: 'fetchXPostDetail', cases: [{ path: '/realtime/post', body: { statusId: '123' } }] },
  { mod: scraper, name: 'fetchRealtimeTrends', cases: [{ path: '/search/trend', body: {} }] },
  { mod: life, name: 'searchTransitRoute', cases: [{ path: '/transit/route', body: { from: '東京', to: '大阪' } }] },
  { mod: music, name: 'searchSong', cases: [{ path: '/search/song', body: { query: 'x' } }] },
  { mod: music, name: 'searchArtist', cases: [{ path: '/search/artist', body: { query: 'x' } }] },
  { mod: music, name: 'searchMusic', cases: [{ path: '/search/music', body: { query: 'x' } }] },
];

const spies: Array<{ mockRestore: () => void }> = [];
const previousModules = process.env.SORA_MODULES;
beforeEach(() => {
  process.env.SORA_MODULES = 'all,lyrics';
  for (const { mod, name } of SPIED) spies.push(spyOn(mod as never, name as never).mockImplementation(rejectBusy as never));
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  if (previousModules === undefined) delete process.env.SORA_MODULES; else process.env.SORA_MODULES = previousModules;
});

const app = () => {
  const a = new Hono();
  for (const routes of [publicDataRoutes, tradeRoutes, mediaRoutes, searchRoutes]) a.route('/', routes);
  a.route('/', createWatchRoutes({ registerWatchTarget: rejectBusy, checkWatchTarget: rejectBusy, checkAllWatchTargets: rejectBusy }));
  a.route('/', createIntelligenceRoutes({ research: rejectBusy }));
  a.route('/', createYoutubeRoutes(rejectBusy, rejectBusy));
  a.route('/', createLyricsRoutes(rejectBusy));
  return a;
};

const ALL: Case[] = [
  ...SPIED.flatMap(({ cases }) => cases),
  { path: '/watch/register', body: { url: 'https://example.com/' } },
  { path: '/watch/check', body: {} },
  { path: '/watch/check', body: { id: 'w1' } },
  { path: '/intelligence/country', body: { region: 'KR' } },
  { path: '/youtube/transcript', body: { url: 'dQw4w9WgXcQ' } },
  { path: '/youtube/channel', body: { url: '@example' } },
  { path: '/lyrics', body: { title: 'x' } },
];

describe('混み合いで断られたら、429・Retry-After・RESOURCE_BUSY', () => {
  test.each(ALL.map((c) => [`${c.method ?? 'POST'} ${c.path}`, c] as const))('%s', async (_, { method = 'POST', path, body }) => {
    const init = method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { method };
    const res = await app().request(encodeURI(path), init);
    expect(await res.json()).toMatchObject({ code: 'RESOURCE_BUSY', status: 429, retryable: true });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('5');
  });
});
