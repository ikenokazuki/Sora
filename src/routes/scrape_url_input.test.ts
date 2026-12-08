import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { BlockedDestinationError, ResourceBusyError, ScrapeInputError } from '../errors.js';
import * as scraper from '../scraper.js';
import { scrapeRoutes } from './scrape.js';

/**
 * REST の /scrape と /scrape/stream の url は、/crawl・/map・/scrape/batch と同じく、http(s) の URL として読めなければ 400（INVALID_INPUT・retryable: false）。
 * 以前は、取得まで進んで 500（SCRAPE_ERROR・retryable: true）になり、再試行してよいと読めた。
 * /scrape/stream の error イベントは、/crawl/stream と同じく code・status・retryable を持つ。
 */

let scrapeSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  // 本物の取得は走らせない（外へも手元へも要求しない）
  scrapeSpy = spyOn(scraper, 'scrapeUrl').mockRejectedValue(new Error('scrapeUrl は呼ばれない'));
});
afterEach(() => scrapeSpy.mockRestore());

const app = () => new Hono().route('/', scrapeRoutes);
const post = (path: string, body: unknown) => app().request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('url が http(s) の URL でなければ、取得の前に 400', () => {
  const BAD = ['example.com/a', 'ftp://127.0.0.1/x', 'file:///etc/hostname', 'javascript:alert(1)'];
  for (const path of ['/scrape', '/scrape/stream']) {
    test.each(BAD)(`POST ${path}: %s`, async (url) => {
      const res = await post(path, { url, mode: 'fast' });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_INPUT', status: 400, retryable: false });
      expect(scrapeSpy).not.toHaveBeenCalled();
    });
  }
});

describe('/scrape/stream の error イベントは、/scrape と同じ分類で code・status・retryable を持つ', () => {
  const errorEvent = async (err: unknown) => {
    scrapeSpy.mockRejectedValue(err);
    const res = await post('/scrape/stream', { url: 'http://127.0.0.1:9/x', mode: 'fast' });
    expect(res.status).toBe(200);
    const text = await res.text();
    const line = text.split('\n').find((l, i, all) => all[i - 1] === 'event: error' && l.startsWith('data: '));
    return JSON.parse(line!.slice('data: '.length));
  };

  test('ふつうの失敗は 500・retryable: true（SCRAPE_ERROR）', async () => {
    expect(await errorEvent(new Error('upstream exploded'))).toMatchObject({ error: 'upstream exploded', code: 'SCRAPE_ERROR', status: 500, retryable: true });
  });

  test('時間切れは 408（TIMEOUT）、遮断は 403・retryable: false（SSRF_BLOCKED）', async () => {
    // 種類で分ける（文は見ない。routes/error_classification.test.ts）
    expect(await errorEvent(Object.assign(new Error('Navigation timeout'), { name: 'TimeoutError' }))).toMatchObject({ code: 'TIMEOUT', status: 408, retryable: true });
    expect(await errorEvent(new BlockedDestinationError('セキュリティ上の理由で遮断しました'))).toMatchObject({ code: 'SSRF_BLOCKED', status: 403, retryable: false });
  });

  test('入力の誤りは 400・retryable: false（INVALID_INPUT）', async () => {
    expect(await errorEvent(new ScrapeInputError('removeSelectors は 1 個までです'))).toMatchObject({ code: 'INVALID_INPUT', status: 400, retryable: false });
  });

  test('混み合いは、これまでどおり 429（RESOURCE_BUSY）', async () => {
    expect(await errorEvent(new ResourceBusyError('busy', 'memory_limit', 5, 'body'))).toMatchObject({ code: 'RESOURCE_BUSY', status: 429, retryable: true, retryAfterSec: 5 });
  });
});
