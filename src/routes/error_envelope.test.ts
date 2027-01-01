import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as db from '../db.js';
import { ResourceBusyError } from '../errors.js';
import { app } from '../index.js';
import { generateOpenApiDocument } from '../openapi.js';

/**
 * 知らないパスと、経路の中で受け止めていない誤りも、ほかの誤りと同じ形（{ error, code, status, retryable }）の JSON で答える。
 * 以前は、Hono の既定の text/plain の 404・500 だった。
 */

const spies: Array<{ mockRestore: () => void }> = [];
beforeEach(() => {
  // API キーの無い構成で、最初の要求に出る匿名の案内をテストの出力に混ぜない
  spies.push(spyOn(console, 'warn').mockImplementation(() => {}));
  spies.push(spyOn(console, 'error').mockImplementation(() => {}));
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

describe('app.notFound・app.onError', () => {
  test('知らないパスは 404 の NOT_FOUND', async () => {
    const res = await app.request('/no/such/path');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ error: 'Not Found', code: 'NOT_FOUND', status: 404, retryable: false });
  });

  test('経路が受け止めていない誤り（DELETE /watch/:id の DB の誤り）は 500 の INTERNAL_ERROR。中の文は返さない', async () => {
    spies.push(spyOn(db, 'dbDeleteWatchTarget').mockImplementation(() => {
      throw new Error('SQLITE_BUSY: database is locked at /var/lib/sora/sora.db');
    }));
    const res = await app.request('/watch/abc', { method: 'DELETE' });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: 'Internal Server Error', code: 'INTERNAL_ERROR', status: 500, retryable: false });
  });

  test('受け止めていない混み合い（ResourceBusyError）は、ほかの経路と同じ 429・Retry-After', async () => {
    spies.push(spyOn(db, 'dbDeleteWatchTarget').mockImplementation(() => {
      throw new ResourceBusyError('busy', 'memory_limit', 5, 'body');
    }));
    const res = await app.request('/watch/abc', { method: 'DELETE' });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await res.json()).toMatchObject({ code: 'RESOURCE_BUSY', status: 429, retryable: true });
  });
});

describe('OpenAPI: GET /health?detailed=true の 503', () => {
  test('503 の本文は、誤りの形ではなく、健康の報告（status: "degraded"）', () => {
    const response = (generateOpenApiDocument() as any).paths['/health'].get.responses['503'];
    const schema = response.content['application/json'].schema;
    expect(schema.required).not.toEqual(['error', 'code', 'status', 'retryable']);
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['status', 'dependencies']));
  });
});
