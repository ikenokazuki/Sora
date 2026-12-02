import { afterEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { generateOpenApiDocument } from '../types.js';
import { toolsRoutes } from './tools.js';

/** OpenAPI と GET /tools が、実際に受ける引数・応答と、今の設定で使える経路だけを載せる */

const previous = { modules: process.env.SORA_MODULES, address: process.env.SORA_ADDRESS_MODE };
afterEach(() => {
  for (const [name, value] of [['SORA_MODULES', previous.modules], ['SORA_ADDRESS_MODE', previous.address]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

const doc = () => generateOpenApiDocument() as any;
const tools = new Hono().route('/', toolsRoutes);
const ADDRESS_PATHS = ['/geo/postal-code', '/geo/address/normalize', '/geo/reverse'];
const ADDRESS_TOOLS = ['search_postal_code', 'normalize_address', 'reverse_geocode'];

describe('OpenAPI: 経路が読む引数と応答', () => {
  test('GET /geo/poi の withAddress', () => {
    const names = doc().paths['/geo/poi'].get.parameters.map((p: any) => p.name);
    expect(names).toContain('withAddress');
  });

  test('GET /metrics の format=prometheus と text/plain の応答', () => {
    const op = doc().paths['/metrics'].get;
    expect(op.parameters.find((p: any) => p.name === 'format')).toMatchObject({ in: 'query', schema: { enum: ['prometheus'] } });
    expect(op.responses['200'].content['text/plain']).toBeDefined();
    expect(op.responses['200'].content['application/json']).toBeDefined();
  });
});

describe('SORA_ADDRESS_MODE=off: 住所の経路は、OpenAPI と GET /tools から外れる（無効なモジュールの経路と同じ）', () => {
  test('既定では載る', async () => {
    delete process.env.SORA_ADDRESS_MODE;
    for (const path of ADDRESS_PATHS) expect(doc().paths[path], path).toBeDefined();
    const names = ((await (await tools.request('/tools')).json()) as any).tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(ADDRESS_TOOLS));
  });

  test('off では、文書・一覧・定義のどれにも出ない。ほかの disaster の経路は残る', async () => {
    process.env.SORA_ADDRESS_MODE = 'off';
    for (const path of ADDRESS_PATHS) expect(doc().paths[path], path).toBeUndefined();
    expect(doc().paths['/geo/elevation']).toBeDefined();
    const names = ((await (await tools.request('/tools')).json()) as any).tools.map((t: any) => t.name);
    for (const name of ADDRESS_TOOLS) expect(names).not.toContain(name);
    expect(names).toContain('search_poi');
    expect((await tools.request('/tools/normalize_address')).status).toBe(404);
  });
});
