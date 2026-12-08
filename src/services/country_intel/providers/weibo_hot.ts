import { normalizeEvidence } from '../evidence.js';
import type { ProviderInput, AcquisitionItem, CountryIntelProvider } from '../provider_registry.js';
import { ProviderHttpError, ProviderNetworkError } from '../provider_registry.js';
import { DEFAULT_MAX_BODY_BYTES, readTextWithLimit } from '../../../net/safe_transport.js';
import { PROVIDER_BODY_TIMEOUT_MS, rethrowIfBusy } from '../provider_http.js';
import type { ProviderFetch } from '../provider_http.js';
import type { EvidenceDetail } from '../detail.js';

export const WEIBO_HOT_URL = 'https://weibo.com/ajax/side/hotSearch';
export const NEWSNOW_WEIBO_URL = 'https://newsnow.busiyi.world/api/s?id=weibo&latest';
export const WEIBO_HOT_MAX_ITEMS = 30;
const WEIBO_HOT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export interface WeiboHotEntry { id: string; query: string; hotIndex: string; tag: string; rank: number | null; pinned: boolean; }

/** 順位変動に左右されない話題ID。前後の#と空白を正規化する。 */
export function normalizeWeiboTopicId(query: string): string {
  return query.normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/^#+|#+$/g, '').trim();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNum(value: unknown): string {
  return typeof value === 'number' ? String(value) : asText(value);
}

function asRank(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function isAdRecord(record: Record<string, unknown> | undefined): boolean {
  return record?.['is_ad'] === 1 || record?.['is_ad'] === true || record?.['topic_ad'] === 1 || record?.['topic_ad'] === true;
}

/** live実測構造 data.realtime[] + data.hotgovs[]。話題把握用、任意検索ではない。 */
export function parseWeiboHotJson(text: string): WeiboHotEntry[] {
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch {
    throw new ProviderHttpError(502, undefined, 'Weibo hot list envelope unexpected');
  }
  const root = asRecord(data);
  const inner = asRecord(root?.['data']) ?? root;
  const realtime = inner?.['realtime'];
  const hotgovs = inner?.['hotgovs'];
  const entries: WeiboHotEntry[] = [];
  const seen = new Set<string>();
  const push = (query: string, hotIndex: string, tag: string, rank: number | null, pinned: boolean): void => {
    const id = normalizeWeiboTopicId(query);
    if (!id || seen.has(id)) return;
    seen.add(id);
    entries.push({ id, query: query.trim(), hotIndex, tag, rank, pinned });
  };
  if (Array.isArray(hotgovs)) {
    for (const item of hotgovs.slice(0, 3)) {
      const record = asRecord(item);
      const query = asText(record?.['word']) || asText(record?.['note']);
      if (!query.trim()) continue;
      push(query, '', asText(record?.['icon_desc']) || 'gov', null, true);
      if (entries.length >= WEIBO_HOT_MAX_ITEMS) break;
    }
  }
  if (!Array.isArray(realtime)) {
    if (entries.length) return entries.slice(0, WEIBO_HOT_MAX_ITEMS);
    throw new ProviderHttpError(502, undefined, 'Weibo hot list envelope unexpected');
  }
  for (const item of realtime) {
    const record = asRecord(item);
    if (isAdRecord(record)) continue;
    const query = asText(record?.['word']) || asText(record?.['note']) || asText(record?.['word_scheme']);
    if (!query.trim()) continue;
    const tag = asText(record?.['label_name']) || asText(record?.['icon_desc']);
    push(query, asNum(record?.['num']), tag, asRank(record?.['realpos']), false);
    if (entries.length >= WEIBO_HOT_MAX_ITEMS) break;
  }
  if (!entries.length) throw new ProviderHttpError(502, undefined, 'Weibo hot list envelope unexpected');
  return entries;
}

export interface NewsnowWeiboMirror { entries: WeiboHotEntry[]; upstreamUpdatedAt?: string; }

function asMillis(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return new Date(Math.round(value)).toISOString();
}

/** NewsNow経由のWeibo熱搜。直接取得の失敗時のみ使う。独立した裏付けにはならない。 */
export function parseNewsnowWeiboMirror(text: string): NewsnowWeiboMirror {
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch {
    throw new ProviderHttpError(502, undefined, 'NewsNow weibo mirror envelope unexpected');
  }
  const root = asRecord(data);
  const list = root?.['items'];
  if (!Array.isArray(list)) throw new ProviderHttpError(502, undefined, 'NewsNow weibo mirror envelope unexpected');
  const entries: WeiboHotEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const query = asText(asRecord(item)?.['title']).trim();
    if (!query) continue;
    const id = normalizeWeiboTopicId(query);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, query, hotIndex: '', tag: 'mirror', rank: null, pinned: false });
    if (entries.length >= WEIBO_HOT_MAX_ITEMS) break;
  }
  if (!entries.length) throw new ProviderHttpError(502, undefined, 'NewsNow weibo mirror envelope unexpected');
  const upstreamUpdatedAt = asMillis(root?.['updatedTime']);
  return { entries, ...(upstreamUpdatedAt ? { upstreamUpdatedAt } : {}) };
}

export function weiboHotItemUrl(query: string): string {
  return 'https://s.weibo.com/weibo?q=' + encodeURIComponent(query);
}

export function createWeiboHotProvider(fetchFn?: ProviderFetch): CountryIntelProvider {
  const runFetch: ProviderFetch = fetchFn ?? ((async (url: string, init?: RequestInit) => fetch(url, init)) as ProviderFetch);
  return {
    id: 'weibo_hot', areas: ['media_activity', 'current_events'], regions: ['CN'], latencyClass: 'near_realtime', defaultTtlSeconds: 900,
    collectionWindowDays: 1,
    timeoutMs: 8000,
    async run(input: ProviderInput, signal: AbortSignal) {
      if (input.region.countryCode !== 'CN') return { items: [] as AcquisitionItem[], coverage: [] };
      const fetchJson = async (url: string, referer: string): Promise<string> => {
        let response: Response;
        try {
          const timeout = AbortSignal.timeout(8000);
          const combined = signal.aborted ? signal : (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout);
          response = await runFetch(url, {
            signal: combined,
            headers: {
              'User-Agent': WEIBO_HOT_UA,
              Referer: referer,
              Accept: 'application/json, text/plain, */*',
              'Accept-Language': 'zh-CN,zh;q=0.9',
            },
          });
        } catch (e) {
          if (signal.aborted) throw e;
          rethrowIfBusy(e); // 外への接続の上限（Sora の側の混み合い）は、通信の失敗に包まない（PROVIDER_BUSY。再試行しない）
          if (e instanceof ProviderHttpError) throw e;
          throw new ProviderNetworkError(String(e));
        }
        if (!response.ok) throw new ProviderHttpError(response.status, response.headers.get('retry-after') ?? undefined, 'Provider HTTP ' + response.status);
        return readTextWithLimit(response, DEFAULT_MAX_BODY_BYTES, { timeoutMs: PROVIDER_BODY_TIMEOUT_MS, signal });
      };
      let entries: WeiboHotEntry[];
      let retrievedVia: string | undefined;
      let upstreamUpdatedAt: string | undefined;
      try {
        entries = parseWeiboHotJson(await fetchJson(WEIBO_HOT_URL, 'https://weibo.com/'));
      } catch (directError) {
        if (signal.aborted) throw directError;
        rethrowIfBusy(directError); // 本文の予算の断りは、写しに回らずに投げる
        try {
          const mirror = parseNewsnowWeiboMirror(await fetchJson(NEWSNOW_WEIBO_URL, NEWSNOW_WEIBO_URL));
          entries = mirror.entries;
          retrievedVia = 'newsnow';
          upstreamUpdatedAt = mirror.upstreamUpdatedAt;
        } catch (mirrorError) {
          if (signal.aborted) throw signal.reason;
          rethrowIfBusy(mirrorError);
          if (directError instanceof ProviderHttpError || directError instanceof ProviderNetworkError) throw directError;
          throw new ProviderNetworkError(String(directError));
        }
      }
      const at = new Date().toISOString();
      const now = new Date();
      const items: AcquisitionItem[] = entries.map((entry, index) => {
        const url = weiboHotItemUrl(entry.query);
        const rankLabel = entry.rank !== null ? 'rank ' + String(entry.rank) : entry.pinned ? 'pinned' : 'unranked';
        const excerpt = entry.query + ' (observed ' + rankLabel + (entry.hotIndex ? ', hot ' + entry.hotIndex : '') + (entry.tag ? ' [' + entry.tag + ']' : '') + ')';
        const evidence = normalizeEvidence({ url, title: entry.query, excerpt: excerpt.slice(0, 2000), publisher: 'Weibo Hot Search', language: 'zh', sourceType: 'structured_dataset', primarySource: false, latencyClass: 'near_realtime' }, input.region, now);
        const detail: EvidenceDetail = { evidenceId: evidence.id, providerId: 'weibo_hot', providerItemId: 'weibo:' + entry.id, sourceRecordUrl: url, contentKind: 'excerpt', language: 'zh', blocks: [{ index, text: excerpt.slice(0, 2000) }], structuredData: { topicId: entry.id, rank: entry.rank, pinned: entry.pinned, hotIndex: entry.hotIndex, tag: entry.tag, ...(retrievedVia ? { retrievedVia } : {}), ...(upstreamUpdatedAt ? { upstreamUpdatedAt } : {}) }, retrievedAt: at, timeBasis: 'provider_observation', geographyBasis: 'unknown', sourceStatus: 'unverified', contentTruncated: excerpt.length > 2000 };
        return { evidence, detail, areas: ['media_activity'] as readonly string[] };
      });
      // 写しの答えは、直接の取得の失敗の退避先（gdacs の RSS と同じく partial。共有のキャッシュには短くだけ入る）
      if (retrievedVia) return { items, coverage: ['media_activity'], status: 'partial' as const, gaps: [{ area: 'media_activity', reason: `熱搜の直接の取得に失敗したため、NewsNow の写し（${upstreamUpdatedAt ?? '時刻不明'} 時点）から返します` }] };
      return { items, coverage: ['media_activity'] };
    },
  };
}
