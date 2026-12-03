import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { feedEntriesToAcquisition, parseFeed, selectFeedsForRegion } from './feeds.js';
import { parseUsgsResponse } from './usgs.js';
import { parseEonetResponse } from './eonet.js';
import { GLOBAL_FEED_CATALOG } from '../source_catalog.js';
import type { ProviderInput } from '../provider_registry.js';

const fixtureDir = join(import.meta.dir, '..', 'fixtures');
const input: ProviderInput = { request: { region: 'CN' } as never, region: { id: 'country:CN', name: 'China', countryCode: 'CN', languages: [], aliases: [], confidence: 'high' }, queries: [] };
const now = new Date('2026-09-22T00:00:00Z');

describe('global feeds', () => {
  test('unclassified non-English evidence remains retrievable', () => {
    const xml = readFileSync(join(fixtureDir, 'feed-arabic.xml'), 'utf8');
    const details = parseFeed(xml, 'regional-source');
    expect(details).toHaveLength(1);
    expect(details[0].language).toBe('ar');
    const [item] = feedEntriesToAcquisition(details, { id: 'regional-source', url: 'https://example.org/notice', publisher: 'Regional source', languages: ['ar'], areas: [], sourceType: 'international_media', verificationBasis: 'fixture', pollIntervalMs: 300000, contentPolicy: 'excerpt_only' }, input, now);
    expect(item.detail?.blocks.length).toBeGreaterThan(0);
    expect(item.detail?.geographyBasis).toBe('unknown');
    expect(item.evidence?.eventCountry).toBeUndefined();
  });

  test('atom links resolve from href attributes', () => {
    const xml = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Rate decision</title><link href="https://example.org/atom/1"/><summary>Held steady.</summary><published>2026-09-21T10:00:00Z</published></entry></feed>';
    const [entry] = parseFeed(xml, 'atom-source');
    expect(entry.link).toBe('https://example.org/atom/1');
    expect(entry.publishedAt).toBe('2026-09-21T10:00:00.000Z');
  });

  test('usgs attributes ISO country names from place without dropping records', () => {
    const fixture = JSON.parse(readFileSync(join(fixtureDir, 'usgs.json'), 'utf8'));
    const items = parseUsgsResponse(fixture, input, now);
    expect(items).toHaveLength(2);
    expect(items[0].evidence?.eventCountry).toBe('CN');
    expect(items[0].evidence?.mentionedCountries).toEqual(['CN']);
    expect(items[1].evidence?.eventCountry).toBe('TW');
    expect(items[0].evidence?.excerpt).toContain('earthquake');
    expect(items[0].detail?.structuredData).toMatchObject({ mag: 5.2, depthKm: 10, longitude: 119.5, latitude: 31.2 });
    expect(items[0].detail?.providerItemId).toBe('us7000ab12');
  });

  test('eonet keeps geometry dates as its own provider records', () => {
    const fixture = JSON.parse(readFileSync(join(fixtureDir, 'eonet.json'), 'utf8'));
    const items = parseEonetResponse(fixture, input, now);
    expect(items).toHaveLength(2);
    expect(items[0].detail?.providerId).toBe('eonet');
    expect(items[0].detail?.structuredData).toMatchObject({ geometryDates: ['2026-09-21T12:00:00Z'], coordinates: [130, 20] });
  });

  test('catalog has no realtime search dependency', () => {
    const urls = GLOBAL_FEED_CATALOG.map((entry) => entry.url).join(' ');
    expect(urls).not.toMatch(/yahoo|realtime/i);
    expect(GLOBAL_FEED_CATALOG.map((entry) => entry.id)).toEqual(expect.arrayContaining(['bbc-world', 'un-news', 'ecb-press']));
  });

  test('region selection keeps globals and matches country, caps at six', () => {
    const selected = selectFeedsForRegion(GLOBAL_FEED_CATALOG, 'CN');
    const ids = selected.map((entry) => entry.id);
    expect(ids).toContain('bbc-world');
    expect(ids).toContain('scmp-hk');
    expect(ids).toContain('nikkei-asia');
    expect(ids).not.toContain('cbc-top');
    expect(selected.length).toBeLessThanOrEqual(6);
  });

  test('unknown country still gets global feeds', () => {
    const selected = selectFeedsForRegion(GLOBAL_FEED_CATALOG, 'TV');
    expect(selected.length).toBeGreaterThan(0);
    expect(selected.every((entry) => !(entry.countryCodes?.length))).toBe(true);
  });
});

describe('feed dates (audit C1)', () => {
  const rss = (date: string) => `<rss><channel><item><title>t</title><link>https://example.kr/a</link><pubDate>${date}</pubDate></item></channel></rss>`;

  test('reads the common zone names Bun does not, and leaves an unreadable date empty', () => {
    const at = (date: string) => parseFeed(rss(date), 'f')[0].publishedAt;
    expect(at('Mon, 01 Dec 2026 11:00:00 JST')).toBe('2026-12-01T02:00:00.000Z');
    expect(at('01 Dec 2026 11:00:00 KST')).toBe('2026-12-01T02:00:00.000Z');
    expect(at('Mon, 01 Dec 2026 11:00:00 CET')).toBe('2026-12-01T10:00:00.000Z');
    expect(at('Mon, 01 Dec 2026 11:00:00 GMT')).toBe('2026-12-01T11:00:00.000Z');
    expect(at('Mon, 01 Dec 2026 11:00:00 +0900')).toBe('2026-12-01T02:00:00.000Z');
    // 国で意味の違う略号（IST）と、日付でない文は空にする
    expect(at('Mon, 01 Dec 2026 11:00:00 IST')).toBeUndefined();
    expect(at('yesterday')).toBeUndefined();
  });

  test('one unreadable date does not fail the whole report', async () => {
    const { researchCountryContext } = await import('../report.js');
    const { createGlobalFeedsProvider } = await import('./feeds.js');
    const xml = `<rss><channel><language>en</language>
<item><title>South Korea economy grows</title><link>https://example.kr/a</link><description>South Korea economy news</description><pubDate>Mon, 01 Dec 2026 10:00:00 +0900</pubDate></item>
<item><title>South Korea politics</title><link>https://example.kr/b</link><description>South Korea politics news</description><pubDate>Mon, 01 Dec 2026 11:00:00 IST</pubDate></item>
</channel></rss>`;
    const catalog = [{ id: 'test-feed', url: 'https://feed.example/rss', publisher: 'T', languages: ['en'], areas: ['media_activity'], sourceType: 'international_media' as const, verificationBasis: 'x', pollIntervalMs: 1, contentPolicy: 'excerpt_only' as const }];
    const provider = createGlobalFeedsProvider((async () => new Response(xml, { status: 200 })) as never, catalog as never);
    const report = await researchCountryContext({ region: 'South Korea', noCache: true }, { providers: [provider], cache: null, now: () => new Date('2026-12-01T12:00:00Z'), tenantId: 'legacy' });
    expect(report.evidence.map((e) => e.url).sort()).toEqual(['https://example.kr/a', 'https://example.kr/b']);
    expect(report.evidence.find((e) => e.url === 'https://example.kr/b')?.publishedAt).toBeUndefined();
  });
});
