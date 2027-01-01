import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isCompiled } from '../child_role.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/** MCP リソースとして配るスキル。実体は plugins/sora-deep-research/skills/<name>/SKILL.md。 */
const SKILLS = [
  { name: 'sora-deep-research', description: '深層調査の手順（確認事項・証拠・不足の記録、取得失敗と0件の区別）' },
  { name: 'sora-client', description: 'コードを実行できる環境から、REST（GET /tools → GET /tools/<name> → 呼び出し）で Sora を使う手順' },
] as const;

/**
 * スキルの本文。ソース実行（src/mcp/）・バンドル（server.js）・compile した実行ファイル（/app/sora。import.meta.url は実行ファイルの中を指すので、
 * 実行ファイルの隣の plugins/ を読む）で plugins/ の位置が違うので、順に試す。
 */
export function readSkill(name: string): string | null {
  const path = `plugins/sora-deep-research/skills/${name}/SKILL.md`;
  const urls = [new URL(`../../${path}`, import.meta.url), new URL(`./${path}`, import.meta.url)];
  if (isCompiled()) urls.push(pathToFileURL(join(dirname(process.execPath), path)));
  for (const url of urls) {
    try {
      const text = readFileSync(url, 'utf8');
      if (text.trim()) return text;
    } catch {}
  }
  return null;
}

const texts = new Map<string, string | null>();
/** 本文は 1 回だけ読む（接続ごとに読み直すと、接続 1 本が約 20 KB を持ち続ける） */
function skillText(name: string): string | null | undefined {
  if (!texts.has(name)) texts.set(name, readSkill(name));
  return texts.get(name);
}

/** 接続した呼出元が sora-skill://<name> を読むだけで、スキルの手順を取得できるようにする。 */
export function registerSkillResources(mcpServer: McpServer): void {
  for (const { name, description } of SKILLS) {
    const text = skillText(name);
    if (!text) continue;
    mcpServer.resource(
      `${name}-skill`,
      `sora-skill://${name}`,
      { mimeType: 'text/markdown', description },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text }] }),
    );
  }
}
