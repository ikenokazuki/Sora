import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMcpServer, toolCatalogOf } from './mcp.js';

/** glama.json（MCP のディレクトリ向けの紹介）が挙げるツールは、いま登録しているツールの名前（v5 でツールをまとめたとき、古い名前が残っていた） */
describe('glama.json', () => {
  test('tools の名前は、どれも登録しているツール', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, '..', 'glama.json'), 'utf8')) as { tools: Array<{ name: string }> };
    const catalog = toolCatalogOf(createMcpServer({ modules: ['all'], deferTools: false }));
    expect(manifest.tools.length).toBeGreaterThan(0);
    expect(manifest.tools.map((tool) => tool.name).filter((name) => !catalog.has(name))).toEqual([]);
  });
});
