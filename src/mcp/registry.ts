import type { McpServer, RegisteredTool, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { type AnySchema, objectFromShape, type ZodRawShapeCompat } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { envList } from '../config.js';
import { usageError } from './args.js';
import { runAsCaller } from '../security/caller.js';
import { findOversizedInput } from '../security/input_limits.js';
import { LEGACY_TENANT_ID } from '../security/tenant_context.js';
import { EXPLICIT_ONLY_MODULES, type SoraModule } from '../modules.js';
import type { XPostDetailProvider } from '../services/x_detail.js';

export { EXPLICIT_ONLY_MODULES, type SoraModule };

export interface McpServerOptions {
  modules?: (SoraModule | 'all')[];
  deferTools?: boolean;
  /** Session-scoped activation state. A fresh set is created when omitted. */
  sessionState?: McpSessionState;
  intelResearch?: (request: unknown, dependencies?: { tenantId?: string }) => Promise<unknown>;
  /** Test seam for the X post fetcher. Production uses the shared singleton. */
  xDetailProvider?: XPostDetailProvider;
}

export interface ToolCatalogEntry {
  name: string;
  category: SoraModule;
  description: string;
  keywords: string[];
  handle: RegisteredTool;
  compatibilityHandle?: RegisteredTool;
}

/**
 * @deprecated Process-global activation leaks across MCP sessions/tenants.
 * Kept for compatibility only; core code uses per-session McpSessionState.
 */
export const SHARED_ACTIVATED_TOOLS = new Set<string>();

/** Per-session dynamic tool activation (RFC P1-SEC-06). */
export interface McpSessionState {
  activatedTools: Set<string>;
  tenantId?: string;
}

/** サーバー（= MCP のセッション）ごとの tenant。ツールの呼び出しの間、「いま呼んでいる利用者」にする */
const SERVER_TENANTS = new WeakMap<McpServer, string>();

/** createMcpServer が、セッションの tenant（認証が決めたもの）を結び付ける。ツールの引数からは、別の利用者を名乗れない */
export function bindServerTenant(server: McpServer, tenantId: string): void {
  SERVER_TENANTS.set(server, tenantId);
}

/** ハンドラを、セッションの tenant の範囲（security/caller.ts）の中で動かす形にする。共有の外部資源の順番・予算が、利用者を区別できる（設計 6。穴 25） */
function inCallerScope<F extends (...args: never[]) => unknown>(server: McpServer, handler: F): F {
  return ((...args: Parameters<F>) => runAsCaller(SERVER_TENANTS.get(server) ?? LEGACY_TENANT_ID, () => handler(...args))) as F;
}

/**
 * ツールの引数に、長さの上限を超える文字列があれば、ハンドラを呼ばずに入力の誤りを返す（security/input_limits.ts。REST は routes/input_limits.ts）。
 * 引数のあるツールは (args, extra) で呼ばれる。引数の無いツール（extra だけ）は調べない
 */
export function withInputLimits<F extends (...args: never[]) => unknown>(handler: F): F {
  return ((...args: Parameters<F>) => {
    const problem = args.length > 1 ? findOversizedInput(args[0]) : undefined;
    return problem ? usageError(problem) : handler(...args);
  }) as F;
}

/** MCP の応答 JSON。字下げはトークンを約1割増やすので、verbose 指定時だけ付ける（search_deep・search_realtime と同じ）。 */
export function toolJson(value: unknown, verbose?: boolean): string {
  return verbose === true ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

export function clearSharedActivatedTools(): void {
  SHARED_ACTIVATED_TOOLS.clear();
}

const SHARED_INPUTS = new Map<string, AnySchema>();
/** 引数の型。関数で渡すと、最初の 1 回だけ作って、全部の接続で使い回す（接続ごとに作り直すと、1 本が約 0.9 MB を持ち続ける） */
export type InputShape<Args> = Args | (() => Args);
/** 使い回す鍵は、ツールの名前と説明。設定で型が変わるツール（browser_action の上限）は、説明にもその値を書く */
export function inputOf<Args extends ZodRawShapeCompat>(name: string, description: string, shape: InputShape<Args>): Args {
  if (typeof shape !== 'function') return shape;
  const key = `${name}\n${description}`;
  if (!SHARED_INPUTS.has(key)) SHARED_INPUTS.set(key, objectFromShape(shape()));
  return SHARED_INPUTS.get(key) as unknown as Args;
}

/**
 * ツール登録用ヘルパー。
 * defaultEnabled が false で、かつ過去に search_tools で動的有効化されていない場合は
 * handle.disable() を呼び出して初期 tools/list に露出しないようにし、カタログにメタ情報を保管します。
 * annotations の既定は読み取りだけ。何かを変える・外へ送るツールは、opts.annotations で示す（MCP は、印の無いツールを「壊すことがある」とみなす）。
 */
export function registerTool<Args extends ZodRawShapeCompat>(
  mcpServer: McpServer,
  toolCatalog: Map<string, ToolCatalogEntry>,
  sessionActivated: Set<string> = SHARED_ACTIVATED_TOOLS,
  name: string,
  category: SoraModule,
  description: string,
  schema: InputShape<Args>,
  handler: ToolCallback<Args>,
  opts: { defaultEnabled: boolean; keywords?: string[]; annotations?: ToolAnnotations },
): RegisteredTool {
  const config = { description, inputSchema: inputOf(name, description, schema), annotations: opts.annotations ?? { readOnlyHint: true } };
  const scoped = withInputLimits(inCallerScope(mcpServer, handler as never)) as never;
  const handle = mcpServer.registerTool(name, config, scoped);
  const isEnabled = opts.defaultEnabled || sessionActivated.has(name);
  if (!isEnabled) {
    handle.disable();
  }

  // Some MCP clients look up the model-emitted `default.` name verbatim before dispatch.
  // Publish that alias only alongside an activated deferred tool, keeping startup lean.
  const compatibilityHandle = !opts.defaultEnabled
    ? mcpServer.registerTool(`default.${name}`, config, scoped)
    : undefined;
  if (!isEnabled) compatibilityHandle?.disable();

  toolCatalog.set(name, {
    name,
    category,
    description,
    keywords: opts.keywords ?? [],
    handle,
    compatibilityHandle,
  });
  return handle;
}

export function registerStructuredTool<Args extends ZodRawShapeCompat>(mcpServer: McpServer, toolCatalog: Map<string, ToolCatalogEntry>, sessionActivated: Set<string> = SHARED_ACTIVATED_TOOLS, name: string, category: SoraModule, description: string, schema: InputShape<Args>, outputSchema: AnySchema, handler: ToolCallback<Args>, opts: { defaultEnabled: boolean; keywords?: string[] }): RegisteredTool {
  const config = { description, inputSchema: inputOf(name, description, schema), outputSchema, annotations: { readOnlyHint: true } };
  const scoped = withInputLimits(inCallerScope(mcpServer, handler as never)) as never;
  const handle = mcpServer.registerTool(name, config, scoped);
  const isEnabled = opts.defaultEnabled || sessionActivated.has(name);
  if (!isEnabled) {
    handle.disable();
  }
  const compatibilityHandle = !opts.defaultEnabled ? mcpServer.registerTool('default.' + name, config, scoped) : undefined;
  if (!isEnabled) compatibilityHandle?.disable();
  toolCatalog.set(name, { name, category, description, keywords: opts.keywords ?? [], handle, compatibilityHandle });
  return handle;
}

const SEARCH_STOP_WORDS = new Set([
  '検索', 'けんさく', 'けんさ', '探す', 'さがす', '調べる', 'しらべる', '調査',
  'ツール', 'つーる', 'tool', 'tools', 'search', 'find', 'get',
  'の', 'を', 'に', 'で', 'と', 'は', 'が', 'も',
]);

/**
 * ツールカタログからキーワードにマッチするエントリを検索します。
 * 空白区切りの複数キーワードに対応し、ストップワード（検索、ツール等）を除去します。
 * 数値スコアではなく、一致の種類を優先順位として扱います。
 */
export function searchCatalog(
  toolCatalog: ReadonlyMap<string, ToolCatalogEntry>,
  query: string,
): ToolCatalogEntry[] {
  const normalizedQuery = query.trim().toLowerCase().replace(/^default\./, '');
  if (!normalizedQuery) return [];

  const rawTerms = normalizedQuery.split(/\s+/).filter(Boolean);
  const meaningfulTerms = rawTerms.filter((t) => !SEARCH_STOP_WORDS.has(t));
  const terms = meaningfulTerms.length > 0 ? meaningfulTerms : rawTerms;

  // 明示的なカテゴリ指定は、そのカテゴリ全体を公開する契約を維持する。
  const categoryMatches = [...toolCatalog.values()].filter(
    (entry) => entry.category.toLowerCase() === normalizedQuery,
  );
  if (categoryMatches.length > 0) return categoryMatches;

  const entries = [...toolCatalog.values()];
  const valuesFor = (entry: ToolCatalogEntry) => {
    const nameLower = entry.name.toLowerCase();
    return {
      name: nameLower,
      category: entry.category.toLowerCase(),
      description: entry.description.toLowerCase(),
      keywords: entry.keywords.map((keyword) => keyword.toLowerCase()),
    };
  };
  const matchesTerm = (entry: ToolCatalogEntry, term: string) => {
    const values = valuesFor(entry);
    return values.name.includes(term)
      || values.category.includes(term)
      || values.description.includes(term)
      || values.keywords.some(
        (keyword) => keyword.includes(term) || ([...keyword].length >= 2 && term.includes(keyword)),
      );
  };

  const tiers = [
    entries.filter((entry) => {
      const name = entry.name.toLowerCase();
      return name === normalizedQuery
        || name === `search_${normalizedQuery}`
        || name === `get_${normalizedQuery}`;
    }),
    entries.filter((entry) => entry.keywords.some(
      (keyword) => keyword.toLowerCase() === normalizedQuery,
    )),
    entries.filter((entry) => terms.every((term) => matchesTerm(entry, term))),
    entries.filter((entry) => terms.some((term) => matchesTerm(entry, term))),
  ];

  return (tiers.find((matches) => matches.length > 0) ?? []).slice(0, 3);
}

/** モジュールが有効化されているかを判定 */
export function isModuleActive(mod: SoraModule, explicitModules?: (SoraModule | 'all')[]): boolean {
  const allCovers = !EXPLICIT_ONLY_MODULES.includes(mod);
  // SORA_MODULES は小文字にした正しい名前の列（`*` は `all`。未設定・正しい名前が無ければ `all`）
  const active: string[] = explicitModules && explicitModules.length > 0 ? explicitModules : envList('SORA_MODULES');
  return active.includes(mod) || (allCovers && active.includes('all'));
}

/** 各モジュールのツール登録関数に渡す、サーバー単位の共通状態。 */
export interface ToolRegistrationContext {
  mcpServer: McpServer;
  toolCatalog: Map<string, ToolCatalogEntry>;
  sessionActivated: Set<string>;
  deferredDefault: boolean;
  options?: McpServerOptions;
  serverTenantId: string;
}

