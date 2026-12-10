import { Hono, type Context } from 'hono';
import {
  registerWatchTarget as defaultRegisterWatchTarget,
  checkWatchTarget as defaultCheckWatchTarget,
  checkAllWatchTargets as defaultCheckAllWatchTargets,
  listWatchTargets as defaultListWatchTargets,
  deleteWatchTarget as defaultDeleteWatchTarget,
} from '../scraper.js';

export interface WatchRouteDeps {
  registerWatchTarget?: typeof defaultRegisterWatchTarget;
  checkWatchTarget?: typeof defaultCheckWatchTarget;
  checkAllWatchTargets?: typeof defaultCheckAllWatchTargets;
  listWatchTargets?: typeof defaultListWatchTargets;
  deleteWatchTarget?: typeof defaultDeleteWatchTarget;
}
import {
  WatchRegisterRequestSchema,
  WatchCheckRequestSchema,
} from '../types.js';
import { failureResponse, formatError, watchLimitResponse } from './utils.js';
import { errorCode, errorMessage, ScrapeInputError } from '../errors.js';

export function createWatchRoutes(deps: WatchRouteDeps = {}) {
  const {
    registerWatchTarget = defaultRegisterWatchTarget,
    checkWatchTarget = defaultCheckWatchTarget,
    checkAllWatchTargets = defaultCheckAllWatchTargets,
    listWatchTargets = defaultListWatchTargets,
    deleteWatchTarget = defaultDeleteWatchTarget,
  } = deps;
  const watchRoutes = new Hono();
  // 持ち主は、認証のミドルウェアが決めた tenant（鍵なし・認証のない組み立てでは legacy）。ウォッチは、この tenant の分だけに効く
  const tenantOf = (c: Context) => c.get('tenant')?.tenantId ?? 'legacy';

// 監視ターゲット登録 (POST /watch/register)
watchRoutes.post('/watch/register', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return formatError(c, 'Invalid JSON body', 'INVALID_JSON', 400, false);
  }

  const parsed = WatchRegisterRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid watch register parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    const result = await registerWatchTarget({ ...parsed.data, tenantId: tenantOf(c) });
    return c.json(result);
  } catch (err) {
    const overLimit = watchLimitResponse(c, err);
    if (overLimit) return overLimit;
    if (err instanceof ScrapeInputError) return formatError(c, err.message, 'INVALID_INPUT', 400, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Watch target registration failed', 'WATCH_ERROR', 500);
  }
});

// 差分スキャン実行 (POST /watch/check)
watchRoutes.post('/watch/check', async (c) => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = WatchCheckRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return formatError(c, 'Invalid watch check parameters', 'INVALID_INPUT', 400, false, parsed.error.format());
  }

  try {
    if (parsed.data.id) {
      return c.json({ result: await checkWatchTarget(parsed.data.id, tenantOf(c)) });
    }
    return c.json({ results: await checkAllWatchTargets(tenantOf(c)) });
  } catch (err) {
    const overLimit = watchLimitResponse(c, err);
    if (overLimit) return overLimit;
    if (errorCode(err) === 'WATCH_SELECTOR_NOT_FOUND') {
      return formatError(c, errorMessage(err) || 'Watch selector not found', 'WATCH_SELECTOR_NOT_FOUND', 502, false);
    }
    if (errorCode(err) === 'WATCH_PAGE_UNAVAILABLE') return formatError(c, errorMessage(err) || 'Watch page unavailable', 'WATCH_PAGE_UNAVAILABLE', 502, true);
    if (errorCode(err) === 'WATCH_NOT_FOUND') return formatError(c, errorMessage(err) || 'Watch target not found', 'WATCH_NOT_FOUND', 404, false);
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Watch check failed', 'WATCH_ERROR', 500);
  }
});

// 監視ターゲット一覧 (GET /watch/list)
watchRoutes.get('/watch/list', (c) => {
  try {
    const targets = listWatchTargets(tenantOf(c));
    return c.json({ count: targets.length, targets });
  } catch (err) {
    return failureResponse(c, err) ?? formatError(c, errorMessage(err) || 'Watch list failed', 'WATCH_ERROR', 500);
  }
});

// 監視ターゲット削除 (DELETE /watch/:id)
watchRoutes.delete('/watch/:id', (c) => {
  const id = c.req.param('id');
  if (!id) {
    return formatError(c, 'Target id is required', 'INVALID_INPUT', 400);
  }
  const deleted = deleteWatchTarget(id, tenantOf(c));
  return c.json({ success: deleted, id });
});

  return watchRoutes;
}

export const watchRoutes = createWatchRoutes();
