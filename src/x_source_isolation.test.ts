import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as cheerio from 'cheerio';
import { extractTwitterHandleFromHtml } from './html_parser.js';
import * as httpFetcher from './http_fetcher.js';
import { scrapeUrl } from './scraper.js';
import * as yahoo from './services/yahoo.js';
import { extractOfficialXHandleFromWebResults } from './services/yahoo.js';
import { isXUrl, parseXDiscoverySeed } from './x_source_isolation.js';
import { CACHE_TTL_EMPTY } from './cache.js';
import * as tenantCache from './security/tenant_cache.js';

describe('parseXDiscoverySeed', () => {
  test('supports profile, status, i/web/status, and i/status URL shapes', () => {
    expect(parseXDiscoverySeed('https://x.com/kimisora_JPN')?.kind).toBe('profile');
    expect(
      parseXDiscoverySeed(
        'https://x.com/kimisora_JPN/status/2099058849554829468',
      )?.statusId,
    ).toBe('2099058849554829468');
    expect(
      parseXDiscoverySeed(
        'https://x.com/i/web/status/2099058849554829468',
      )?.statusId,
    ).toBe('2099058849554829468');
    expect(
      parseXDiscoverySeed(
        'https://x.com/i/status/2099058849554829468',
      )?.statusId,
    ).toBe('2099058849554829468');
  });
});

describe('X の URL の判定（ホストで決める。x.com・twitter.com と www.・mobile.）', () => {
  const hosts = ['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com', 'mobile.x.com', 'mobile.twitter.com'];

  test('isXUrl は 6 つのホストだけを X とし、ほかのサイトの URL に X の URL が入っていても X にしない', () => {
    expect(hosts.map((h) => isXUrl(`https://${h}/jack`))).toEqual(hosts.map(() => true));
    expect(isXUrl(new URL('https://X.com/jack'))).toBe(true);
    for (const u of ['https://example.com/share?u=https://x.com/foo', 'https://notx.com/jack', 'https://x.com.example.com/jack', 'https://help.x.com/ja', 'not a url']) expect(isXUrl(u), u).toBe(false);
  });

  test('parseXDiscoverySeed は www.・mobile. の付いた投稿の URL も読む', () => {
    for (const h of hosts) expect(parseXDiscoverySeed(`https://${h}/jack/status/20`)?.statusId, h).toBe('20');
  });

  test('ページ内リンク・検索結果のアカウントの URL も、同じホストで読む（ほかのサイトの URL の中の X の URL は読まない）', () => {
    const links = (href: string) => extractTwitterHandleFromHtml(cheerio.load(`<a href="${href}">x</a>`)).socialLinks?.twitter;
    expect(links('https://www.x.com/official_pr')).toBe('https://x.com/official_pr');
    expect(links('https://mobile.twitter.com/official_pr')).toBe('https://x.com/official_pr');
    expect(links('https://example.com/go?to=https://x.com/official_pr')).toBeUndefined();
    expect(extractOfficialXHandleFromWebResults([{ url: 'https://www.twitter.com/official_pr' }])).toBe('official_pr');
    expect(extractOfficialXHandleFromWebResults([{ url: 'https://example.com/r?https://x.com/official_pr' }])).toBeUndefined();
  });
});

describe('scrape の X の近道', () => {
  let tweets: ReturnType<typeof spyOn>;
  let fetched: ReturnType<typeof spyOn>;
  const pageHtml = `<!doctype html><html><head><title>普通のページ</title></head><body><main><p>${'普通のページの本文です。'.repeat(20)}</p></main></body></html>`;
  beforeEach(() => {
    tweets = spyOn(yahoo, 'fetchTweetsForUrlOrUser').mockResolvedValue({ title: 'X の投稿', content: '# X の投稿\n\n本文', siteName: 'X (Twitter)' });
    fetched = spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => ({
      finalUrl: url,
      response: new Response(pageHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    })) as never);
  });
  afterEach(() => {
    tweets.mockRestore();
    fetched.mockRestore();
  });

  test('www.x.com のアカウントの URL も近道を使う', async () => {
    const r = await scrapeUrl({ url: 'https://www.x.com/jack', tenantId: 'legacy', mode: 'fast', noCache: true });
    expect(tweets).toHaveBeenCalledTimes(1);
    expect(r.title).toBe('X の投稿');
  });

  test('ほかのサイトの URL に X の URL が入っていても、近道にしない', async () => {
    const r = await scrapeUrl({ url: 'https://example.com/share?u=https://x.com/foo', tenantId: 'legacy', mode: 'fast', noCache: true });
    expect(tweets).not.toHaveBeenCalled();
    expect(r.title).toBe('普通のページ');
  });

  test('ページそのもの（html・rawHtml・links・screenshot）を求められたら、近道にせず普通に取る', async () => {
    const r = await scrapeUrl({ url: 'https://x.com/jack', tenantId: 'legacy', mode: 'fast', formats: ['html'], noCache: true });
    expect(tweets).not.toHaveBeenCalled();
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(r.html).toContain('普通のページの本文');
  });
});

// 以前は、FxTwitter と Yahoo のリアルタイム検索がどちらも失敗すると、検索結果の概要だけの本文を、共有のキャッシュに 30 分入れていた（警告も無かった）
describe('scrape の X の投稿: 上流が失敗したときの、概要だけの本文', () => {
  const spies: Array<{ mockRestore: () => void }> = [];
  afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

  test('FxTwitter とリアルタイム検索がどちらも 503 なら、警告を付け、1 分だけキャッシュする', async () => {
    const hosts: string[] = [];
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
      hosts.push(new URL(url).hostname);
      return { response: new Response('unavailable', { status: 503 }) };
    }) as never));
    const set = spyOn(tenantCache, 'setToTenantCache');
    spies.push(set);
    const r = await scrapeUrl({ url: 'https://x.com/someone/status/1234567890123', tenantId: 'legacy', contextTitle: 'someone on X', snippet: 'short snippet' });
    expect(new Set(hosts)).toEqual(new Set(['api.fxtwitter.com', 'search.yahoo.co.jp']));
    expect(r.content).toContain('short snippet');
    expect(r.warnings?.length).toBe(1);
    expect((set.mock.calls as unknown[][]).find((c) => String(c[1]).startsWith('scrape:'))?.[3]).toBe(CACHE_TTL_EMPTY);
  });

  // FxTwitter の 404 は、投稿が無いのか、X から読めなかったのかを区別しない。以前は「無い」とみなし、アカウントの最近の投稿を、警告なしで 30 分キャッシュしていた
  test('FxTwitter が 404 でも、X の埋め込みに投稿があれば、警告を付け、1 分だけキャッシュする', async () => {
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
      const host = new URL(url).hostname;
      if (host === 'publish.x.com') return { response: Response.json({ html: '<blockquote></blockquote>' }) };
      if (host === 'search.yahoo.co.jp') return { response: Response.json({ timeline: { entry: [{ id: '999', screenName: 'someone', name: 'Someone', displayText: '別の古い投稿', createdAt: 1_700_000_000 }] } }) };
      return { response: new Response('{"status":null}', { status: 404 }) };
    }) as never));
    const set = spyOn(tenantCache, 'setToTenantCache');
    spies.push(set);
    const r = await scrapeUrl({ url: 'https://x.com/someone/status/1234567890789', tenantId: 'legacy' });
    expect(r.warnings?.length).toBe(1);
    expect((set.mock.calls as unknown[][]).find((c) => String(c[1]).startsWith('scrape:'))?.[3]).toBe(CACHE_TTL_EMPTY);
  });

  // 以前は、画像だけの投稿（FxTwitter の本文が空）を「無い」とみなし、アカウントの最近の投稿を返していた
  test('画像だけの投稿は、ほかの投稿でなく、その画像を返す', async () => {
    const hosts: string[] = [];
    spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
      hosts.push(new URL(url).hostname);
      return { response: Response.json({ status: { id: '1234567890790', text: '', author: { name: 'Someone', screen_name: 'someone' }, media: { all: [{ url: 'https://pbs.twimg.com/media/a.jpg' }] } } }) };
    }) as never));
    const r = await scrapeUrl({ url: 'https://x.com/someone/status/1234567890790', tenantId: 'legacy' });
    expect(new Set(hosts)).toEqual(new Set(['api.fxtwitter.com']));
    expect(r.content).toContain('https://pbs.twimg.com/media/a.jpg');
    expect(r.title).toBe('Someone (@someone) on X');
  });

  // 以前は、FxTwitter が失敗してリアルタイム検索がアカウントの最近の投稿を返すと、頼んだ投稿を含まないかもしれない一覧を、警告なしで 30 分キャッシュしていた
  for (const withSnippet of [false, true]) {
    test(`FxTwitter が 503 でリアルタイム検索がアカウントの投稿を返したら、警告を付け、1 分だけキャッシュする（概要: ${withSnippet}）`, async () => {
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () => { throw new Error('no network in tests'); }) as unknown as typeof fetch;
      spies.push({ mockRestore: () => { globalThis.fetch = realFetch; } });
      const hosts: string[] = [];
      spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => {
        const host = new URL(url).hostname;
        hosts.push(host);
        if (host === 'search.yahoo.co.jp') {
          return { response: Response.json({ timeline: { entry: [{ id: '999', screenName: 'someone', name: 'Someone', displayText: '別の古い投稿', createdAt: 1_700_000_000 }] } }) };
        }
        return { response: new Response('unavailable', { status: 503 }) };
      }) as never));
      const set = spyOn(tenantCache, 'setToTenantCache');
      spies.push(set);
      const id = withSnippet ? '1234567890456' : '1234567890457';
      const r = await scrapeUrl({ url: `https://x.com/someone/status/${id}`, tenantId: 'legacy', ...(withSnippet ? { contextTitle: 'someone on X', snippet: 'short snippet' } : {}) });
      expect(new Set(hosts)).toEqual(new Set(['api.fxtwitter.com', 'search.yahoo.co.jp']));
      expect(r.content).toContain('別の古い投稿');
      expect(r.warnings?.length).toBe(1);
      expect((set.mock.calls as unknown[][]).find((c) => String(c[1]).startsWith('scrape:'))?.[3]).toBe(CACHE_TTL_EMPTY);
    });
  }
});
