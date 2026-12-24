import { describe, expect, setSystemTime, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGdeltEventsResponse } from './gdelt_events.js';
import { buildGdacsUrl, parseGdacsApi } from './gdacs.js';
import { buildWorldBankUrl, parseWorldBankIndicator, WORLD_BANK_INDICATORS } from './worldbank.js';
import { buildNagerUrl, parseNagerResponse } from './nager.js';
import type { ProviderInput } from '../provider_registry.js';
import { resetProviderHttpState } from '../provider_http.js';
import { researchCountryContext } from '../report.js';
import { PROVIDER_UPSTREAMS } from '../../../test_fixtures/country_intel_upstreams.js';

const fixtureDir = join(import.meta.dir, '..', 'fixtures');
const load = (name: string) => JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));
const region: ProviderInput['region'] = { id: 'KOR', name: 'South Korea', countryCode: 'KR', languages: ['ko'], aliases: [], confidence: 'high' };
const baseInput = (providerId = 'gdelt'): ProviderInput => ({ request: { region: 'South Korea' } as never, region, queries: [{ pass: 1, providerId, query: 'South Korea', topics: [], maxItems: 10 }] });
const now = new Date('2026-09-19T00:00:00Z');

describe('structured providers', () => {
  test('gdelt events keeps structured event geography', () => {
    const [item] = parseGdeltEventsResponse(load('gdelt_events.json'), baseInput('gdelt_events'), now);
    expect(item.evidence?.eventCountry).toBe('KR');
    expect(item.evidence?.sourceType).toBe('structured_dataset');
    expect(item.evidence?.latencyClass).toBe('delayed');
    expect(item.evidence?.publishedAt).toBe('2026-09-10T00:00:00Z');
  });
  test('gdacs parses disaster alert with event country', () => {
    expect(buildGdacsUrl()).toContain('https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH');
    const [item] = parseGdacsApi(load('gdacs.json'), baseInput('gdacs'), now);
    expect(item.evidence?.eventCountry).toBe('KR');
    expect(item.evidence?.sourceType).toBe('structured_dataset');
    expect(item.evidence?.latencyClass).toBe('near_realtime');
  });
  test('world bank emits temporal observation, not event', () => {
    expect(buildWorldBankUrl('KOR')).toContain('https://api.worldbank.org/v2/country/KOR/indicator/NY.GDP.MKTP.CD');
    const parsed = parseWorldBankIndicator(load('worldbank.json'), WORLD_BANK_INDICATORS[0], buildWorldBankUrl('KOR'), baseInput('worldbank'));
    expect(parsed?.metric.current).toBe(1712345678901.5);
    expect(parsed?.metric.key).toBe('worldbank:NY.GDP.MKTP.CD');
  });
  test('nager preserves calendar local date', () => {
    expect(buildNagerUrl(2026, 'KR')).toBe('https://date.nager.at/api/v3/publicholidays/2026/KR');
    const [item] = parseNagerResponse(load('nager.json'), baseInput('nager'));
    expect(item.calendar?.date).toBe('2026-10-03');
    expect(item.calendar?.type).toBe('public_holiday');
    expect(item.calendar?.official).toBe(true);
  });
});

// 以前は、一覧はあるのに項目の欄の名前が全部変わった答え（EONET・World Bank・Nager）を、0 件の成功にして共有のキャッシュに入れていた（9 回目の再監査 D F2）。
// 報告の入口（researchCountryContext）から、上流（fetch）だけを作り物にして確かめる
describe('一覧はあるが項目を 1 つも読めない答えは、提供元の失敗（本当に空の一覧は 0 件のまま）', () => {
  const renamed = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [`${k}V2`, v]));
  /** 正しい答えの本文（PROVIDER_UPSTREAMS の healthy）の一覧を、change で書き換えて返す */
  const changed = (id: string, change: (body: any) => unknown) => async (url: string, init?: RequestInit) => Response.json(change(await (await PROVIDER_UPSTREAMS[id].healthy(url, init)).json()));
  const CASES: Array<[string, (body: any) => unknown, (body: any) => unknown]> = [
    ['eonet', (b) => ({ ...b, events: b.events.map(renamed) }), (b) => ({ ...b, events: [] })],
    ['worldbank', (b) => [b[0], b[1].map(renamed)], (b) => [b[0], b[1].map((r: object) => ({ ...r, value: null }))]],
    ['nager', (b) => b.map(renamed), () => []],
  ];
  async function run(id: string, fetch: (url: string, init?: RequestInit) => Promise<Response>) {
    const fixture = PROVIDER_UPSTREAMS[id];
    const writes: number[] = [];
    const cache = { get: () => undefined, set: (_k: string, _v: unknown, ttl: number) => { writes.push(ttl); } };
    try {
      if (fixture.systemTime) setSystemTime(new Date(fixture.systemTime));
      resetProviderHttpState();
      const report = await researchCountryContext(fixture.request as never, { providers: [fixture.create(fetch)], cache: cache as never, tenantId: 'legacy' });
      return { run: report.providerCoverage.find((r) => r.provider === id), writes };
    } finally {
      setSystemTime();
    }
  }
  for (const [id, unreadable, empty] of CASES) {
    test(id, async () => {
      const bad = await run(id, changed(id, unreadable));
      expect(bad.run).toMatchObject({ status: 'unavailable', itemCount: 0 });
      expect(bad.writes).toEqual([]);
      const none = await run(id, changed(id, empty));
      expect(none.run).toMatchObject({ status: 'success', itemCount: 0 });
      expect((await run(id, changed(id, (b) => b))).run?.itemCount).toBeGreaterThan(0);
    });
  }
});
