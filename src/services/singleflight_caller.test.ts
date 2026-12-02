import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { currentCaller, runAsCaller } from '../security/caller.js';
import { withEnv } from '../test_fixtures/env.js';
import { FxTwitterDetailProvider } from './x_detail.js';
import { getYoutubeChannel, getYoutubeTranscript, type YoutubeDeps } from './youtube.js';

/**
 * 同時に来た同じ照会の合流（single-flight）は、利用者ごと（Yahoo・歌詞・住所・楽曲認識と同じ）。
 * 合流のキーに利用者が無いと、2 人目は 1 人目の照会に合流し、1 人目の予算・枠で動いた結果（1 人目の順番・予算の断りも）を受ける。
 */

/** 2 人が同時に頼んだとき、照会を動かした利用者の一覧 */
async function callersOf(run: () => Promise<unknown>, seen: string[]): Promise<string[]> {
  await Promise.all([runAsCaller('name:alice', run).catch(() => {}), runAsCaller('name:bob', run).catch(() => {})]);
  return [...seen].sort();
}

describe('single-flight の合流は、利用者ごと', () => {
  test('YouTube の字幕（動画の記録の照会）', async () => {
    const seen: string[] = [];
    const deps: YoutubeDeps = {
      fetchWatchPage: async () => {
        seen.push(currentCaller());
        await Bun.sleep(100);
        throw new Error('busy for this caller');
      },
    };
    expect(await callersOf(() => getYoutubeTranscript({ url: 'sfJoinA0001', noCache: true }, deps), seen)).toEqual(['name:alice', 'name:bob']);
  });

  test('YouTube のチャンネル', async () => {
    const seen: string[] = [];
    const deps: YoutubeDeps = {
      fetchFn: (async () => {
        seen.push(currentCaller());
        await Bun.sleep(100);
        return new Response('', { status: 404 });
      }) as unknown as typeof fetch,
    };
    expect(await callersOf(() => getYoutubeChannel({ url: 'UCsfjoin0000000000000001', noCache: true }, deps), seen)).toEqual(['name:alice', 'name:bob']);
  });

  describe('X の個別投稿（FxTwitter）', () => {
    let server: ReturnType<typeof Bun.serve>;
    const seen: string[] = [];
    beforeAll(() => {
      server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(request) {
          seen.push(new URL(request.url).pathname);
          await Bun.sleep(100);
          return new Response('', { status: 404 });
        },
      });
    });
    afterAll(() => server.stop(true));

    test('同じ投稿を 2 人が同時に頼むと、それぞれが照会する', async () => {
      const provider = await withEnv(
        { SORA_X_DETAIL_PROVIDER: 'true', SORA_X_DETAIL_BASE_URL: `http://127.0.0.1:${server.port}` },
        () => new FxTwitterDetailProvider(),
      );
      await withEnv({ SORA_FETCH_ALLOW_PRIVATE_NETWORK: 'true' }, () =>
        Promise.all([runAsCaller('name:alice', () => provider.fetchStatus('1900000000000000001')), runAsCaller('name:bob', () => provider.fetchStatus('1900000000000000001'))]),
      );
      expect(seen).toEqual(['/2/status/1900000000000000001', '/2/status/1900000000000000001']);
    });
  });
});
