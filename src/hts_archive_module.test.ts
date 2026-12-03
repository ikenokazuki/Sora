import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from './index.js';
import { isModuleActive } from './mcp/registry.js';
import { generateOpenApiDocument } from './types.js';

const savedModules = process.env.SORA_MODULES;
afterEach(() => {
  if (savedModules === undefined) delete process.env.SORA_MODULES;
  else process.env.SORA_MODULES = savedModules;
});

describe('hts-archive module is explicit opt-in', () => {
  test('all, wildcard and unset do not enable it; naming it does', () => {
    delete process.env.SORA_MODULES;
    expect(isModuleActive('hts-archive')).toBe(false);
    process.env.SORA_MODULES = 'all';
    expect(isModuleActive('hts-archive')).toBe(false);
    process.env.SORA_MODULES = '*';
    expect(isModuleActive('hts-archive')).toBe(false);
    expect(isModuleActive('hts-archive', ['all'])).toBe(false);
    process.env.SORA_MODULES = 'all,hts-archive';
    expect(isModuleActive('hts-archive')).toBe(true);
  });
});

describe('hts-archive REST', () => {
  const savedDir = process.env.SORA_HTS_DIR;
  let dir: string;
  const body = '{"id":"2026HTSRev22","release":"2026HTSRev22","records":[]}';
  const entry = {
    id: '2026HTSRev22',
    release: '2026HTSRev22',
    title: 't',
    description: 'd',
    date: '10/26/2026',
    fetchedAt: '2026-11-12T04:00:00.000Z',
    sha256: 'x',
    rowCount: 0,
    bytes: 0,
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sora-hts-archive-rest-'));
    process.env.SORA_HTS_DIR = dir;
    mkdirSync(join(dir, 'releases'));
    writeFileSync(join(dir, 'releases', '2026HTSRev22.json.gz'), Bun.gzipSync(new TextEncoder().encode(body)));
    writeFileSync(join(dir, 'releases', 'index.json'), JSON.stringify({ checkedAt: '2026-11-12T04:00:00.000Z', lastError: null, releases: [entry] }));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (savedDir === undefined) delete process.env.SORA_HTS_DIR;
    else process.env.SORA_HTS_DIR = savedDir;
  });

  test('answers 404 MODULE_DISABLED and stays out of the docs unless named', async () => {
    process.env.SORA_MODULES = 'all';
    for (const path of ['/trade/hts/releases', '/trade/hts/releases/2026HTSRev22']) {
      const res = await app.request(path);
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe('MODULE_DISABLED');
    }
    expect((generateOpenApiDocument() as any).paths['/trade/hts/releases']).toBeUndefined();
    expect(JSON.stringify(await (await app.request('/')).json())).not.toContain('/trade/hts/releases');
  });

  test('lists saved releases and returns one release, gzip or plain', async () => {
    process.env.SORA_MODULES = 'all,hts-archive';
    const list = await app.request('/trade/hts/releases');
    expect(await list.json()).toEqual({ checkedAt: '2026-11-12T04:00:00.000Z', lastError: null, releases: [entry] });
    const plain = await app.request('/trade/hts/releases/2026HTSRev22');
    expect(plain.headers.get('content-type')).toContain('application/json');
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect(await plain.text()).toBe(body);
    const gz = await app.request('/trade/hts/releases/2026HTSRev22', { headers: { 'accept-encoding': 'gzip, br' } });
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await gz.arrayBuffer())))).toBe(body);
    expect((generateOpenApiDocument() as any).paths['/trade/hts/releases/{id}'].get).toBeDefined();
    expect(JSON.stringify(await (await app.request('/')).json())).toContain('GET /trade/hts/releases');
  });

  test('gzip を受け取れない相手には、同期の解凍（Bun.gunzipSync。イベントループを止め、展開後の全体をメモリに置く）でなく、ストリームで解凍して返す。内容は同じ', async () => {
    process.env.SORA_MODULES = 'all,hts-archive';
    const sync = spyOn(Bun, 'gunzipSync');
    try {
      const plain = await app.request('/trade/hts/releases/2026HTSRev22');
      expect(plain.status).toBe(200);
      expect(plain.headers.get('content-type')).toContain('application/json');
      expect(plain.headers.get('content-encoding')).toBeNull();
      expect(await plain.text()).toBe(body);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      sync.mockRestore();
    }
  });

  test('保存した gzip が壊れていたら、以前と同じく 500（200 を送り始めて、途中で接続を切らない）。gzip を受け取れる相手には、そのまま返す', async () => {
    process.env.SORA_MODULES = 'all,hts-archive';
    writeFileSync(join(dir, 'releases', '2026HTSRev22.json.gz'), new TextEncoder().encode('this is not gzip'));
    const res = await app.request('/trade/hts/releases/2026HTSRev22');
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: 'ARCHIVE_ERROR', retryable: false });
  });

  test('does not send gzip to a client that refuses it with q=0 (audit fork B #6)', async () => {
    process.env.SORA_MODULES = 'all,hts-archive';
    for (const accept of ['gzip;q=0', 'gzip; q=0.0, identity', 'br, GZIP;Q=0']) {
      const res = await app.request('/trade/hts/releases/2026HTSRev22', { headers: { 'accept-encoding': accept } });
      expect([accept, res.headers.get('content-encoding')]).toEqual([accept, null]);
      expect(await res.text()).toBe(body);
    }
    for (const accept of ['gzip;q=0.5', 'deflate, gzip']) {
      const res = await app.request('/trade/hts/releases/2026HTSRev22', { headers: { 'accept-encoding': accept } });
      expect([accept, res.headers.get('content-encoding')]).toEqual([accept, 'gzip']);
    }
  });

  test('says in lastError that nothing is archived when there is no storage (audit fork B #7)', async () => {
    process.env.SORA_MODULES = 'all,hts-archive';
    delete process.env.SORA_HTS_DIR;
    const savedDb = process.env.SORA_DB_PATH;
    process.env.SORA_DB_PATH = ':memory:';
    try {
      const res = await app.request('/trade/hts/releases');
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.releases).toEqual([]);
      expect(json.lastError).toContain('SORA_HTS_DIR');
    } finally {
      if (savedDb === undefined) delete process.env.SORA_DB_PATH;
      else process.env.SORA_DB_PATH = savedDb;
    }
  });

  test('rejects a malformed id with 400 and an unknown one with 404', async () => {
    process.env.SORA_MODULES = 'all,hts-archive';
    expect((await app.request('/trade/hts/releases/bad.name')).status).toBe(400);
    const missing = await app.request('/trade/hts/releases/2026HTSRev21');
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe('NOT_FOUND');
  });
});
