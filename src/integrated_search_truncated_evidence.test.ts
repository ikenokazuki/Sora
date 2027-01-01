import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { closeSharedBrowser } from './browser_engine.js';
import { formatIntegratedSearchHostResponse } from './integrated_search_host_response.js';
import { integratedSearch } from './scraper.js';
import * as yahoo from './services/yahoo.js';

// maxChars で本文が切れたページの答えが、search_deep の evidence の応答に残る。ページ・検索結果はすべてテスト用の作り物。
// 答えは本文の切れたところより後ろの、巨大な表の節にある。ハイライトは全文から選ぶが maxChars に収まり、
// 本文が切れた結果では、evidence は本文でなくハイライトを返す（adaptiveScrape の追加取得で足した結果も）。
// 下の 3 つは、上位の検索結果の題名と抜粋が、ページを読むどの経路でもハイライトの選び方に届くこと
afterAll(closeSharedBrowser);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const page = (title: string, body: string) =>
  `<html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const rows = Array.from({ length: 3000 }, (_, i) => `<tr><td>${i === 0 ? '開場時間' : `項目${i}`}</td><td>${i === 0 ? '17:00' : `料金 ${i} 円`}</td></tr>`).join('');
const pages: Record<string, string> = {
  '/long': page('公演案内', `${'<p>公演の前書きです。関係のない文が続きます。</p>'.repeat(120)}<h2>料金表</h2><table><tr><th>項目</th><th>内容</th></tr>${rows}</table>`),
  '/short': page('お知らせ', `<p>${'お知らせの文です。'.repeat(30)}</p>`),
  '/ticket': page('公演案内', `<h2>窓口</h2><p>チケットの受付は、会場の窓口で行います。</p><h2>抽選</h2><p>チケットの受付は、先着でなく申込の抽選です。</p>${'<p>公演の前書きです。関係のない文が続きます。</p>'.repeat(20)}`),
};
// 検索結果の抜粋（無いページは、パスをそのまま抜粋にする）。/ticket のほかの 2 件に「抽選」と「申込」が出る
const snippets: Record<string, string> = { '/short': '申込は抽選です', '/zip': '抽選の申込は 3 月から', '/guide': '抽選の申込のしかた' };

async function search(paths: string[], extra: Record<string, unknown>) {
  const previous = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
  const server = Bun.serve({ port: 0, fetch: (req) => {
    const body = pages[new URL(req.url).pathname];
    return new Response(body ?? 'PK', { headers: { 'Content-Type': body ? 'text/html; charset=utf-8' : 'application/zip' } });
  } });
  const items = paths.map((p) => ({ title: p, url: `http://127.0.0.1:${server.port}${p}`, snippet: snippets[p] ?? p, source: 'web' }));
  const spies = [
    spyOn(yahoo, 'searchYahooWeb').mockResolvedValue({ items, count: items.length } as never),
    spyOn(yahoo, 'searchYahooRealtime').mockResolvedValue({ items: [] } as never),
  ];
  cleanups.push(() => {
    for (const spy of spies) spy.mockRestore();
    server.stop(true);
    if (previous === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
    else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previous;
  });
  return integratedSearch({ tenantId: 'legacy', query: '開場時間 料金', limit: 1, maxChars: 2000, includeRealtime: false, noCache: true, ...extra });
}

test.each([
  ['最初に読んだページ', ['/long'], {}],
  ['adaptiveScrape の追加取得で足したページ', ['/short', '/long'], { adaptiveScrape: true, scrapeBudget: 2 }],
] as const)('%s: 本文が切れても、evidence の応答に答え（表の先頭の行）が残る', async (_name, paths, extra) => {
  const result = await search([...paths], extra);
  const item = result.results.find((r: any) => String(r.url).endsWith('/long'));
  expect(item?.isTruncated).toBe(true);
  expect(item?.markdown.length).toBeLessThanOrEqual(2000);
  expect(item?.markdown).not.toContain('17:00');
  expect(item?.highlights.join('').length).toBeLessThanOrEqual(2000);

  const evidence = formatIntegratedSearchHostResponse(result, { responseMode: 'evidence' });
  const out = evidence.results.find((r: any) => String(r.url).endsWith('/long'));
  expect(out.markdown).toBeUndefined();
  expect(out.highlights.join('\n')).toContain('17:00');
}, 30_000);

test.each([
  ['最初に読んだページ', ['/ticket', '/short', '/guide'], {}],
  ['読めなかったページの代わりに読んだページ', ['/zip', '/ticket', '/short'], {}],
  ['adaptiveScrape の追加取得で足したページ', ['/short', '/ticket', '/guide'], { adaptiveScrape: true, scrapeBudget: 2 }],
] as const)('%s: ほかの検索結果の抜粋にも出る語のある節を、点の近い節より先に選ぶ', async (_name, paths, extra) => {
  const first = async (list: readonly string[], more = {}) => {
    const result = await search([...list], { query: 'チケット 受付', ...extra, ...more });
    return result.results.find((r: any) => String(r.url).endsWith('/ticket'))?.highlights[0];
  };
  expect(await first(paths)).toContain('申込の抽選です');
  expect(await first(['/ticket'])).toContain('会場の窓口で');
}, 30_000);
