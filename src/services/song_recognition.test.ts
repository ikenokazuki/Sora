import { beforeEach, describe, expect, test } from 'bun:test';
import { clearCache } from '../cache.js';
import { ResourceBusyError } from '../errors.js';
import { egressBusyError } from '../net/egress.js';
import { toneBursts } from '../test_fixtures/audio.js';
import { AudioDecodeError, AudioTooLongError } from './audio_decode.js';
import { DATA_URI_PREFIX, signatureUri } from './shazam_signature.js';
import { MAX_URL_BYTES, SongRecognitionInputError, downloadAudio, parseShazamResponse, pickWindows, recognizeSignature, recognizeSong } from './song_recognition.js';

// 合成の音と、作り物の Shazam・iTunes の応答だけを使う
const TRACK = {
  key: '900001', title: 'テスト曲', subtitle: 'テスト歌手', isrc: 'JPZZ02600001',
  genres: { primary: 'J-Pop' }, images: { coverart: 'https://img.example/c.jpg', coverarthq: 'https://img.example/hq.jpg' },
  url: 'https://www.shazam.com/track/900001/test', trackadamid: '1700000001',
  sections: [{ type: 'SONG', metadata: [{ title: 'Album', text: 'テストアルバム' }, { title: 'Label', text: 'テストレーベル' }, { title: 'Released', text: '2026' }] }],
};
const HIT = { matches: [{ id: '900001', offset: 61.25, timeskew: 0.0001, frequencyskew: 0 }], track: TRACK, tagid: 'X' };
// 実際に Shazam が別の曲を返したときの形（2026-10-27、音の高さのずれが 0.5%）
const WEAK = { matches: [{ id: '800001', offset: 142.7, timeskew: -0.0006, frequencyskew: -0.0051 }], track: { ...TRACK, key: '800001', title: '別の曲', subtitle: '別の楽団', trackadamid: '1700000099' } };
const ITUNES_TRACK = {
  wrapperType: 'track', kind: 'song', trackId: 1700000001, trackName: 'テスト曲', artistName: 'テスト歌手', artistId: 1600000001, collectionName: 'テストアルバム',
  artworkUrl100: 'https://img.example/a/100x100bb.jpg', previewUrl: 'https://audio.example/p.m4a', releaseDate: '2026-01-01T00:00:00Z',
  primaryGenreName: 'J-Pop', trackTimeMillis: 200000, trackViewUrl: 'https://music.apple.com/jp/album/x/1?i=1700000001',
};

function fakeFetch(handlers: { shazam?: (n: number) => Response; lookup?: () => Response; search?: () => Response }) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let shazamCalls = 0;
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    if (url.startsWith('https://amp.shazam.com/')) return (handlers.shazam ?? (() => Response.json({ matches: [] })))(++shazamCalls);
    if (url.startsWith('https://itunes.apple.com/lookup')) return (handlers.lookup ?? (() => Response.json({ resultCount: 1, results: [ITUNES_TRACK] })))();
    if (url.startsWith('https://itunes.apple.com/search')) return (handlers.search ?? (() => Response.json({ resultCount: 0, results: [] })))();
    throw new Error('unexpected fetch ' + url);
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const decodeOk = (durationSec = 30) => async (_bytes: Uint8Array, pick: (d: number) => number[]) =>
  ({ durationSec, windows: pick(durationSec).map((offsetSec) => ({ offsetSec, pcm: toneBursts(1000) })) });
const audio = (n: number) => ({ bytes: new Uint8Array([1, 2, 3, n]), contentType: 'audio/mp4' });
const shazamCallsOf = (calls: Array<{ url: string }>) => calls.filter((c) => c.url.startsWith('https://amp.shazam.com/')).length;

beforeEach(() => {
  clearCache();
});

describe('pickWindows', () => {
  test('follows the reference client', () => {
    expect(pickWindows(30)).toEqual([0, 12, 24]);
    expect(pickWindows(100)).toEqual([44, 0, 12]);
    expect(pickWindows(10)).toEqual([0]);
    expect(pickWindows(2)).toEqual([0]);
    expect(pickWindows(100, 7)).toEqual([7]);
  });
});

describe('parseShazamResponse', () => {
  test('reads the track, the Apple id and where in the song the clip is', () => {
    expect(parseShazamResponse(HIT)).toEqual({
      track: {
        key: '900001', title: 'テスト曲', artist: 'テスト歌手', isrc: 'JPZZ02600001', appleMusicId: '1700000001',
        album: 'テストアルバム', label: 'テストレーベル', released: '2026', genre: 'J-Pop',
        url: 'https://www.shazam.com/track/900001/test', artwork: 'https://img.example/hq.jpg',
      },
      songOffsetSec: 61.25, timeSkew: 0.0001, frequencySkew: 0,
    });
  });

  test('finds the Apple id in the hub when trackadamid is missing', () => {
    const { trackadamid: _, ...rest } = TRACK;
    const viaAction = { ...HIT, track: { ...rest, hub: { actions: [{ type: 'applemusicplay', id: '1700000002' }] } } };
    expect(parseShazamResponse(viaAction)?.track.appleMusicId).toBe('1700000002');
    const viaOption = { ...HIT, track: { ...rest, hub: { options: [{ actions: [{ type: 'uri', uri: 'https://music.apple.com/jp/album/x/1700000000?i=1700000003&mttnagencyid=s2n' }] }] } } };
    expect(parseShazamResponse(viaOption)?.track.appleMusicId).toBe('1700000003');
  });

  test('no track is no match', () => {
    expect(parseShazamResponse({ matches: [] })).toBeNull();
    // 当たりの一覧の無い応答（保守・エラーの知らせ）は、当たらない答えにせず投げる（再監査 5 回目）
    expect(() => parseShazamResponse(null)).toThrow('no matches list');
    expect(() => parseShazamResponse({ error: 'maintenance' })).toThrow('no matches list');
  });
});

describe('recognizeSong', () => {
  test('sends one signature per window until Shazam matches, then links iTunes by the Apple id', async () => {
    const { fn, calls } = fakeFetch({ shazam: (n) => Response.json(n === 2 ? HIT : { matches: [] }) });
    const out = await recognizeSong({ audio: audio(1) }, { fetchFn: fn, decode: decodeOk(30) });
    expect(out).toMatchObject({
      found: true, itunesMatch: 'apple-id', itunes: { id: '1700000001', title: 'テスト曲', artist: 'テスト歌手', artistId: 1600000001 },
      shazam: { key: '900001' }, match: { songOffsetSec: 61.25, clipOffsetSec: 12 },
    });
    expect(out.attempts).toEqual([{ offsetSec: 0, durationSec: 12, matched: false }, { offsetSec: 12, durationSec: 12, matched: true }]);
    expect(out.audio).toEqual({ bytes: 4, durationSec: 30, contentType: 'audio/mp4' });
    const tag = calls.filter((c) => c.url.startsWith('https://amp.shazam.com/'));
    expect(tag).toHaveLength(2);
    expect(tag[0].url).toMatch(/^https:\/\/amp\.shazam\.com\/discovery\/v5\/en\/JP\/iphone\/-\/tag\/[0-9A-F-]{36}\/[0-9A-F-]{36}\?sync=true/);
    const headers = tag[0].init?.headers as Record<string, string> | undefined;
    expect(headers?.['X-Shazam-Platform']).toBe('IPHONE');
    const body = JSON.parse(String(tag[0].init?.body));
    expect(body.signature.uri.startsWith('data:audio/vnd.shazam.sig;base64,')).toBe(true);
    expect(body.signature.samplems).toBe(12000);
    expect(calls.find((c) => c.url.startsWith('https://itunes.apple.com/lookup'))?.url).toBe('https://itunes.apple.com/lookup?id=1700000001&country=jp&entity=song');
  });

  test('falls back to an exact title and artist match in the iTunes search, else null', async () => {
    const lookupEmpty = () => Response.json({ resultCount: 0, results: [] });
    const near = { ...ITUNES_TRACK, trackId: 1700000009, trackName: 'テスト曲 (Live)' };
    const exact = { ...ITUNES_TRACK, trackId: 1700000010, trackName: 'ﾃｽﾄ曲', artistName: 'テスト 歌手' };
    const both = fakeFetch({ shazam: () => Response.json(HIT), lookup: lookupEmpty, search: () => Response.json({ resultCount: 2, results: [near, exact] }) });
    expect(await recognizeSong({ audio: audio(2) }, { fetchFn: both.fn, decode: decodeOk() })).toMatchObject({ itunesMatch: 'title-artist', itunes: { id: '1700000010' } });
    const onlyNear = fakeFetch({ shazam: () => Response.json(HIT), lookup: lookupEmpty, search: () => Response.json({ resultCount: 1, results: [near] }) });
    expect(await recognizeSong({ audio: audio(3) }, { fetchFn: onlyNear.fn, decode: decodeOk() })).toMatchObject({ found: true, itunesMatch: null, itunes: null });
  });

  test('a match with a large pitch or speed skew is checked against the next window', async () => {
    const { fn } = fakeFetch({ shazam: (n) => Response.json(n === 1 ? WEAK : HIT) });
    const out = await recognizeSong({ audio: audio(40) }, { fetchFn: fn, decode: decodeOk(30) });
    expect(out).toMatchObject({ found: true, shazam: { key: '900001' }, match: { clipOffsetSec: 12 } });
    expect(out.match?.uncertain).toBeUndefined();
    expect(out.message).toBeUndefined();
    expect(out.attempts).toEqual([{ offsetSec: 0, durationSec: 12, matched: true, uncertain: true }, { offsetSec: 12, durationSec: 12, matched: true }]);
  });

  test('when only a weak match is found it is returned as uncertain, with a warning', async () => {
    const { fn } = fakeFetch({ shazam: () => Response.json(WEAK), lookup: () => Response.json({ resultCount: 0, results: [] }) });
    const out = await recognizeSong({ audio: audio(41), offsetSec: 12 }, { fetchFn: fn, decode: decodeOk() });
    expect(out).toMatchObject({ found: true, shazam: { key: '800001' }, match: { clipOffsetSec: 12, uncertain: true, frequencySkew: -0.0051 } });
    expect(out.message).toContain('別の曲');
  });

  test('an iTunes failure keeps the match', async () => {
    const { fn } = fakeFetch({ shazam: () => Response.json(HIT), lookup: () => new Response('down', { status: 503 }) });
    expect(await recognizeSong({ audio: audio(4) }, { fetchFn: fn, decode: decodeOk() })).toMatchObject({ found: true, itunes: null, itunesMatch: null });
  });

  test('iTunes が Sora の側の混み合いで断られたら、itunes: null の当たりにせず投げ、共有のキャッシュに入れない', async () => {
    let busy = true;
    const lookup = () => {
      if (busy) throw egressBusyError();
      return Response.json({ resultCount: 1, results: [ITUNES_TRACK] });
    };
    const { fn } = fakeFetch({ shazam: () => Response.json(HIT), lookup });
    expect(await recognizeSong({ audio: audio(6), tenantId: 'name:a' }, { fetchFn: fn, decode: decodeOk() }).catch((e: unknown) => e)).toBeInstanceOf(ResourceBusyError);
    busy = false;
    expect(await recognizeSong({ audio: audio(6), tenantId: 'name:b' }, { fetchFn: fn, decode: decodeOk() })).toMatchObject({ found: true, itunes: { id: '1700000001' } });
  });

  test('caches by the audio bytes, offset and country; noCache skips it', async () => {
    const { fn, calls } = fakeFetch({ shazam: () => Response.json(HIT) });
    const first = await recognizeSong({ audio: audio(5), offsetSec: 5 }, { fetchFn: fn, decode: decodeOk() });
    expect(first.attempts).toEqual([{ offsetSec: 5, durationSec: 12, matched: true }]);
    expect((await recognizeSong({ audio: audio(5), offsetSec: 5 }, { fetchFn: fn, decode: decodeOk() })).cached).toBe(true);
    expect(shazamCallsOf(calls)).toBe(1);
    await recognizeSong({ audio: audio(5), offsetSec: 6 }, { fetchFn: fn, decode: decodeOk() });
    await recognizeSong({ audio: audio(5), offsetSec: 5, country: 'us' }, { fetchFn: fn, decode: decodeOk() });
    await recognizeSong({ audio: audio(5), offsetSec: 5, noCache: true }, { fetchFn: fn, decode: decodeOk() });
    expect(shazamCallsOf(calls)).toBe(4);
  });

  test('no match, not audio and too short are found:false with a reason', async () => {
    const { fn } = fakeFetch({});
    expect(await recognizeSong({ audio: audio(6) }, { fetchFn: fn, decode: decodeOk(30) })).toMatchObject({ found: false, reason: 'no-match', itunes: null, itunesMatch: null });
    const broken = async () => { throw new AudioDecodeError('EncodingError: Unable to decode audio data'); };
    expect(await recognizeSong({ audio: audio(7) }, { fetchFn: fn, decode: broken })).toMatchObject({ found: false, reason: 'not-audio' });
    expect(await recognizeSong({ audio: audio(8) }, { fetchFn: fn, decode: decodeOk(2) })).toMatchObject({ found: false, reason: 'too-short' });
    const html = { bytes: new Uint8Array([60]), contentType: 'text/html; charset=utf-8' };
    expect(await recognizeSong({ audio: html }, { fetchFn: fn, decode: decodeOk() })).toMatchObject({ found: false, reason: 'not-audio' });
  });

  test('音が長すぎる（長さの上限を超える）ときは、too-large で、長さの上限を分で示す。長さを確かめられない大きなファイルも too-large（上限の分は同じ文）', async () => {
    const { fn } = fakeFetch({});
    const tooLong = async () => { throw new AudioTooLongError(5400, 900); };
    const out = await recognizeSong({ audio: audio(60) }, { fetchFn: fn, decode: tooLong });
    expect(out).toMatchObject({ found: false, reason: 'too-large', itunes: null });
    expect(out.message).toContain('15 分');
    const unknown = async () => { throw new AudioTooLongError(undefined, 3600); };
    const out2 = await recognizeSong({ audio: audio(61) }, { fetchFn: fn, decode: unknown });
    expect(out2).toMatchObject({ found: false, reason: 'too-large' });
    expect(out2.message).toContain('確かめられない');
    expect(out2.message).toContain('4 MB');
    expect(out2.message).not.toContain('分まで');
  });

  test('a silent window is skipped, and only silence is too short', async () => {
    const { fn, calls } = fakeFetch({ shazam: () => Response.json(HIT) });
    const silentFirst = async (_b: Uint8Array, pick: (d: number) => number[]) => ({
      durationSec: 30, windows: pick(30).map((offsetSec, i) => ({ offsetSec, pcm: i === 0 ? new Int16Array(12 * 16000) : toneBursts(1000) })),
    });
    expect(await recognizeSong({ audio: audio(9) }, { fetchFn: fn, decode: silentFirst })).toMatchObject({ found: true, match: { clipOffsetSec: 12 } });
    const silence = async (_b: Uint8Array, pick: (d: number) => number[]) => ({ durationSec: 30, windows: pick(30).map((offsetSec) => ({ offsetSec, pcm: new Int16Array(12 * 16000) })) });
    expect(await recognizeSong({ audio: audio(10) }, { fetchFn: fn, decode: silence })).toMatchObject({ found: false, reason: 'too-short' });
    expect(shazamCallsOf(calls)).toBe(1);
  });

  test('Shazam refusals and outages are errors that name the status', async () => {
    let n = 20;
    for (const status of [403, 429, 503]) {
      const { fn } = fakeFetch({ shazam: () => new Response('no', { status }) });
      await expect(recognizeSong({ audio: audio(n++) }, { fetchFn: fn, decode: decodeOk() })).rejects.toThrow(`Shazam HTTP ${status}`);
    }
    const slow = (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as unknown as typeof fetch;
    await expect(recognizeSong({ audio: audio(n++) }, { fetchFn: slow, decode: decodeOk() })).rejects.toThrow('timed out');
  });

  test('needs a url or an upload, only http(s) urls, and a two-letter country', async () => {
    await expect(recognizeSong({})).rejects.toBeInstanceOf(SongRecognitionInputError);
    await expect(recognizeSong({ url: 'file:///etc/passwd' })).rejects.toBeInstanceOf(SongRecognitionInputError);
    await expect(recognizeSong({ audio: audio(30), country: 'japan' })).rejects.toBeInstanceOf(SongRecognitionInputError);
  });
});

describe('recognizeSignature', () => {
  const sig = (seconds = 12) => {
    const { uri, sampleMs } = signatureUri(toneBursts(1000, seconds));
    return { signature: uri.slice(DATA_URI_PREFIX.length), sampleMs };
  };

  test('sends the signature unchanged behind the data URI prefix, in one window, and links iTunes', async () => {
    const { fn, calls } = fakeFetch({ shazam: () => Response.json(HIT) });
    const input = sig(5);
    const out = await recognizeSignature(input, { fetchFn: fn });
    expect(out).toMatchObject({ found: true, itunesMatch: 'apple-id', itunes: { id: '1700000001' }, shazam: { key: '900001' }, match: { songOffsetSec: 61.25, clipOffsetSec: 0 } });
    expect(out.attempts).toEqual([{ offsetSec: 0, durationSec: 5, matched: true }]);
    expect(out).not.toHaveProperty('audio');
    const tag = calls.filter((c) => c.url.startsWith('https://amp.shazam.com/'));
    expect(tag).toHaveLength(1);
    expect(JSON.parse(String(tag[0].init?.body)).signature).toEqual({ uri: DATA_URI_PREFIX + input.signature, samplems: 5000 });
  });

  test('a weak match is returned as found and uncertain, with the warning', async () => {
    const { fn } = fakeFetch({ shazam: () => Response.json(WEAK), lookup: () => Response.json({ resultCount: 0, results: [] }) });
    const out = await recognizeSignature(sig(), { fetchFn: fn });
    expect(out).toMatchObject({ found: true, shazam: { key: '800001' }, match: { clipOffsetSec: 0, uncertain: true } });
    expect(out.attempts).toEqual([{ offsetSec: 0, durationSec: 12, matched: true, uncertain: true }]);
    expect(out.message).toContain('別の曲');
  });

  test('no match is found:false no-match with the one attempt and no audio', async () => {
    const { fn } = fakeFetch({});
    const out = await recognizeSignature(sig(), { fetchFn: fn });
    expect(out).toMatchObject({ found: false, reason: 'no-match', itunes: null, itunesMatch: null });
    expect(out.attempts).toEqual([{ offsetSec: 0, durationSec: 12, matched: false }]);
    expect(out).not.toHaveProperty('audio');
  });

  test('an iTunes failure after a match is an upstream error, not a match without iTunes', async () => {
    const down = (status: number) => () => new Response('no', { status });
    const timedOut = () => { throw new DOMException('timed out', 'TimeoutError'); };
    const empty = () => Response.json({ resultCount: 0, results: [] });
    for (const itunes of [{ lookup: down(403) }, { lookup: down(429) }, { lookup: timedOut }, { lookup: empty, search: down(503) }]) {
      const { fn } = fakeFetch({ shazam: () => Response.json(HIT), ...itunes });
      await expect(recognizeSignature(sig(), { fetchFn: fn })).rejects.toThrow('iTunes lookup failed');
    }
  });

  // 以前は、項目はあるのに 1 つも読めない iTunes の一覧（欄の名前の変化など）を、iTunes に無い曲（itunes: null）にしていた（8 回目の再監査 C F3）
  test('an iTunes list whose items cannot be read is an iTunes failure; an empty list is still "not on iTunes"', async () => {
    const renamed = () => Response.json({ resultCount: 1, results: [{ wrapperTypeV2: 'track', trackIdV2: 1700000001, trackNameV2: 't', artistNameV2: 'a' }] });
    const { fn } = fakeFetch({ shazam: () => Response.json(HIT), lookup: renamed, search: renamed });
    await expect(recognizeSignature(sig(), { fetchFn: fn })).rejects.toThrow('iTunes lookup failed');
    const { fn: none } = fakeFetch({ shazam: () => Response.json(HIT), lookup: () => Response.json({ resultCount: 0, results: [] }) });
    expect(await recognizeSignature(sig(), { fetchFn: none })).toMatchObject({ found: true, itunes: null, itunesMatch: null });
  });

  test('never caches nor merges requests for the same signature', async () => {
    const { fn, calls } = fakeFetch({ shazam: () => Response.json(HIT) });
    const input = sig();
    await Promise.all([recognizeSignature(input, { fetchFn: fn }), recognizeSignature(input, { fetchFn: fn })]);
    const again = await recognizeSignature(input, { fetchFn: fn });
    expect(again.cached).toBeUndefined();
    expect(shazamCallsOf(calls)).toBe(3);
  });

  test('a signature that is not one, or a bad country, is an input error and nothing is sent', async () => {
    const { fn, calls } = fakeFetch({ shazam: () => Response.json(HIT) });
    const { signature, sampleMs } = sig();
    const flipped = Buffer.from(signature, 'base64');
    flipped[flipped.length - 1] ^= 1;
    for (const bad of [
      { signature: 'not base64!', sampleMs },
      { signature: signature.slice(0, -1), sampleMs }, // base64 として往復しない
      { signature: Buffer.alloc(40).toString('base64'), sampleMs },
      { signature: flipped.toString('base64'), sampleMs },
      { signature, sampleMs: sampleMs - 1 },
      { signature, sampleMs, country: 'japan' },
    ]) {
      await expect(recognizeSignature(bad, { fetchFn: fn })).rejects.toBeInstanceOf(SongRecognitionInputError);
    }
    expect(calls).toHaveLength(0);
  });
});

describe('downloadAudio', () => {
  const via = (res: Response) => async () => ({ finalUrl: 'https://cdn.example/a.m4a', response: res });

  test('returns the bytes and the content type', async () => {
    const res = new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'audio/mp4' } });
    expect(await downloadAudio('https://cdn.example/a.m4a', via(res))).toEqual({ bytes: new Uint8Array([1, 2]), contentType: 'audio/mp4' });
  });

  test('an error page, an HTML page, a big file and a failed fetch are reasons, not errors', async () => {
    expect(await downloadAudio('https://x.example/a', via(new Response('gone', { status: 404 })))).toMatchObject({ reason: 'download-failed' });
    expect(await downloadAudio('https://x.example/a', via(new Response('<html>', { headers: { 'content-type': 'text/html' } })))).toMatchObject({ reason: 'not-audio' });
    expect(await downloadAudio('https://x.example/a', via(new Response(new Uint8Array(MAX_URL_BYTES + 1))))).toMatchObject({ reason: 'too-large' });
    expect(await downloadAudio('https://x.example/a', async () => { throw new Error('getaddrinfo ENOTFOUND x.example'); })).toMatchObject({ reason: 'download-failed' });
  });
});

describe('recognizeSong: 同じ音を同時に頼んだ別の利用者（single-flight は利用者ごと）', () => {
  // 同じ音の同時の要求は、1 つにまとめる。ただし、まとめるのは同じ利用者の中だけ。利用者をまたいでまとめると、
  // 先に頼んだ利用者がブラウザの枠を断られたとき（ResourceBusyError）、枠に余裕のある別の利用者にも、その断りが返る
  const distinctBytes = () => new Uint8Array(2048).map((_, i) => (i * 7 + Math.floor(Math.random() * 255)) & 255);
  const decodeThatRefuses = (seen: string[]) => (async (_bytes: Uint8Array, _pick: unknown, tenantId: string) => {
    seen.push(tenantId);
    if (tenantId === 'T') {
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new ResourceBusyError('ブラウザの枠の待ちが上限です', 'queue_timeout', 9, 'browser');
    }
    return { durationSec: 1, windows: [] }; // 枠があれば、短すぎる音として、普通に答えが返る
  }) as never;

  test('先に頼んだ利用者が断られても、同じ音を頼んだ別の利用者は、自分の枠で取り直して答えを受け取る', async () => {
    const bytes = distinctBytes();
    const seen: string[] = [];
    const decode = decodeThatRefuses(seen);
    const t = recognizeSong({ audio: { bytes, contentType: 'audio/mpeg' }, tenantId: 'T' }, { decode });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const u = recognizeSong({ audio: { bytes, contentType: 'audio/mpeg' }, tenantId: 'U' }, { decode });
    const [tr, ur] = await Promise.allSettled([t, u]);
    expect(tr.status).toBe('rejected');
    expect(ur.status).toBe('fulfilled');
    expect(seen.toSorted()).toEqual(['T', 'U']);
  });

  test('同じ利用者の同時の要求は、これまでどおり、1 つにまとめる（デコードは 1 回）', async () => {
    const bytes = distinctBytes();
    const seen: string[] = [];
    const decode = (async (_bytes: Uint8Array, _pick: unknown, tenantId: string) => {
      seen.push(tenantId);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { durationSec: 1, windows: [] };
    }) as never;
    await Promise.all([1, 2, 3].map(() => recognizeSong({ audio: { bytes, contentType: 'audio/mpeg' }, tenantId: 'T' }, { decode })));
    expect(seen).toEqual(['T']);
  });
});

describe('本文の上限（監査 15）', () => {
  test('Shazam の応答の読み込みが本文の予算で断られたら、「JSON でない」にせず、そのまま投げる（429）', async () => {
    const { ResourceBusyError } = await import('../errors.js');
    const busy = async () => new Response(new ReadableStream({
      start: (controller) => controller.error(new ResourceBusyError('読み込み中の本文の量が、この利用者の上限に達しています', 'memory_limit', 5, 'body')),
    }), { headers: { 'content-type': 'application/json' } });
    await expect(recognizeSong({ audio: audio(90) }, { fetchFn: busy as unknown as typeof fetch, decode: decodeOk() })).rejects.toBeInstanceOf(ResourceBusyError);
  });
});
