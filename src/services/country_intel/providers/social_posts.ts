import { normalizeEvidence } from '../evidence.js';
import type { ProviderInput, AcquisitionItem, CountryIntelProvider } from '../provider_registry.js';
import type { EvidenceDetail } from '../detail.js';
import type { IntelSocialPlatform } from '../types.js';
import type { SocialPost, SocialService } from '../../social/index.js';
import { ResourceBusyError } from '../../../errors.js';
import { PUBLIC_TENANT_ID } from '../../../security/tenant_context.js';
import { cutoffGap, providerCutoff } from '../provider_http.js';

export const SOCIAL_PLATFORMS: readonly IntelSocialPlatform[] = ['weibo', 'threads', 'instagram', 'facebook'];
export const SOCIAL_DEFAULT_LOOKBACK_HOURS = 24;
export const SOCIAL_MAX_QUERIES = 8;
export const SOCIAL_MAX_PER_PLATFORM = 2;
export const SOCIAL_MAX_URLS = 10;
export const SOCIAL_MAX_PER_SERVICE = 10;
export const SOCIAL_WEIBO_COMMENT_TOP = 2;
export const SOCIAL_WEIBO_COMMENT_LIMIT = 5;

export interface SocialPostsDeps {
  service?: SocialService;
}

function defaultQuery(input: ProviderInput): string {
  return input.request.query?.trim()
    || input.region.nativeName?.trim()
    || input.region.name?.trim()
    || '';
}

function planQueries(input: ProviderInput): Array<{ platform: IntelSocialPlatform; query: string }> {
  const explicit = input.request.social?.queries ?? [];
  const platforms = input.request.social?.platforms?.length
    ? [...new Set(input.request.social.platforms)]
    : [...SOCIAL_PLATFORMS];
  for (const p of platforms) {
    if (!SOCIAL_PLATFORMS.includes(p)) throw new Error('unsupported social platform: ' + String(p));
  }
  const byPlatform = new Map<IntelSocialPlatform, string[]>();
  for (const q of explicit) {
    if (!SOCIAL_PLATFORMS.includes(q.platform)) throw new Error('unsupported social platform: ' + String(q.platform));
    if (!platforms.includes(q.platform)) continue; // platforms 指定時は queries の SNS も絞る
    const list = byPlatform.get(q.platform) ?? [];
    if (list.length < SOCIAL_MAX_PER_PLATFORM && !list.includes(q.query)) list.push(q.query);
    byPlatform.set(q.platform, list);
  }
  const fallback = defaultQuery(input);
  const out: Array<{ platform: IntelSocialPlatform; query: string }> = [];
  for (const [platform, list] of byPlatform) for (const query of list) {
    if (out.length >= SOCIAL_MAX_QUERIES) break;
    out.push({ platform, query });
  }
  for (const platform of platforms) {
    if (out.length >= SOCIAL_MAX_QUERIES) break;
    if ((byPlatform.get(platform) ?? []).length > 0) continue;
    if (!fallback) continue;
    out.push({ platform, query: fallback });
  }
  return out.slice(0, SOCIAL_MAX_QUERIES);
}

export function socialPostToAcquisition(post: SocialPost, input: ProviderInput, now: Date): AcquisitionItem {
  const evidence = normalizeEvidence({
    url: post.url,
    title: post.text.slice(0, 120) || post.id,
    excerpt: post.text.slice(0, 2000),
    publisher: post.author ?? post.platform,
    sourceType: 'social',
    ...(post.publishedAt ? { publishedAt: post.publishedAt } : {}),
    primarySource: false,
    latencyClass: 'near_realtime',
  }, input.region, now);
  const comments = post.comments;
  const detail: EvidenceDetail = {
    evidenceId: evidence.id,
    providerId: 'social_posts',
    providerItemId: post.platform + ':' + post.id,
    sourceRecordUrl: post.url,
    contentKind: 'excerpt',
    blocks: [{ index: 0, text: post.text.slice(0, 2000) }],
    structuredData: {
      platform: post.platform,
      method: post.method,
      searchMode: post.searchMode ?? 'unknown',
      textKind: post.textKind,
      timeStatus: post.timeStatus,
      inRequestedWindow: post.inRequestedWindow,
      ...(post.metrics ? { metrics: post.metrics } : {}),
      ...(post.metricLabels ? { metricLabels: post.metricLabels } : {}),
      ...(comments ? { commentsState: comments.state, commentCount: comments.items.length } : {}),
      ...(post.quotedPost ? { quotedPost: post.quotedPost } : {}),
    },
    ...(post.publishedAt ? { publishedAt: post.publishedAt } : {}),
    retrievedAt: post.retrievedAt,
    timeBasis: post.publishedAt ? 'provider_posted' : 'retrieved',
    geographyBasis: 'unknown',
    sourceStatus: 'unverified',
    contentTruncated: post.truncated,
  };
  const item: AcquisitionItem = { evidence, detail, areas: ['social_observations'] as readonly string[] };
  if (comments && comments.state === 'fetched' && comments.items.length) {
    item.detail = {
      ...detail,
      blocks: [
        { index: 0, text: post.text.slice(0, 2000) },
        ...comments.items.slice(0, 5).map((c, i) => ({ index: i + 1, text: (c.author ? c.author + ': ' : '') + c.text.slice(0, 500) })),
      ],
      structuredData: {
        ...detail.structuredData,
        comments: comments.items.slice(0, 5),
      },
    };
  }
  return item;
}

export function createSocialPostsProvider(deps: SocialPostsDeps = {}): CountryIntelProvider {
  return {
    id: 'social_posts',
    areas: ['social_observations'],
    latencyClass: 'near_realtime',
    defaultTtlSeconds: 60,
    collectionWindowDays: 1,
    timeoutMs: 45000,
    async run(input: ProviderInput, signal: AbortSignal) {
      if (!input.request.includeSocial) return { items: [], coverage: ['social_observations:excluded'] };
      const service = deps.service ?? await loadProdService();
      const now = new Date();
      // 検索語・URL は順に取るので、実行の時間の上限（input.timeoutMs）の 8 割で切り上げる。サービスの取得もこの時点で止め（ctx.signal）、
      // 止まった取得を待って、集めた投稿まで捨てない（再監査 5 回目 M-2・M-3）。切り上げた結果は、共有のキャッシュに入れない
      const { cutoff, signal: cutSignal } = providerCutoff(input, signal);
      const deadlineAt = Date.now() + Math.floor((input.timeoutMs ?? 10_000) * 0.8);
      // 取得が順番・予算で断られたかを、サービスから受け取る（サービスは、断りも取得の失敗として握り、結果の failures に書くだけ）
      const busy = { hit: false };
      const ctx = { signal: cutSignal, deadlineAt, busy };
      const lookbackHours = input.request.social?.lookbackHours ?? SOCIAL_DEFAULT_LOOKBACK_HOURS;
      const queries = planQueries(input);
      const items: AcquisitionItem[] = [];
      const gaps: { area: string; reason: string }[] = [];
      /** 切り上げで終わらなかった・出さなかった最初の検索語か URL */
      let cutAt: string | undefined;
      for (const q of queries) {
        if (signal.aborted || items.length >= SOCIAL_MAX_PER_SERVICE * SOCIAL_PLATFORMS.length) break;
        const what = q.platform + ' ' + q.query;
        if (cutoff.aborted) { cutAt ??= what; break; }
        try {
          const r = await service.search({ platform: q.platform, query: q.query, limit: SOCIAL_MAX_PER_SERVICE, lookbackHours }, ctx);
          let posts = r.items;
          if (q.platform === 'weibo' && posts.length) {
            const top = [...posts].sort((a, b) => ((b.metrics?.comments ?? 0) - (a.metrics?.comments ?? 0))).slice(0, SOCIAL_WEIBO_COMMENT_TOP);
            const enriched = await service.enrichWeiboTop(top, SOCIAL_WEIBO_COMMENT_LIMIT, ctx);
            const byId = new Map(enriched.map((p) => [p.id, p]));
            posts = posts.map((p) => byId.get(p.id) ?? p);
            // コメントの取得の失敗は投稿ごとに握られる（comments.state: failed）。結果の欠けとして gaps にも書く（partial になる）
            if (enriched.some((p) => p.comments?.state === 'failed')) gaps.push({ area: 'social_observations', reason: what + ': コメントを取れなかった投稿があります' });
          }
          for (const post of posts) items.push(socialPostToAcquisition(post, input, now));
          if (cutoff.aborted) { cutAt ??= what; continue; }
          if (r.status === 'unavailable' || r.status === 'partial') {
            gaps.push({ area: 'social_observations', reason: what + ': ' + r.status + (r.failures.length ? ' ' + r.failures[0].slice(0, 120) : '') });
          }
        } catch (e) {
          if (signal.aborted) break;
          if (e instanceof ResourceBusyError) busy.hit = true;
          if (cutoff.aborted) { cutAt ??= what; continue; }
          gaps.push({ area: 'social_observations', reason: what + ': ' + String((e as Error)?.message ?? e).slice(0, 140) });
        }
      }
      const urls = (input.request.social?.urls ?? []).slice(0, SOCIAL_MAX_URLS);
      for (const url of urls) {
        if (signal.aborted) break;
        if (cutoff.aborted) { cutAt ??= url; break; }
        try {
          const r = await service.fetch({ url, commentLimit: SOCIAL_WEIBO_COMMENT_LIMIT }, ctx);
          if (r.post) items.push(socialPostToAcquisition(r.post, input, now));
          else if (cutoff.aborted) cutAt ??= url;
          else gaps.push({ area: 'social_observations', reason: url + ': ' + (r.failures[0] ?? 'no post').slice(0, 120) });
        } catch (e) {
          if (signal.aborted) break;
          if (e instanceof ResourceBusyError) busy.hit = true;
          if (cutoff.aborted) { cutAt ??= url; continue; }
          gaps.push({ area: 'social_observations', reason: url + ': ' + String((e as Error)?.message ?? e).slice(0, 140) });
        }
      }
      if (cutAt) gaps.push(cutoffGap('social_observations', cutAt + ' 以降'));
      if (signal.aborted) throw signal.reason;
      if (busy.hit) {
        // 順番・予算で断られた取得がある。結果は、断られた利用者の欠けた結果なので、返しても、共有のキャッシュには入れない
        // （入れると、余裕のある別の利用者にも、60 秒、欠けた結果が返る）。何も取れなかったなら、提供元ごと断られた扱い（PROVIDER_BUSY）
        gaps.push({ area: 'social_observations', reason: '順番・予算で断られた取得があります（この結果は共有のキャッシュに入れません。少し待って、もう一度試してください）' });
        return items.length > 0
          ? { items, coverage: ['social_observations'], gaps, status: 'partial' as const, errorCode: 'PROVIDER_BUSY', cacheable: false }
          : { items, coverage: ['social_observations'], gaps, status: 'rate_limited' as const, errorCode: 'PROVIDER_BUSY', cacheable: false };
      }
      if (cutAt) {
        // 何も集まらないうちに切れたら、時間切れの失敗（ほかの提供元の切り上げと同じ）
        if (items.length === 0) throw cutoff.reason;
        return { items, coverage: ['social_observations'], gaps, status: 'partial' as const, cacheable: false };
      }
      if (items.length > 0) {
        return gaps.length > 0
          ? { items, coverage: ['social_observations'], gaps, status: 'partial' as const }
          : { items, coverage: ['social_observations'], status: 'success' as const };
      }
      if (gaps.length === 0) return { items, coverage: ['social_observations'], status: 'success' as const };
      // 回路が開いている間の断り（transport.ts の "…paused after rate limiting"）も、制限中に数える
      const allRateLimited = gaps.every((g) => /429|rate.?limit/i.test(g.reason));
      return {
        items,
        coverage: ['social_observations'],
        gaps,
        status: allRateLimited ? ('rate_limited' as const) : ('unavailable' as const),
      };
    },
  };
}

async function loadProdService(): Promise<SocialService> {
  const { createSocialService } = await import('../../social/index.js');
  const { createProdWeiboHttp, createProdMetaHttp, createProdMetaBrowser, createProdSessionOpener, createProdWebSearch } = await import('../../social/transport.js');
  return createSocialService({
    weiboHttp: createProdWeiboHttp(),
    sessionOpener: createProdSessionOpener(PUBLIC_TENANT_ID),
    metaHttp: createProdMetaHttp(),
    metaBrowser: createProdMetaBrowser(PUBLIC_TENANT_ID),
    webSearch: createProdWebSearch(),
  });
}
