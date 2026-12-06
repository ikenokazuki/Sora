import { feedEntriesToAcquisition, parseFeed } from './feeds.js';
import type { SourceCatalogEntry } from '../source_catalog.js';
import type { ProviderInput, AcquisitionItem, CountryIntelProvider } from '../provider_registry.js';
import { ProviderHttpError, ProviderNetworkError } from '../provider_registry.js';
import { cutoffGap, fetchProviderResponse, providerCutoff, rethrowIfBusy } from '../provider_http.js';
import type { ProviderFetch } from '../provider_http.js';
import { isRecentPublication, newsLanguage, planNewsQueries } from './news_queries.js';

export const GOOGLE_NEWS_RSS_BASE = 'https://news.google.com/rss/search';
export const GOOGLE_NEWS_MAX_ITEMS = 12;

/** 既存の呼び出し元との互換名。計画はニュース検索共通。 */
export const planGoogleNewsQueries = (input: ProviderInput) => planNewsQueries(input, 'google_news');

/** gl/hl/ceid は地域から派生。 */
export function buildGoogleNewsSearchUrl(region: ProviderInput['region'], queryText?: string, language = newsLanguage(region)): string | undefined {
  const query = queryText?.trim() ? queryText.trim() : region.name?.trim();
  if (!query) return undefined;
  const params = new URLSearchParams({ q: query, hl: language });
  if (region.countryCode) {
    params.set('gl', region.countryCode);
    params.set('ceid', region.countryCode + ':' + language);
  }
  return GOOGLE_NEWS_RSS_BASE + '?' + params.toString();
}

const CATALOG_ENTRY: SourceCatalogEntry = {
  id: 'google-news',
  url: GOOGLE_NEWS_RSS_BASE,
  publisher: 'Google News',
  languages: [],
  areas: ['media_activity', 'economy', 'politics', 'tourism', 'health', 'disasters'],
  sourceType: 'international_media',
  verificationBasis: 'unverified_collection',
  pollIntervalMs: 300_000,
  contentPolicy: 'excerpt_only',
};

export function createGoogleNewsProvider(fetchFn?: ProviderFetch): CountryIntelProvider {
  const runFetch: ProviderFetch = fetchFn ?? ((async (url: string, init?: RequestInit) => fetch(url, init)) as ProviderFetch);
  return {
    id: 'google_news', areas: ['media_activity', 'economy', 'politics', 'tourism', 'health', 'disasters'], latencyClass: 'near_realtime', defaultTtlSeconds: 900,
    collectionWindowDays: 7,
    async run(input: ProviderInput, signal: AbortSignal) {
      const queries = planGoogleNewsQueries(input);
      // 検索語は並べて取り、実行の時間の上限より前に切り上げる。止まった検索語を待って、答えた検索語の項目まで捨てない（再監査 5 回目 M-2）
      const { cutoff, signal: fetchSignal } = providerCutoff(input, signal);
      const cut = new Set<number>();
      const outcomes = await Promise.allSettled(queries.map(async (planned, index) => {
        const url = buildGoogleNewsSearchUrl(input.region, planned.query, planned.language);
        if (!url) return [] as AcquisitionItem[];
        let res: Response;
        try {
          res = await fetchProviderResponse(url, { timeoutMs: 8000, signal: fetchSignal, fetchFn: runFetch });
        } catch (error) {
          if (cutoff.aborted) cut.add(index);
          throw error;
        }
        const body = await res.text();
        // 同意画面などは 200 の HTML で返る。ニュースが無いのではなく、取得に失敗している（bing_news と同じ）
        if (!/<(rss|feed)[\s>]/i.test(body)) throw new ProviderHttpError(502, undefined, 'Google News returned a page that is not a feed');
        const now = new Date();
        const entries = parseFeed(body, 'google-news')
          .filter((entry) => isRecentPublication(entry.publishedAt, now))
          .slice(0, GOOGLE_NEWS_MAX_ITEMS)
          // Google News RSS の description は記事本文でなくリンク見出しの再掲。
          .map((entry) => /<a\s/iu.test(entry.description ?? '') ? { ...entry, description: undefined } : entry);
        return feedEntriesToAcquisition(entries, CATALOG_ENTRY, input, now).map((item) => ({
          ...item,
          areas: [planned.area],
          evidence: item.evidence ? { ...item.evidence, acquisition: { providerId: 'google_news', query: planned.query } } : undefined,
          detail: item.detail ? { ...item.detail, structuredData: { ...item.detail.structuredData, searchFacet: planned.facet, searchQuery: planned.query } } : undefined,
        }));
      }));
      if (signal.aborted) throw signal.reason;
      // 検索語の 1 つでも順番・予算で断られたら、成功した分だけの結果にしない（gaps つきの成功は、共有キャッシュに入って、別の利用者にも返る）
      for (const outcome of outcomes) if (outcome.status === 'rejected') rethrowIfBusy(outcome.reason);
      const succeeded = outcomes.filter((outcome): outcome is PromiseFulfilledResult<AcquisitionItem[]> => outcome.status === 'fulfilled');
      if (succeeded.length === 0) {
        // 全部の検索語が切り上げで切れた: 時間切れのまま投げる（通信の失敗に包むと、残りの時間でやり直して、同じ結果になる）
        if (cut.size === outcomes.length) throw cutoff.reason;
        const error = (outcomes[0] as PromiseRejectedResult | undefined)?.reason;
        if (error instanceof ProviderHttpError) throw error;
        throw new ProviderNetworkError(String(error));
      }
      const seen = new Set<string>();
      const items = succeeded.flatMap((outcome) => outcome.value).filter((item) => {
        const url = item.evidence?.url;
        if (!url || seen.has(url)) return false;
        seen.add(url);
        return true;
      });
      const gaps = outcomes.flatMap((outcome, index) => {
        if (cut.has(index)) return [cutoffGap(queries[index].area, queries[index].facet)];
        const reason = outcome.status === 'rejected' ? 'fetch_failed'
          : outcome.value.length === 0 ? 'no_recent_items' : undefined;
        return reason ? [{ area: queries[index].area, reason: `${queries[index].facet} ${reason}` }] : [];
      });
      return {
        items,
        coverage: [...new Set(items.flatMap((item) => item.areas ?? []))],
        ...(gaps.length ? { gaps } : {}),
        ...(succeeded.length < outcomes.length ? { status: 'partial' as const } : {}),
        ...(cut.size > 0 ? { cacheable: false } : {}),
      };
    },
  };
}
