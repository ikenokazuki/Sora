import { z } from 'zod';
import { formatToolMatches, type ToolMatch } from './tool_search.js';
import { searchCatalog, withInputLimits } from './registry.js';

import type { ToolRegistrationContext } from './registry.js';

/** search_tools: 追加ツールの検索と動的有効化（メタツール）。常に登録する。 */
export function registerToolSearch(context: ToolRegistrationContext): void {
  const { mcpServer, toolCatalog, sessionActivated } = context;
  // =========================================================================
  // 🔍 Category 10: Tool Discovery & Dynamic Activation (メタツール) - CORE (defaultEnabled: true)
  // =========================================================================
  // instructions を読まないクライアントには、この説明だけが、隠れているツールを知る手がかりになる
  const hidden = [...toolCatalog.values()].filter((entry) => !entry.handle.enabled).map((entry) => entry.name);
  mcpServer.tool(
    'search_tools',
    (hidden.length > 0
      ? `【一覧に無い専用ツールを使えるようにする】次の専用ツールは、今は表示されていない。その用事では、search_web・scrape や記憶で答えず、先にこのツールへ名前を渡して有効化する: ${hidden.join('・')}。`
      : '【追加ツール検索・動的有効化】tools/list に表示されていないSoraの追加ツールを名前かキーワードで検索し、有効化する。') +
      '表示済みのツールは直接実行してください。見つからなければ該当モジュールが無効か利用不可。返却: 有効化したツールの一覧（テキスト）',
    {
      query: z.string().describe('検索キーワードまたはカテゴリ名（例: "荷物追跡", "ヤマト", "佐川", "郵便", "UPS", "音楽", "国会", "trade", "life"）'),
      detail: z.enum(['names', 'summary', 'schema']).optional().describe('names=名前とカテゴリのみ / summary=説明の要約（既定） / schema=入力スキーマ付き（最大8件）。activate:false を付けないと、見つけたツールを有効にもする'),
      activate: z.boolean().optional().describe('false なら有効化せずに調べるだけ（既定 true）'),
    },
    withInputLimits(async ({ query, detail, activate }) => {
      const matches = searchCatalog(toolCatalog, query);
      const found: ToolMatch[] = matches.map((entry) => {
        if (activate === false) return { entry, newlyEnabled: false };
        sessionActivated.add(entry.name);
        const newlyEnabled = !entry.handle.enabled;
        if (newlyEnabled) {
          entry.handle.enable();
          entry.compatibilityHandle?.enable();
        }
        return { entry, newlyEnabled };
      });

      if (found.length === 0) {
        const byCategory = Map.groupBy(toolCatalog.values(), (entry) => entry.category);
        const activeCategories = [...byCategory].map(([category, entries]) => `${category} (${entries.map((entry) => entry.name).join('・')})`);

        const categoryText = activeCategories.length > 0
          ? `\n現在有効なカテゴリ: ${activeCategories.join(', ')}`
          : '';

        return {
          content: [
            {
              type: 'text',
              text: `"${query}" に一致する追加ツールは見つかりませんでした。\n該当機能のサーバーモジュールが無効化・利用不可となっている可能性があります。${categoryText}`,
            },
          ],
        };
      }

      return { content: [{ type: 'text', text: formatToolMatches(found, { detail, activate }) }] };
    }),
  );
}
