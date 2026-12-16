import type { SimpleCookie } from './weibo_session.js';
import type { DiscoveryHit } from './discovery.js';
import type { MetaBrowser, MetaHttp } from './meta.js';
import type { WeiboHttp } from './weibo.js';
import type { DiscoveryWebSearch } from './discovery.js';
import type { WeiboSessionOpener } from './weibo_session.js';

/**
 * 本番HTTP: 既存の共通取得器を使い、wreq指紋・SSRF検証・間隔調整を再利用する。
 * tenant は指定しない（利用者のものではない取得。strict では、取得ごとの使い捨てのセッションで、Cookie を持ち越さない。http_fetcher.ts の fetchWithSafeRedirects）。
 */
export function createProdWeiboHttp(): WeiboHttp {
  return {
    async getJson(url, headers, cookies, timeoutMs, signal) {
      const { fetchWithSafeRedirects } = await import('../../http_fetcher.js');
      const { readTextWithLimit, DEFAULT_MAX_BODY_BYTES } = await import('../../net/safe_transport.js');
      const { response } = await fetchWithSafeRedirects(url, timeoutMs, 5, headers, cookies.length ? cookies.map((c) => ({ name: c.name, value: c.value })) : undefined, undefined, signal);
      const text = await readTextWithLimit(response, DEFAULT_MAX_BODY_BYTES, { timeoutMs, signal });
      try {
        return { status: response.status, data: JSON.parse(text) };
      } catch {
        throw new Error('Weibo non-JSON response status=' + response.status);
      }
    },
  };
}

export function createProdMetaHttp(): MetaHttp {
  return {
    async getPage(url, timeoutMs, signal) {
      const { fetchWithSafeRedirects } = await import('../../http_fetcher.js');
      const headers = { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.8' };
      const { readTextWithLimit, DEFAULT_MAX_BODY_BYTES } = await import('../../net/safe_transport.js');
      const { response, finalUrl } = await fetchWithSafeRedirects(url, timeoutMs, 5, headers, undefined, undefined, signal);
      if (signal.aborted) throw signal.reason;
      return { status: response.status, finalUrl, html: await readTextWithLimit(response, DEFAULT_MAX_BODY_BYTES, { timeoutMs, signal }) };
    },
    async getJson(url, timeoutMs, signal) {
      const { fetchWithSafeRedirects } = await import('../../http_fetcher.js');
      const { readJsonWithLimit, DEFAULT_MAX_BODY_BYTES } = await import('../../net/safe_transport.js');
      const { response } = await fetchWithSafeRedirects(url, timeoutMs, 3, { Accept: 'application/json' }, undefined, undefined, signal);
      if (signal.aborted) throw signal.reason;
      return { status: response.status, data: await readJsonWithLimit(response, DEFAULT_MAX_BODY_BYTES, { timeoutMs, signal }) };
    },
  };
}

/** Weibo匿名セッション: 通常表示でサイト発行のCookie群を受け取る。固定sleepなし。 */
export function createProdSessionOpener(tenantId?: string): WeiboSessionOpener {
  return {
    async openWeiboSession(signal: AbortSignal): Promise<SimpleCookie[]> {
      const { getBrowser, closeSharedBrowser, browserSemaphore, newBrowserContext, recordBrowserUsage } = await import('../../browser_engine.js');
      const { applyStealthEvasions } = await import('../../browser_stealth.js');
      const { setupPageSecurity } = await import('../../browser_engine.js');
      // ブラウザの枠の下で開く（呼んだ利用者の枠として数える。待っている間に中止されたら、待ちから外れる）
      const lease = await browserSemaphore.acquire(tenantId, { signal });
      recordBrowserUsage(tenantId);
      try {
        const { browser } = await getBrowser(tenantId);
        const context = await newBrowserContext(browser);
        try {
          const page = await context.newPage();
          await applyStealthEvasions(page);
          await setupPageSecurity(page, true);
          await page.goto('https://m.weibo.cn/', { waitUntil: 'domcontentloaded', timeout: 20000 });
          const deadline = Date.now() + 15000;
          let cookies: SimpleCookie[] = [];
          while (Date.now() < deadline) {
            if (signal.aborted) throw signal.reason;
            const all = await context.cookies();
            cookies = all
              .filter((c) => ['m.weibo.cn', '.m.weibo.cn', 'weibo.cn', '.weibo.cn'].includes(c.domain))
              .map((c) => ({ name: c.name, value: c.value, domain: c.domain }));
            if (cookies.some((c) => c.name === 'SUB')) break;
            await new Promise((r) => setTimeout(r, 800));
          }
          return cookies;
        } finally {
          await context.close().catch(() => undefined);
          void closeSharedBrowser;
        }
      } finally {
        lease();
      }
    },
  };
}

export function createProdMetaBrowser(tenantId?: string): MetaBrowser {
  return {
    async readPage(url, timeoutMs, signal) {
      const { getBrowser, browserSemaphore, newBrowserContext, pageText, recordBrowserUsage, renderedHtml, toBrowserUrl } = await import('../../browser_engine.js');
      const target = toBrowserUrl(url); // ブラウザで開くのは http・https だけ。枠もブラウザも使う前に断る
      const { applyStealthEvasions, watchMainFrameFailure } = await import('../../browser_stealth.js');
      const { setupPageSecurity } = await import('../../browser_engine.js');
      // ブラウザの枠の下で開く（呼んだ利用者の枠として数える。待っている間に中止されたら、待ちから外れる）
      const lease = await browserSemaphore.acquire(tenantId, { signal });
      recordBrowserUsage(tenantId);
      try {
        const { browser } = await getBrowser(tenantId);
        const context = await newBrowserContext(browser);
        try {
          const page = await context.newPage();
          await applyStealthEvasions(page);
          await setupPageSecurity(page, true);
          const failure = watchMainFrameFailure(page);
          await page.goto(target, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
          if (signal.aborted) throw signal.reason;
          // HTML は、大きさの上限つきで読む（超えたら BodyTooLargeError。呼び出し側は、ブラウザの描画の失敗として扱う）
          const readFrom = failure.document();
          const html = await renderedHtml(page);
          const title = await pageText(page, 'title');
          // 開けなかったページ（Chrome の誤りの画面・途中で切れた文書・あとの移動の失敗・読んだあとで別の文書へ移った）は、描画の失敗にする
          return { finalUrl: failure.check(target, 'fail', readFrom), html, title };
        } finally {
          await context.close().catch(() => undefined);
        }
      } finally {
        lease();
      }
    },
  };
}

export function createProdWebSearch(): DiscoveryWebSearch {
  return {
    async search(query: string, maxItems: number, opts: { updated?: 'day' | 'week' | 'year' }, signal: AbortSignal): Promise<DiscoveryHit[]> {
      const { fetchYahooWebDirect, recordYahooWebResult, recordYahooWebSuccess, yahooWebPressure, YahooProviderError } = await import('../yahoo.js');
      const { ResourceBusyError } = await import('../../errors.js');
      const updated = opts.updated === 'day' ? 'day' : opts.updated === 'week' ? 'week' : 'year';
      // Yahoo Web の回路（開いている間・冷却・Retry-After）を通し、結果（429 を含む）を混み具合に記録する（searchYahooWeb の直取得と同じ。再監査 4 回目 C N3）。
      // 利用者ごとの予算は、これまでどおり直取得が 1 回使う
      const admittedAt = Date.now();
      if (!yahooWebPressure.canRequest(admittedAt)) throw new YahooProviderError('Yahoo web search is paused after rate limiting', 429);
      let items: Awaited<ReturnType<typeof fetchYahooWebDirect>>;
      try {
        items = await fetchYahooWebDirect(query, maxItems, signal, { updated });
      } catch (err) {
        // Sora の側で断った（予算）なら、半開きの試しの権利を返す（Yahoo へ出していない）
        if (err instanceof ResourceBusyError) yahooWebPressure.releaseProbe(admittedAt);
        else recordYahooWebResult(err);
        throw err;
      }
      recordYahooWebSuccess();
      return items.map((item) => ({ url: item.url, ...(item.title ? { title: item.title } : {}), ...(item.snippet ? { snippet: item.snippet } : {}) }));
    },
  };
}
