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
import { currentCaller } from '../../../security/caller.js';

/** API の状態の文の状態（配達済みかは saysDelivered。否定・未来の delivered は数えない） */
export function determineStatus(text: string): TrackingResult['status'] {
  if (!text) return 'unknown';
  const lower = text.toLowerCase();
  if (saysDelivered(lower) || text.includes('配達完了') || text.includes('お届け完了')) return 'delivered';
  if (lower.includes('out for delivery') || lower.includes('on fedex vehicle for delivery') || text.includes('配達中')) return 'in_transit';
  if (lower.includes('in transit') || lower.includes('departed') || lower.includes('arrived') || lower.includes('picked up') || lower.includes('left fedex origin') || text.includes('輸送中')) return 'in_transit';
  if (lower.includes('exception') || lower.includes('delay') || lower.includes('held') || lower.includes('clearance') || text.includes('保留')) return 'in_transit';
  if (lower.includes('return') || text.includes('返送')) return 'returned';
  return 'in_transit';
}

let cachedToken: string | null = null;
let tokenExpiresAt = 0;
let tokenFlightPromise: Promise<string | null> | null = null;
/** 覚えたトークン・取得中のトークンを取った鍵（ID と秘密）。鍵が替わったら、前の鍵のトークンを使わない */
let cachedTokenFor: string | null = null;
let tokenFlightFor: string | null = null;
/** 取得中のトークンを始めた利用者（外への接続は、その利用者の分として数える） */
let tokenFlightOwner = '';
let tokenFlightSeq = 0;

/** 共有の取得を、自分の中止（signal）までだけ待つ（共有の取得そのものは止めない。ほかの利用者も待っている） */
function waitUntilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * 同じ鍵の同時の要求は、トークンの取得を 1 回にまとめる。まとめた取得は、だれの中止（signal）でも止めず、自分の時間切れ（10 秒）だけを持つ。
 * まとめた取得が、始めた利用者の混み合い（外への接続の上限・本文の予算）で断られたら、加わったほかの利用者にはその断りを渡さず、自分の取得でやり直す
 */
async function getFedExAccessToken(clientId: string, clientSecret: string, signal?: AbortSignal): Promise<string | null> {
  const now = Date.now();
  const credentials = clientId + '\n' + clientSecret;
  if (cachedToken && cachedTokenFor === credentials && tokenExpiresAt > now + 60000) {
    return cachedToken;
  }
  if (!tokenFlightPromise || tokenFlightFor !== credentials) {
    const seq = ++tokenFlightSeq;
    tokenFlightFor = credentials;
    tokenFlightOwner = currentCaller();
    tokenFlightPromise = (async () => {
      const flightSignal = AbortSignal.timeout(10000);
      try {
        const res = await fetch('https://apis.fedex.com/oauth/token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret,
          }),
          signal: flightSignal,
        });

        // 断られた鍵などは、呼び出し側が理由（HTTP の状態）を案内の文に書く
        if (!res.ok) throw new Error(`token HTTP ${res.status}`);

        const data = await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 10000, signal: flightSignal });
        if (data.access_token) {
          cachedToken = data.access_token;
          cachedTokenFor = credentials;
          const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600;
          tokenExpiresAt = Date.now() + expiresIn * 1000;
          return cachedToken;
        }
        return null;
      } finally {
        // あとから別の鍵の取得が始まっていたら、そちらを消さない
        if (tokenFlightSeq === seq) {
          tokenFlightPromise = null;
          tokenFlightFor = null;
        }
      }
    })();
  }

  const owner = tokenFlightOwner;
  try {
    return await waitUntilAborted(tokenFlightPromise, signal);
  } catch (err) {
    if (err instanceof ResourceBusyError && owner !== currentCaller()) return getFedExAccessToken(clientId, clientSecret, signal);
    throw err;
  }
}

/**
 * FedEx の追跡 API（OAuth）の鍵。ID と秘密を組で読み、両方があるときだけ返す。片方だけは、どちらも無いのと同じ
 * （API を使わずにブラウザで照会し、それもできなければ「API の鍵が未設定」の案内を返す。組の検査は起動時の検査）。
 */
export function fedexApiCredentials(env: Env = process.env): { clientId: string; clientSecret: string } | undefined {
  const clientId = envStr('SORA_TRACKING_FEDEX_CLIENT_ID', env);
  const clientSecret = envStr('SORA_TRACKING_FEDEX_CLIENT_SECRET', env);
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

export const fedexAdapter: TrackingCarrierAdapter = {
  code: 'fedex',
  name: 'FedEx',

  trackingUrl(trackingNumber: string): string {
    const num = cleanTrackingNumber(trackingNumber);
    return `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(num)}`;
  },

  detect(trackingNumber: string, hints?: TrackingDetectionHints): CarrierDetectionSignal {
    const num = cleanTrackingNumber(trackingNumber);
    if (!num || !/^\d+$/.test(num)) {
      return { candidate: false, score: 0, strength: 'weak', reasons: ['FedEx requires numeric tracking number'] };
    }

    const len = num.length;
    // 12桁: FedEx Express (国内12桁と形式衝突するため exclusive 禁止、score: 60)
    if (len === 12) {
      let score = 60;
      const reasons = ['Matches FedEx Express 12-digit format'];
      if (hints?.preferredCarriers?.includes('fedex')) {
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

    // 15桁 (Ground), 20桁 (Ground96), 22桁 (SmartPost), 34桁 (Door tag / SSCC-18)
    if (len === 15 || len === 20 || len === 22 || len === 34) {
      let score = 85;
      const reasons = [`Matches FedEx ${len}-digit format`];
      if (hints?.preferredCarriers?.includes('fedex')) {
        score += 15;
        reasons.push('Boosted by preferredCarriers hint');
      }
      return {
        candidate: true,
        score,
        strength: 'strong',
        reasons,
      };
    }

    return { candidate: false, score: 0, strength: 'weak', reasons: ['Does not match FedEx formats'] };
  },

  async track(trackingNumber: string, context?: TrackingContext): Promise<TrackingResult> {
    const num = cleanTrackingNumber(trackingNumber);
    const carrier = 'fedex';
    const trackingUrl = fedexAdapter.trackingUrl(num);

    const credentials = fedexApiCredentials();
    /** 鍵はあるが API で照会できなかった理由（断られた鍵など）。案内の文で「鍵が未設定」と言わないため */
    let apiFailure: string | undefined;

    if (credentials) {
      const { clientId, clientSecret } = credentials;
      try {
        const signal = context?.signal || AbortSignal.timeout(10000);
        const accessToken = await getFedExAccessToken(clientId, clientSecret, signal);

        if (accessToken) {
          const trackRes = await fetch('https://apis.fedex.com/track/v1/trackingnumbers', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              includeDetailedScans: true,
              trackingInfo: [
                {
                  trackingNumberInfo: {
                    trackingNumber: num,
                  },
                },
              ],
            }),
            signal,
          });

          if (trackRes.ok) {
            const data = await readJsonWithLimit(trackRes, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 10000, signal });
            const trackResult = data?.output?.completeTrackResults?.[0]?.trackResults?.[0];
            // 照会の結果の無い答え・状態も誤りも無い結果・履歴を読めない結果は、API の失敗（既定の「配送状況確認済」「通過」を答えにしない。下の退避先へ）
            const apiScans = trackResult?.scanEvents;
            if (!trackResult || (!trackResult.latestStatusDetail?.description && !trackResult.error) || (apiScans?.length > 0 && !apiScans.some((e: any) => e?.date || e?.eventDescription || e?.derivedStatus))) {
              throw new Error('track response has no readable result');
            }
            // 見つからない・形の誤った番号は、200 の中の trackResults[].error で答える（状態の欄は無い）
            const trackError = trackResult && !trackResult.latestStatusDetail ? trackResult.error : undefined;
            if (trackError && /NOTFOUND|INVALID/i.test(String(trackError.code ?? ''))) {
              return {
                carrier,
                carrierName: fedexAdapter.name,
                trackingNumber: num,
                status: 'not_found',
                statusText: `FedEx: ${trackError.message || trackError.code}`,
                events: [],
                trackingUrl,
              };
            }
            if (trackError) apiFailure = String(trackError.code ?? 'track error');

            if (trackResult && !trackError) {
              const scans = trackResult.scanEvents || [];
              const latestStatusDetail = trackResult.latestStatusDetail;
              const currentStatusText = latestStatusDetail?.description || '配送状況確認済';

              const events: TrackingEvent[] = scans.map((scan: any) => ({
                date: scan.date ? new Date(scan.date).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) : undefined,
                status: scan.eventDescription || scan.derivedStatus || '通過',
                location: [scan.scanLocation?.city, scan.scanLocation?.stateOrProvinceCode, scan.scanLocation?.countryCode].filter(Boolean).join(', ') || undefined,
              }));

              const status = determineStatus(currentStatusText);
              return {
                carrier,
                carrierName: fedexAdapter.name,
                trackingNumber: num,
                status,
                statusText: currentStatusText,
                events,
                trackingUrl,
                details: {
                  serviceType: trackResult.serviceDetail?.description || 'FedEx Express/Ground',
                  deliveryDate: trackResult.dateAndTimes?.find((d: any) => d.type === 'ACTUAL_DELIVERY' || d.type === 'ESTIMATED_DELIVERY')?.dateTime,
                },
              };
            }
          } else {
            apiFailure = `track HTTP ${trackRes.status}`;
          }
        } else {
          apiFailure = 'token response without access_token';
        }
      } catch (err) {
        // Sora の側の混み合い（本文の予算・外への接続の上限）は、ブラウザ・案内（番号ごとの共有キャッシュに入る）に退避しない
        if (err instanceof ResourceBusyError) throw err;
        apiFailure = errorMessage(err) || String(err);
        console.warn('FedEx API call failed, falling back to direct URL guidance:', apiFailure);
      }
    }

    // API未設定またはフォールバック: 公式Web追跡URLとガイダンスを返却
    try {
      const scraped = await scrapeFedexByBrowser(num, trackingUrl, context);
      if (scraped === 'blocked') {
        return {
          carrier,
          carrierName: fedexAdapter.name,
          trackingNumber: num,
          status: 'unknown',
          statusText: 'FedEx tracking blocked by carrier bot check.',
          events: [],
          trackingUrl,
          details: {
            serviceType: 'FedEx Express/Ground',
          },
        };
      }
      if (scraped) return scraped;
    } catch (err) {
      // 枠が混み合って断られたことは、案内（番号ごとの共有キャッシュに入る）に退避しない。呼んだ利用者に返す
      if (err instanceof ResourceBusyError) throw err;
      console.warn('FedEx browser tracking failed, falling back to URL guidance:', errorMessage(err) || String(err));
    }
    return {
      carrier,
      carrierName: fedexAdapter.name,
      trackingNumber: num,
      status: 'unknown',
      statusText: apiFailure
        ? `FedEx API request failed (${apiFailure}); verify the shipment on the official FedEx tracking page.`
        : 'FedEx API credentials are not configured; verify the shipment on the official FedEx tracking page.',
      events: [],
      trackingUrl,
      details: {
        serviceType: 'FedEx Express/Ground',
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

const FEDEX_NOT_FOUND = ["your tracking number can't be found", 'not be in our system yet', 'no results found'];
const FEDEX_READY = [
  /can't be found/i, /no-results/i, /Delivered/i, /Proof of Delivery/i,
  /On FedEx vehicle/i, /Shipment information sent/i, /In transit/i, /Exception/i,
];

function fedexContainsAny(text: string, phrases: string[]): boolean {
  const lower = text.toLowerCase();
  return phrases.some((p) => lower.includes(p.toLowerCase()));
}

export type FedexPageParse =
  | { notFound: true }
  | { challenge: true }
  | { status: TrackingResult['status']; statusText: string; events: TrackingEvent[]; statusLines: number }
  | undefined;

/** FedEx追跡ページの描画結果を分類する（純粋関数）。 */
export function parseFedexTrackPage(html: string, finalUrl: string, title: string): FedexPageParse {
  const text = scopedBodyText(html);
  if (looksLikeChallenge(title, text)) return { challenge: true };
  if (finalUrl.includes('no-results-found') || fedexContainsAny(text, FEDEX_NOT_FOUND)) return { notFound: true };
  const { status, headline, statusLines } = pageStatus(text);
  if (status === 'unknown') return undefined;
  return {
    status,
    statusText: headline ?? 'FedEx tracking (browser)',
    events: extractDatedEvents(text),
    statusLines,
  };
}

/** 資格情報なし時のブラウザ取得。不可時は undefined（案内へフォールバック）。 */
export async function scrapeFedexByBrowser(num: string, trackingUrl: string, context?: TrackingContext): Promise<TrackingResult | 'blocked' | undefined> {
  const page = await renderTrackingPage(trackingUrl, { signal: context?.signal, tenantId: context?.tenantId, timeoutMs: 40000, readyMarkers: FEDEX_READY });
  if (!page) return undefined;
  const parsed = parseFedexTrackPage(page.html, page.finalUrl, page.title);
  if (!parsed) return undefined;
  if ('challenge' in parsed) return 'blocked';
  if ('notFound' in parsed) {
    return {
      carrier: 'fedex', carrierName: fedexAdapter.name, trackingNumber: num,
      status: 'not_found', statusText: 'FedEx: tracking number not found', events: [],
      trackingUrl, details: { serviceType: 'FedEx Express/Ground', retrieval: 'scrape' },
    };
  }
  // 尋ねた番号の出ていないページ（保守の知らせなど）と、状態を言う行が 1 行だけのページ（番号を見出しに残した保守の知らせの 1 文と見分けられない）は、
  // 日付と状態の語があっても、この荷物の答えにしない（案内に戻る）
  if (!mentionsTrackingNumber(page.bodyText, num) || parsed.statusLines < 2) return undefined;
  return {
    carrier: 'fedex', carrierName: fedexAdapter.name, trackingNumber: num,
    status: parsed.status, statusText: parsed.statusText, events: parsed.events,
    trackingUrl, details: { serviceType: 'FedEx Express/Ground', retrieval: 'scrape' },
  };
}

/** 試験だけが使う: 覚えたトークンと取得中のトークンを消す（取得の失敗のキャッシュの検査が、トークンの取得も毎回尋ね、あとのファイルに残さない） */
export function resetFedexTokenForTest(): void {
  cachedToken = null;
  tokenExpiresAt = 0;
  cachedTokenFor = null;
  tokenFlightPromise = null;
  tokenFlightFor = null;
}
