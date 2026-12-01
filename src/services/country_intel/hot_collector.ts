import type { HotObservationInput } from './db.js';
/** 定期収集は廃止。report.ts が問い合わせ時に保存する。残るのは変換と差分の純粋関数。 */
function hotText(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
function hotRank(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}
export function toHotObservationInputs(sourceId: string, regionId: string, observedAt: string, items: readonly { evidence?: { title?: string; url: string }; detail?: { providerItemId: string; structuredData?: Record<string, unknown> } }[]): HotObservationInput[] {
  return items.flatMap((wrapped) => {
    const evidence = wrapped.evidence;
    const detail = wrapped.detail;
    if (!evidence || !detail) return [];
    const structured = detail.structuredData ?? {};
    const topicId = hotText(structured['topicId']) ?? hotText(structured['liveId']) ?? hotText(structured['articleId']) ?? hotText(structured['contId']) ?? detail.providerItemId;
    if (!topicId) return [];
    return [{
      sourceId,
      topicId,
      regionId,
      observedAt,
      rank: hotRank(structured['rank']),
      hot: hotText(structured['hot']) ?? hotText(structured['hotIndex']),
      pinned: structured['pinned'] === true,
      title: evidence.title ?? evidence.url,
      url: evidence.url,
      upstreamUpdatedAt: hotText(structured['upstreamUpdatedAt']),
    }];
  });
}
export type HotTopicChangeKind = 'new' | 'dropped' | 'rank_up' | 'rank_down' | 'steady';
export interface HotTopicChange {
  topicId: string;
  kind: HotTopicChangeKind;
  title: string;
  previousRank?: number;
  currentRank?: number;
}