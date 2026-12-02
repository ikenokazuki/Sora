import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb } from '../../db.js';
import { saveHotObservations } from './db.js';
import { researchCountryContext } from './report.js';
import { buildRecentContext } from './recent_context.js';
import { deduplicateEvidenceWithRemap } from './evidence.js';
import { createWallstreetLiveProvider } from './providers/wallstreet_live.js';
import { createWeiboHotProvider } from './providers/weibo_hot.js';
import { createZhihuHotProvider } from './providers/zhihu_hot.js';
import type { CountryIntelProvider } from './provider_registry.js';
import type { RegionIdentity } from './types.js';
let directory: string;
let previousPath: string | undefined;
const NOW = new Date('2026-09-23T12:00:00Z');
const china: RegionIdentity = { id: 'country:CN', name: 'China', countryCode: 'CN', languages: [], aliases: [], confidence: 'high' };
beforeEach(() => {
  closeDb();
  previousPath = process.env.SORA_DB_PATH;
  directory = mkdtempSync(join(tmpdir(), 'intel-recent-'));
  process.env.SORA_DB_PATH = join(directory, 'test.db');
});
afterEach(() => {
  closeDb();
  if (previousPath === undefined) delete process.env.SORA_DB_PATH;
  else process.env.SORA_DB_PATH = previousPath;
  rmSync(directory, { recursive: true, force: true });
});
const weiboShape = JSON.stringify({ ok: 1, data: { hotgovs: [], realtime: [{ word: 'topic-a', num: 100, realpos: 2 }, { word: 'topic-b', num: 50, realpos: 1 }] } });
const wallstreetShape = (displayTime: number) => JSON.stringify({ data: { items: [{ id: 7, title: 'flash-headline', content_text: 'body text here', display_time: displayTime, uri: 'https://wallstreetcn.com/livenews/7' }] } });
const stubFetch = (routes: Record<string, string>): never => ((async (url: string) => {
  const body = routes[url];
  if (body === undefined) throw new Error('unexpected fetch ' + url);
  return new Response(body, { headers: { 'content-type': 'application/json' } });
}) as unknown as never);
const WEIBO_URL = 'https://weibo.com/ajax/side/hotSearch';
const WALLSTREET_URL = 'https://api-one.wallstcn.com/apiv1/content/lives?channel=global-channel&limit=30';
describe('recent context', () => {
  test('summarizes hot topics and fresh articles without recommendations', async () => {
    const fetchFn = stubFetch({ [WEIBO_URL]: weiboShape, [WALLSTREET_URL]: wallstreetShape(Date.parse('2026-09-23T11:55:00Z') / 1000) });
    const providers: CountryIntelProvider[] = [createWeiboHotProvider(fetchFn), createWallstreetLiveProvider(fetchFn)];
    const report = await researchCountryContext({ region: 'China', noCache: true }, { providers, cache: null, now: () => NOW, scrapeArticle: undefined });
    const recent = report.recentContext;
    expect(recent).toBeDefined();
    expect(recent?.topics.map((topic) => topic.topicId)).toEqual(['topic-b', 'topic-a']);
    expect(recent?.topics[0]).toMatchObject({ rank: 1 });
    expect('previousRank' in (recent?.topics[0] ?? {})).toBe(false);
    expect(recent?.topics[0].evidenceIds.length).toBeGreaterThan(0);
    expect(recent?.reports).toHaveLength(1);
    expect(recent?.reports[0]).toMatchObject({ title: 'flash-headline', ageClass: 'flash' });
    expect(recent?.sources.map((source) => source.provider).sort()).toEqual(['wallstreet_live', 'weibo_hot']);
    expect(recent?.sources.every((source) => source.stale === false)).toBe(true);
    expect(JSON.stringify(recent)).not.toMatch(/should|recommend|投稿/);
  });
  test('attaches previous ranks from scheduled history', async () => {
    saveHotObservations([{ sourceId: 'weibo_hot', topicId: 'topic-a', regionId: 'country:CN', observedAt: Date.parse('2026-09-23T11:00:00Z'), rank: 5, title: 'topic-a', url: 'https://s.weibo.com/x' }]);
    const fetchFn = stubFetch({ [WEIBO_URL]: weiboShape, [WALLSTREET_URL]: wallstreetShape(Date.parse('2026-09-23T11:55:00Z') / 1000) });
    const providers: CountryIntelProvider[] = [createWeiboHotProvider(fetchFn), createWallstreetLiveProvider(fetchFn)];
    const report = await researchCountryContext({ region: 'China', noCache: true }, { providers, cache: null, now: () => NOW, scrapeArticle: undefined });
    const topic = report.recentContext?.topics.find((entry) => entry.topicId === 'topic-a');
    expect(topic).toMatchObject({ rank: 2, previousRank: 5, rankChange: 'up' });
  });
  test('marks stale sources and passes through their limitations', async () => {
    const fetchFn = stubFetch({ [WEIBO_URL]: weiboShape, [WALLSTREET_URL]: wallstreetShape(Date.parse('2026-09-23T11:55:00Z') / 1000) });
    const failing = createZhihuHotProvider(async () => { throw new Error('zhihu down'); });
    const providers: CountryIntelProvider[] = [createWeiboHotProvider(fetchFn), createWallstreetLiveProvider(fetchFn), failing];
    const report = await researchCountryContext({ region: 'China', noCache: true }, { providers, cache: null, now: () => NOW, scrapeArticle: undefined });
    const source = report.recentContext?.sources.find((entry) => entry.provider === 'zhihu_hot');
    expect(source?.stale).toBe(true);
    expect(report.recentContext?.limitations.some((limitation) => limitation.providerId === 'zhihu_hot')).toBe(true);
  });
  // 2026-09-24 証拠参照監査の回帰テスト。2026-09-24 修正で unskip。
  // 原因確定: buildReports が重複排除前の生 evidence.id を出し、remap を適用しない。
  // 修正条件: 最終の証拠集合とID対応表を使い recentContext を生成する（参照の削除で通さない）。
  test('recent reports resolve to canonical deduped evidence', () => {
    const evidence = (id: string) => ({
      id, regionId: 'country:CN', url: 'https://example.com/same-article', title: 'same',
      sourceType: 'local_media' as const, retrievedAt: '2026-09-23T11:00:00Z',
      publishedAt: '2026-09-23T10:00:00Z', primarySource: true, latencyClass: 'near_realtime' as const,
    });
    const items = [
      { providerId: 'global_feeds', areas: ['general'], item: { evidence: evidence('evd_first') } },
      { providerId: 'bing_news', areas: ['general'], item: { evidence: evidence('evd_second') } },
    ];
    const { evidence: deduped, remap } = deduplicateEvidenceWithRemap(items.flatMap((wrapped) => (wrapped.item.evidence ? [wrapped.item.evidence] : [])));
    const evidenceById = new Map(deduped.map((entry) => [entry.id, entry]));
    const recent = buildRecentContext({
      now: NOW, region: china, items, runs: [], evidenceById, detailsById: new Map(), evidenceIdRemap: remap, limitations: [],
    });
    for (const report of recent.reports ?? []) {
      expect(evidenceById.has(report.evidenceId)).toBe(true);
    }
  });
});

test('orders recent reports by time, not by the text of the date (audit fork C #4)', () => {
  const items: never[] = [];
  const evidenceById = new Map();
  const add = (providerId: string, id: string, publishedAt: string) => {
    const ev = { id, url: 'https://e.example/' + id, title: id, publishedAt, regionId: china.id, sourceType: 'international_media' as const, primarySource: false, latencyClass: 'near_realtime' as const, retrievedAt: '2026-09-23T12:00:00Z' };
    (items as unknown[]).push({ providerId, areas: ['media_activity'], item: { evidence: ev } });
    evidenceById.set(id, ev);
  };
  for (let i = 0; i < 20; i++) add('official_web', 'old' + i, 'Wed, 16 Sep 2026 0' + (i % 10) + ':00:00 GMT');
  add('official_web', 'newest', '2026-09-23T19:55:00+08:00');
  add('cctv_news', 'newer', '2026-09-23T11:00:00.000Z');
  const recent = buildRecentContext({ now: NOW, region: china, items, runs: [], evidenceById, detailsById: new Map(), limitations: [] });
  expect(recent.reports?.slice(0, 2).map((r) => r.evidenceId)).toEqual(['newest', 'newer']);
});
