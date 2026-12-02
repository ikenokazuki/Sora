import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGdacsResponse } from './providers/gdacs.js';
import { parseWikidataResponse } from './providers/wikidata.js';
import { createWorldBankProvider } from './providers/worldbank.js';
import { createNagerProvider } from './providers/nager.js';
import type { ProviderInput } from './provider_registry.js';

const fixtureDir = join(import.meta.dir, 'fixtures');
const load = (name: string) => JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));
const korea: ProviderInput['region'] = {
  id: 'country:KR', name: 'South Korea', countryCode: 'KR',
  languages: ['ko'], aliases: [], confidence: 'high',
};
const koreaInput = (providerId: string): ProviderInput => ({
  request: { region: 'South Korea' } as never, region: korea,
  queries: [{ pass: 1, providerId, query: 'South Korea', topics: [], maxItems: 10 }],
});
const now = new Date('2026-09-19T00:00:00Z');
const unresolvedInput: ProviderInput = {
  request: { region: 'Unknown Example Region' } as never,
  region: { id: 'unresolved:unknown example region', name: 'Unknown Example Region', languages: [], aliases: [], confidence: 'low' },
  queries: [],
};

describe('provider scope and period correctness', () => {
  test('keeps only events belonging to requested region', () => {
    const items = parseGdacsResponse(load('gdacs_mixed_regions.json'), koreaInput('gdacs'), now);
    expect(items).toHaveLength(1);
    expect(items[0].evidence?.eventCountry).toBe('KR');
  });

  test('does not treat Wikidata entity page as an official source', () => {
    const items = parseWikidataResponse({
      search: [{ id: 'Q17', label: 'Japan', url: 'https://www.wikidata.org/wiki/Q17' }],
    }, koreaInput('wikidata'), now);
    expect(items.some((x) => x.source?.sourceType === 'official')).toBe(false);
  });

  test('worldbank is unavailable without a resolved country, never KR fallback', async () => {
    const result = await createWorldBankProvider(async () => {
      throw new Error('must not fetch without a resolved country');
    }).run(unresolvedInput, AbortSignal.timeout(1000));
    expect(result.status).toBe('unavailable');
    expect(result.errorCode).toBe('PROVIDER_REGION_UNSUPPORTED');
    expect(result.items).toEqual([]);
  });

  test('nager is unavailable without a resolved country, never KR fallback', async () => {
    const result = await createNagerProvider(async () => {
      throw new Error('must not fetch without a resolved country');
    }).run(unresolvedInput, AbortSignal.timeout(1000));
    expect(result.status).toBe('unavailable');
    expect(result.errorCode).toBe('PROVIDER_REGION_UNSUPPORTED');
    expect(result.items).toEqual([]);
  });
});

describe('nager holidays across the new year (audit fork C #11)', () => {
  afterEach(() => setSystemTime());

  test('reads the previous year too when the period starts in it, and only the current year otherwise', async () => {
    const fetched: string[] = [];
    const fetchFn = (async (url: string) => {
      fetched.push(url);
      const year = /publicholidays\/(\d{4})\//.exec(url)?.[1];
      return Response.json([{ date: `${year}-12-25`, localName: 'Christmas', name: 'Christmas Day', countryCode: 'KR' }]);
    }) as never;
    const input = (period: '7d' | '30d' | '90d'): ProviderInput => ({ ...koreaInput('nager'), request: { region: 'South Korea', period } as never });
    setSystemTime(new Date('2027-01-10T00:00:00Z'));
    const january = await createNagerProvider(fetchFn).run(input('30d'), AbortSignal.timeout(1000));
    expect(fetched).toEqual(['https://date.nager.at/api/v3/publicholidays/2026/KR', 'https://date.nager.at/api/v3/publicholidays/2027/KR']);
    expect(january.items.map((item) => item.calendar?.date)).toEqual(['2026-12-25', '2027-12-25']);
    fetched.length = 0;
    await createNagerProvider(fetchFn).run(input('7d'), AbortSignal.timeout(1000));
    expect(fetched).toEqual(['https://date.nager.at/api/v3/publicholidays/2027/KR']);
  });
});
