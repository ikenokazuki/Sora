// 隠れているツールを、AI が自分で見つけて使えるかの評価。Claude Code に日本語の依頼を渡し、search_tools を除いて最初に呼んだ Sora のツールを見る。
// 使い方（claude コマンドにログインしておく。費用は 1 問 1 回の対話ぶん）:
//   NODE_ENV=test SORA_DB_PATH=:memory: bun --no-env-file docs/evaluations/tool-discovery/run.ts --set hidden-test
//        [--model claude-haiku-5-5] [--concurrency 5] [--all-visible] [--instructions none|<差し替える本文のファイル>]
// ツールの中身は決まった応答に差し替えるので、外のサイトには問い合わせない。
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpServer } from '../../../src/mcp.js';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};
const model = arg('model', 'claude-haiku-5-5');
const deferTools = !process.argv.includes('--all-visible');
const instructions = arg('instructions', '');

function stubServer(defer: boolean): any {
  const server: any = createMcpServer({ modules: ['all'], deferTools: defer });
  for (const [name, tool] of Object.entries<any>(server._registeredTools)) {
    if (name.endsWith('search_tools')) continue;
    tool.outputSchema = undefined;
    tool.handler = async () => ({ content: [{ type: 'text', text: '{"status":"ok","note":"stub"}' }] });
  }
  if (instructions) server.server._instructions = instructions === 'none' ? undefined : readFileSync(instructions, 'utf8');
  return server;
}

interface Item { id: string; prompt: string; new: string | string[] }
const accepted = (item: Item) => [item.new].flat();
const prompts = (JSON.parse(readFileSync(join(import.meta.dir, '../tool-selection/prompts.json'), 'utf8')) as { prompts: Item[] }).prompts;
const core = Object.entries<any>(stubServer(true)._registeredTools).filter(([, tool]) => tool.enabled).map(([name]) => name);
const hidden = prompts.filter((item) => !accepted(item).some((name) => core.includes(name)));
const sets: Record<string, Item[]> = {
  'hidden-dev': hidden.filter((_, i) => i % 2 === 0), // 案内文を直すときに見た問い
  'hidden-test': hidden.filter((_, i) => i % 2 === 1), // 最後にだけ使った問い
  visible: prompts.filter((item) => !hidden.includes(item)),
};
const items = sets[arg('set', 'hidden-test')];
if (!items) throw new Error(`--set は ${Object.keys(sets).join('・')} のどれか`);

const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
const http = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  idleTimeout: 0,
  async fetch(request) {
    const id = request.headers.get('mcp-session-id');
    if (id) return sessions.get(id)?.handleRequest(request) ?? new Response(null, { status: 404 });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (sessionId) => void sessions.set(sessionId, transport),
    });
    await stubServer(deferTools).connect(transport);
    return transport.handleRequest(request);
  },
});
const mcpConfig = JSON.stringify({ mcpServers: { sora: { type: 'http', url: `http://127.0.0.1:${http.port}/mcp` } } });

async function ask(item: Item): Promise<{ item: Item; picked: string | null; searched: boolean; connected: boolean }> {
  const child = Bun.spawn(
    ['claude', '-p', item.prompt, '--model', model, '--setting-sources', '', '--strict-mcp-config', '--mcp-config', mcpConfig, '--allowedTools', 'mcp__sora', '--disallowedTools', 'WebSearch', 'WebFetch', 'Bash', 'Agent', '--max-turns', '6', '--output-format', 'stream-json', '--verbose'],
    {
      cwd: tmpdir(),
      stdin: 'ignore',
      stderr: 'ignore',
      env: {
        ...process.env,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        // 案内文なしの条件は、自前のツール検索も持たないクライアントに見立てる
        ...(instructions === 'none' ? { ENABLE_TOOL_SEARCH: 'false' } : {}),
      },
    },
  );
  const timer = setTimeout(() => child.kill(), 75_000);
  const result = { item, picked: null as string | null, searched: false, connected: false };
  let buffer = '';
  const decoder = new TextDecoder();
  read: for await (const chunk of child.stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines.filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.subtype === 'init') result.connected = event.mcp_servers.every((s: { status: string }) => s.status === 'connected');
      if (event.type !== 'assistant') continue;
      for (const block of event.message.content) {
        if (block.type !== 'tool_use' || !block.name.startsWith('mcp__sora__')) continue;
        const name = block.name.slice('mcp__sora__'.length).replace('default_', '');
        if (name === 'search_tools') result.searched = true;
        else {
          result.picked = name;
          break read;
        }
      }
    }
  }
  clearTimeout(timer);
  child.kill();
  await child.exited;
  return result;
}

const results: Awaited<ReturnType<typeof ask>>[] = [];
const queue = [...items];
await Promise.all(
  Array.from({ length: Number(arg('concurrency', '5')) }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) results.push(await ask(item));
  }),
);
const ok = (r: (typeof results)[number]) => r.picked !== null && accepted(r.item).includes(r.picked);
console.log(
  JSON.stringify(
    {
      model,
      set: arg('set', 'hidden-test'),
      allVisible: !deferTools,
      instructions: instructions || 'current',
      correct: `${results.filter(ok).length}/${results.length}`,
      usedSearchTools: results.filter((r) => r.searched).length,
      connectionFailures: results.filter((r) => !r.connected).length,
      wrong: results.filter((r) => !ok(r)).map((r) => ({ id: r.item.id, picked: r.picked, accepted: accepted(r.item) })),
    },
    null,
    2,
  ),
);
process.exit(0);
