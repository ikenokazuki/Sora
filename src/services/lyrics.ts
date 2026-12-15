import type { z } from 'zod';
import { ResourceBusyError } from '../errors.js';
import { currentCaller } from '../security/caller.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit } from '../net/safe_transport.js';
import { cacheKeyDigest, getFromCache, runWithSingleFlight, setToCache } from '../cache.js';
import { SORA_VERSION, type LyricsResultSchema } from '../types.js';
import { findAwaLyrics, type AwaDeps, type AwaOutcome } from './lyrics_awa.js';
import { findLinkcoreLyrics, matchesArtist, normalizeName, type LinkcoreDeps, type LinkcoreOutcome } from './lyrics_linkcore.js';

/**
 * 歌詞全文の取得（モジュール 'lyrics'。SORA_MODULES に名前を挙げたときだけ使える、自己責任の機能）。
 * 歌手名と曲名から、LRCLIB（利用者投稿の歌詞データベース。API キー不要）を引き、無ければ AWA、それでも無ければ TuneCore Japan の LinkCore を引く。
 * 順番は効率で決めた。LRCLIB は Web 検索を使わず速い。AWA は検索 1 回とページ 1〜2 枚で済み、収録も広い（君と見るそらは 18/18。TuneCore は 10/18）。
 * TuneCore は複数のリリースページをたどるので遅い。AWA で見つかれば TuneCore の検索自体をしない。
 */

export type LyricsResult = z.infer<typeof LyricsResultSchema>;
type Candidate = LyricsResult['candidates'][number];

export interface LyricsOptions { title: string; artist?: string; noCache?: boolean }
export interface LyricsDeps {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  awa?: AwaDeps;
  linkcore?: LinkcoreDeps;
}

export const LYRICS_NOTICE = '歌詞は著作物です。個人利用の範囲で使い、再配布・公開はしないでください。取得元は利用者や権利者が登録したデータで、内容の正確さは保証されません。';

const LRCLIB_SEARCH = 'https://lrclib.net/api/search';
const LRCLIB_RETRY_STATUS = new Set([429, 502, 503, 504]);
const LRCLIB_TIMEOUT_MS = 8000;
const RETRY_AFTER_CAP_S = 5;
const MAX_CANDIDATES = 10;
const MAX_LRCLIB_CANDIDATES = 5;

/** LRCLIB の応答のうち使う項目だけ。`lyricsfile`・`syncedLyrics` などは受け取っても返さない。 */
export interface LrclibRecord {
  id: number;
  trackName: string;
  artistName: string;
  albumName?: string;
  instrumental?: boolean;
  plainLyrics?: string | null;
}

/** 記録として読めるか（曲名と、歌詞の欄がある。歌詞の無い記録の欄は null）。欄の名前が変わった記録は読めない */
const isReadableRecord = (r: unknown): boolean => typeof r === 'object' && r !== null && typeof (r as LrclibRecord).trackName === 'string' && 'plainLyrics' in r;
const hasText = (r: LrclibRecord) => !r.instrumental && !!r.trackName && (r.plainLyrics ?? '').trim() !== '';
const body = (r: LrclibRecord) => (r.plainLyrics ?? '').replace(/\r\n?/g, '\n').trim();
const candidateOf = (r: LrclibRecord): Candidate => ({ title: r.trackName, artist: r.artistName, ...(r.albumName ? { album: r.albumName } : {}) });
const pairKey = (r: LrclibRecord) => `${normalizeName(r.trackName)}\u0000${normalizeName(r.artistName)}`;

/**
 * LRCLIB の検索結果から 1 件を選ぶ。曲名の完全一致、前方一致の順（曲名が空なら、何にも一致しない）。
 * 歌手の指定があれば、包含一致で絞る（3 文字以下の名前は完全一致。matchesArtist）。
 * 同じ曲の重複登録は本文ごとにまとめ、最も多く登録された本文を採る（同数なら長い方）。
 * ponytail: 多数決だけ。誤登録が多数派の曲では誤る。
 */
export function pickLrclibRecord(records: LrclibRecord[], title: string, artist?: string): { chosen?: LrclibRecord; candidates: Candidate[] } {
  const pool = records.filter(hasText);
  const want = normalizeName(title);
  if (want === '') return { candidates: [] }; // 空の曲名は、前方一致で全件に当たってしまう
  const artistOk = (r: LrclibRecord) => !artist || matchesArtist(artist, r.artistName);
  const exact = pool.filter((r) => artistOk(r) && normalizeName(r.trackName) === want);
  const group = exact.length > 0 ? exact : pool.filter((r) => artistOk(r) && normalizeName(r.trackName).startsWith(want));

  let chosen: LrclibRecord | undefined;
  if (group.length > 0) {
    const bodies = new Map<string, LrclibRecord[]>();
    for (const r of group) {
      const k = body(r).replace(/\s+/g, '');
      bodies.set(k, [...(bodies.get(k) ?? []), r]);
    }
    chosen = [...bodies.values()].sort((a, b) => b.length - a.length || body(b[0]).length - body(a[0]).length)[0][0];
  }

  const seen = new Set(chosen ? [pairKey(chosen)] : []);
  const candidates: Candidate[] = [];
  for (const r of pool) {
    if (candidates.length >= MAX_LRCLIB_CANDIDATES) break;
    if (seen.has(pairKey(r))) continue;
    seen.add(pairKey(r));
    candidates.push(candidateOf(r));
  }
  return { chosen, candidates };
}

const retryWaitMs = (res: Response): number => {
  const seconds = Number(res.headers.get('retry-after'));
  const base = Number.isFinite(seconds) && seconds > 0 ? seconds : 1;
  return Math.min(base, RETRY_AFTER_CAP_S) * 1000 * (1 + Math.random() * 0.3); // 公式の求めどおり Retry-After を守り、揺らぎを足す
};

async function lrclibSearch(params: Record<string, string>, fetchFn: typeof fetch, sleep: (ms: number) => Promise<void>): Promise<LrclibRecord[]> {
  const url = `${LRCLIB_SEARCH}?${new URLSearchParams(params)}`;
  const headers = { 'User-Agent': `Sora/${SORA_VERSION} (+https://github.com/ikenokazuki/Sora)` }; // LRCLIB は名前・版・URL の明示を求める
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(LRCLIB_TIMEOUT_MS) });
    if (res.ok) {
      const data = await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: LRCLIB_TIMEOUT_MS });
      // 配列でない応答（保守・エラーの知らせ）は、0 件にせず失敗にする（見つからない答えをキャッシュしない）
      if (!Array.isArray(data)) throw new Error('LRCLIB answered without a result list');
      // 記録はあるのに 1 つも読めない一覧（欄の名前の変化など）も、見つからない答えにせず失敗にする（本当の 0 件は 0 件のまま）
      if (data.length > 0 && !data.some(isReadableRecord)) throw new Error('LRCLIB answered a list without a readable record');
      return data as LrclibRecord[];
    }
    if (attempt === 0 && LRCLIB_RETRY_STATUS.has(res.status)) {
      await sleep(retryWaitMs(res));
      continue;
    }
    throw new Error(`LRCLIB HTTP ${res.status}`);
  }
}

async function searchLrclib(title: string, artist: string | undefined, fetchFn: typeof fetch, sleep: (ms: number) => Promise<void>) {
  let records = await lrclibSearch(artist ? { track_name: title, artist_name: artist } : { q: title }, fetchFn, sleep);
  // `q` は構造化パラメータより優先される仕様なので、最初は使わず、0 件のときだけ試す
  if (records.length === 0 && artist) records = await lrclibSearch({ q: `${artist} ${title}` }, fetchFn, sleep);
  return pickLrclibRecord(records, title, artist);
}

/** down は、歌詞を持っていたかもしれない取得元のどれかが使えなかったこと（見つからない答えを、キャッシュしない） */
async function lookup(title: string, artist: string | undefined, deps: LyricsDeps, noCache: boolean): Promise<{ result: LyricsResult; down: boolean }> {
  const fetchFn = deps.fetchFn ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let candidates: Candidate[] = [];
  let lrclibDown = false;

  try {
    const picked = await searchLrclib(title, artist, fetchFn, sleep);
    if (picked.chosen) {
      const r = picked.chosen;
      return {
        result: {
          found: true,
          track: candidateOf(r),
          lyrics: body(r),
          source: 'lrclib',
          sourceUrl: `https://lrclib.net/api/get/${r.id}`,
          candidates: picked.candidates,
          notice: LYRICS_NOTICE,
        },
        down: false,
      };
    }
    candidates = picked.candidates;
  } catch (err) {
    if (err instanceof ResourceBusyError) throw err; // Sora の側の混み合い（本文の予算・Web 検索の予算など）は、取得元の失敗にしない（REST は 429）
    lrclibDown = true; // 2 回失敗しても TuneCore を試す
  }

  if (!artist) return { result: { found: false, reason: lrclibDown ? 'search-unavailable' : 'no-match', candidates, notice: LYRICS_NOTICE }, down: lrclibDown };

  // AWA と TuneCore は、どちらも Web 検索（Yahoo）で入口を見つける。検索が使えなければ、もう一方も引かない
  const sources: Array<{ source: 'awa' | 'tunecore'; run: () => Promise<AwaOutcome | LinkcoreOutcome> }> = [
    { source: 'awa', run: () => findAwaLyrics(artist, title, deps.awa, { noCache }) },
    { source: 'tunecore', run: () => findLinkcoreLyrics(artist, title, deps.linkcore, { noCache }) },
  ];
  let unregistered: Candidate | undefined;
  let down = lrclibDown;
  for (const { source, run } of sources) {
    let out: AwaOutcome | LinkcoreOutcome;
    try {
      out = await run();
    } catch (err) {
      if (err instanceof ResourceBusyError) throw err;
      down = true; // ページを読めなかった取得元は飛ばして、次へ進む
      continue;
    }
    if (out.status === 'found' && out.track && out.lyrics) {
      return { result: { found: true, track: out.track, lyrics: out.lyrics, source, sourceUrl: out.sourceUrl, candidates: [], notice: LYRICS_NOTICE }, down: false };
    }
    if (out.status === 'no-lyrics-registered') unregistered ??= out.track;
    if (out.status === 'search-unavailable') {
      down = true;
      break;
    }
    candidates = [...candidates, ...out.candidates.map((t) => ({ title: t, artist }))];
  }
  const merged = [...new Map(candidates.map((c) => [`${normalizeName(c.title)}\u0000${normalizeName(c.artist)}`, c])).values()].slice(0, MAX_CANDIDATES);
  if (unregistered) return { result: { found: false, reason: 'no-lyrics-registered', track: unregistered, candidates: merged, notice: LYRICS_NOTICE }, down };
  return { result: { found: false, reason: down ? 'search-unavailable' : 'no-match', candidates: merged, notice: LYRICS_NOTICE }, down };
}

export async function getLyrics(options: LyricsOptions, deps: LyricsDeps = {}): Promise<LyricsResult> {
  const title = options.title.trim();
  const artist = options.artist?.trim() || undefined;
  if (!title) throw new Error('title is required for lyrics');

  const key = `lyrics:v2:${cacheKeyDigest<LyricsOptions, 'noCache'>({ title: normalizeName(title), artist: artist ? normalizeName(artist) : null })}`;
  if (!options.noCache) {
    const cached = getFromCache<LyricsResult>(key);
    if (cached) return cached;
  }
  // 取得をまとめるのは、利用者ごと（まとめると、取得が先頭の利用者の Yahoo の予算・順番で動き、その断りが、同じ曲を同時に頼んだ別の利用者に返る）。キャッシュ（key）は共有。
  // noCache の呼び出しは、中のキャッシュを読む呼び出しとまとめない（x_detail と同じ）
  const { result, down } = await runWithSingleFlight(`${key}:${currentCaller()}${options.noCache ? ':nocache' : ''}`, () => lookup(title, artist, deps, options.noCache === true));
  // 取得元のどれかが使えなかったときの見つからない答え（search-unavailable・no-lyrics-registered）は、次の呼び出しで取り直せるようにキャッシュしない
  if (!options.noCache && (result.found || !down)) setToCache(key, result);
  return result;
}
