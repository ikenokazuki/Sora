import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { resetProviderHttpState } from './provider_http.js';
import type { CountryIntelProvider, ProviderResult } from './provider_registry.js';
import { createCctvNewsProvider } from './providers/cctv_news.js';
import { createFediverseProvider } from './providers/fediverse.js';
import { createNagerProvider } from './providers/nager.js';
import { createWorldBankProvider } from './providers/worldbank.js';
import { researchCountryContext } from './report.js';

/**
 * 取得を順に出す提供元（フェディバース・中国中央テレビ・World Bank・Nager）も、止まった取得を実行の時間切れまで待って、
 * 先に集めた項目まで捨てない（global_feeds と同じ。再監査 D-1・4 回目 N1）。時間の上限より前に切り上げ、集めた項目を
 * partial で返し、欠けの理由を書き、共有のキャッシュに入れない
 */

/** 取得が中止されるまで答えない */
const hang = (init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));

beforeEach(() => resetProviderHttpState());
afterEach(() => {
  setSystemTime();
  resetProviderHttpState();
});

async function runReport(provider: CountryIntelProvider, request: Record<string, unknown>) {
  const sets: ProviderResult[] = [];
  const cache = { get: () => undefined, set: (_key: string, value: ProviderResult) => { sets.push(value); } };
  const report = await researchCountryContext(request as never, { providers: [provider], cache, timeoutMs: 1000, tenantId: 'legacy' });
  return { run: report.providerCoverage.find((r) => r.provider === provider.id), sets };
}

function expectSalvaged(result: Awaited<ReturnType<typeof runReport>>, count: number) {
  expect(result.run).toMatchObject({ status: 'partial', itemCount: count });
  expect(result.run?.gaps?.map((gap) => gap.reason).join(' ')).toContain('実行の時間内に取れませんでした');
  expect(result.sets).toEqual([]);
}

describe('順に取る提供元: 止まった取得で、集めた項目を捨てない', () => {
  test('フェディバース: 止まったインスタンスの前に取れた投稿を返す', async () => {
    const provider = createFediverseProvider((async (url: string, init?: RequestInit) => {
      if (url.startsWith('https://a.example')) return Response.json([{ id: 'n1', text: '日本 の話題', createdAt: '2026-12-01T00:00:00Z', user: { username: 'taro' } }]);
      return hang(init);
    }) as never, [{ kind: 'misskey', host: 'https://a.example' }, { kind: 'mastodon', host: 'https://b.example' }]);
    expectSalvaged(await runReport(provider, { region: 'Japan', includeSocial: true }), 1);
  });

  test('World Bank: 止まった指標の前に取れた指標を返す', async () => {
    let calls = 0;
    const provider = createWorldBankProvider((async (_url: string, init?: RequestInit) => {
      calls++;
      if (calls === 1) return Response.json([{}, [{ date: '2025', value: 1 }, { date: '2024', value: 2 }]]);
      return hang(init);
    }) as never);
    expectSalvaged(await runReport(provider, { region: 'South Korea' }), 1);
  });

  test('Nager: 年をまたぐ期間で、止まった年の前に取れた年の祝日を返す', async () => {
    setSystemTime(new Date('2027-01-10T00:00:00Z'));
    const provider = createNagerProvider((async (url: string, init?: RequestInit) => {
      if (url.includes('/2026/')) return Response.json([{ date: '2026-12-25', localName: 'Christmas', name: 'Christmas Day', countryCode: 'KR' }]);
      return hang(init);
    }) as never);
    expectSalvaged(await runReport(provider, { region: 'South Korea' }), 1);
  });

  test('中国中央テレビ: 止まった分類の前に取れた分類の記事を返す', async () => {
    const jsonp = 'china(' + JSON.stringify({ data: { list: [{ title: 'headline-a', brief: 'brief-a', url: 'https://news.cctv.com/2026/12/01/ARTI0001.shtml', focus_date: '2026-12-01 11:57:22', keywords: '', image: '' }] } }) + ')';
    const provider = createCctvNewsProvider((async (url: string, init?: RequestInit) => {
      if (url.includes('/china_1.jsonp')) return new Response(jsonp, { headers: { 'content-type': 'application/javascript' } });
      return hang(init);
    }) as never);
    expectSalvaged(await runReport(provider, { region: 'China' }), 1);
  });
});
