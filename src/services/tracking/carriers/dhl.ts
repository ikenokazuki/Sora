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
  if (lower.includes('delivery') || lower.includes('with delivery courier') || text.includes('配達中')) return 'in_transit';
  if (lower.includes('transit') || lower.includes('departed') || lower.includes('arrived') || lower.includes('processed') || text.includes('輸送中')) return 'in_transit';
  if (lower.includes('exception') || lower.includes('delay') || lower.includes('held') || lower.includes('clearance') || text.includes('保留')) return 'in_transit';
  if (lower.includes('return') || text.includes('返送')) return 'returned';
  return 'in_transit';
}

/** DHL の統合の追跡 API の鍵（無ければ API を使わずにブラウザで照会する）。 */
export function dhlApiKey(env: Env = process.env): string | undefined {
  return envStr('SORA_TRACKING_DHL_API_KEY', env);
}

export const dhlAdapter: TrackingCarrierAdapter = {
  code: 'dhl',
  name: 'DHL Express',

  trackingUrl(trackingNumber: string): string {
    const num = cleanTrackingNumber(trackingNumber);
    return `https://www.dhl.com/us-en/home/tracking.html?submit=1&tracking-id=${encodeURIComponent(num)}`;
  },

  detect(trackingNumber: string, hints?: TrackingDetectionHints): CarrierDetectionSignal {
    const num = cleanTrackingNumber(trackingNumber);
    if (!num || !/^\d+$/.test(num)) {
      return { candidate: false, score: 0, strength: 'weak', reasons: ['DHL Express requires numeric tracking number'] };
    }

    const len = num.length;
    // 10桁 (Waybill / AWB) または 11桁
    // 西濃や佐川の10桁と形式衝突するため exclusive 禁止
    if (len === 10 || len === 11) {
      let score = len === 10 ? 60 : 55;
      const reasons = [`Matches DHL Express ${len}-digit format`];
      if (hints?.preferredCarriers?.includes('dhl')) {
        score += 20;
        reasons.push('Boosted by preferredCarriers hint');
      }
      return {
        candidate: true,
        score,
        strength: 'strong',
        reasons,
      };
    }

    return { candidate: false, score: 0, strength: 'weak', reasons: ['Does not match DHL Express formats'] };
  },

  async track(trackingNumber: string, context?: TrackingContext): Promise<TrackingResult> {
    const num = cleanTrackingNumber(trackingNumber);
    const carrier = 'dhl';
    const trackingUrl = dhlAdapter.trackingUrl(num);

    const apiKey = dhlApiKey();
    /** 鍵はあるが API で照会できなかった理由（断られた鍵など）。案内の文で「鍵が未設定」と言わないため */
    let apiFailure: string | undefined;

    if (apiKey) {
      try {
        const signal = context?.signal || AbortSignal.timeout(10000);
        const res = await fetch(`https://api-eu.dhl.com/track/shipments?trackingNumber=${encodeURIComponent(num)}`, {
          headers: {
            'DHL-API-Key': apiKey,
            Accept: 'application/json',
          },
          signal,
        });

        // 見つからない番号は 404（本文の detail は "No shipment with given tracking number found."）
        if (res.status === 404) {
          const body = await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 10000, signal }).catch((error: unknown) => {
            if (error instanceof ResourceBusyError) throw error; // 混み合いは、理由の無い not_found にしない
            return undefined;
          });
          return {
            carrier,
            carrierName: dhlAdapter.name,
            trackingNumber: num,
            status: 'not_found',
            statusText: `DHL: ${body?.detail || body?.title || 'no shipment with given tracking number found'}`,
            events: [],
            trackingUrl,
          };
        }

        if (res.ok) {
          const data = await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 10000, signal });
          const shipment = data?.shipments?.[0];
          // 荷物の一覧の欄の無い答え・荷物の状態か履歴を読めない答えは、API の失敗（既定の「配送状況確認済」「通過」を答えにしない。下の退避先へ）
          const apiEvents = shipment?.events;
          if (!Array.isArray(data?.shipments) || (shipment && (!(shipment.status?.description || shipment.status?.statusCode) || (apiEvents?.length > 0 && !apiEvents.some((e: any) => e?.timestamp || e?.description || e?.statusCode))))) {
            throw new Error('DHL API response has no readable shipment');
          }
          // 荷物の一覧が空の 200 は、404 と同じく、その番号の荷物は無いという答え（案内の文で「鍵が未設定」と言わない）
          if (!shipment) {
            return { carrier, carrierName: dhlAdapter.name, trackingNumber: num, status: 'not_found', statusText: 'DHL: no shipment with given tracking number found', events: [], trackingUrl };
          }

          if (shipment) {
            const rawEvents = shipment.events || [];
            const currentStatusText = shipment.status?.description || shipment.status?.statusCode || '配送状況確認済';

            const events: TrackingEvent[] = rawEvents.map((evt: any) => ({
              date: evt.timestamp ? new Date(evt.timestamp).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) : undefined,
              status: evt.description || evt.statusCode || '通過',
              location: [evt.location?.address?.addressLocality, evt.location?.address?.countryCode].filter(Boolean).join(', ') || undefined,
            }));

            const status = determineStatus(currentStatusText);
            return {
              carrier,
              carrierName: dhlAdapter.name,
              trackingNumber: num,
              status,
              statusText: currentStatusText,
              events,
              trackingUrl,
              details: {
                serviceType: shipment.service || 'DHL Express',
                deliveryDate: shipment.estimatedTimeOfDelivery,
              },
            };
          }
        } else {
          apiFailure = `HTTP ${res.status}`;
        }
      } catch (err) {
        // Sora の側の混み合い（本文の予算・外への接続の上限）は、ブラウザ・案内（番号ごとの共有キャッシュに入る）に退避しない
        if (err instanceof ResourceBusyError) throw err;
        apiFailure = errorMessage(err) || String(err);
        console.warn('DHL Express API call failed, falling back to direct URL guidance:', apiFailure);
      }
    }

    // API未設定またはフォールバック: 公式Web追跡URLとガイダンスを返却
    try {
      const scraped = await scrapeDhlByBrowser(num, trackingUrl, context);
      if (scraped === 'blocked') {
        return {
          carrier,
          carrierName: dhlAdapter.name,
          trackingNumber: num,
          status: 'unknown',
          statusText: 'DHL tracking blocked by carrier bot check.',
          events: [],
          trackingUrl,
          details: {
            serviceType: 'DHL Express',
          },
        };
      }
      if (scraped) return scraped;
    } catch (err) {
      // 枠が混み合って断られたことは、案内（番号ごとの共有キャッシュに入る）に退避しない。呼んだ利用者に返す
      if (err instanceof ResourceBusyError) throw err;
      console.warn('DHL browser tracking failed, falling back to URL guidance:', errorMessage(err) || String(err));
    }
    return {
      carrier,
      carrierName: dhlAdapter.name,
      trackingNumber: num,
      status: 'unknown',
      statusText: apiFailure
        ? `DHL Express API request failed (${apiFailure}); verify the shipment on the official DHL tracking page.`
        : 'DHL Express API credentials are not configured; verify the shipment on the official DHL tracking page.',
      events: [],
      trackingUrl,
      details: {
        serviceType: 'DHL Express',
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

const DHL_POSITIVE = /delivered|in transit|trouble|held|exception|配達完了|配達中/i;
/** 荷物が無いという DHL の知らせ。ただの「not found」（見つからないページ・保守のページ）は荷物の答えではないので数えない */
const DHL_NO_RESULT = /no results?\b|(?:shipment|tracking|waybill)\b[^\n]{0,80}\bnot found/i;
const DHL_READY = [
  /DELIVERED/i, /IN TRANSIT/i, /TROUBLE/i, /no result/i, /Track & Trace/i,
];

export type DhlPageParse =
  | { notFound: true }
  | { challenge: true }
  | { status: TrackingResult['status']; statusText: string; events: TrackingEvent[]; statusLines: number }
  | undefined;

/** DHL追跡ページの描画結果を分類する（純粋関数）。未観測の否定形は unknown に留める。 */
export function parseDhlTrackPage(html: string, title: string): DhlPageParse {
  const text = scopedBodyText(html);
  if (looksLikeChallenge(title, text)) return { challenge: true };
  const { status, headline, statusLines } = pageStatus(text);
  if (status !== 'unknown') {
    return {
      status,
      statusText: headline ?? 'DHL tracking (browser)',
      events: extractDatedEvents(text),
      statusLines,
    };
  }
  if (DHL_NO_RESULT.test(text) && !DHL_POSITIVE.test(text)) return { notFound: true };
  return undefined;
}

/** 資格情報なし時のブラウザ取得。不可時は undefined（案内へフォールバック）。 */
export async function scrapeDhlByBrowser(num: string, trackingUrl: string, context?: TrackingContext): Promise<TrackingResult | 'blocked' | undefined> {
  const page = await renderTrackingPage(trackingUrl, { signal: context?.signal, tenantId: context?.tenantId, timeoutMs: 25000, readyMarkers: DHL_READY });
  if (!page) return undefined;
  const parsed = parseDhlTrackPage(page.html, page.title);
  if (!parsed) return undefined;
  if ('challenge' in parsed) return 'blocked';
  if ('notFound' in parsed) {
    return {
      carrier: 'dhl', carrierName: dhlAdapter.name, trackingNumber: num,
      status: 'not_found', statusText: 'DHL: tracking number not found', events: [],
      trackingUrl, details: { serviceType: 'DHL Express', retrieval: 'scrape' },
    };
  }
  // 尋ねた番号の出ていないページ（保守の知らせなど）と、状態を言う行が 1 行だけのページ（番号を見出しに残した保守の知らせの 1 文と見分けられない）は、
  // 日付と状態の語があっても、この荷物の答えにしない（案内に戻る）
  if (!mentionsTrackingNumber(page.bodyText, num) || parsed.statusLines < 2) return undefined;
  return {
    carrier: 'dhl', carrierName: dhlAdapter.name, trackingNumber: num,
    status: parsed.status, statusText: parsed.statusText, events: parsed.events,
    trackingUrl, details: { serviceType: 'DHL Express', retrieval: 'scrape' },
  };
}
