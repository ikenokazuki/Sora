import { normalizeEvidence } from '../evidence.js';
import type { ProviderInput, AcquisitionItem, CountryIntelProvider } from '../provider_registry.js';
import { ProviderHttpError, ProviderNetworkError } from '../provider_registry.js';
import { fetchProviderResponse, rethrowIfBusy } from '../provider_http.js';
import type { ProviderFetch } from '../provider_http.js';
import type { EvidenceDetail } from '../detail.js';
import { stripTags } from '../../../strip_tags.js';
export const WIKI_CURRENT_API = 'https://en.wikipedia.org/w/api.php';
export const WIKI_CURRENT_MAX_ITEMS = 10;
export function currentEventsPageFor(date: Date): string {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return 'Portal:Current events/' + String(date.getUTCFullYear()) + ' ' + months[date.getUTCMonth()] + ' ' + String(date.getUTCDate());
}
export function regionMatchKeys(region: ProviderInput['region']): string[] {
  const keys = [region.name, region.nativeName, region.countryCode, ...(region.aliases ?? [])];
  return keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0);
}
function stripMarkup(text: string): string {
  const plain = text.replace(/\[\[[^\]|]*\|([^\]]+)\]\]/g, '$1').replace(/\[\[([^\]]+)\]\]/g, '$1').replace(/'''?/g, '').replace(/\{\{[^}]*\}\}/g, '');
  return stripTags(plain).replace(/\s+/g, ' ').trim();
}
/** 箇条書きが出典に挙げる最初の外部リンク（Current events の項目は、末尾に出典の記事を [URL (Reuters)] の形で挙げる）。 */
function sourceLink(line: string): string | undefined {
  const url = /\[(https?:\/\/[^\s\]]+)/.exec(line)?.[1];
  return url && URL.canParse(url) ? url : undefined;
}
/** wikitext箇条書きから地域言及行だけ抽出。本文・辞書ハードコードなし。 */
export function extractRegionBullets(wikitext: string, region: ProviderInput['region']): Array<{ text: string; sourceUrl?: string }> {
  const keys = regionMatchKeys(region).map((k) => k.toLowerCase());
  if (!keys.length) return [];
  const out: Array<{ text: string; sourceUrl?: string }> = [];
  for (const line of wikitext.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('*') || trimmed.startsWith('**')) continue;
    const text = stripMarkup(trimmed.replace(/^\*+\s*/, ''));
    if (!text) continue;
    const lower = text.toLowerCase();
    if (!keys.some((k) => lower.includes(k))) continue;
    const sourceUrl = sourceLink(trimmed);
    out.push(sourceUrl ? { text, sourceUrl } : { text });
    if (out.length >= WIKI_CURRENT_MAX_ITEMS) break;
  }
  return out;
}
export function createWikiCurrentProvider(fetchFn?: ProviderFetch, now?: Date): CountryIntelProvider {
  const runFetch: ProviderFetch = fetchFn ?? ((async (url: string, init?: RequestInit) => fetch(url, init)) as ProviderFetch);
  return {
    id: 'wiki_current', areas: ['current_events', 'humanitarian'], latencyClass: 'delayed', defaultTtlSeconds: 3600,
    collectionWindowDays: 1,
    async run(input: ProviderInput, signal: AbortSignal) {
      const page = currentEventsPageFor(now ?? new Date());
      const params = new URLSearchParams({ action: 'parse', page, prop: 'wikitext', format: 'json' });
      let res: Response;
      try {
        res = await fetchProviderResponse(WIKI_CURRENT_API + '?' + params.toString(), { timeoutMs: 8000, signal, fetchFn: runFetch });
      } catch (e) {
        rethrowIfBusy(e);
        if (signal.aborted) throw e;
        if (e instanceof ProviderHttpError) throw e;
        throw new ProviderNetworkError(String(e));
      }
      const data = (await res.json()) as { parse?: { wikitext?: { '*': string } } };
      const wikitext = data.parse?.wikitext?.['*'];
      if (typeof wikitext !== 'string') throw new ProviderHttpError(502, undefined, 'Wikipedia current events envelope unexpected');
      const bullets = extractRegionBullets(wikitext, input.region);
      const at = new Date().toISOString();
      const pageUrl = 'https://en.wikipedia.org/wiki/' + page.replace(/ /g, '_');
      // 根拠の URL は項目が挙げる出典の記事（同じ頁の URL のままだと、URL の重複の除去で 1 つにつぶれる）。
      // ponytail: 出典のリンクの無い項目どうしは、頁の URL で 1 つにまとまる（Current events の項目は、ふつう出典を挙げる）
      const items: AcquisitionItem[] = bullets.map(({ text, sourceUrl }, index) => {
        const evidence = normalizeEvidence({ url: sourceUrl ?? pageUrl, title: text.slice(0, 200), excerpt: text.slice(0, 2000), publisher: 'Wikipedia Current Events', sourceType: 'structured_dataset', primarySource: false, latencyClass: 'delayed' }, input.region, new Date());
        const detail: EvidenceDetail = { evidenceId: evidence.id, providerId: 'wiki_current', providerItemId: page + '#' + String(index), sourceRecordUrl: pageUrl, contentKind: 'excerpt', blocks: [{ index, text: text.slice(0, 2000) }], structuredData: { page }, retrievedAt: at, timeBasis: 'provider_publication', geographyBasis: 'mention_only', sourceStatus: 'unverified', contentTruncated: text.length > 2000 };
        return { evidence, detail, areas: ['current_events'] as readonly string[] };
      });
      return { items, coverage: ['current_events'] };
    },
  };
}
