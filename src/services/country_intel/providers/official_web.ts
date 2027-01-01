import { normalizeEvidence } from '../evidence.js';
import type { ProviderInput, AcquisitionItem, CountryIntelProvider } from '../provider_registry.js';
import { splitFrontMatter } from '../../../front_matter.js';
import { ResourceBusyError } from '../../../errors.js';
import { rethrowIfBusy } from '../provider_http.js';
import { ProviderHttpError, ProviderNetworkError } from '../provider_registry.js';
import type { EvidenceDetail } from '../detail.js';

export interface WebSearchItem { url: string; title?: string; snippet?: string; domain?: string; publishedAt?: string; }
/** 検索器が、古い・欠けた結果（制限中の古い結果など）を返したときの形。degraded の結果は、報告には使うが、共有のキャッシュに入れない */
export interface WebSearchResult { items: WebSearchItem[]; degraded?: boolean; }
export interface ScrapedArticle { markdown?: string; content?: string; title?: string; }
/** 検索器への指定。noCache は、依頼の noCache（検索器の中のキャッシュも読まない） */
export interface WebSearchOptions { noCache?: boolean; }
export interface OfficialWebDeps {
  searchWeb?: (query: string, maxItems: number, signal: AbortSignal, options?: WebSearchOptions) => Promise<WebSearchItem[] | WebSearchResult>;
  searchYahooWeb?: (query: string, maxItems: number, signal: AbortSignal) => Promise<WebSearchItem[]>;
  scrapeArticle?: (url: string, signal: AbortSignal) => Promise<ScrapedArticle>;
  scrapeUrl?: (url: string, signal: AbortSignal) => Promise<ScrapedArticle>;
  verifiedDomains?: readonly string[];
  maxArticles?: number;
  /** 本文取得の1件あたりの上限ms。既定 4000。残り時間と小さい方を使う。 */
  scrapeBudgetMs?: number;
}
function hostOf(url: string): string | undefined {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return undefined; }
}
function isOfficialHost(host?: string): boolean {
  if (!host) return false;
  return host.endsWith('.go.jp') || host.endsWith('.go.kr') || host.endsWith('.gov') || host.endsWith('.gouv.fr') || host.endsWith('.gov.tw') || host.endsWith('.go.id') || host.includes('mofa.go');
}
export function classifyWebItem(item: WebSearchItem, verifiedDomains: readonly string[] = []): 'official_evidence' | 'official_candidate' | 'media' {
  const host = hostOf(item.url) ?? item.domain?.toLowerCase();
  if (!host) return 'media';
  const verified = new Set(verifiedDomains.map((d) => d.toLowerCase().replace(/^www\./, '')));
  if (verified.has(host)) return 'official_evidence';
  if (isOfficialHost(host)) return 'official_candidate';
  return 'media';
}
export function webItemsToAcquisition(items: WebSearchItem[], input: ProviderInput, verifiedDomains: readonly string[] = [], now = new Date()): AcquisitionItem[] {
  const out: AcquisitionItem[] = [];
  for (const item of items) {
    if (!item.url) continue;
    const kind = classifyWebItem(item, verifiedDomains);
    if (kind === 'official_candidate') {
      out.push({ source: { id: 'web:' + hostOf(item.url), regionId: input.region.id, domain: hostOf(item.url)!, sourceType: 'official', discoveredAt: now.toISOString(), verificationStatus: 'candidate', discoveryMethod: 'search' } });
    } else {
      const evidence = normalizeEvidence({ url: item.url, title: item.title, excerpt: item.snippet, publisher: item.domain ?? hostOf(item.url), sourceType: kind === 'official_evidence' ? 'official' : 'international_media', publishedAt: item.publishedAt, primarySource: kind === 'official_evidence', latencyClass: 'near_realtime' }, input.region, now);
      out.push({ evidence, detail: snippetDetail(evidence.id, item, input, now) });
    }
  }
  return out;
}
function snippetDetail(evidenceId: string, item: WebSearchItem, input: ProviderInput, now: Date): EvidenceDetail {
  void input;
  return {
    evidenceId, providerId: 'official_web', providerItemId: item.url, sourceRecordUrl: item.url,
    contentKind: item.snippet ? 'excerpt' : 'title_only',
    blocks: item.snippet ? [{ index: 0, text: item.snippet }] : [],
    publishedAt: item.publishedAt, retrievedAt: now.toISOString(),
    timeBasis: 'provider_publication', geographyBasis: 'unknown', sourceStatus: 'unverified', contentTruncated: false,
  };
}
export function articleBlocks(markdown: string, maxChars = 12000): { blocks: { index: number; text: string }[]; truncated: boolean } {
  const paragraphs = markdown.replace(/\r/g, '').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const blocks: { index: number; text: string }[] = [];
  let used = 0;
  for (const paragraph of paragraphs) {
    if (used >= maxChars) return { blocks, truncated: true };
    const slice = paragraph.slice(0, Math.min(2000, maxChars - used));
    blocks.push({ index: blocks.length, text: slice });
    used += slice.length;
    if (slice.length < paragraph.length) return { blocks, truncated: true };
  }
  return { blocks, truncated: false };
}

/** アクセス遮断ページやメタデータだけのページを記事本文として採用しない。 */
export function isUsefulArticleText(markdown: string): boolean {
  const body = splitFrontMatter(markdown.trim()).body.trim();
  if (!body) return false;
  return !/^(?:#{1,6}\s*)?(?:why have i been blocked\?|access denied|attention required!?|403 forbidden|verify you are human|just a moment\b)/iu.test(body);
}
export function createOfficialWebProvider(deps: OfficialWebDeps): CountryIntelProvider {
  const searchWeb = deps.searchWeb ?? deps.searchYahooWeb ?? (async () => []);
  const scrape = deps.scrapeArticle ?? deps.scrapeUrl;
  const maxArticles = deps.maxArticles ?? 5;
  return {
    id: 'official_web', areas: ['official', 'media_activity'], latencyClass: 'near_realtime', defaultTtlSeconds: 3600,
    async run(input: ProviderInput, signal: AbortSignal) {
      const queries = input.queries.filter((q) => q.providerId === 'official_web').slice(0, 12);
      const all: AcquisitionItem[] = [];
      let degradedSearch = false;
      let answered = 0;
      let failedAt: number | undefined;
      // 検索語は順に流し、実行の時間の上限（input.timeoutMs）の 8 割で切り上げる（global_feeds と同じ）。止まった検索語を待って、
      // 答えた検索語の項目まで落とさない（再監査 4 回目 N1）。検索器は signal で止まらないことがあるので、待つのをやめる
      const cutoff = AbortSignal.timeout(Math.floor((input.timeoutMs ?? 10_000) * 0.8));
      const searchSignal = AbortSignal.any([signal, cutoff]);
      const stopped = new Promise<never>((_, reject) => searchSignal.addEventListener('abort', () => reject(searchSignal.reason), { once: true }));
      stopped.catch(() => {});
      let cut = false;
      for (const q of queries.length ? queries : [{ pass: 1 as const, providerId: 'official_web', query: input.region.name, topics: [], maxItems: 10 }]) {
        if (cutoff.aborted) { cut = true; failedAt = answered + 1; break; }
        try {
          const found = await Promise.race([searchWeb(q.query, Math.min(q.maxItems, 20), searchSignal, { noCache: input.request.noCache === true }), stopped]);
          const items = Array.isArray(found) ? found : found.items;
          if (!Array.isArray(found) && found.degraded) degradedSearch = true;
          all.push(...webItemsToAcquisition(items, input, deps.verifiedDomains, new Date()));
          answered += 1;
          if (signal.aborted) throw signal.reason;
        } catch (e) {
          // Yahoo の順番・予算の断りは、提供元の失敗に包まず（再試行されて、予算をもう 1 回使う）、集めた項目があっても、提供元ごと断る
          rethrowIfBusy(e);
          if (signal.aborted) throw e;
          // 切り上げた。最初の検索語なら、時間切れの失敗（やり直さない）。あとの検索語なら、それまでの項目を返す
          if (cutoff.aborted) {
            if (answered === 0) throw cutoff.reason;
            cut = true;
            failedAt = answered + 1;
            break;
          }
          // 最初の検索語の失敗は、提供元の失敗（1 回だけ再試行される）。あとの検索語の失敗は、それまでの項目を捨てず、
          // 制限中・失敗の上流へ続きの検索語を出さずにやめる（投げると、提供元ごとやり直して、成功した検索語も取り直す）
          if (answered === 0) {
            if (e instanceof ProviderHttpError || e instanceof ProviderNetworkError) throw e;
            throw new ProviderNetworkError(String(e));
          }
          failedAt = answered + 1;
          break;
        }
      }
      const busyHit = scrape ? await upgradeWithArticles(all, scrape, maxArticles, signal, deps.scrapeBudgetMs ?? 4000) : false;
      const gaps: { area: string; reason: string }[] = [];
      // 記事本文の取得が、順番・予算で断られた。見出しと概要だけの結果は、断られた利用者には返してよいが、共有のキャッシュには入れない
      // （入れると、余裕のある別の利用者にも、1 時間、本文なしの結果が返る）
      if (busyHit) gaps.push({ area: 'official', reason: '記事本文の取得が、順番・予算で断られました（見出しと概要だけの項目があります。この結果は共有のキャッシュに入れません）' });
      // あとの検索語が制限中・失敗だった。集めた項目は返すが、共有のキャッシュには入れない（入れると、欠けた結果が 1 時間、全員に返る）
      if (failedAt !== undefined) {
        const why = cut ? '実行の時間内に終わらなかった（Sora の順番を待っていたか、検索の応答が遅かった）' : '制限中か失敗した';
        gaps.push({ area: 'official', reason: `Web 検索の ${failedAt} 語目が${why}ため、そこから先の検索語の結果がありません（この結果は共有のキャッシュに入れません）` });
      }
      // Web 検索が制限中の古い結果・欠けた結果を返した。報告には使うが、共有のキャッシュには入れない（入れると、古い結果が 1 時間ずつ延びる）
      if (degradedSearch) gaps.push({ area: 'official', reason: 'Web 検索が制限中か一部失敗したため、古い結果か欠けた結果です（この結果は共有のキャッシュに入れません）' });
      if (gaps.length > 0) {
        return { items: all, coverage: ['official'], status: 'partial' as const, ...(busyHit ? { errorCode: 'PROVIDER_BUSY' } : {}), cacheable: false, gaps };
      }
      return { items: all, coverage: ['official'] };
    },
  };
}
async function upgradeWithArticles(items: AcquisitionItem[], scrape: (url: string, signal: AbortSignal) => Promise<ScrapedArticle>, maxArticles: number, parent: AbortSignal, budgetMs: number): Promise<boolean> {
  const targets = items.filter((item) => item.evidence && item.detail).slice(0, Math.max(0, maxArticles));
  let cursor = 0;
  let busyHit = false;
  const workers = [0, 1].map(async () => {
    while (cursor < targets.length) {
      if (parent.aborted) return;
      const item = targets[cursor];
      cursor += 1;
      const url = item.evidence!.url;
      try {
        const timeout = AbortSignal.timeout(Math.max(500, budgetMs));
        const signal = parent.aborted ? parent : AbortSignal.any([parent, timeout]);
        const scraped = await scrape(url, signal);
        const markdown = scraped.markdown ?? scraped.content;
        if (!markdown || !isUsefulArticleText(markdown) || parent.aborted) continue;
        const split = articleBlocks(markdown);
        if (split.blocks.length === 0) continue;
        item.detail = { ...item.detail!, contentKind: 'extracted_text', blocks: split.blocks, contentTruncated: split.truncated };
        if (scraped.title && !item.evidence!.title) item.evidence!.title = scraped.title;
      } catch (e) {
        // 1 件の取得の失敗は、概要を残して続ける。順番・予算の断りだけは、呼んだ側に知らせる（結果をキャッシュに入れないため）
        if (e instanceof ResourceBusyError) busyHit = true;
      }
    }
  });
  await Promise.all(workers);
  return busyHit;
}
