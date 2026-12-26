import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGdeltExportProvider, filterGdeltRowsForRegion, parseGdeltExport, parseGdeltLastUpdate, previousGdeltExportUrl } from './gdelt_files.js';
import type { RegionIdentity } from '../types.js';

const tsv = readFileSync(join(import.meta.dir, '..', 'fixtures', 'live-contracts', 'gdelt-export.tsv'), 'utf8');
const china: RegionIdentity = { id: 'country:CN', name: 'China', countryCode: 'CN', languages: [], aliases: [], confidence: 'high' };

describe('gdelt files', () => {
  test('export schema uses the real ActionGeo country column', () => {
    const rows = parseGdeltExport(tsv);
    expect(rows).toHaveLength(1);
    expect(rows[0].ActionGeo_CountryCode).toBe('CH');
    expect(rows[0].SOURCEURL).toMatch(/^https?:\/\//);
    expect(filterGdeltRowsForRegion(rows, china)).toHaveLength(1);
    expect(filterGdeltRowsForRegion(rows, { ...china, countryCode: 'US' })).toHaveLength(0);
  });

  test('last update lists https export urls', () => {
    const urls = parseGdeltLastUpdate('92766 abc http://data.gdeltproject.org/gdeltv2/20260921181500.export.CSV.zip\n');
    expect(urls).toEqual(['https://data.gdeltproject.org/gdeltv2/20260921181500.export.CSV.zip']);
  });

  test('export provider resolves the latest file for the requested region', async () => {
    const fetchFn = (async (url: string) => {
      if (url.endsWith('lastupdate.txt')) return new Response('1 a http://data.gdeltproject.org/gdeltv2/20260921181500.export.CSV.zip\n', { status: 200, headers: { 'content-type': 'text/plain' } });
      return new Response('zip-bytes', { status: 200, headers: { 'content-type': 'application/zip' } });
    }) as (url: string, init?: RequestInit) => Promise<Response>;
    const provider = createGdeltExportProvider({ fetchFn, decompressZip: async () => tsv });
    const input = { request: { region: 'CN' } as never, region: china, queries: [] };
    const result = await provider.run(input, new AbortController().signal);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].evidence?.eventCountry).toBe('CN');
  });
  test('tone snapshot carries no trend direction without a baseline', async () => {
    const toneFetch = (async (url: string) => {
      if (url.endsWith('lastupdate.txt')) return new Response('1 a http://data.gdeltproject.org/gdeltv2/20260921181500.export.CSV.zip', { status: 200 });
      return new Response('zip-bytes', { status: 200 });
    }) as (url: string, init?: RequestInit) => Promise<Response>;
    const cols = new Array(61).fill('');
    cols[0] = '9'; cols[33] = '5'; cols[34] = '-3.5'; cols[53] = 'CH'; cols[60] = 'https://example.org/tone';
    const toneTsv = cols.join('\t');
    const toneProvider = createGdeltExportProvider({ fetchFn: toneFetch, decompressZip: async () => toneTsv });
    const toneInput = { request: { region: 'CN' } as never, region: china, queries: [] };
    const toneResult = await toneProvider.run(toneInput, new AbortController().signal);
    const tone = toneResult.items.flatMap((item) => item.metric ? [item.metric] : []).find((metric) => metric.key === 'gdelt_media_tone');
    expect(tone?.current).toBe(-3.5);
    expect(tone?.direction).toBe('unknown');
  });
});

describe('gdelt export: the newest file is not always on the CDN yet', () => {
  const zip = (stamp: string) => `https://data.gdeltproject.org/gdeltv2/${stamp}.export.CSV.zip`;
  const run = async (missing: string[]) => {
    const tried: string[] = [];
    const fetchFn = (async (url: string) => {
      if (url.endsWith('lastupdate.txt')) return new Response(`1 a http://data.gdeltproject.org/gdeltv2/20260921181500.export.CSV.zip\n`, { status: 200 });
      tried.push(url);
      if (missing.some((stamp) => url === zip(stamp))) return new Response('not found', { status: 404 });
      return new Response('zip-bytes', { status: 200 });
    }) as (url: string, init?: RequestInit) => Promise<Response>;
    const provider = createGdeltExportProvider({ fetchFn, decompressZip: async () => tsv });
    const input = { request: { region: 'CN' } as never, region: china, queries: [] };
    return { tried, result: provider.run(input, new AbortController().signal) };
  };

  test('previousGdeltExportUrl steps back one 15-minute slot, across hours and days', () => {
    expect(previousGdeltExportUrl(zip('20260921181500'))).toBe(zip('20260921180000'));
    expect(previousGdeltExportUrl(zip('20260921180000'))).toBe(zip('20260921174500'));
    expect(previousGdeltExportUrl(zip('20260921000000'))).toBe(zip('20260920234500'));
    expect(previousGdeltExportUrl('https://example.com/other.zip')).toBeUndefined();
  });

  test('a 404 on the newest file falls back to the previous slot', async () => {
    const { tried, result } = await run(['20260921181500']);
    expect((await result).items).toHaveLength(1);
    expect(tried).toEqual([zip('20260921181500'), zip('20260921180000')]);
  });

  test('it gives up with the 404 after three earlier slots', async () => {
    const { tried, result } = await run(['20260921181500', '20260921180000', '20260921174500', '20260921173000']);
    // どのファイルを探したかを残す（一覧 lastupdate.txt の 404 と見分けるため）
    await expect(result).rejects.toMatchObject({ status: 404, message: expect.stringContaining('20260921181500.export.CSV.zip') });
    expect(tried).toHaveLength(4);
  });

  test('other HTTP errors are not retried on earlier slots', async () => {
    const tried: string[] = [];
    const fetchFn = (async (url: string) => {
      if (url.endsWith('lastupdate.txt')) return new Response(`1 a http://data.gdeltproject.org/gdeltv2/20260921181500.export.CSV.zip\n`, { status: 200 });
      tried.push(url);
      return new Response('boom', { status: 403 });
    }) as (url: string, init?: RequestInit) => Promise<Response>;
    const provider = createGdeltExportProvider({ fetchFn, decompressZip: async () => tsv });
    await expect(provider.run({ request: { region: 'CN' } as never, region: china, queries: [] }, new AbortController().signal)).rejects.toMatchObject({ status: 403 });
    expect(tried).toHaveLength(1);
  });
});

describe('gdelt export rows', () => {
  test('a row whose SOURCEURL is not a URL is skipped, and the other rows are kept (audit C3)', async () => {
    const [line] = tsv.split('\n').filter((l) => l.trim());
    const cols = line.replace(/\r$/, '').split('\t');
    const notUrl = [...cols.slice(0, 60), 'BBC Monitoring'].join('\t');
    const fetchFn = (async (url: string) => new Response(url.endsWith('lastupdate.txt') ? '1 a http://data.gdeltproject.org/gdeltv2/20260921181500.export.CSV.zip\n' : 'zip-bytes', { status: 200 })) as (url: string, init?: RequestInit) => Promise<Response>;
    const provider = createGdeltExportProvider({ fetchFn, decompressZip: async () => notUrl + '\n' + line });
    const result = await provider.run({ request: { region: 'CN' } as never, region: china, queries: [] }, new AbortController().signal);
    expect(result.items.filter((item) => item.evidence).map((item) => item.evidence?.url)).toEqual([cols[60].trim()]);
  });
});
