import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp.js';
import {
  CANONICAL_TOOLS, PROVIDER_CASES, REST_MAP, TOOL_CASES, restRoutesOf, snapshotDependencies, type RestMap,
} from './catalog.js';

async function listedTools(): Promise<Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>> {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  // 候補コンテナは SORA_MODULES=all,shazam で起動する（run.ts）。名前を挙げたときだけのモジュールも数える
  const server = createMcpServer({ deferTools: false, modules: ['all', 'shazam'] });
  const client = new Client({ name: 'catalog-check', version: '1.0.0' });
  await server.connect(st);
  await client.connect(ct);
  try {
    return (await client.listTools()).tools as any;
  } finally {
    await client.close();
    await server.close();
  }
}

async function canonicalNames(): Promise<string[]> {
  return (await listedTools()).map((t) => t.name).filter((n) => !n.startsWith('default.')).sort();
}

/** スキーマの 1 つの引数が受ける文字列の候補（enum が無ければ undefined = 何でも） */
function enumOf(schema: unknown): string[] | undefined {
  const s = schema as { enum?: unknown[]; anyOf?: unknown[]; oneOf?: unknown[]; items?: unknown } | undefined;
  if (!s) return undefined;
  if (Array.isArray(s.enum)) return s.enum.filter((v): v is string => typeof v === 'string');
  const alts = s.anyOf ?? s.oneOf;
  if (Array.isArray(alts)) {
    const lists = alts.map(enumOf);
    return lists.every(Boolean) ? lists.flat() as string[] : undefined;
  }
  return undefined;
}

describe('tool-health catalog consistency', () => {
  test('canonical ledger matches the registered set', async () => {
    const ledger = [...CANONICAL_TOOLS].sort();
    expect(new Set(ledger).size).toBe(ledger.length);
    expect(await canonicalNames()).toEqual(ledger);
  });
  test('every canonical tool has a live case and vice versa', () => {
    const covered = new Set(TOOL_CASES.flatMap((c) => c.toolNames));
    for (const name of CANONICAL_TOOLS) {
      expect(covered.has(name)).toBe(true);
    }
    for (const name of covered) {
      expect(CANONICAL_TOOLS).toContain(name);
    }
  });
  test('dependency ledger matches live registries by name', () => {
    const snap = snapshotDependencies();
    expect(snap.carriers.sort()).toEqual(['dhl', 'fedex', 'fukutsu', 'japanpost', 'sagawa', 'seino', 'ups', 'yamato']);
    expect(snap.platforms.sort()).toEqual(['facebook', 'instagram', 'threads', 'weibo']);
    expect(snap.providers).toContain('gdelt_export');
    expect(snap.providers).toContain('social_posts');
    expect(snap.providers).not.toContain('wikidata');
    expect(snap.providers.length).toBe(23);
    expect(snap.feeds.length).toBe(13);
    expect(snap.fediverse).toEqual(['https://misskey.io', 'https://mstdn.jp', 'https://fedibird.com', 'https://mastodon.xyz']);
    expect(snap.worldbank.length).toBe(6);
  });
  test('provider cases cover every provider, feed, fediverse host, and indicator', () => {
    const snap = snapshotDependencies();
    const depIds = new Set(PROVIDER_CASES.flatMap((c) => c.dependencyIds));
    for (const p of snap.providers) {
      if (p === 'fediverse') {
        expect(snap.fediverse.every((h) => depIds.has('fediverse:' + h))).toBe(true);
        continue;
      }
      if (p === 'global_feeds') {
        expect(snap.feeds.every((f) => depIds.has('feed:' + f))).toBe(true);
        continue;
      }
      expect(depIds.has(p)).toBe(true);
    }
    for (const f of snap.feeds) expect(depIds.has('feed:' + f)).toBe(true);
    for (const h of snap.fediverse) expect(depIds.has('fediverse:' + h)).toBe(true);
    for (const w of snap.worldbank) expect(depIds.has('worldbank:' + w)).toBe(true);
  });
  test('live cases pass only argument names and fixed values that the tool schema accepts (a removed option must not linger here)', async () => {
    const schemas = new Map((await listedTools()).map((t) => [t.name, t.inputSchema?.properties ?? {}]));
    const source = readFileSync(join(import.meta.dir, 'catalog.ts'), 'utf8');
    const problems: string[] = [];
    let calls = 0;
    for (const m of source.matchAll(/mcpJson\(ctx, '([a-z_]+)', \{([^{}]*)\}/g)) {
      const [, tool, body] = m;
      const props = schemas.get(tool);
      if (!props) continue; // 名前の一致は上の試験が確かめる
      calls++;
      for (const [, key] of body.matchAll(/(?:^|[,{\s])([A-Za-z_]+):/g)) {
        if (!(key in props)) problems.push(`${tool}: unknown argument ${key}`);
      }
      for (const [, key, value] of body.matchAll(/([A-Za-z_]+): '([^']*)'/g)) {
        const allowed = enumOf(props[key]);
        if (allowed && !allowed.includes(value)) problems.push(`${tool}: ${key}: '${value}' is not one of ${allowed.join('|')}`);
      }
    }
    expect(calls).toBeGreaterThan(30);
    expect(problems).toEqual([]);
  });

  test('REST map covers every canonical tool exactly once', () => {
    expect(new Set(Object.keys(REST_MAP)).size).toBe(CANONICAL_TOOLS.length);
    for (const name of CANONICAL_TOOLS) expect(name in REST_MAP).toBe(true);
    expect(REST_MAP['search_tools']).toBeNull();
  });
});

describe('restRoutesOf', () => {
  const several = [{ method: 'POST', path: '/b' }, { method: 'POST', path: '/b/c' }];
  const map: RestMap = { none: null, one: { method: 'GET', path: '/a' }, several };

  test('null is no route, one route is a one-element array, an array keeps its order', () => {
    expect(restRoutesOf('none', map)).toEqual([]);
    expect(restRoutesOf('one', map)).toEqual([{ method: 'GET', path: '/a' }]);
    expect(restRoutesOf('several', map)).toEqual(several);
  });

  test('reads the given map, and REST_MAP when none is given', () => {
    expect(restRoutesOf('one', { one: { method: 'POST', path: '/other' } })).toEqual([{ method: 'POST', path: '/other' }]);
    expect(restRoutesOf('search_tools')).toEqual([]);
    for (const [tool, route] of Object.entries(REST_MAP)) expect(restRoutesOf(tool)).toEqual(route ? [route].flat() : []);
  });
});
