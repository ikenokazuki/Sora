import { afterEach, describe, expect, test } from 'bun:test';
import { buildSoraMcpInstructions, createMcpServer } from '../mcp.js';

const search = async (server: unknown, args: Record<string, unknown>) =>
  ((server as any)._registeredTools['search_tools'].handler(args) as Promise<any>);
const enabledCount = (server: unknown) =>
  Object.values((server as any)._registeredTools).filter((t: any) => t.enabled).length;

describe('search_tools detail / activate', () => {
  test('default output is unchanged (activates and reports 有効化完了)', async () => {
    const server = createMcpServer({ deferTools: true });
    const text = (await search(server, { query: '荷物追跡' })).content[0].text as string;
    expect(text).toContain('以下のツールをセッション内で有効化しました:');
    expect(text).toContain('track_package');
    expect(text).toContain('有効化完了');
  });

  test('detail:"names" lists name and category only, no descriptions or schemas', async () => {
    const server = createMcpServer({ deferTools: true });
    const text = (await search(server, { query: '荷物追跡', detail: 'names' })).content[0].text as string;
    expect(text).toMatch(/^- track_package \[life\]/m);
    expect(text).not.toContain('有効化完了');
    expect(text).not.toContain('"properties"');
  });

  test('activate:false leaves the tool list unchanged', async () => {
    const server = createMcpServer({ deferTools: true });
    const before = enabledCount(server);
    const text = (await search(server, { query: '荷物追跡', detail: 'summary', activate: false })).content[0].text as string;
    expect(text).toContain('track_package');
    expect(text).toContain('未有効化');
    expect(enabledCount(server)).toBe(before);
  });

  test('detail:"schema" returns the same input schema that tools/list publishes', async () => {
    const server = createMcpServer({ deferTools: true });
    const text = (await search(server, { query: '荷物追跡', detail: 'schema', activate: false })).content[0].text as string;
    expect(text).toContain('### track_package');
    expect(text).toContain('"properties"');
    expect(text).not.toContain('$schema');
  });

  test('detail:"schema" caps the number of tools and says how many were omitted', async () => {
    const server = createMcpServer({ deferTools: false });
    const text = (await search(server, { query: 'web', detail: 'schema', activate: false })).content[0].text as string;
    expect((text.match(/^### /gm) ?? []).length).toBeLessThanOrEqual(8);
    expect(text.length).toBeLessThan(21_000);
  });

  test.each(['names', 'summary', 'schema'] as const)('detail:"%s" ends with the pointer to the REST API', async (detail) => {
    const server = createMcpServer({ deferTools: true });
    const text = (await search(server, { query: '荷物追跡', detail, activate: false })).content[0].text as string;
    expect(text).toContain('GET /tools/<name> で入力のスキーマ。手順はスキル sora-skill://sora-client）。');
    // REST の操作の名前が MCP のツール名と違うことも、同じ案内の中で伝える（v5 でまとめたツールの名前は GET /tools/<name> で 404 になる）
    expect(text.trimEnd().endsWith('REST の操作の名前は v4 までのツール名のままです（例: lookup_address ではなく normalize_address）。GET /tools?q=<語> で探してください。同じ名前の操作も、v5 で MCP に足したモード（scrape の urls・crawl_site の listOnly など）は持たず、知らない欄は黙って捨てるので、スキーマにある欄だけを送ってください。')).toBe(true);
  });

  test('the default activation output also carries the pointer', async () => {
    const server = createMcpServer({ deferTools: true });
    expect(((await search(server, { query: '荷物追跡' })).content[0].text as string)).toContain('GET /tools');
  });
});

describe('search_tools: 見つからないときの有効なカテゴリ', () => {
  test('intel だけが有効なら、intel を挙げる（遅延の 2 ツールがあるのに、何も挙げなかった）', async () => {
    const server = createMcpServer({ deferTools: true, modules: ['intel'] });
    const text = (await search(server, { query: 'zzzz-no-such-tool' })).content[0].text as string;
    expect(text).toContain('一致する追加ツールは見つかりませんでした');
    expect(text).toContain('現在有効なカテゴリ: intel (research_country_context・get_country_context)');
  });

  test('カテゴリごとに、いま使えるツールの名前を挙げる（登録したツールから作るので、ツールの統合とずれない）', async () => {
    const server = createMcpServer({ deferTools: true, modules: ['disaster', 'gov'] });
    const text = (await search(server, { query: 'zzzz-no-such-tool' })).content[0].text as string;
    expect(text).toContain('disaster (search_road_traffic・get_disaster_info・get_place_info・search_poi・lookup_address), gov (search_laws・search_diet_minutes)');
    expect(text).not.toContain('search_tools');
  });
});

describe('SORA_ADDRESS_MODE=off では、登録しない lookup_address へ案内しない', () => {
  const previous = process.env.SORA_ADDRESS_MODE;
  afterEach(() => {
    if (previous === undefined) delete process.env.SORA_ADDRESS_MODE;
    else process.env.SORA_ADDRESS_MODE = previous;
  });
  const disasterLine = () => buildSoraMcpInstructions(['disaster']).split('\n').find((line) => line.startsWith('5. '))!;
  const placeInfo = () => (createMcpServer({ deferTools: true, modules: ['disaster'] }) as any)._registeredTools.get_place_info.description as string;

  test('off では instructions の防災の行と get_place_info の説明から消え、既定では残る', () => {
    delete process.env.SORA_ADDRESS_MODE;
    expect(disasterLine()).toContain('addresses): ');
    expect(disasterLine()).toContain('search_poi, lookup_address)');
    expect(placeInfo()).toContain('lookup_address');
    process.env.SORA_ADDRESS_MODE = 'off';
    expect(disasterLine()).toContain('search_poi).');
    expect(disasterLine()).not.toContain('address');
    expect(placeInfo()).not.toContain('lookup_address');
  });
});
