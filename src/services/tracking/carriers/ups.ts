import type {
  TrackingCarrierAdapter,
  CarrierDetectionSignal,
  TrackingDetectionHints,
  TrackingResult,
  TrackingVerification,
  TrackingContext,
  TrackingEvent,
} from '../types.js';
import { type Env, envStr } from '../../../config.js';
import { cleanTrackingNumber } from '../normalization.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit } from '../../../net/safe_transport.js';
import { evaluateTrackingVerification } from '../verification.js';

/** API の状態の文の状態（配達済みかは saysDelivered。否定・未来の delivered は数えない） */
export function determineStatus(text: string): TrackingResult['status'] {
  if (!text) return 'unknown';
  const lower = text.toLowerCase();
  if (saysDelivered(lower) || text.includes('配達完了') || text.includes('お届け完了')) return 'delivered';
  if (lower.includes('out for delivery') || text.includes('配達中')) return 'in_transit';
  if (lower.includes('in transit') || lower.includes('on the way') || lower.includes('departed') || lower.includes('arrived') || text.includes('輸送中')) return 'in_transit';
  if (lower.includes('exception') || lower.includes('delay') || lower.includes('held') || text.includes('保留')) return 'in_transit';
  if (lower.includes('return') || text.includes('返送')) return 'returned';
  return 'in_transit';
}

/** UPS の追跡 API（OAuth）の鍵。ID と秘密の両方があるときだけ返す（片方だけは、どちらも無いのと同じで、ブラウザで照会する）。 */
export function upsApiCredentials(env: Env = process.env): { clientId: string; clientSecret: string } | undefined {
  const clientId = envStr('SORA_TRACKING_UPS_CLIENT_ID', env);
  const clientSecret = envStr('SORA_TRACKING_UPS_CLIENT_SECRET', env);
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

export const upsAdapter: TrackingCarrierAdapter = {
  code: 'ups',
  name: 'UPS',

  trackingUrl(trackingNumber: string): string {
    const num = cleanTrackingNumber(trackingNumber);
    return `https://www.ups.com/track?loc=ja_JP&tracknum=${encodeURIComponent(num)}`;
  },

  detect(trackingNumber: string, hints?: TrackingDetectionHints): CarrierDetectionSignal {
    const num = cleanTrackingNumber(trackingNumber);
    if (!num) return { candidate: false, score: 0, strength: 'weak', reasons: [] };

    // 1Zで始まる18桁英数字は UPS 独自の形式（唯一の exclusive 対象）
    if (/^1Z[0-9A-Z]{16}$/i.test(num)) {
      return {
        candidate: true,
        score: 100,
        strength: 'exclusive',
        reasons: ['UPS 1Z exclusive tracking format'],
      };
    }

    // 9桁〜12桁の数字またはTで始まる形式等（形式衝突の可能性があるため exclusive 禁止）
    if (/^T\d{10}$/i.test(num) || /^\d{9,12}$/.test(num)) {
      let score = 50;
      const reasons = ['UPS alternate format'];
      if (hints?.preferredCarriers?.includes('ups')) {
        score += 15;
        reasons.push('Boosted by preferredCarriers hint');
      }
      return {
        candidate: true,
        score,
        strength: 'weak',
        reasons,
      };
    }

    return { candidate: false, score: 0, strength: 'weak', reasons: ['Does not match UPS formats'] };
  },

  async track(trackingNumber: string, context?: TrackingContext): Promise<TrackingResult> {
    const num = cleanTrackingNumber(trackingNumber);
    const carrier = 'ups';
    const trackingUrl = upsAdapter.trackingUrl(num);

    const credentials = upsApiCredentials();
    /** 鍵はあるが API で照会できなかった理由（断られた鍵など）。案内の文で「鍵が未設定」と言わないため */
    let apiFailure: string | undefined;

    if (credentials) {
      const { clientId, clientSecret } = credentials;
      try {
        const signal = context?.signal || AbortSignal.timeout(10000);
        // 1. OAuth トークン取得
        const tokenRes = await fetch('https://onlinetools.ups.com/security/v1/oauth/token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          },
          body: 'grant_type=client_credentials',
          signal,
        });

        if (tokenRes.ok) {
          const tokenData = await readJsonWithLimit(tokenRes, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 10000, signal });
          const accessToken = tokenData.access_token;

          // 2. 追跡 API リクエスト
          const trackRes = await fetch(`https://onlinetools.ups.com/api/track/v1/details/${encodeURIComponent(num)}`, {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              transId: `sora-${Date.now()}`,
              transactionSrc: 'sora',
            },
            signal,
          });

          if (trackRes.ok) {
            const data = await readJsonWithLimit(trackRes, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 10000, signal });
            const shipment = data?.trackResponse?.shipment?.[0];
            // 荷物の照会の答え（trackResponse.shipment）の無い 200 は、読めなかった答え（「荷物なし」にせず、下の退避先へ）
            if (!shipment) throw new Error('UPS track API: unexpected response (no trackResponse.shipment)');
            const pkg = shipment.package?.[0];
            // 荷物の欄も「見つからない」の知らせ（warnings）も無い答え・荷物の状態か履歴を読めない答えは、読めなかった答え（既定の「荷物なし」「配送状況確認済」「通過」にしない）
            const apiActivity = pkg?.activity;
            if (pkg ? !pkg.currentStatus?.description || (apiActivity?.length > 0 && !apiActivity.some((a: any) => a?.date || a?.status?.description || a?.status?.type)) : !shipment.warnings?.length) {
              throw new Error('UPS track API: unexpected response (no readable package)');
            }
            // 見つからない番号は、200 で荷物の無い shipment と warnings（"Tracking Information Not Found" など）を返す
            if (!pkg) {
              return {
                carrier,
                carrierName: upsAdapter.name,
                trackingNumber: num,
                status: 'not_found',
                statusText: `UPS: ${shipment.warnings?.[0]?.message || 'tracking information not found'}`,
                events: [],
                trackingUrl,
              };
            }
            const activity = pkg?.activity || [];
            const currentStatus = pkg?.currentStatus?.description || '配送状況確認済';

            const events: TrackingEvent[] = activity.map((act: any) => ({
              date: `${act.date || ''} ${act.time || ''}`.trim() || undefined,
              status: act.status?.description || act.status?.type || '通過',
              location: [act.location?.address?.city, act.location?.address?.country].filter(Boolean).join(', ') || undefined,
            }));

            const status = determineStatus(currentStatus);
            return {
              carrier,
              carrierName: upsAdapter.name,
              trackingNumber: num,
              status,
              statusText: currentStatus,
              events,
              trackingUrl,
              details: {
                serviceType: pkg?.service?.description || 'UPS Standard/Express',
                deliveryDate: pkg?.deliveryDate?.[0]?.date,
              },
            };
          }
          apiFailure = `track HTTP ${trackRes.status}`;
        } else {
          apiFailure = `token HTTP ${tokenRes.status}`;
        }
      } catch (err) {
        // Sora の側の混み合い（本文の予算・外への接続の上限）は、ブラウザ・案内（番号ごとの共有キャッシュに入る）に退避しない
        if (err instanceof ResourceBusyError) throw err;
        apiFailure = errorMessage(err) || String(err);
        console.warn('UPS API call failed, falling back to direct URL guidance:', apiFailure);
      }
    }

    // API未設定または失敗時: ブラウザ取得を試み、不可なら案内へフォールバック
    try {
      const scraped = await scrapeUpsByBrowser(num, trackingUrl, context);
      if (scraped === 'blocked') {
        return {
          carrier,
          carrierName: upsAdapter.name,
          trackingNumber: num,
          status: 'unknown',
          statusText: 'UPS tracking blocked by carrier bot check.',
          events: [],
          trackingUrl,
          details: {
            serviceType: 'UPS International',
          },
        };
      }
      if (scraped) return scraped;
    } catch (err) {
      // 枠が混み合って断られたことは、案内（番号ごとの共有キャッシュに入る）に退避しない。呼んだ利用者に返す
      if (err instanceof ResourceBusyError) throw err;
      console.warn('UPS browser tracking failed, falling back to URL guidance:', errorMessage(err) || String(err));
    }
    return {
      carrier,
      carrierName: upsAdapter.name,
      trackingNumber: num,
      status: 'unknown',
      statusText: apiFailure
        ? `UPS API request failed (${apiFailure}); verify the shipment on the official UPS tracking page.`
        : 'UPS API credentials are not configured; verify the shipment on the official UPS tracking page.',
      events: [],
      trackingUrl,
      details: {
        serviceType: 'UPS International',
      },
    };
  },

  verify(result: TrackingResult, requestedTrackingNumber: string): TrackingVerification {
    return evaluateTrackingVerification(result, requestedTrackingNumber);
  },
};

import {
  extractDatedEvents,
  looksLikeChallenge,
  mentionsTrackingNumber,
  pageStatus,
  renderTrackingPage,
  saysDelivered,
  scopedBodyText,
} from './browser_track.js';
import { errorMessage, ResourceBusyError } from '../../../errors.js';

const UPS_INVALID_PHRASES = ['トラッキングナンバーが無効', 'tracking number is invalid', 'not yet valid', '見当たりません'];
const UPS_READY = [
  /トラッキングナンバーが無効/i, /tracking number is invalid/i, /Delivered/i,
  /配達完了/i, /お届け完了/i, /配達中/i, /In Transit/i, /Out for Delivery/i, /Exception/i,
];

function upsContainsAny(text: string, phrases: string[]): boolean {
  const lower = text.toLowerCase();
  return phrases.some((p) => lower.includes(p.toLowerCase()));
}

export type UpsPageParse =
  | { notFound: true }
  | { challenge: true }
  | { status: TrackingResult['status']; statusText: string; events: TrackingEvent[]; statusLines: number }
  | undefined;

/** UPS追跡ページの描画結果を分類する（純粋関数）。 */
export function parseUpsTrackPage(html: string, title: string): UpsPageParse {
  const text = scopedBodyText(html);
  if (looksLikeChallenge(title, text)) return { challenge: true };
  if (upsContainsAny(text, UPS_INVALID_PHRASES)) return { notFound: true };
  const { status, headline, statusLines } = pageStatus(text);
  if (status === 'unknown') return undefined;
  return {
    status,
    statusText: headline ?? 'UPS tracking (browser)',
    events: extractDatedEvents(text),
    statusLines,
  };
}

/** 資格情報なし時のブラウザ取得。不可時は undefined（案内へフォールバック）。 */
export async function scrapeUpsByBrowser(num: string, trackingUrl: string, context?: TrackingContext): Promise<TrackingResult | 'blocked' | undefined> {
  const page = await renderTrackingPage(trackingUrl, { signal: context?.signal, tenantId: context?.tenantId, timeoutMs: 40000, readyMarkers: UPS_READY });
  if (!page) return undefined;
  const parsed = parseUpsTrackPage(page.html, page.title);
  if (!parsed) return undefined;
  if ('challenge' in parsed) return 'blocked';
  if ('notFound' in parsed) {
    return {
      carrier: 'ups', carrierName: upsAdapter.name, trackingNumber: num,
      status: 'not_found', statusText: 'UPS: tracking number not found', events: [],
      trackingUrl, details: { serviceType: 'UPS International', retrieval: 'scrape' },
    };
  }
  // 尋ねた番号の出ていないページ（保守の知らせなど）と、状態を言う行が 1 行だけのページ（番号を見出しに残した保守の知らせの 1 文と見分けられない）は、
  // 日付と状態の語があっても、この荷物の答えにしない（案内に戻る）
  if (!mentionsTrackingNumber(page.bodyText, num) || parsed.statusLines < 2) return undefined;
  return {
    carrier: 'ups', carrierName: upsAdapter.name, trackingNumber: num,
    status: parsed.status, statusText: parsed.statusText, events: parsed.events,
    trackingUrl, details: { serviceType: 'UPS International', retrieval: 'scrape' },
  };
}
