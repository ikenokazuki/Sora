import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as browserEngine from './browser_engine.js';
import * as browserStealth from './browser_stealth.js';
import * as cache from './cache.js';
import { closeDb } from './db.js';
import * as httpFetcher from './http_fetcher.js';
import * as yahoo from './services/yahoo.js';
import { checkWatchTarget, registerWatchTarget } from './services/watch.js';

/**
 * ウォッチの確認は、scrape の近道（YouTube・TikTok・X の投稿）が上流の一時的な失敗で欠けた結果（scrape が 1 分だけ残すもの）を、
 * 中身の変化と言わず、確認の失敗（WATCH_PAGE_UNAVAILABLE）にする。戻ったときも変化と言わない（v5 の前の 6 回目の再監査 C F-C）。
 * 本物の scrapeUrl を通し、上流（fetch・fetchWithSafeRedirects・ブラウザの取得）だけを作り物にする。動画・投稿のデータは作り物。
 */

const TENANT = 'name:watch-shortcuts';
const VID = 'AbCdEfGhIjK';
const STATUS = '1900000000000000001';
const TIKTOK_CAPTION = 'https://v16-webapp.tiktok.com/abc/caption.vtt';
const PLAYER = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: VID, title: 'テストの動画', lengthSeconds: '60', author: 'テストの局', shortDescription: '作り物の説明' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: `https://www.youtube.com/api/timedtext?v=${VID}&lang=ja`, languageCode: 'ja' }] } } };
const WATCH = `<html><body><script>var ytInitialPlayerResponse = ${JSON.stringify({ ...PLAYER, microformat: { playerMicroformatRenderer: { publishDate: '2026-01-01', category: 'Education' } } })};</script></body></html>`;
const TIKTOK_PAGE = `<html><head><title>作り物の動画 | TikTok</title></head><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.video-detail': { statusCode: 0, itemInfo: { itemStruct: {
  desc: '作り物の動画の説明', createTime: '1760000000', author: { uniqueId: 'someone', nickname: 'Someone' },
  video: { duration: 30, claInfo: { enableAutoCaption: true, captionInfos: [{ url: TIKTOK_CAPTION, languageCode: 'ja', isAutoGen: true, isOriginalCaption: true, captionFormat: 'webvtt' }] } },
} } } } })}</script></body></html>`;
const REALTIME = { timeline: { head: { totalResultsAvailable: 1 }, entry: [{ id: '1900000000000000009', screenName: 'someone', name: 'Someone', displayText: '作り物の別の投稿', createdAt: 1_760_000_000, url: 'https://x.com/someone/status/1900000000000000009' }] } };

type Failure = 'ok' | '403' | '503' | 'timeout' | 'html';
/** 上流の名前 → 今の答え方 */
let state: Record<string, Failure> = {};
const answer = (name: string, ok: () => Response): Response => {
  const how = state[name] ?? 'ok';
  if (how === 'timeout') throw new DOMException('The operation timed out.', 'TimeoutError');
  if (how === '403' || how === '503') return new Response('error', { status: Number(how) });
  if (how === 'html') return new Response('<html><body>Access denied</body></html>', { headers: { 'content-type': 'text/html' } });
  return ok();
};
function respond(href: string): Response {
  const u = new URL(href);
  const page = (body: string) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  if (u.pathname === '/youtubei/v1/player') return answer('yt-player', () => Response.json(PLAYER));
  if (u.hostname === 'www.youtube.com' && u.pathname === '/watch') return answer('yt-watch', () => page(WATCH));
  if (u.pathname === '/api/timedtext') return answer('yt-caption', () => Response.json({ events: [{ tStartMs: 0, segs: [{ utf8: '字幕の文です' }] }] }));
  if (u.hostname === 'www.tiktok.com') return answer('tiktok-page', () => page(TIKTOK_PAGE));
  if (u.href === TIKTOK_CAPTION) return answer('tiktok-caption', () => new Response('WEBVTT\n\n00:00:00.320 --> 00:00:01.280\nTikTok の字幕の文です\n', { headers: { 'content-type': 'text/vtt' } }));
  if (u.pathname.startsWith('/2/status/')) return answer('fxtwitter', () => Response.json({ tweet: { id: STATUS, text: '作り物の投稿の本文です', author: { name: 'Someone', screen_name: 'someone' } } }));
  if (u.hostname === 'search.yahoo.co.jp' && u.pathname.startsWith('/realtime/api/')) return answer('yahoo-realtime', () => Response.json(REALTIME));
  throw new Error(`unexpected upstream in test: ${href}`);
}

let directory: string;
let previousPath: string | undefined;
const previousModules = process.env.SORA_MODULES;
const spies: Array<{ mockRestore: () => void }> = [];
beforeEach(() => {
  closeDb();
  previousPath = process.env.SORA_DB_PATH;
  directory = mkdtempSync(join(tmpdir(), 'watch-shortcuts-'));
  process.env.SORA_DB_PATH = join(directory, 'test.db');
  process.env.SORA_MODULES = 'all';
  state = {};
  cache.clearCache();
  spies.push(spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => respond(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)) as never));
  spies.push(spyOn(httpFetcher, 'fetchWithSafeRedirects').mockImplementation((async (url: string) => ({ finalUrl: url, response: respond(url) })) as never));
  spies.push(spyOn(browserEngine, 'resolveChromiumPath').mockReturnValue('/test/chromium'));
  spies.push(spyOn(browserStealth, 'fetchWithStealthBrowser').mockImplementation((async (url: string) => {
    const res = respond(url);
    return { html: await res.text(), title: '作り物の動画 | TikTok', finalUrl: url, status: res.status };
  }) as never));
  spies.push(spyOn(yahoo, 'callYahooMcp').mockImplementation((async () => { throw new Error('the bundled binary is not used in this test'); }) as never));
  yahoo.resetYahooBreaker();
  yahoo.resetYahooCallGate();
  yahoo.resetYahooWebPressure();
});
afterEach(() => {
  for (const spy of spies.splice(0).reverse()) spy.mockRestore();
  cache.clearCache();
  yahoo.resetYahooBreaker();
  yahoo.resetYahooCallGate();
  yahoo.resetYahooWebPressure();
  closeDb();
  if (previousPath === undefined) delete process.env.SORA_DB_PATH;
  else process.env.SORA_DB_PATH = previousPath;
  if (previousModules === undefined) delete process.env.SORA_MODULES;
  else process.env.SORA_MODULES = previousModules;
  rmSync(directory, { recursive: true, force: true });
});

/** 近道 × 上流の失敗 */
const CASES: Array<{ shortcut: string; url: string; failures: Array<[string, Failure]> }> = [
  // 動画の情報（player）の失敗は、動画のページの埋め込みのデータで補える（完全な答え）ので、ここには入れない
  { shortcut: 'YouTube', url: `https://www.youtube.com/watch?v=${VID}`, failures: [['yt-caption', '403'], ['yt-caption', 'timeout'], ['yt-watch', '503']] },
  { shortcut: 'TikTok', url: 'https://www.tiktok.com/@someone/video/7000000000000000001', failures: [['tiktok-caption', '503'], ['tiktok-caption', 'html'], ['tiktok-page', '503']] },
  { shortcut: 'X の投稿', url: `https://x.com/someone/status/${STATUS}`, failures: [['fxtwitter', '503'], ['fxtwitter', 'timeout']] },
];

describe('ウォッチ: 近道の上流の一時的な失敗は、変化でなく確認の失敗（戻っても変化と言わない）', () => {
  for (const { shortcut, url, failures } of CASES) {
    for (const [upstream, how] of failures) {
      test(`${shortcut}: ${upstream} が ${how}`, async () => {
        const { target, initialResult } = await registerWatchTarget({ tenantId: TENANT, url });
        expect(initialResult?.changed).toBe(false);
        state = { [upstream]: how };
        let error: unknown;
        try {
          await checkWatchTarget(target.id, TENANT);
        } catch (e) {
          error = e;
        }
        expect((error as { code?: string } | undefined)?.code).toBe('WATCH_PAGE_UNAVAILABLE');
        state = {};
        const after = await checkWatchTarget(target.id, TENANT);
        expect(after.changed).toBe(false);
      });
    }
  }
});
