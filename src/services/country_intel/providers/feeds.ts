import { XMLParser } from 'fast-xml-parser';
import * as cheerio from 'cheerio';
import { feedDateToIso, normalizeEvidence } from '../evidence.js';
import type { ProviderInput, AcquisitionItem, CountryIntelProvider } from '../provider_registry.js';
import { ProviderHttpError, ProviderNetworkError } from '../provider_registry.js';
import { cutoffGap, fetchProviderResponse, providerCutoff, rethrowIfBusy } from '../provider_http.js';
import type { ProviderFetch } from '../provider_http.js';
import type { EvidenceDetail } from '../detail.js';
import { GLOBAL_FEED_CATALOG, type SourceCatalogEntry } from '../source_catalog.js';

export interface FeedEntry { title?: string; link?: string; description?: string; publishedAt?: string; language?: string; guid?: string; sourceUrl?: string; publisher?: string; }

function entryLink(link: unknown): string | undefined {
  if (typeof link === 'string') return link || undefined;
  if (Array.isArray(link)) {
    for (const item of link) {
      const found = entryLink(item);
      if (found) return found;
    }
    return undefined;
  }
  if (link && typeof link === 'object') {
    const record = link as Record<string, unknown>;
    if (typeof record['@_href'] === 'string' && record['@_href']) return record['@_href'] as string;
    if (typeof record['#text'] === 'string' && record['#text']) return record['#text'] as string;
  }
  return undefined;
}

function entryText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (value && typeof value === 'object') {
    const text = (value as Record<string, unknown>)['#text'];
    if (typeof text === 'string') return text.trim() || undefined;
  }
  return undefined;
}

/** RSS source要素のurl属性（Google Newsの発行者URLなど）。 */
function sourceUrl(value: unknown): string | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const url = (value as Record<string, unknown>)['@_url'];
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return url;
  }
  return undefined;
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

export function parseFeed(xml: string, sourceId: string): FeedEntry[] {
  const parser = new XMLParser({ ignoreAttributes: false, trimValues: true });
  let parsed: Record<string, unknown>;
  try {
    parsed = parser.parse(xml) as Record<string, unknown>;
  } catch {
    return [];
  }
  void sourceId;
  const rss = parsed['rss'] as Record<string, unknown> | undefined;
  const channel = rss?.['channel'] as Record<string, unknown> | undefined;
  if (channel) {
    const language = entryText(channel['language']);
    return asArray(channel['item'] as Record<string, unknown> | Array<Record<string, unknown>>).map((item) => ({
      title: entryText(item['title']),
      link: entryLink(item['link']),
      description: entryText(item['description']) ?? entryText(item['content:encoded']),
      publishedAt: feedDateToIso(entryText(item['pubDate']) ?? entryText(item['dc:date']) ?? entryText(item['updated'])),
      guid: entryText(item['guid']),
      language,
      sourceUrl: sourceUrl(item['source']),
      publisher: entryText(item['source']),
    }));
  }
  const feed = parsed['feed'] as Record<string, unknown> | undefined;
  if (feed) {
    return asArray(feed['entry'] as Record<string, unknown> | Array<Record<string, unknown>>).map((item) => ({
      title: entryText(item['title']),
      link: entryLink(item['link']),
      description: entryText(item['summary']) ?? entryText(item['content']),
      publishedAt: feedDateToIso(entryText(item['published']) ?? entryText(item['updated'])),
      guid: entryText(item['id']),
      language: undefined,
    }));
  }
  const rdf = parsed['rdf:RDF'] as Record<string, unknown> | undefined;
  if (rdf) {
    return asArray(rdf['item'] as Record<string, unknown> | Array<Record<string, unknown>>).map((item) => ({
      title: entryText(item['title']),
      link: entryLink(item['link']),
      description: entryText(item['description']),
      publishedAt: feedDateToIso(entryText(item['dc:date'])),
      guid: entryText(item['link']),
      language: undefined,
    }));
  }
  return [];
}

function cleanFeedText(value: string): string {
  if (!/<[a-z!/]|&(?:#\d+|#x[\da-f]+|[a-z]+);/iu.test(value)) return value.replace(/\s+/gu, ' ').trim();
  const $ = cheerio.load(value);
  $('script,style').remove();
  return $.text().replace(/\s+/gu, ' ').trim();
}

/** 項目のリンク。相対のリンクは配信の URL を基準に読む。読めない・http(s) でないリンクは undefined（その項目だけを飛ばす） */
function absoluteLink(link: string | undefined, base: string): string | undefined {
  if (!link || !URL.canParse(link, base)) return undefined;
  const url = new URL(link, base);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
}

export function feedEntriesToAcquisition(entries: FeedEntry[], entry: SourceCatalogEntry, input: ProviderInput, now = new Date()): AcquisitionItem[] {
  return entries.flatMap((raw, index) => {
    const link = absoluteLink(raw.link, entry.url);
    if (!link) return [];
    const item = { ...raw, link };
    const title = cleanFeedText(item.title ?? item.link);
    const rawExcerpt = item.description;
    const excerpt = rawExcerpt ? cleanFeedText(rawExcerpt).slice(0, 2000) : undefined;
    const evidence = normalizeEvidence({
      url: item.link, title, excerpt, publisher: item.publisher ?? entry.publisher,
      sourceType: entry.sourceType, language: item.language, publishedAt: item.publishedAt,
      primarySource: entry.sourceType === 'official', latencyClass: 'near_realtime',
    }, input.region, now);
    const detail: EvidenceDetail = {
      evidenceId: evidence.id,
      providerId: entry.id,
      providerItemId: item.guid ?? item.link,
      sourceRecordUrl: item.link,
      contentKind: excerpt ? 'excerpt' : 'title_only',
      ...(item.language ? { language: item.language } : {}),
      blocks: excerpt ? [{ index, text: excerpt }] : [],
      structuredData: { publisher: item.publisher ?? entry.publisher, ...(item.sourceUrl ? { publisherUrl: item.sourceUrl } : {}) },
      publishedAt: item.publishedAt,
      retrievedAt: now.toISOString(),
      timeBasis: 'provider_publication',
      geographyBasis: 'unknown',
      sourceStatus: 'unverified',
      contentTruncated: (item.description?.length ?? 0) > 2000,
    };
    return [{ evidence, detail, areas: [entry.areas[0] ?? 'media_activity'] }];
  });
}

/** 地域に合うフィード選択。共通＋対象国一致、上限6。 */
export function selectFeedsForRegion(catalog: readonly SourceCatalogEntry[], countryCode: string | undefined, limit = 6): SourceCatalogEntry[] {
  const matched = catalog.filter((entry) => !(entry.countryCodes?.length) || (countryCode && entry.countryCodes.includes(countryCode)));
  return matched.slice(0, limit);
}

/**
 * 同時に取る配信の数。1 回の報告は、国の情報の提供元の順番に、取得をほぼ同時に出す（中国・SNS ありで 27 件ほど）。
 * 配信を全部（6 つ）同時に出すと 30 件になり、ほかの利用者が全体の枠を持っている間は、strict の 1 人の待ちの上限（30）ちょうどまで待つ
 */
const FEED_CONCURRENCY = 3;

export function createGlobalFeedsProvider(fetchFn?: ProviderFetch, catalog: readonly SourceCatalogEntry[] = GLOBAL_FEED_CATALOG): CountryIntelProvider {
  const runFetch: ProviderFetch = fetchFn ?? ((async (url: string, init?: RequestInit) => fetch(url, init)) as ProviderFetch);
  return {
    id: 'global_feeds', areas: ['media_activity', 'current_events', 'humanitarian', 'economy'], latencyClass: 'near_realtime', defaultTtlSeconds: 900,
    collectionWindowDays: 1,
    async run(input: ProviderInput, signal: AbortSignal) {
      const now = new Date();
      const feeds = selectFeedsForRegion(catalog, input.region?.countryCode);
      // 配信は並べて取り、実行の時間の上限（input.timeoutMs）より前に切り上げる。止まった配信を待って、届いた配信の項目まで落とさない（再監査 D-1）。
      // 1 つの配信の失敗・時間切れは、その配信だけを欠け（gaps）にする。順番・予算の断りは、そのまま投げる
      const { cutoff, signal: feedSignal } = providerCutoff(input, signal);
      const outcomes: PromiseSettledResult<AcquisitionItem[]>[] = [];
      // この切り上げで切れた配信（Sora の取得の順番を待っていた配信も含む。再監査 4 回目 N1）
      const cut = new Set<number>();
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(FEED_CONCURRENCY, feeds.length) }, async () => {
        for (let index = next++; index < feeds.length; index = next++) {
          const entry = feeds[index];
          try {
            const res = await fetchProviderResponse(entry.url, { timeoutMs: 10_000, signal: feedSignal, fetchFn: runFetch });
            const xml = await res.text();
            // 同意画面・保守のページは 200 の HTML で返る。項目が無いのではなく、その配信の取得の失敗（0 件の成功にしない）
            if (!/<(?:rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new ProviderHttpError(502, undefined, entry.id + ' returned a page that is not a feed');
            outcomes[index] = { status: 'fulfilled', value: feedEntriesToAcquisition(parseFeed(xml, entry.id), entry, input, now) };
          } catch (reason) {
            outcomes[index] = { status: 'rejected', reason };
            if (cutoff.aborted) cut.add(index);
          }
        }
      }));
      if (signal.aborted) throw signal.reason;
      for (const outcome of outcomes) if (outcome.status === 'rejected') rethrowIfBusy(outcome.reason);
      const gaps = outcomes.flatMap((outcome, index) => (outcome.status === 'rejected'
        ? [cut.has(index) ? cutoffGap('media_activity', feeds[index].id) : { area: 'media_activity', reason: `${feeds[index].id}: ${String((outcome.reason as Error)?.message ?? outcome.reason).slice(0, 160)}` }]
        : []));
      if (feeds.length > 0 && gaps.length === feeds.length) {
        // 全部の配信が切り上げで切れた: 時間切れのまま投げる（通信の失敗に包むと、残りの時間でやり直して、同じ結果になる）
        if (cut.size === feeds.length) throw cutoff.reason;
        const firstError = (outcomes[0] as PromiseRejectedResult).reason;
        if (firstError instanceof ProviderHttpError) throw firstError;
        throw new ProviderNetworkError(String(firstError));
      }
      const all = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? outcome.value : []));
      return { items: all, coverage: ['media_activity'], ...(gaps.length > 0 ? { gaps, status: 'partial' as const } : {}), ...(cut.size > 0 ? { cacheable: false } : {}) };
    },
  };
}
