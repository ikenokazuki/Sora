import { Hono } from 'hono';
import { trackPackage, cleanTrackingNumber } from '../services/tracking.js';
import { isValidTrackingPage, renderTrackingPage } from '../services/tracking/page.js';
import { TrackingRequestSchema, CARRIER_CODES } from '../types.js';
import { errorMessage } from '../errors.js';
import { busyResponse, failureResponse, formatError, quotaResponse } from './utils.js';
import { isolationLevel } from '../security/limits.js';
import { chargeQuota } from '../security/quota.js';
import { LEGACY_TENANT_ID } from '../security/tenant_context.js';

export const trackingRoutes = new Hono();

// POST /tracking
trackingRoutes.post('/tracking', async (c) => {
  try {
    const rawBody = await c.req.json().catch(() => ({}));
    const parseResult = TrackingRequestSchema.safeParse(rawBody);

    if (!parseResult.success) {
      return formatError(c, 'リクエストパラメータが不正です', 'INVALID_INPUT', 400, false, parseResult.error.flatten().fieldErrors);
    }

    const result = await trackPackage(parseResult.data, { tenantId: c.get('tenant')?.tenantId ?? 'legacy' });
    return c.json(result);
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || '荷物追跡に失敗しました', 'TRACKING_ERROR', 500);
  }
});

// GET /tracking/:carrier/:number (運送会社 & 伝票番号指定)
trackingRoutes.get('/tracking/:carrier/:number', async (c) => {
  try {
    const carrierParam = c.req.param('carrier').toLowerCase();
    const numberParam = c.req.param('number');
    const noCache = c.req.query('noCache') === 'true';

    const validCarriers: string[] = [...CARRIER_CODES, 'auto'];
    const carrier = TrackingRequestSchema.shape.carrier.unwrap().safeParse(carrierParam);
    if (!carrier.success) {
      return formatError(c, `不正な運送会社コードです: ${carrierParam}。有効な値: ${validCarriers.join(', ')}`, 'INVALID_INPUT', 400);
    }

    const num = cleanTrackingNumber(numberParam);
    if (!num) {
      return formatError(c, '伝票番号を指定してください', 'INVALID_INPUT', 400);
    }

    const result = await trackPackage(
      {
        trackingNumber: num,
        carrier: carrier.data,
        noCache,
      },
      { tenantId: c.get('tenant')?.tenantId ?? 'legacy' },
    );

    return c.json(result);
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || '荷物追跡に失敗しました', 'TRACKING_ERROR', 500);
  }
});

// GET /t/:carrier/:number?sig=… (荷物ごとの表示ページ。Sora が発行した署名付き URL だけを表示する)
trackingRoutes.get('/t/:carrier/:number', async (c) => {
  const carrier = TrackingRequestSchema.shape.carrier.unwrap().safeParse(c.req.param('carrier'));
  const num = cleanTrackingNumber(c.req.param('number'));
  if (!carrier.success || carrier.data === 'auto' || !isValidTrackingPage(carrier.data, num, c.req.query('sig'))) {
    return c.notFound();
  }
  let result: Awaited<ReturnType<typeof trackPackage>>;
  try {
    // strict: このページは認証を通らない（public の経路）ので、認証のない利用（匿名。legacy）の日次の上限の中で照会する。
    // 署名の合う URL を持つ人が、上限なしに運送会社へ問い合わせさせられないように。署名の合わない URL は、上で 404（数えない）
    if (isolationLevel() === 'strict') chargeQuota(LEGACY_TENANT_ID, 1);
    result = await trackPackage({ trackingNumber: num, carrier: carrier.data }, { tenantId: c.get('tenant')?.tenantId ?? 'legacy' });
  } catch (err) {
    const refused = busyResponse(c, err) ?? quotaResponse(c, err);
    if (refused) return refused;
    throw err;
  }
  // 全体の CSP（default-src 'none'）に、ページ内のスタイルだけを足す。スクリプトは使わない
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  c.header('Cache-Control', 'no-store');
  return c.html(renderTrackingPage(result));
});

// GET /tracking/:number (伝票番号から自動判別)
trackingRoutes.get('/tracking/:number', async (c) => {
  try {
    const numberParam = c.req.param('number');
    const noCache = c.req.query('noCache') === 'true';

    const num = cleanTrackingNumber(numberParam);
    if (!num) {
      return formatError(c, '伝票番号を指定してください', 'INVALID_INPUT', 400);
    }

    const result = await trackPackage(
      {
        trackingNumber: num,
        carrier: 'auto',
        noCache,
      },
      { tenantId: c.get('tenant')?.tenantId ?? 'legacy' },
    );

    return c.json(result);
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || '荷物追跡に失敗しました', 'TRACKING_ERROR', 500);
  }
});
