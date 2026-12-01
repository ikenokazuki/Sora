import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../mcp.js';
import * as scraper from '../scraper.js';
import * as poi from '../services/poi.js';
import * as yahoo from '../services/yahoo.js';
import { publicDataRoutes } from './public_data.js';

// REST の入力の検査を MCP（使い方の誤り）と揃える。どれも取得の前に断る（外へは出ない）
const post = (path: string, body: unknown) => publicDataRoutes.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function mcpCall(name: string, args: Record<string, unknown>): Promise<any> {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({ deferTools: false });
  const client = new Client({ name: 'validation', version: '1.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}

describe('REST /geo/elevation は、地点の指定の誤りを get_place_info と同じく入力の誤り（400）にする', () => {
  let elevation: ReturnType<typeof spyOn>;
  beforeEach(() => {
    elevation = spyOn(scraper, 'fetchElevationAndCoordinates').mockResolvedValue({} as never);
  });
  afterEach(() => elevation.mockRestore());

  test.each([
    ['どれも無い', {}],
    ['address と lat・lon の両方', { address: '原宿', lat: 35.6, lon: 139.7 }],
    ['lat だけ', { lat: 35.6 }],
  ])('POST・GET: %s', async (_label, body) => {
    const res = await post('/geo/elevation', body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_INPUT', status: 400 });
    const query = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString();
    expect((await publicDataRoutes.request(`/geo/elevation?${query}`)).status).toBe(400);
    expect(elevation).not.toHaveBeenCalled();
  });
});

describe('REST の GET は、POST と同じスキーマで確かめる', () => {
  test.each([
    ['/traffic/flight?type=sideways', 'fetchFlightStatus'],
    ['/traffic/flight/haneda?category=space', 'fetchFlightStatus'],
    ['/gov/diet-minutes?keyword=予算&limit=500', 'searchDietMinutes'],
    ['/gov/diet-minutes?keyword=予算&nameOfHouse=貴族院', 'searchDietMinutes'],
  ])('%s は 400', async (path, fn) => {
    const spy = spyOn(scraper as any, fn).mockResolvedValue({});
    try {
      const res = await publicDataRoutes.request(encodeURI(path));
      expect(res.status).toBe(400);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('MCP の入力の誤り', () => {
  test('search_poi の形の違う bbox は、zod の誤りの JSON ではなく使い方の誤り（検索しない）', async () => {
    const spy = spyOn(poi, 'searchOpenPoi').mockResolvedValue({} as never);
    try {
      const res = await mcpCall('search_poi', { bbox: '139.7,35.6' });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toStartWith('入力の誤り: ');
      expect(res.content[0].text).toContain('bbox');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('search_realtime は、検索語もアカウントも条件も無ければ REST と同じく使い方の誤り（検索しない）', async () => {
    const spy = spyOn(yahoo, 'searchYahooRealtime').mockResolvedValue({ items: [], count: 0 } as never);
    try {
      const res = await mcpCall('search_realtime', {});
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toStartWith('入力の誤り: ');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
