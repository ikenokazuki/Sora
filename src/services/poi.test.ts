import { describe, expect, test } from 'bun:test';
import { GEOCODING_ATTRIBUTIONS } from './geocoding.js';
import { normalizePoiItem, searchOpenPoi } from './poi.js';
import { PoiSearchRequestSchema } from '../types.js';

const okResponse = (data: unknown) => Response.json(data);

describe('openpoi service', () => {
  test('normalizes numbers, string coords, and empty coords', async () => {
    const fetchFn = async (url: string) => {
      expect(url).toContain('limit=3');
      return okResponse({ count: 3, results: [
        { name: 'A', lat: 35.69, lng: 139.7, licenses: ['Apache-2.0'], attributions: ['x'] },
        { name: 'B', lat: '35.1', lng: '139.1', licenses: [], attributions: [] },
        { name: 'C', lat: '', lng: '', licenses: [], attributions: [] },
      ] });
    };
    const r = await searchOpenPoi({ query: 'test', limit: 3 }, fetchFn as never);
    expect(r.count).toBe(3);
    expect(r.pois[0]).toMatchObject({ name: 'A', lat: 35.69, lng: 139.7 });
    expect(r.pois[1]).toMatchObject({ lat: 35.1, lng: 139.1 });
    expect(r.pois[2].lat).toBeUndefined();
    expect(r.source).toBe('openpoi');
    expect(r.attribution).toContain('openpoiapi.com/attribution.html');
  });
  // 上流は、名前が検索語とちょうど同じ施設を、範囲に関係なく先頭に並べる（「図書館」で 20 件ほど）。半径も正方形で見る
  const farFirst = [
    ...Array.from({ length: 20 }, (_, i) => ({ name: '図書館', lat: 33 + i * 0.01, lng: 133 })),
    { name: '角の図書館', lat: 35.7055, lng: 139.7219 }, // 正方形の中で、半径 2000m の外（約 2.6km）
    { name: '座標のない図書館', lat: '', lng: '' },
    ...Array.from({ length: 5 }, (_, i) => ({ name: `近くの図書館${i}`, lat: 35.69 + i * 0.001, lng: 139.7 })),
  ];
  const upstream = (urls: URL[]) => async (url: string) => {
    urls.push(new URL(url));
    const results = farFirst.slice(0, Number(new URL(url).searchParams.get('limit')));
    return okResponse({ count: results.length, results });
  };

  test('a radius search returns only the facilities inside the radius, even when the upstream lists far exact names first', async () => {
    const urls: URL[] = [];
    const r = await searchOpenPoi({ query: '図書館', lat: 35.69, lon: 139.7, radiusMeters: 2000, limit: 3 }, upstream(urls) as never);
    expect(urls[0].searchParams.get('center')).toBe('139.7,35.69');
    expect(urls[0].searchParams.get('radius')).toBe('2000');
    expect(r.pois.map((p) => p.name)).toEqual(['近くの図書館0', '近くの図書館1', '近くの図書館2']);
    expect(r.count).toBe(3);
  });

  test('a bbox search returns only the facilities inside the box', async () => {
    const r = await searchOpenPoi({ query: '図書館', bbox: '139.69,35.685,139.71,35.6925', limit: 10 }, upstream([]) as never);
    expect(r.pois.map((p) => p.name)).toEqual(['近くの図書館0', '近くの図書館1', '近くの図書館2']);
    expect(r.count).toBe(3);
  });

  test('a range search fails when no upstream result has readable coordinates, instead of answering that nothing is there', async () => {
    const renamed = async () => okResponse({ count: 1, results: [{ name: '図書館', latitude: 35.69, longitude: 139.7 }] });
    await expect(searchOpenPoi({ query: '図書館', lat: 35.69, lon: 139.7 }, renamed as never)).rejects.toThrow('no readable coordinates');
  });

  test('a search without a range keeps the upstream results and the requested limit', async () => {
    const urls: URL[] = [];
    const r = await searchOpenPoi({ query: '図書館', limit: 4 }, upstream(urls) as never);
    expect(urls[0].searchParams.get('limit')).toBe('4');
    expect(r.count).toBe(4);
  });

  test('bbox takes priority over center and radius', async () => {
    const fetchFn = async (url: string) => {
      expect(url).toContain('bbox=');
      expect(url).not.toContain('center=');
      return okResponse({ count: 0, results: [] });
    };
    const r = await searchOpenPoi({ bbox: '139.6,35.5,139.9,35.8', limit: 5 }, fetchFn as never);
    expect(r.count).toBe(0);
  });
  test('http errors and broken envelopes throw', async () => {
    await expect(searchOpenPoi({ query: 'x' }, (async () => ({ ok: false, status: 503 })) as never)).rejects.toThrow('OpenPOI HTTP 503');
    await expect(searchOpenPoi({ query: 'x' }, (async () => okResponse({ results: [] })) as never)).rejects.toThrow('envelope');
  });
  test('nameless records are dropped', () => {
    expect(normalizePoiItem({ lat: 1 } as never)).toBeUndefined();
  });
  test('input requires query, bbox, or lat+lon pair', () => {
    expect(PoiSearchRequestSchema.safeParse({}).success).toBe(false);
    expect(PoiSearchRequestSchema.safeParse({ lat: 35 }).success).toBe(false);
    expect(PoiSearchRequestSchema.safeParse({ query: 'ramen' }).success).toBe(true);
    expect(PoiSearchRequestSchema.safeParse({ lat: 35, lon: 139 }).success).toBe(true);
  });
});

describe.skipIf(!process.env.SORA_LIVE_TESTS)('openpoi live', () => {
  test('real search returns geocoded facilities', async () => {
    const r = await searchOpenPoi({ query: 'ramen', lat: 35.69, lon: 139.7, radiusMeters: 2000, limit: 2 });
    expect(r.count).toBeGreaterThan(0);
    expect(typeof r.pois[0].lat).toBe('number');
    expect(typeof r.pois[0].lng).toBe('number');
  });
});

describe('openpoi MCP wiring', () => {
  test('search_poi is deferred and discoverable', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { createMcpServer } = await import('../mcp.js');
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({ deferTools: false });
    const client = new Client({ name: 'poi-wiring', version: '1.0.0' });
    await server.connect(st);
    await client.connect(ct);
    try {
      const names = (await client.listTools()).tools.map((t: any) => t.name);
      expect(names).toContain('search_poi');
      const deferred = createMcpServer({ deferTools: true });
      expect((deferred as any)._registeredTools['search_poi'].enabled).toBe(false);
      const found = await client.callTool({ name: 'search_tools', arguments: { query: 'POI 施設検索' } });
      expect(JSON.stringify(found)).toContain('search_poi');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('openpoi center geocoding', () => {
  const stubFetch = async (url: string) => {
    expect(url).toContain('center=139.7');
    return Response.json({ count: 1, results: [{ name: 'X', lat: 35.69, lng: 139.7, licenses: [], attributions: [] }] });
  };
  test('center place name is geocoded to coordinates', async () => {
    const { searchOpenPoi } = await import('./poi.js');
    const r = await searchOpenPoi({ query: 'ramen', center: '渋谷', limit: 2 }, stubFetch as never, 5000, async () => ({ lat: 35.69, lon: 139.7, address: '東京都渋谷区' }));
    expect(r.count).toBe(1);
    expect(r.centerResolved).toMatchObject({ input: '渋谷', address: '東京都渋谷区', lat: 35.69 });
    expect(r.pois[0].name).toBe('X');
  });
  test('center preserves the geocoding provider and its verification requirement without another lookup', async () => {
    const urls: string[] = [];
    const fetchFn = async (url: string) => {
      urls.push(url);
      return okResponse({ count: 1, results: [{ name: '原宿の店舗', lat: 35.67, lng: 139.709 }] });
    };
    const r = await searchOpenPoi({ query: 'ラーメン', center: '原宿' }, fetchFn, 5000, async () => ({
      lat: 35.669968, lon: 139.709008, address: '東京都渋谷区神宮前 原宿',
      source: 'nominatim', needsVerification: true,
    }));
    expect(r.centerResolved).toMatchObject({
      source: 'nominatim', needsVerification: true, address: '東京都渋谷区神宮前 原宿',
    });
    // v5.0.0 で、needsVerification の写しの ambiguous と、いつも空の candidates を外した
    expect(Object.keys(r.centerResolved ?? {})).not.toContain('ambiguous');
    expect(Object.keys(r.centerResolved ?? {})).not.toContain('candidates');
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]).searchParams.get('center')).toBe('139.709008,35.669968');
  });
  test('center attribution prefers the one the geocoder attached to its result', async () => {
    const fetchFn = async () => okResponse({ count: 0, results: [] });
    const parcel = await searchOpenPoi({ query: 'x', center: '札幌市中央区北1条西2丁目12-3' }, fetchFn, 5000, async () => ({
      lat: 43.064, lon: 141.3541, source: 'abr', attribution: '出典: 地番の出典つき',
    }));
    expect(parcel.centerResolved?.attribution).toBe('出典: 地番の出典つき');
    const plain = await searchOpenPoi({ query: 'x', center: '札幌市中央区北1条西2丁目' }, fetchFn, 5000, async () => ({ lat: 43.064, lon: 141.3541, source: 'abr' }));
    expect(plain.centerResolved?.attribution).toBe(GEOCODING_ATTRIBUTIONS.abr);
  });
  test('unresolvable center fails loudly, never silent nationwide', async () => {
    const { searchOpenPoi } = await import('./poi.js');
    await expect(searchOpenPoi({ query: 'ramen', center: 'no-such-place-xyz' }, stubFetch as never, 5000, async () => ({}))).rejects.toThrow(/could not be resolved/);
  });
  test('center with lat/lon is rejected', () => {
    expect(PoiSearchRequestSchema.safeParse({ query: 'x', center: '渋谷', lat: 35 }).success).toBe(false);
    expect(PoiSearchRequestSchema.safeParse({ query: 'x', center: '渋谷' }).success).toBe(true);
  });
});

describe('openpoi geocoding boundaries', () => {
  test('bbox priority avoids unnecessary geocoding and queueing', async () => {
    const r = await searchOpenPoi({ bbox: '139.6,35.5,139.9,35.8', center: '原宿' }, async (url) => {
      expect(new URL(url).searchParams.has('center')).toBe(false);
      return okResponse({ count: 0, results: [] });
    }, 5000, async () => { throw new Error('geocoding must not run'); });
    expect(r.centerResolved).toBeUndefined();
  });
  test('cache bypass reaches the shared geocoder', async () => {
    await searchOpenPoi({ center: '原宿', noCache: true }, async () => okResponse({ count: 0, results: [] }), 5000, async (_center, options) => {
      expect(options?.noCache).toBe(true);
      return { lat: 35.669968, lon: 139.709008 };
    });
  });
  test('invalid geocoding coordinates never reach OpenPOI', async () => {
    await expect(searchOpenPoi({ center: '原宿' }, async () => {
      throw new Error('OpenPOI must not run');
    }, 5000, async () => ({ lat: NaN, lon: 139 }))).rejects.toThrow('could not be resolved');
  });
});
