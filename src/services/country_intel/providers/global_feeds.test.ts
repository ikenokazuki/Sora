import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { feedEntriesToAcquisition, parseFeed, selectFeedsForRegion } from './feeds.js';
import { parseUsgsResponse } from './usgs.js';
import { parseEonetResponse } from './eonet.js';
import { GLOBAL_FEED_CATALOG } from '../source_catalog.js';
import type { ProviderInput, ProviderResult } from '../provider_registry.js';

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

  test('時差の無い日時と、国で意味の違う略号（CST）は空にし、サーバーの時間帯（TZ）に依らない（再監査 N8）', () => {
    const at = (date: string) => parseFeed(rss(date), 'f')[0].publishedAt;
    const previous = process.env.TZ;
    try {
      for (const tz of ['UTC', 'Asia/Tokyo', 'America/New_York']) {
        process.env.TZ = tz;
        // CST は米国中部・中国・キューバで違う（Date.parse は米国中部と読む）
        expect(at('Tue, 01 Dec 2026 10:00:00 CST'), tz).toBeUndefined();
        for (const local of ['2026-12-01T10:00:00', '2026-12-01 10:00:00', '2026/12/01 10:00:00', 'Tue, 01 Dec 2026 10:00:00']) expect(at(local), `${tz} ${local}`).toBeUndefined();
        expect(at('2026-12-01T10:00:00+09:00'), tz).toBe('2026-12-01T01:00:00.000Z');
        expect(at('Tue, 01 Dec 2026 10:00:00 +0900 (JST)'), tz).toBe('2026-12-01T01:00:00.000Z');
        expect(at('Tue, 01 Dec 2026 10:00:00 UT'), tz).toBe('2026-12-01T10:00:00.000Z');
        expect(at('01 Dec 2026 10:00 EST'), tz).toBe('2026-12-01T15:00:00.000Z');
        expect(at('Tue, 1 Dec 2026 10:00:00 AEST'), tz).toBe('2026-12-01T00:00:00.000Z');
        expect(at('2026-12-01'), tz).toBe('2026-12-01T00:00:00.000Z'); // 日付だけは UTC（ECMAScript の決まり）
      }
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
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

describe('1 つの配信・1 つの項目の失敗で、ほかの配信の項目を捨てない（再監査 N1）', () => {
  const item = (title: string, link: string) => `<item><title>${title}</title><link>${link}</link><description>${title}</description><pubDate>Mon, 01 Dec 2026 10:00:00 +0900</pubDate></item>`;
  const rss = (...items: string[]) => `<rss><channel><language>en</language>${items.join('')}</channel></rss>`;
  const entry = (id: string, url: string) => ({ id, url, publisher: id, languages: ['en'], areas: ['media_activity'], sourceType: 'international_media' as const, verificationBasis: 'x', pollIntervalMs: 1, contentPolicy: 'excerpt_only' as const });
  const catalog = [entry('good-feed', 'https://good.example/rss'), entry('bad-feed', 'https://bad.example/news/rss')];
  const run = async (bad: () => Response) => {
    const { researchCountryContext } = await import('../report.js');
    const { createGlobalFeedsProvider } = await import('./feeds.js');
    const good = rss(item('South Korea economy grows', 'https://example.kr/a'));
    const provider = createGlobalFeedsProvider((async (url: string) => (url.includes('good.example') ? new Response(good, { status: 200 }) : bad())) as never, catalog as never);
    return researchCountryContext({ region: 'South Korea', noCache: true }, { providers: [provider], cache: null, now: () => new Date('2026-12-01T12:00:00Z'), tenantId: 'legacy' });
  };

  test('相対のリンクは配信の URL を基準に読み、読めないリンクの項目だけを飛ばす', async () => {
    const report = await run(() => new Response(rss(
      item('South Korea politics', '/news/2026/12/01/b'),
      item('South Korea trade', 'http://[::1'),
      item('South Korea script', 'javascript:alert(1)'),
    ), { status: 200 }));
    expect(report.evidence.map((e) => e.url).sort()).toEqual(['https://bad.example/news/2026/12/01/b', 'https://example.kr/a']);
    expect(report.providerCoverage.find((run) => run.provider === 'global_feeds')?.status).toBe('success');
  });

  test('1 つの配信の 503 は、その配信だけを欠けにし（partial）、ほかの配信の項目は返す', async () => {
    const report = await run(() => new Response('x', { status: 503 }));
    expect(report.evidence.map((e) => e.url)).toEqual(['https://example.kr/a']);
    const feeds = report.providerCoverage.find((run) => run.provider === 'global_feeds');
    expect(feeds).toMatchObject({ status: 'partial', errorCode: 'PROVIDER_PARTIAL' });
    expect(feeds?.gaps?.[0].reason).toContain('bad-feed');
  });

  test('止まった配信 1 つで、ほかの配信の項目を捨てない（配信は並べて取り、実行の時間の上限より前に切り上げる。再監査 D-1）', async () => {
    const { researchCountryContext } = await import('../report.js');
    const { createGlobalFeedsProvider } = await import('./feeds.js');
    const feeds = [entry('fast-a', 'https://a.example/rss'), entry('fast-b', 'https://b.example/rss'), entry('hung-c', 'https://c.example/rss')];
    const provider = createGlobalFeedsProvider((async (url: string, init?: RequestInit) => {
      const host = new URL(url).hostname;
      // 止まった配信は、取得が中止されるまで答えない
      if (host === 'c.example') return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
      return new Response(rss(item(`South Korea news from ${host}`, `https://${host}/n1`)), { status: 200 });
    }) as never, feeds as never);
    const report = await researchCountryContext({ region: 'South Korea', noCache: true }, { providers: [provider], cache: null, timeoutMs: 1000, now: () => new Date('2026-12-01T12:00:00Z'), tenantId: 'legacy' });
    expect(report.evidence.map((e) => e.url).sort()).toEqual(['https://a.example/n1', 'https://b.example/n1']);
    const run = report.providerCoverage.find((r) => r.provider === 'global_feeds');
    expect(run).toMatchObject({ status: 'partial', errorCode: 'PROVIDER_PARTIAL', itemCount: 2 });
    expect(run?.gaps?.map((gap) => gap.reason).join(' ')).toContain('hung-c');
  });

  test('全部の配信が失敗したら、これまでどおり提供元の失敗（HTTP の誤りは HTTP の誤りとして）', async () => {
    const { createGlobalFeedsProvider } = await import('./feeds.js');
    const { researchCountryContext } = await import('../report.js');
    const provider = createGlobalFeedsProvider((async () => new Response('x', { status: 503 })) as never, catalog as never);
    const report = await researchCountryContext({ region: 'South Korea', noCache: true }, { providers: [provider], cache: null, now: () => new Date('2026-12-01T12:00:00Z'), tenantId: 'legacy' });
    expect(report.providerCoverage.find((run) => run.provider === 'global_feeds')).toMatchObject({ status: 'unavailable', errorCode: 'PROVIDER_HTTP_5XX' });
  });
});

describe('実行の内部の締め切り（再監査 4 回目 N1・N2）', () => {
  const rss = (host: string) => `<rss><channel><language>en</language><item><title>South Korea news from ${host}</title><link>https://${host}/n1</link></item></channel></rss>`;
  const entry = (id: string, url: string) => ({ id, url, publisher: id, languages: ['en'], areas: ['media_activity'], sourceType: 'international_media' as const, verificationBasis: 'x', pollIntervalMs: 1, contentPolicy: 'excerpt_only' as const });
  const releases: Array<() => void> = [];
  beforeEach(async () => {
    const { resetProviderHttpState } = await import('../provider_http.js');
    resetProviderHttpState();
  });
  afterEach(async () => {
    for (const release of releases.splice(0)) release();
    const { resetProviderHttpState } = await import('../provider_http.js');
    resetProviderHttpState();
  });

  test('Sora の順番を待つ間に締め切りで切れた配信は、上流のせいにせず、欠けた結果を共有のキャッシュに入れない（N1）', async () => {
    const { runAsCaller } = await import('../../../security/caller.js');
    const { providerHttpGate } = await import('../provider_http.js');
    const { researchCountryContext } = await import('../report.js');
    const { createGlobalFeedsProvider } = await import('./feeds.js');
    const feeds = [entry('feed-a', 'https://a.example/rss'), entry('feed-b', 'https://b.example/rss'), entry('feed-c', 'https://c.example/rss')];
    const provider = createGlobalFeedsProvider((async (url: string) => {
      await new Promise((r) => setTimeout(r, 30));
      return new Response(rss(new URL(url).hostname), { status: 200 });
    }) as never, feeds as never);
    const store = new Map<string, { value: ProviderResult; expiresAt: number }>();
    const sets: ProviderResult[] = [];
    const cache = {
      get: (key: string) => store.get(key),
      set: (key: string, value: ProviderResult, ttl: number) => { sets.push(value); store.set(key, { value, expiresAt: Date.now() + ttl * 1000 }); },
    };
    const deps = { providers: [provider], cache, timeoutMs: 1000, now: () => new Date('2026-12-01T12:00:00Z') };
    // 別の利用者が、全体の 4 枠のうち 3 つを持ち、A の実行中にも順番を待つ
    releases.push(...await runAsCaller('tenant-b', () => Promise.all([0, 1, 2].map(() => providerHttpGate.queue.acquire('tenant-b')))));
    const reportA = runAsCaller('tenant-a', () => researchCountryContext({ region: 'South Korea' }, deps));
    await new Promise((r) => setTimeout(r, 5));
    const more = runAsCaller('tenant-b', () => [0, 1].map(() => providerHttpGate.queue.acquire('tenant-b')));
    const a = await reportA;
    for (const release of releases.splice(0)) release();
    for (const lease of more) (await lease)();
    const runA = a.providerCoverage.find((r) => r.provider === 'global_feeds');
    expect(runA).toMatchObject({ status: 'partial' });
    const reasons = runA?.gaps?.map((gap) => gap.reason).join(' ') ?? '';
    expect(reasons).toContain('feed-c');
    expect(reasons).not.toContain('The operation timed out');
    expect(reasons).toContain('共有のキャッシュに入れません');
    expect(sets).toEqual([]);
    // 順番が空いたあとの別の利用者は、欠けた結果ではなく、全部の配信を受け取る
    const c = await runAsCaller('tenant-c', () => researchCountryContext({ region: 'South Korea' }, deps));
    expect(c.evidence.map((e) => e.url).sort()).toEqual(['https://a.example/n1', 'https://b.example/n1', 'https://c.example/n1']);
    expect(c.providerCoverage.find((r) => r.provider === 'global_feeds')?.status).toBe('success');
  });

  test('全部の配信が切り上げで切れたら、時間切れ（PROVIDER_TIMEOUT）にし、残りの時間でやり直さない', async () => {
    const { researchCountryContext } = await import('../report.js');
    const { createGlobalFeedsProvider } = await import('./feeds.js');
    const feeds = [entry('hung-a', 'https://a.example/rss'), entry('hung-b', 'https://b.example/rss')];
    const calls: Record<string, number> = {};
    const provider = createGlobalFeedsProvider((async (url: string, init?: RequestInit) => {
      const host = new URL(url).hostname;
      calls[host] = (calls[host] ?? 0) + 1;
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    }) as never, feeds as never);
    const report = await researchCountryContext({ region: 'South Korea', noCache: true }, { providers: [provider], cache: null, timeoutMs: 1000, now: () => new Date('2026-12-01T12:00:00Z'), tenantId: 'legacy' });
    expect(calls).toEqual({ 'a.example': 1, 'b.example': 1 });
    expect(report.providerCoverage.find((r) => r.provider === 'global_feeds')).toMatchObject({ status: 'unavailable', errorCode: 'PROVIDER_TIMEOUT', itemCount: 0 });
  });

  test('登録簿のやり直しでも、締め切りは実行の残りの時間から数え、答えた配信を捨てない（N2）', async () => {
    const { researchCountryContext } = await import('../report.js');
    const { createGlobalFeedsProvider } = await import('./feeds.js');
    const feeds = [entry('feed-a', 'https://a.example/rss'), entry('feed-b', 'https://b.example/rss'), entry('hung-c', 'https://c.example/rss')];
    const calls: Record<string, number> = {};
    const provider = createGlobalFeedsProvider((async (url: string, init?: RequestInit) => {
      const host = new URL(url).hostname;
      calls[host] = (calls[host] ?? 0) + 1;
      if (host === 'c.example') return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
      // 1 回目は一時的な失敗（全部の配信が失敗し、登録簿が 1 回やり直す）
      if (calls[host] === 1) return new Response('x', { status: 503 });
      return new Response(rss(host), { status: 200 });
    }) as never, feeds as never);
    const report = await researchCountryContext({ region: 'South Korea', noCache: true }, { providers: [provider], cache: null, timeoutMs: 2000, now: () => new Date('2026-12-01T12:00:00Z'), tenantId: 'legacy' });
    expect(calls['a.example']).toBe(2);
    expect(report.evidence.map((e) => e.url).sort()).toEqual(['https://a.example/n1', 'https://b.example/n1']);
    expect(report.providerCoverage.find((r) => r.provider === 'global_feeds')).toMatchObject({ status: 'partial', itemCount: 2 });
  });
});
