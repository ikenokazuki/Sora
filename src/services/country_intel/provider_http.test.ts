import { beforeEach, describe, expect, test } from 'bun:test';
import { createProviderHttpGate, fetchProviderResponse, isExpectedContentType, resetProviderHttpState } from './provider_http.js';
import { ProviderHttpError } from './provider_registry.js';
import { BodyTimeoutError, BodyTooLargeError, DEFAULT_MAX_BODY_BYTES } from '../../net/safe_transport.js';

beforeEach(() => {
  resetProviderHttpState();
});

function okResponse(body = '{}', contentType = 'application/json'): Response {
  return new Response(body, { status: 200, headers: { 'content-type': contentType } });
}

describe('provider http', () => {
  test('enforces per-host minimum interval', async () => {
    let t = 0;
    const slept: number[] = [];
    let calls = 0;
    const fetchFn = async (): Promise<Response> => {
      calls += 1;
      return okResponse();
    };
    const opts = { sourceId: 's', timeoutMs: 1000, format: 'json' as const, fetchFn, now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; }, minIntervalMs: 1000 };
    await fetchProviderResponse('https://example.org/a', opts);
    await fetchProviderResponse('https://example.org/b', opts);
    expect(calls).toBe(2);
    expect(slept).toEqual([1000]);
  });

  test('maps 429 with retry-after and rejects empty content', async () => {
    const limited = async (): Promise<Response> => new Response('slow', { status: 429, headers: { 'retry-after': '30' } });
    const err = await fetchProviderResponse('https://example.org/l', { sourceId: 's', timeoutMs: 1000, format: 'json', fetchFn: limited }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect((err as ProviderHttpError).status).toBe(429);
    expect((err as ProviderHttpError).retryAfter).toBe('30');
    const empty = async (): Promise<Response> => new Response(null, { status: 204 });
    await expect(fetchProviderResponse('https://example.org/e', { sourceId: 's', timeoutMs: 1000, format: 'json', fetchFn: empty })).rejects.toThrow();
  });

  test('limits global concurrency', async () => {
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const fetchFn = async (): Promise<Response> => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => { resolvers.push(resolve); });
      active -= 1;
      return okResponse();
    };
    const gate = createProviderHttpGate({ concurrency: 2 });
    const run = (u: string): Promise<Response> => fetchProviderResponse(u, { sourceId: 's', timeoutMs: 5000, format: 'json', fetchFn, gate });
    const pending = [run('https://a.example/1'), run('https://b.example/2'), run('https://c.example/3')];
    await Bun.sleep(20);
    expect(peak).toBe(2);
    resolvers.splice(0).forEach((resolve) => { resolve(); });
    await Bun.sleep(20);
    resolvers.splice(0).forEach((resolve) => { resolve(); });
    await Promise.all(pending);
    expect(peak).toBe(2);
  });

  test('本文は、ここで読み切って返す（提供元は .json()・.text() で読める。状態・ヘッダーはそのまま）', async () => {
    const fetchFn = async (): Promise<Response> => new Response('{"a":1}', { status: 200, headers: { 'content-type': 'application/json', 'x-source': 'test' } });
    const res = await fetchProviderResponse('https://example.org/body', { sourceId: 's', timeoutMs: 1000, format: 'json', fetchFn });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-source')).toBe('test');
    expect(await res.json()).toEqual({ a: 1 });
  });

  test('上限（30MB）を超える本文は、読むのをやめて BodyTooLargeError（提供元が壊れていても、メモリを使い切らない）', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const chunks = Math.ceil(DEFAULT_MAX_BODY_BYTES / chunk.byteLength) + 1;
    let sent = 0;
    const fetchFn = async (): Promise<Response> => new Response(new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent++ < chunks) c.enqueue(chunk);
        else c.close();
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    await expect(fetchProviderResponse('https://example.org/big', { sourceId: 's', timeoutMs: 5000, format: 'json', fetchFn })).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  test('終わらない本文は、timeoutMs（取得の始めから数える）で止め、読み込みを取り消して、順番の枠を返す', async () => {
    let cancelled = false;
    const stalled = async (): Promise<Response> => new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode('{"a":')); },
      cancel() { cancelled = true; },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const gate = createProviderHttpGate({ concurrency: 1 });
    const started = Date.now();
    const error = await fetchProviderResponse('https://example.org/stall', { sourceId: 's', timeoutMs: 100, format: 'json', fetchFn: stalled, gate }).catch((e: unknown) => e);
    // 取得に渡した時間切れの信号（同じ timeoutMs）か、本文の読み込みの時間の上限の、先に来た方で止まる
    expect(error instanceof BodyTimeoutError || (error as Error).name === 'TimeoutError').toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(cancelled).toBe(true);
    // 枠は 1 つ。返していなければ、次の取得は順番を待ち続ける
    const next = await fetchProviderResponse('https://example.org/next', { sourceId: 's', timeoutMs: 1000, format: 'json', fetchFn: async () => okResponse(), gate });
    expect(await next.json()).toEqual({});
  });

  test('classifies expected content types', () => {
    expect(isExpectedContentType('application/json; charset=utf-8', 'json')).toBe(true);
    expect(isExpectedContentType('text/html', 'json')).toBe(false);
    expect(isExpectedContentType('application/rss+xml', 'xml')).toBe(true);
  });
});
