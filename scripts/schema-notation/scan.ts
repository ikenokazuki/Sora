// Input-schema notation scanner: documented defaults / enums / ranges vs declared JSON Schema,
// and MCP tool <-> REST route parity. Pure checks live in findNotationIssues().
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp.js';
import { generateOpenApiDocument } from '../../src/openapi.js';
import { REST_MAP, restRoutesOf, type RestMap } from '../tool-health/catalog.js';
import { NOTATION_ALLOWLIST } from './allowlist.js';

export type Surface = 'mcp' | 'rest';
export interface Param { surface: Surface; owner: string; path: string; schema: any }
export type FindingKind =
  | 'default_undeclared' | 'default_mismatch' | 'default_unparseable'
  | 'enum_missing' | 'range_mismatch' | 'unbounded_integer' | 'pair_mismatch'
  | 'return_note_mismatch';
export interface Finding { kind: FindingKind; key: string; detail: string }
export type DocumentedDefault = { found: false } | { found: true; parseable: false } | { found: true; parseable: true; value: unknown };

const SAFE = Number.MAX_SAFE_INTEGER;
const stripExamples = (text: string) => text.replace(/例\s*[:：][^)）]*/g, '');

export function parseDocumentedDefault(description: string): DocumentedDefault {
  const text = stripExamples(description ?? '');
  if (!text.includes('デフォルト')) return { found: false };
  const strictInline = [...text.matchAll(/"([^"]+)"\s*[（(][^"（）()]*デフォルト[^"（）()]*[）)]/g)];
  if (strictInline.length === 1) return { found: true, parseable: true, value: strictInline[0][1] };
  const explicit = text.match(/デフォルト\s*[:：]\s*(.*)$/s);
  if (explicit) {
    const rest = explicit[1];
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^"([^"]*)"/))) return { found: true, parseable: true, value: m[1] };
    if ((m = rest.match(/^(\[[^\]]*\])/))) {
      try { return { found: true, parseable: true, value: JSON.parse(m[1]) }; } catch { return { found: true, parseable: false }; }
    }
    if ((m = rest.match(/^(true|false)(?![\w])/))) return { found: true, parseable: true, value: m[1] === 'true' };
    if ((m = rest.match(/^(-?\d+(?:\.\d+)?)(?![\d.\w])/))) return { found: true, parseable: true, value: Number(m[1]) };
    return { found: true, parseable: false };
  }
  const looseInline = text.match(/"([^"]+)"\s*[（(][^)）]*デフォルト[^:：]/);
  if (looseInline) return { found: true, parseable: true, value: looseInline[1] };
  return { found: true, parseable: false };
}

const keyOf = (p: Param) => `${p.surface} ${p.owner} ${p.path}`;
const enumOf = (s: any): unknown[] | undefined => s.enum ?? s.items?.enum ?? (s.anyOf ? s.anyOf.flatMap((v: any) => v.enum ?? []) : undefined);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sortedEnum = (s: any) => { const e = enumOf(s); return e?.length ? [...e].map(String).sort() : undefined; };

export function findNotationIssues(
  params: Param[],
  pairs: RestMap,
  allow: Record<string, string> = {},
): Finding[] {
  const out: Finding[] = [];
  const push = (kind: FindingKind, key: string, detail: string) => {
    if (!allow[`${kind} ${key}`]) out.push({ kind, key, detail });
  };
  for (const p of params) {
    const s = p.schema ?? {};
    const desc: string = s.description ?? '';
    const key = keyOf(p);
    const doc = parseDocumentedDefault(desc);
    if (doc.found && !doc.parseable) push('default_unparseable', key, desc);
    if (doc.found && doc.parseable) {
      if (s.default === undefined) push('default_undeclared', key, `documented ${JSON.stringify(doc.value)}`);
      else if (!same(s.default, doc.value)) push('default_mismatch', key, `declared ${JSON.stringify(s.default)} / documented ${JSON.stringify(doc.value)}`);
    }
    const noEx = stripExamples(desc);
    const hasEnum = !!enumOf(s)?.length;
    const isString = s.type === 'string' || (s.type === 'array' && s.items?.type === 'string');
    if (!hasEnum && isString && (noEx.match(/"[^"]+"\s*[（(]/g) ?? []).length >= 2) push('enum_missing', key, desc);
    if (!hasEnum && (s.type === 'integer' || s.type === 'number') && (noEx.match(/\d+\s*=/g) ?? []).length >= 3) push('enum_missing', key, desc);
    if (s.type === 'integer' || s.type === 'number') {
      if (s.maximum === SAFE || s.minimum === -SAFE) push('unbounded_integer', key, `min ${s.minimum} max ${s.maximum}`);
      const r = noEx.match(/(\d+)\s*[〜~～-]\s*(\d+)/);
      if (r && (s.minimum !== Number(r[1]) || s.maximum !== Number(r[2]))) push('range_mismatch', key, `documented ${r[1]}-${r[2]} / declared ${s.minimum}-${s.maximum}`);
    }
    const max = noEx.match(/最大\s*[:：]?\s*(\d+)/);
    if (max) {
      const declared = s.type === 'array' ? s.maxItems : (s.type === 'integer' || s.type === 'number') ? s.maximum : 'n/a';
      if (declared !== 'n/a' && declared !== Number(max[1])) push('range_mismatch', key, `documented max ${max[1]} / declared ${declared}`);
    }
  }
  const restByOwner = new Map<string, Param[]>();
  for (const p of params) if (p.surface === 'rest') restByOwner.set(p.owner, [...(restByOwner.get(p.owner) ?? []), p]);
  // 複数のルートを持つツールは、同じ名前の引数を持つ最初のルートと比べる。どのルートにも無い引数（モードにだけ効く引数）は比べない。
  for (const p of params) {
    if (p.surface !== 'mcp') continue;
    let owner = '';
    let twin: Param | undefined;
    for (const route of restRoutesOf(p.owner, pairs)) {
      owner = `${route.method.toUpperCase()} ${route.path.replace(/:(\w+)/g, '{$1}')}`;
      twin = (restByOwner.get(owner) ?? []).find((r) => r.path === p.path || r.path === `query:${p.path}` || r.path === `path:${p.path}`);
      if (twin) break;
    }
    if (!twin) continue;
    const a = p.schema ?? {}, b = twin.schema ?? {};
    const diffs: string[] = [];
    const typeOf = (s: any) => s.type ?? (s.anyOf ? s.anyOf.map((v: any) => v.type).join('|') : undefined);
    if (typeOf(a) !== typeOf(b)) diffs.push(`type ${typeOf(a)}/${typeOf(b)}`);
    if (!same(sortedEnum(a), sortedEnum(b))) diffs.push(`enum ${JSON.stringify(sortedEnum(a))}/${JSON.stringify(sortedEnum(b))}`);
    for (const f of ['default', 'minimum', 'maximum', 'maxItems'] as const) if (!same(a[f], b[f])) diffs.push(`${f} ${JSON.stringify(a[f])}/${JSON.stringify(b[f])}`);
    if (diffs.length) push('pair_mismatch', `${p.owner} ${p.path}`, `mcp/rest ${owner}: ${diffs.join('; ')}`);
  }
  return out;
}

function walk(out: Param[], surface: Surface, owner: string, path: string, schema: any): void {
  if (!schema || typeof schema !== 'object') return;
  if (path) out.push({ surface, owner, path, schema });
  for (const [k, v] of Object.entries<any>(schema.properties ?? {})) walk(out, surface, owner, path ? `${path}.${k}` : k, v);
  if (schema.items?.properties) walk(out, surface, owner, `${path}[]`, schema.items);
}

export async function collectParams(): Promise<Param[]> {
  const out: Param[] = [];
  await collectInto(out);
  return out;
}

async function collectInto(out: Param[]): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({ deferTools: false });
  const client = new Client({ name: 'schema-notation', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    for (const tool of (await client.listTools()).tools) {
      if (!tool.name.startsWith('default.')) walk(out, 'mcp', tool.name, '', tool.inputSchema);
    }
  } finally {
    await client.close();
    await server.close();
  }
  const doc: any = generateOpenApiDocument();
  for (const [path, ops] of Object.entries<any>(doc.paths)) {
    for (const [method, op] of Object.entries<any>(ops)) {
      const owner = `${method.toUpperCase()} ${path}`;
      walk(out, 'rest', owner, '', op.requestBody?.content?.['application/json']?.schema);
      for (const prm of op.parameters ?? []) {
        out.push({ surface: 'rest', owner, path: `${prm.in}:${prm.name}`, schema: { ...(prm.schema ?? {}), description: prm.description ?? prm.schema?.description } });
      }
    }
  }
}

export async function scanRepository(): Promise<Finding[]> {
  return findNotationIssues(await collectParams(), REST_MAP, NOTATION_ALLOWLIST);
}

/**
 * 返却注記のキーを、入れ子も含めてパスで返す（配列の中は `[]`）。
 * 例: '{ count, items: [{ id, author: { name } }] }' → ['count', 'items', 'items[].id', 'items[].author', 'items[].author.name']
 */
export function noteKeyPaths(note: string): string[] {
  const start = note.indexOf('{');
  if (start < 0) return [];
  const out: string[] = [];
  let i = start;
  const object = (prefix: string): void => {
    i++; // '{'
    let token = '';
    const flush = () => {
      const k = token.replace(/[:?].*$/s, '').trim();
      if (/^\w+$/.test(k)) out.push(prefix + k);
      token = '';
      return k;
    };
    while (i < note.length) {
      const ch = note[i];
      if (ch === '}') { flush(); i++; return; }
      if (ch === ',') { flush(); i++; continue; }
      if (ch === '{') { const k = flush(); object(`${prefix}${k}.`); continue; }
      if (ch === '[') {
        const k = flush();
        i++;
        while (note[i] === ' ') i++;
        if (note[i] === '{') object(`${prefix}${k}[].`);
        let depth = 1;
        while (i < note.length && depth > 0) { if (note[i] === '[') depth++; if (note[i] === ']') depth--; i++; }
        continue;
      }
      token += ch;
      i++;
    }
  };
  object('');
  return out;
}

/** パスがスキーマにあるか。プロパティを宣言していない（自由形式の）位置より先は確かめられないので、あるものとみなす。 */
function schemaHasPath(schema: any, path: string): boolean {
  let node = schema;
  for (const raw of path.split('.')) {
    const isArray = raw.endsWith('[]');
    const key = isArray ? raw.slice(0, -2) : raw;
    if (!node?.properties) return true;
    if (!(key in node.properties)) return false;
    node = node.properties[key];
    if (isArray) node = node?.items;
  }
  return true;
}

/** MCP description の「返却: { … }」のキー（入れ子も含む）が、対応RESTの200応答スキーマに存在するか。 */
export async function scanReturnNotes(): Promise<Finding[]> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({ deferTools: false });
  const client = new Client({ name: 'schema-notation-notes', version: '1.0.0' });
  const out: Finding[] = [];
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const doc: any = generateOpenApiDocument();
    for (const tool of (await client.listTools()).tools) {
      const note = (tool.description ?? '').match(/返却[:：]\s*(\{.*)$/s)?.[1];
      if (!note) continue;
      // 複数のルートを持つツールは、どれかのルートの応答にあればよい。
      const schemas = restRoutesOf(tool.name)
        .map((route) => doc.paths[route.path.replace(/:(\w+)/g, '{$1}')]?.[route.method.toLowerCase()]?.responses?.['200']?.content?.['application/json']?.schema)
        .filter((schema) => Object.keys(schema?.properties ?? {}).length);
      const props = schemas.flatMap((schema) => Object.keys(schema.properties));
      if (!props.length) continue;
      const missing = noteKeyPaths(note).filter((path) => !schemas.some((schema) => schemaHasPath(schema, path)));
      const key = `${tool.name} 返却`;
      if (missing.length && !NOTATION_ALLOWLIST[`return_note_mismatch ${key}`]) {
        out.push({ kind: 'return_note_mismatch', key, detail: `missing ${JSON.stringify(missing)} in ${JSON.stringify(props)}` });
      }
    }
  } finally {
    await client.close();
    await server.close();
  }
  return out;
}

if (import.meta.main) {
  const findings = [...(await scanRepository()), ...(await scanReturnNotes())];
  const byKind = new Map<string, Finding[]>();
  for (const f of findings) byKind.set(f.kind, [...(byKind.get(f.kind) ?? []), f]);
  for (const [kind, list] of byKind) {
    console.log(`\n## ${kind} (${list.length})`);
    for (const f of list) console.log(`- ${f.key} :: ${f.detail}`);
  }
  console.log(`\nTOTAL ${findings.length}`);
  process.exitCode = findings.length ? 1 : 0;
}
