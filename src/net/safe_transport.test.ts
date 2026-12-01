import { describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BodyTimeoutError,
  BodyTooLargeError,
  readBodyWithLimit,
  readJsonWithLimit,
  readTextWithLimit,
  safeFetch,
  writeBodyToFileWithLimit,
} from './safe_transport.js';
import { BodyBudget } from './body_budget.js';
import { resetSecurityMetrics, getSecurityMetrics } from '../security/metrics.js';

function chunkedResponse(chunks: Uint8Array[]): Response {
  const stream = new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); },
  });
  return new Response(stream, { headers: {} });
}

describe('safe_transport (P0-SEC-03/04)', () => {
  test('readBodyWithLimit aborts oversized chunked bodies', async () => {
    resetSecurityMetrics();
    const big = new Uint8Array(100);
    await expect(readBodyWithLimit(chunkedResponse([big, big]), 150, { timeoutMs: 5000 })).rejects.toThrow();
    expect(getSecurityMetrics()['sora_response_size_abort_total'] ?? 0).toBeGreaterThanOrEqual(1);
    const ok = await readBodyWithLimit(chunkedResponse([big]), 150, { timeoutMs: 5000 });
    expect(ok.byteLength).toBe(100);
  });
  test('safeFetch revalidates redirect targets and strips cross-origin auth', async () => {
    const seen: Record<string, string | undefined> = {};
    const serverB: Server = createServer((req: any, res: any) => {
      seen.auth = req.headers.authorization;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('landed');
    });
    await new Promise<void>((r) => serverB.listen(0, '127.0.0.1', () => r()));
    const portB = (serverB.address() as AddressInfo).port;
    const serverA: Server = createServer((req: any, res: any) => {
      res.writeHead(302, { location: `http://127.0.0.1:${portB}/x` });
      res.end();
    });
    await new Promise<void>((r) => serverA.listen(0, '127.0.0.1', () => r()));
    const portA = (serverA.address() as AddressInfo).port;
    try {
      const r = await safeFetch(`http://127.0.0.1:${portA}/go`, {
        headers: { Authorization: 'Bearer s3cr3t', 'X-Keep': 'yes' },
        validate: () => {},
      });
      expect(r.finalUrl).toContain(String(portB));
      expect(seen.auth).toBeUndefined();
      const body = new TextDecoder().decode(r.body);
      expect(body).toBe('landed');
    } finally {
      serverA.close(); serverB.close();
    }
  });
  test('safeFetch rejects redirect to unvalidated target', async () => {
    const server: Server = createServer((req: any, res: any) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest' });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(safeFetch(`http://127.0.0.1:${port}/go`, {
        validate: (u: URL) => {
          if (u.hostname === '169.254.169.254') throw new Error('blocked');
        },
      })).rejects.toThrow('blocked');
    } finally {
      server.close();
    }
  });
});

/** ヘッダーのあと、先頭の chunk だけ送って止まる本文（終わらない） */
function stalledResponse(first: Uint8Array): { response: Response; cancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(first); },
    cancel() { cancelled = true; },
  });
  return { response: new Response(stream), cancelled: () => cancelled };
}

const utf8 = (text: string) => new TextEncoder().encode(text);

describe('readTextWithLimit・readJsonWithLimit（.text()・.json() の代わり。項目 15）', () => {
  test('UTF-8 の文字が chunk の境目で割れていても、.text() と同じ文字列になる', async () => {
    const bytes = utf8('{"名前":"気象庁"}');
    const cut = 4; // 「名」の途中
    const response = () => chunkedResponse([bytes.slice(0, cut), bytes.slice(cut)]);
    expect(await readTextWithLimit(response(), 1000, { timeoutMs: 5000 })).toBe(await response().text());
    expect(await readJsonWithLimit(response(), 1000, { timeoutMs: 5000 })).toEqual({ 名前: '気象庁' });
  });

  test('上限を超える本文は、読むのをやめて BodyTooLargeError（ちょうど上限は読める）', async () => {
    const bytes = utf8('x'.repeat(100));
    await expect(readTextWithLimit(chunkedResponse([bytes, bytes]), 150, { timeoutMs: 5000 })).rejects.toBeInstanceOf(BodyTooLargeError);
    await expect(readJsonWithLimit(chunkedResponse([bytes, bytes]), 150, { timeoutMs: 5000 })).rejects.toBeInstanceOf(BodyTooLargeError);
    expect((await readTextWithLimit(chunkedResponse([bytes]), 100, { timeoutMs: 5000 })).length).toBe(100);
  });

  test('終わらない本文は、時間の上限で BodyTimeoutError にし、読み込みを取り消す', async () => {
    const text = stalledResponse(utf8('{"a":'));
    const started = Date.now();
    await expect(readTextWithLimit(text.response, 1000, { timeoutMs: 100 })).rejects.toBeInstanceOf(BodyTimeoutError);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(text.cancelled()).toBe(true);
    const json = stalledResponse(utf8('{"a":'));
    await expect(readJsonWithLimit(json.response, 1000, { timeoutMs: 100 })).rejects.toBeInstanceOf(BodyTimeoutError);
    expect(json.cancelled()).toBe(true);
  });

  test('JSON でない本文は、.json() と同じく SyntaxError', async () => {
    await expect(readJsonWithLimit(chunkedResponse([utf8('<html>')]), 1000, { timeoutMs: 5000 })).rejects.toBeInstanceOf(SyntaxError);
  });

  test('読んだ量は、本文の予算に数え、読み終えたら返す', async () => {
    const budget = new BodyBudget(() => 1000, () => 0);
    await readTextWithLimit(chunkedResponse([utf8('x'.repeat(300))]), 1000, { timeoutMs: 5000, budget });
    expect(budget.used()).toBe(0);
    const small = new BodyBudget(() => 100, () => 0);
    await expect(readTextWithLimit(chunkedResponse([utf8('x'.repeat(300))]), 1000, { timeoutMs: 5000, budget: small })).rejects.toThrow(/上限/);
  });
});

describe('writeBodyToFileWithLimit（ディスクへ書く取得。項目 15）', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'sora-write-body-'));

  test('本文を、そのままファイルに書き、書いたバイト数を返す。本文の予算は使わない', async () => {
    const root = dir();
    try {
      const path = join(root, 'out.bin');
      const budget = new BodyBudget(() => 1, () => 0); // 1 バイトも予約できない予算でも書ける
      const bytes = await writeBodyToFileWithLimit(chunkedResponse([utf8('abc'), utf8('def')]), path, 10, { timeoutMs: 5000, budget });
      expect(bytes).toBe(6);
      expect(readFileSync(path, 'utf8')).toBe('abcdef');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('上限を超えたら、書きかけのファイルを消して BodyTooLargeError', async () => {
    const root = dir();
    try {
      const path = join(root, 'big.bin');
      await expect(writeBodyToFileWithLimit(chunkedResponse([utf8('x'.repeat(8)), utf8('x'.repeat(8))]), path, 10, { timeoutMs: 5000 })).rejects.toBeInstanceOf(BodyTooLargeError);
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('終わらない本文は、時間の上限で BodyTimeoutError にし、読み込みを取り消して、書きかけのファイルを消す', async () => {
    const root = dir();
    try {
      const path = join(root, 'stall.bin');
      const stalled = stalledResponse(utf8('abc'));
      await expect(writeBodyToFileWithLimit(stalled.response, path, 1000, { timeoutMs: 100 })).rejects.toBeInstanceOf(BodyTimeoutError);
      expect(stalled.cancelled()).toBe(true);
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
