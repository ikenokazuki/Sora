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

/** server.json（MCP の公式レジストリへの登録）。版か名前がずれると、公開の最後の登録だけが失敗する */
describe('server.json', () => {
  const root = join(import.meta.dir, '..');
  const server = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8')) as { name: string; version: string; packages: Array<{ identifier: string }> };

  test('版は、package.json と同じ', () => {
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
    expect(server.version).toBe(version);
    expect(server.packages.map((p) => p.identifier)).toEqual([`ghcr.io/ikenokazuki/sora:${version}`]);
  });

  test('名前は、イメージのラベルと同じ', () => {
    expect(readFileSync(join(root, 'Containerfile'), 'utf8')).toContain(`LABEL io.modelcontextprotocol.server.name="${server.name}"\n`);
  });
});
