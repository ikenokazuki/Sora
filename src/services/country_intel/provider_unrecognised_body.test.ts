import { afterEach, beforeEach, expect, test } from 'bun:test';
import { resetProviderHttpState } from './provider_http.js';
import type { CountryIntelProvider, ProviderResult } from './provider_registry.js';
import { createFediverseProvider, parseMastodonStatuses, parseMisskeyNotes } from './providers/fediverse.js';
import { createGdacsProvider, parseGdacsFeed } from './providers/gdacs.js';
import { createGlobalFeedsProvider } from './providers/feeds.js';
import { createGoogleNewsProvider } from './providers/google_news.js';
import { researchCountryContext } from './report.js';

/**
 * 200 で、期待したデータの無い本文（保守の HTML・空の本文・誤りの JSON）を、本物の「0 件」にしない（再監査 5 回目）。
 * GDACS の RSS（API の退避先）、配信（global_feeds）・Google News の RSS、フェディバースの投稿の一覧。項目の無い本物の配信・一覧は 0 件のまま
 */

const HTML = '<!doctype html><html><head><title>メンテナンス中</title></head><body><p>ただいまメンテナンス中です</p></body></html>';
const EMPTY_RSS = '<?xml version="1.0"?><rss version="2.0"><channel><title>t</title></channel></rss>';
const text = (body: string, type = 'application/rss+xml') => new Response(body, { headers: { 'content-type': type } });

beforeEach(() => resetProviderHttpState());
afterEach(() => resetProviderHttpState());

async function run(provider: CountryIntelProvider, request: Record<string, unknown>) {
  const sets: ProviderResult[] = [];
  const cache = { get: () => undefined, set: (_key: string, value: ProviderResult) => { sets.push(value); } };
  const report = await researchCountryContext(request as never, { providers: [provider], cache, tenantId: 'legacy' });
  return { run: report.providerCoverage.find((r) => r.provider === provider.id)!, sets };
}

test('関数そのもの: GDACS の RSS とフェディバースの一覧は、関係ない HTML・空の本文・配列でない答えで投げ、空の RSS・空の配列は 0 件', () => {
  const input = { request: { region: 'Japan' } as never, region: { id: 'JPN', name: 'Japan', countryCode: 'JP', languages: [], aliases: [], confidence: 'high' as const }, queries: [] };
  expect(() => parseGdacsFeed(HTML, input)).toThrow('not an RSS feed');
  expect(() => parseGdacsFeed('', input)).toThrow('not an RSS feed');
  expect(parseGdacsFeed(EMPTY_RSS, input)).toEqual([]);
  expect(parseGdacsFeed('<rss version="2.0"><channel></channel></rss>', input)).toEqual([]);
  for (const body of [{ error: 'maintenance' }, null, '']) {
    expect(() => parseMisskeyNotes(body, 'https://misskey.example')).toThrow('not a list');
    expect(() => parseMastodonStatuses(body)).toThrow('not a list');
  }
  expect(parseMisskeyNotes([], 'https://misskey.example')).toEqual([]);
  expect(parseMastodonStatuses([])).toEqual([]);
});

test('GDACS: API が落ちて RSS が HTML・空の本文なら、0 件の成功にせず失敗（キャッシュしない）。RSS が本物の空なら 0 件', async () => {
  for (const [rss, failed] of [[HTML, true], ['', true], [EMPTY_RSS, false]] as const) {
    const provider = createGdacsProvider((async (url: string) => (url.includes('/gdacsapi/') ? new Response('down', { status: 503 }) : text(rss))) as never);
    const { run: r, sets } = await run(provider, { region: 'Japan' });
    if (failed) {
      expect(r.status).not.toBe('success');
      expect(r.status).not.toBe('partial');
      expect(sets).toEqual([]);
    } else {
      expect(r).toMatchObject({ status: 'partial', itemCount: 0 });
    }
  }
});

test('配信（global_feeds）: HTML・空の本文の配信はその配信の欠け、本物の空の配信は欠けにしない', async () => {
  const catalog = ['html', 'empty-body', 'empty-feed'].map((id) => ({
    id, url: `https://feeds.example/${id}.xml`, publisher: id, languages: ['en'], areas: ['media_activity'], sourceType: 'international_media' as const,
    verificationBasis: 'fixture', pollIntervalMs: 300_000, contentPolicy: 'excerpt_only' as const,
  }));
  const provider = createGlobalFeedsProvider((async (url: string) => (url.includes('/html') ? text(HTML, 'text/html') : url.includes('/empty-body') ? text('') : text(EMPTY_RSS))) as never, catalog as never);
  const { run: r } = await run(provider, { region: 'Japan' });
  expect(r.status).toBe('partial');
  expect(r.gaps?.map((g) => g.reason.split(':')[0]).sort()).toEqual(['empty-body', 'html']);
});

test('Google News: 空の本文は検索語の失敗、本物の空の RSS は「最近の記事なし」（失敗にしない）', async () => {
  const empty = await run(createGoogleNewsProvider((async () => text(EMPTY_RSS)) as never), { region: 'Japan' });
  expect(empty.run.status).toBe('success');
  expect(empty.run.gaps?.every((g) => g.reason.endsWith('no_recent_items'))).toBe(true);
  const blank = await run(createGoogleNewsProvider((async () => text('')) as never), { region: 'Japan' });
  expect(blank.run.status).not.toBe('success');
  expect(blank.sets).toEqual([]);
});

test('フェディバース: 配列でない答え（誤りの JSON）はそのインスタンスの欠け、空の配列は欠けにしない', async () => {
  const provider = createFediverseProvider((async (url: string) => (url.startsWith('https://b.example') ? Response.json({ error: 'maintenance' }) : Response.json([]))) as never,
    [{ kind: 'misskey', host: 'https://a.example' }, { kind: 'mastodon', host: 'https://b.example' }, { kind: 'mastodon', host: 'https://c.example' }]);
  const { run: r } = await run(provider, { region: 'Japan', includeSocial: true });
  expect(r.status).toBe('partial');
  expect(r.gaps?.length).toBeGreaterThan(0);
  expect(r.gaps?.every((g) => g.reason.startsWith('https://b.example'))).toBe(true);
});
