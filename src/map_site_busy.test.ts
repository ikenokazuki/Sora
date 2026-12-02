import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { ResourceBusyError } from './errors.js';
import { closeHttpSession } from './http_fetcher.js';
import { bodyBudget } from './net/body_budget.js';
import { mapSiteUrl } from './scraper.js';
import { runAsCaller } from './security/caller.js';
import { within } from './test_fixtures/browser_slots.js';

/**
 * map_site が、robots.txt・サイトマップの取得で、順番・予算の断り（ResourceBusyError。本文の予算・出口のゲートウェイの上限）を受けたとき、
 * 握ってリンクだけの結果にし、共有のキャッシュに入れない（キャッシュのキーに利用者は含まれないので、余裕のある別の利用者にも、欠けた結果が返る）。
 * scrapeUrl と同じく、断りは投げ直す（REST では 429）。
 */

let server: ReturnType<typeof Bun.serve>;
let bigRobots = false;
let previousAllow: string | undefined;
const HEADROOM = 64 * 1024;

beforeAll(() => {
  previousAllow = process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = 'true';
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const path = new URL(request.url).pathname;
      const origin = `http://127.0.0.1:${server.port}`;
      if (path === '/robots.txt') {
        return bigRobots ? new Response(`User-agent: *\n${'# filler\n'.repeat(HEADROOM / 4)}`) : new Response('', { status: 404 });
      }
      if (path === '/sitemap.xml') {
        // robots.txt を大きくするときは、サイトマップを小さくする（サイトマップの読み込みは、予算の残りに収まる）
        const urls = Array.from({ length: bigRobots ? 10 : 3000 }, (_, i) => `<url><loc>${origin}/p${i}</loc></url>`).join('');
        return new Response(`<?xml version="1.0"?><urlset>${urls}</urlset>`, { headers: { 'content-type': 'application/xml' } });
      }
      return new Response(`<html><body><main><h1>Home</h1><p>${'text '.repeat(100)}</p><a href="/only-link">x</a></main></body></html>`, { headers: { 'content-type': 'text/html' } });
    },
  });
});

afterAll(() => {
  server.stop(true);
  if (previousAllow === undefined) delete process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK;
  else process.env.SORA_FETCH_ALLOW_PRIVATE_NETWORK = previousAllow;
});

afterEach(async () => {
  bigRobots = false;
  for (const tenant of ['name:alice', 'name:bob']) await closeHttpSession('127.0.0.1', tenant);
});

describe('map_site の、robots.txt・サイトマップの取得での順番・予算の断り', () => {
  for (const [name, robots] of [['サイトマップ', false], ['robots.txt', true]] as const) {
    test(`${name}の読み込みが本文の予算で断られたら、投げ直し、リンクだけの結果をキャッシュに入れない`, async () => {
      bigRobots = robots;
      const url = `http://127.0.0.1:${server.port}/?case=${robots ? 'robots' : 'sitemap'}`;
      // alice が、本文の予算のほとんどを使っている（自分の大きな取得を並べている）
      const hold = bodyBudget['totalBytes']() - bodyBudget.used() - HEADROOM;
      bodyBudget.reserve('name:alice', hold);
      let refused: unknown;
      try {
        refused = await within(runAsCaller('name:alice', () => mapSiteUrl({ url, tenantId: 'name:alice' })), 10_000).catch((error: unknown) => error);
      } finally {
        bodyBudget.release('name:alice', hold);
      }
      expect(refused).toBeInstanceOf(ResourceBusyError);

      const bob = await within(runAsCaller('name:bob', () => mapSiteUrl({ url, tenantId: 'name:bob' })), 10_000);
      expect(bob.source).toBe('sitemap');
      expect(bob.cached).toBeUndefined();
    });
  }
});
