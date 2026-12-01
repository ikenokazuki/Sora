import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ResourceBusyError } from './errors.js';
import { bodyBudget } from './net/body_budget.js';
import { createGdeltProvider } from './services/country_intel/providers/gdelt.js';
import { createWeiboHotProvider } from './services/country_intel/providers/weibo_hot.js';
import { createWorldBankProvider } from './services/country_intel/providers/worldbank.js';
import { createGeocoder } from './services/geocoding.js';
import { searchOpenPoi } from './services/poi.js';
import { searchYahooRealtimePage } from './services/yahoo_realtime_api.js';
import { FxTwitterDetailProvider } from './services/x_detail.js';
import { withEnv } from './test_fixtures/env.js';

/**
 * Sora が自分で決めた提供元（X の詳細など）の本文を、時間の上限つきで読む（監査 15）。
 * wreq-js の取得（fetchWithSafeRedirects）は、中止の信号がヘッダーを受けるまでしか効かず、以前は .json() が、本文の止まった応答を、
 * wreq-js の内部の上限（300 秒）まで待った。本物の取得（wreq-js）で、手元のサーバーが本文を途中で止める
 */
const servers: Array<{ stop: (force?: boolean) => void }> = [];
afterEach(() => {
  while (servers.length) servers.pop()!.stop(true);
});

/** ヘッダーと、JSON の先頭だけを送って止まるサーバー */
function stallingServer(): { port: number } {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 60,
    fetch: () =>
      new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('{"tweet":{"id":"')) }), {
        headers: { 'content-type': 'application/json' },
      }),
  });
  servers.push(server);
  return { port: server.port as number };
}

describe('wreq-js の取得の本文の時間の上限', () => {
  test('X の詳細: 本文が止まっても、SORA_X_DETAIL_TIMEOUT_MS で読むのをやめて null を返す（本文の予算も返す）', async () => {
    const { port } = stallingServer();
    await withEnv(
      {
        SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true',
        SORA_EGRESS_GATEWAY: undefined,
        SORA_X_DETAIL_PROVIDER: 'true',
        SORA_X_DETAIL_BASE_URL: `http://127.0.0.1:${port}`,
        SORA_X_DETAIL_TIMEOUT_MS: '500',
      },
      async () => {
        const statusId = String(Date.now()) + String(Math.floor(Math.random() * 1e6)); // キャッシュに当てない
        const started = Date.now();
        expect(await new FxTwitterDetailProvider().fetchStatus(statusId)).toBeNull();
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(bodyBudget.used()).toBe(0);
      },
    );
  }, 20_000);
});

/**
 * src のコード（試験を除く）は、取得の応答を .json()・.text()・.arrayBuffer() などで読まない（どちらの上限も無い）。
 * readBodyWithLimit・readTextWithLimit・readJsonWithLimit・writeBodyToFileWithLimit（net/safe_transport.ts）で読む。
 * 見つけ方は名前で: 応答の変数（res・response・〜Res・〜Response）と、(await fetch(...)).text() の形。
 * 下の行は、上限つきで読み切った応答（国の情報の共通の取得 fetchProviderResponse の戻り値）か、取得の応答でないもの
 */
const ALLOWED: ReadonlyArray<{ file: string; line: string; why: string }> = [
  ...[
    ['bluesky.ts', '(await res.json()) as BlueskySearchFixture'],
    ['fediverse.ts', 'parseMastodonStatuses(await res.json())'],
    ['wallstreet_live.ts', 'parseWallstreetLiveJson(await res.text())'],
    ['eonet.ts', 'const text = await res.text();'],
    ['gdelt_files.ts', 'parseGdeltLastUpdate(await updateRes.text())'],
    ['gdelt_files.ts', 'new Uint8Array(await zipRes.arrayBuffer())'],
    ['gdacs.ts', '(await res.json()) as GdacsFixture'],
    ['gdacs.ts', 'const xml = await res.text();'],
    ['usgs.ts', '(await res.json()) as UsgsFixture'],
    ['google_news.ts', "parseFeed(await res.text(), 'google-news')"],
    ['bing_news.ts', 'const body = await response.text();'],
    ['wiki_current.ts', "(await res.json()) as { parse?: { wikitext?: { '*': string } } }"],
    ['baidu_hot.ts', 'return res.text();'],
    ['thepaper_hot.ts', 'parseThepaperHotJson(await res.text())'],
    ['feeds.ts', 'const xml = await res.text();'],
    ['toutiao_hot.ts', 'parseToutiaoHotJson(await res.text())'],
    ['zhihu_hot.ts', 'parseZhihuHotJson(await res.text())'],
  ].map(([file, line]) => ({ file: `src/services/country_intel/providers/${file}`, line, why: 'fetchProviderResponse が上限つきで読み切った応答' })),
  { file: 'src/browser_stealth.ts', line: 'response.json().then', why: 'ブラウザの中の応答（puppeteer の HTTPResponse）。取得の応答ではない' },
];

const SRC = join(import.meta.dir);
const READ = /\b(?:res|response|resp|\w+Res|\w+Response)(?:\.response)?\??\.(?:json|text|arrayBuffer|blob|bytes|formData)\(\)|\(await fetch\(.*\)\)\.(?:json|text|arrayBuffer|blob|bytes|formData)\(\)|Bun\.write\([^,]+,\s*(?:res|response|\w+Res|\w+Response)\b/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'test_fixtures' ? [] : sourceFiles(path);
    return entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('取得の応答を、上限なしに読まない（監査 15）', () => {
  test('src のコードは、取得の応答を .json()・.text()・.arrayBuffer() などで読まない（許した行だけ）', () => {
    const found: string[] = [];
    const used = new Set<number>();
    for (const path of sourceFiles(SRC)) {
      const file = relative(join(SRC, '..'), path);
      readFileSync(path, 'utf8').split('\n').forEach((text, index) => {
        if (!READ.test(text)) return;
        const allowed = ALLOWED.findIndex((entry) => entry.file === file && text.includes(entry.line));
        if (allowed >= 0) used.add(allowed);
        else found.push(`${file}:${index + 1}: ${text.trim()}`);
      });
    }
    expect(found).toEqual([]);
    // 許した行が、もう無いなら、一覧から外す（古い行を残さない）
    expect(ALLOWED.filter((_, index) => !used.has(index)).map((entry) => `${entry.file}: ${entry.line}`)).toEqual([]);
  });

  test('見つけ方の確かめ: 直す前の形を見つける', () => {
    for (const line of [
      '  return parseYahooWebHtml(await res.text(), maxItems);',
      '  const data = (await trackRes.json()) as any;',
      "  const html = await (await fetch(TRACKING_PAGE, { headers, signal })).text();",
      '  const gz = new Uint8Array(await res.arrayBuffer());',
      '  const html = await res.response.text();',
      '        return response.text();',
      '  await Bun.write(part, response);',
    ]) expect(READ.test(line), line).toBe(true);
    for (const line of ["  const title = $('title').first().text().trim();", '  const t = link.text().trim();', '  const body = await c.req.json();']) {
      expect(READ.test(line), line).toBe(false);
    }
  });
});

/** 本文の読み込みが、本文の量の予算で断られる応答（readBodyWithLimit が ResourceBusyError を投げるのと同じ） */
function busyBodyResponse(): Response {
  return new Response(new ReadableStream({
    start: (controller) => controller.error(new ResourceBusyError('読み込み中の本文の量が、この利用者の上限に達しています', 'memory_limit', 5, 'body')),
  }), { headers: { 'content-type': 'application/json' } });
}

const region = (countryCode: string) => ({ id: `country:${countryCode}`, name: countryCode, countryCode, languages: [], aliases: [], confidence: 'high' as const });
const inputFor = (countryCode: string) => ({ request: { region: countryCode, period: '30d' } as never, region: region(countryCode) as never, queries: [] });

describe('国の情報: 本文の予算の断りは、提供元の失敗に包まずに投げる（部分的な結果を、共有のキャッシュに入れない）', () => {
  test('GDELT: 断りを本文の読み込みの失敗（502）にせず、期間を縮めた再試行もしない', async () => {
    let calls = 0;
    const fetchFn = async () => { calls += 1; return busyBodyResponse(); };
    await expect(createGdeltProvider(fetchFn).run(inputFor('CN'), AbortSignal.timeout(5000))).rejects.toBeInstanceOf(ResourceBusyError);
    expect(calls).toBe(1);
  });

  test('世界銀行: 断りを、指標ごとの失敗に数えずに投げる', async () => {
    let calls = 0;
    const fetchFn = async () => { calls += 1; return busyBodyResponse(); };
    await expect(createWorldBankProvider(fetchFn).run(inputFor('JP'), AbortSignal.timeout(5000))).rejects.toBeInstanceOf(ResourceBusyError);
    expect(calls).toBe(1);
  });

  test('微博: 本家の断りで、写しに回らない。写しの断りも、包まない', async () => {
    let calls = 0;
    const busy = async () => { calls += 1; return busyBodyResponse(); };
    await expect(createWeiboHotProvider(busy).run(inputFor('CN'), AbortSignal.timeout(5000))).rejects.toBeInstanceOf(ResourceBusyError);
    expect(calls).toBe(1);
    // 本家は 503、写しが断られた
    let mirrorCalls = 0;
    const mirrorBusy = async (url: string) => {
      if (url.includes('weibo.com')) return new Response('down', { status: 503 });
      mirrorCalls += 1;
      return busyBodyResponse();
    };
    await expect(createWeiboHotProvider(mirrorBusy as never).run(inputFor('CN'), AbortSignal.timeout(5000))).rejects.toBeInstanceOf(ResourceBusyError);
    expect(mirrorCalls).toBe(1);
  });
});

describe('JSON の読み込みの失敗を言い換える所でも、本文の予算の断り（429）は、そのまま投げる', () => {
  test('Yahoo のリアルタイム検索: 「JSON でない」にしない', async () => {
    await expect(searchYahooRealtimePage({ query: 'sora' }, { fetchImpl: async () => busyBodyResponse() })).rejects.toBeInstanceOf(ResourceBusyError);
  });

  test('OpenPOI: 「読めない JSON」にしない', async () => {
    await expect(searchOpenPoi({ query: 'ramen', limit: 1 }, async () => busyBodyResponse(), 5000)).rejects.toBeInstanceOf(ResourceBusyError);
  });

  test('地名の検索（Nominatim）: 「読めない JSON」にしない', async () => {
    const geocode = createGeocoder({ fetchFn: async () => busyBodyResponse(), local: async () => null, sleep: async () => {} });
    await expect(geocode(`本文の予算の駅-${Date.now()}`, { noCache: true })).rejects.toBeInstanceOf(ResourceBusyError);
  });
});

/**
 * Bun の fetch（globalThis.fetch）の呼び出しは、時間切れの信号（signal）を渡す。渡さないと、ヘッダーも本文も、待ち続ける（監査 15 の乗換案内・天気予報）。
 * 呼び出しの引数を、つり合う括弧まで読んで、signal の字を探す。受け取った init をそのまま渡すもの（fetch(url, init) の形の差し替えの既定）は、呼ぶ側が signal を渡す
 */
const PASS_THROUGH = /^\s*\w+\s*,\s*(?:init\b|\{\s*\.\.\.init\b)/;
/** fetch という名前のメソッドの定義（呼び出しではない） */
const METHOD_DEFINITION = /^\s*\w+\s*:\s*[\w<]/;

function fetchCallArgs(text: string): Array<{ offset: number; args: string }> {
  const calls: Array<{ offset: number; args: string }> = [];
  // 直前がコードの区切り（行の頭・空白・括弧・演算子）のときだけ（メソッドの .fetch( と、コメントの中の「静的fetch(」を除く）
  for (const match of text.matchAll(/(?<=^|[\s(=>,!\[{:;?&|])fetch\(/gm)) {
    const open = (match.index ?? 0) + 'fetch'.length;
    let depth = 0;
    let end = open;
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')' && --depth === 0) break;
    }
    calls.push({ offset: match.index ?? 0, args: text.slice(open + 1, end) });
  }
  return calls;
}

describe('Bun の fetch に、時間切れの信号を渡す（監査 15）', () => {
  test('src のコードの fetch(...) は、どれも signal を渡す（init をそのまま渡すものと、メソッドの定義を除く）', () => {
    const missing: string[] = [];
    for (const path of sourceFiles(SRC)) {
      const text = readFileSync(path, 'utf8');
      for (const { offset, args } of fetchCallArgs(text)) {
        if (args.includes('signal') || PASS_THROUGH.test(args) || METHOD_DEFINITION.test(args)) continue;
        missing.push(`${relative(join(SRC, '..'), path)}:${text.slice(0, offset).split('\n').length}: fetch(${args.replace(/\s+/g, ' ').slice(0, 80)}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test('見つけ方の確かめ: 直す前の形を見つけ、定義と init の受け渡しは見つけない', () => {
    const flagged = (code: string) => fetchCallArgs(code).filter(({ args }) => !args.includes('signal') && !PASS_THROUGH.test(args) && !METHOD_DEFINITION.test(args)).length;
    expect(flagged("const res = await fetch(url, {\n  headers: { 'User-Agent': USER_AGENT },\n});")).toBe(1);
    expect(flagged('const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });')).toBe(0);
    expect(flagged('const runFetch = async (url, init) => fetch(url, init);')).toBe(0);
    expect(flagged('return fetch(url, { ...init, headers });')).toBe(0);
    expect(flagged('  async fetch(url: string, init: any = {}) {')).toBe(0);
    expect(flagged('const r = session.fetch(url, {});')).toBe(0);
    expect(flagged(' * 静的fetch(wreq)側のプロファイル')).toBe(0);
  });
});
