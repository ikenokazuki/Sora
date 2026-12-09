import * as cheerio from 'cheerio';
import { getFromCache, setToCache } from '../cache.js';
import { ResourceBusyError } from '../errors.js';
import { fetchWithSafeRedirects } from '../http_fetcher.js';
import { DEFAULT_MAX_BODY_BYTES, readTextWithLimit } from '../net/safe_transport.js';
import { searchYahooWeb } from './yahoo.js';

/**
 * TuneCore Japan の LinkCore（linkco.re）から歌詞を引く。歌手名と曲名だけが入力で、URL は内部で組み立てる。
 *
 * 入口: `site:linkco.re` の Web 検索で、その歌手のリリースページを 1 件見つける。
 * 巡回: リリースページは同じ歌手の他のリリースへのリンクを載せているので、幅優先でたどって曲名を探す。
 * 歌詞が出るのは権利者が TuneCore に登録した曲だけ（著作権管理団体の管理曲は出ない）。歌詞ボタンが無ければ未登録として返す。
 */

const ID = '[A-Za-z0-9]{8}';
const RELEASE_LINK = new RegExp(`^https://linkco\\.re/(${ID})(?:[?#]|$)`);
const SEED_URL = new RegExp(`^https?://linkco\\.re/(${ID})(?:[/?#]|$)`);
const LYRICS_URL = new RegExp(`^https://linkco\\.re/${ID}/songs/\\d+/lyrics$`);
const MAX_RELEASES = 30;
const BUDGET_MS = 20_000;
const MAX_CANDIDATES = 10;
const RELEASE_TTL_MS = 24 * 60 * 60 * 1000;

export interface ReleaseTrack { name: string; artist: string; lyricsUrl: string | null }
export interface ReleasePage { artist: string; tracks: ReleaseTrack[]; siblings: string[] }

export interface LinkcoreOutcome {
  status: 'found' | 'no-lyrics-registered' | 'no-match' | 'search-unavailable';
  track?: { title: string; artist: string };
  lyrics?: string;
  sourceUrl?: string;
  /** 見つからないときの手がかり。巡回で分かった同じ歌手の曲名。 */
  candidates: string[];
}

export interface LinkcoreDeps {
  /** failed: 全部の経路が失敗した（searchYahooWeb の印。本当の 0 件ではない） */
  search?: (query: string) => Promise<{ items?: Array<{ url?: string; title?: string }>; throttled?: boolean; failed?: boolean }>;
  fetchPage?: (url: string) => Promise<string>;
}

/**
 * 曲名・歌手名の突き合わせ用に、全角半角・大小文字・空白と記号を畳む。
 * 記号だけの名前（「♪」「!!!」）は畳むと空になり、前方一致で何にでも当たり、キャッシュの鍵も別の名前と同じになる。
 * そのときは、記号と空白を除かずに、全角半角と大小文字だけそろえた名前（前後の空白は除く）を使う（空になるのは、元が空白だけのときだけ）。
 */
export function normalizeName(s: string): string {
  const folded = s.normalize('NFKC').toLowerCase();
  return folded.replace(/[\s\p{P}\p{S}]+/gu, '') || folded.trim();
}

/**
 * 正規化後に一致、または片方がもう片方を含む（「A feat. B」のような表記ゆれ）。
 * 3 文字以下の名前は含むだけでは別の名前に当たる（ai が mai に）ので、全体が同じときだけ一致とする。
 */
export function matchesArtist(wanted: string, found: string): boolean {
  const a = normalizeName(wanted);
  const b = normalizeName(found);
  if (a === '' || b === '') return false;
  if (Math.min([...a].length, [...b].length) <= 3) return a === b;
  return a === b || a.includes(b) || b.includes(a);
}

/** リリースのページを読む。曲の一覧（.trackList_block の曲名）が無いページ（保守の画面・形の変わったページ）は undefined（曲の無いリリースにしない） */
export function parseReleasePage(html: string, selfId: string): ReleasePage | undefined {
  const $ = cheerio.load(html);
  const artist = /\sby\s+(.+?)\s*\|\s*TuneCore Japan\s*$/.exec($('title').first().text())?.[1] ?? '';
  const tracks = $('.trackList_block').toArray().map((el): ReleaseTrack => {
    const block = $(el);
    const href = block.find('.lyrics_btn a').attr('href') ?? '';
    return {
      name: block.find('.list_song_title p').first().text().trim(),
      artist: block.find('.list_song_artistname').text().trim() || artist,
      lyricsUrl: LYRICS_URL.test(href) ? href : null,
    };
  }).filter((t) => t.name !== '');
  const siblings = [...new Set($('a[href]').toArray()
    .map((a) => RELEASE_LINK.exec($(a).attr('href') ?? '')?.[1])
    .filter((id): id is string => !!id && id !== selfId))];
  return tracks.length > 0 ? { artist, tracks, siblings } : undefined;
}

/**
 * 歌詞ページの `lyric_text` は 1 行が 1 つの `<p>`（空の `<p>` は空行）。`lyric_text` の無いページ（保守の画面など）と、
 * `lyric_text` に文があるのに `<p>` の行が無いページ（行の形が変わった）は undefined（歌詞の無い曲・空の歌詞にしない）
 */
export function parseLyricsPage(html: string): string | undefined {
  const $ = cheerio.load(html);
  const block = $('.lyric_text');
  const lines = block.find('p').toArray();
  if (block.length === 0 || (lines.length === 0 && block.text().trim() !== '')) return undefined;
  return lines.map((p) => $(p).text().trim()).join('\n').trim();
}

const quoteFree = (s: string) => s.replace(/["“”]/g, ' ').trim();

/** noCache: Web 検索の結果の覚えも読まない（get_lyrics の noCache） */
const defaultSearch = (noCache: boolean): NonNullable<LinkcoreDeps['search']> => (query) =>
  searchYahooWeb({ query, includeDomains: ['linkco.re'], disableFallback: true, noCache });

/** ページの、ヘッダーまでと、本文の読み込みの、それぞれの時間の上限（ミリ秒） */
const PAGE_TIMEOUT_MS = 10_000;

const defaultFetchPage = async (url: string): Promise<string> => {
  const { response } = await fetchWithSafeRedirects(url, PAGE_TIMEOUT_MS, 3);
  if (!response.ok) throw new Error(`LinkCore HTTP ${response.status}`);
  return readTextWithLimit(response, DEFAULT_MAX_BODY_BYTES, { timeoutMs: PAGE_TIMEOUT_MS });
};

/** 検索結果のうち、題名が「… by <歌手> | TuneCore Japan」で歌手が合う linkco.re のリリース ID。 */
async function findSeeds(artist: string, title: string, search: NonNullable<LinkcoreDeps['search']>): Promise<{ seeds: string[]; unavailable: boolean }> {
  const queries = [`"${quoteFree(artist)}" "${quoteFree(title)}" 歌詞`, `"${quoteFree(artist)}" 歌詞`];
  for (const query of queries) {
    let res: Awaited<ReturnType<typeof search>>;
    try {
      res = await search(query);
    } catch (err) {
      if (err instanceof ResourceBusyError) throw err; // Web 検索の順番・予算の断り（Sora の側）は、検索が使えないことにしない（REST は 429）
      return { seeds: [], unavailable: true };
    }
    if (res.throttled || res.failed) return { seeds: [], unavailable: true };
    const seeds = [...new Set((res.items ?? []).flatMap((item) => {
      const id = SEED_URL.exec(item.url ?? '')?.[1];
      const by = /\sby\s+(.+?)\s*\|\s*TuneCore Japan/.exec(item.title ?? '')?.[1];
      return id && by && matchesArtist(artist, by) ? [id] : [];
    }))];
    if (seeds.length > 0) return { seeds, unavailable: false };
  }
  return { seeds: [], unavailable: false };
}

/** noCache: キャッシュを読まず、書かない（get_lyrics の noCache） */
async function loadRelease(id: string, fetchPage: NonNullable<LinkcoreDeps['fetchPage']>, noCache: boolean): Promise<ReleasePage> {
  const key = `lyrics:linkcore:release:${id}`;
  const cached = noCache ? null : getFromCache<ReleasePage>(key);
  if (cached) return cached;
  const page = parseReleasePage(await fetchPage(`https://linkco.re/${id}?lang=ja`), id);
  if (!page) throw new Error('LinkCore release page has no track list'); // 読めなかったリリースとして数える（保存しない）
  if (!noCache) setToCache(key, page, RELEASE_TTL_MS); // 歌詞本文は入れない（題名・URL・リンクだけ）
  return page;
}

export async function findLinkcoreLyrics(artist: string, title: string, deps: LinkcoreDeps = {}, options: { noCache?: boolean } = {}): Promise<LinkcoreOutcome> {
  const search = deps.search ?? defaultSearch(options.noCache === true);
  const fetchPage = deps.fetchPage ?? defaultFetchPage;

  const { seeds, unavailable } = await findSeeds(artist, title, search);
  if (seeds.length === 0) return { status: unavailable ? 'search-unavailable' : 'no-match', candidates: [] };

  const want = normalizeName(title);
  const titles = new Set<string>();
  const visited = new Set<string>();
  const queue = [...seeds];
  const deadline = Date.now() + BUDGET_MS;
  // 読めなかったリリース（無いリリースの 404・410 は、曲を持たないので数えない）
  let unreadable = 0;
  // ponytail: 曲名が合った最初のトラックで打ち切る。別のリリースに歌詞付きの同名曲があっても探さない（探すと未登録の曲ごとに全リリースを巡回する）
  while (queue.length > 0 && visited.size < MAX_RELEASES && Date.now() < deadline) {
    const id = queue.shift() as string;
    if (visited.has(id)) continue;
    visited.add(id);
    let page: ReleasePage;
    try {
      page = await loadRelease(id, fetchPage, options.noCache === true);
    } catch (err) {
      if (err instanceof ResourceBusyError) throw err;
      if (!/\bHTTP 4(?:04|10)\b/.test(String((err as Error)?.message ?? err))) unreadable += 1;
      continue; // 読めないリリースは飛ばして続ける
    }
    for (const track of page.tracks) {
      if (!matchesArtist(artist, track.artist)) continue;
      titles.add(track.name);
      if (normalizeName(track.name) !== want) continue;
      const found = { title: track.name, artist: track.artist };
      if (!track.lyricsUrl) return { status: 'no-lyrics-registered', track: found, candidates: [] };
      const lyrics = parseLyricsPage(await fetchPage(`${track.lyricsUrl}?lang=ja`));
      if (lyrics === undefined) throw new Error('LinkCore lyrics page has no lyrics block'); // 取得元が使えなかった（呼んだ側は、この答えをキャッシュしない）
      if (lyrics === '') return { status: 'no-lyrics-registered', track: found, candidates: [] };
      return { status: 'found', track: found, lyrics, sourceUrl: track.lyricsUrl, candidates: [] };
    }
    for (const next of page.siblings) if (!visited.has(next) && !queue.includes(next)) queue.push(next);
  }
  // 曲を持っていたかもしれないリリースのページを読めなかったのは、見つからないのではなく、取得元が使えなかった（呼んだ側は、この答えをキャッシュしない）
  if (unreadable > 0) throw new Error('LinkCore release pages unreadable');
  // 時間の予算（BUDGET_MS）を使い切って、まだ読んでいないリリースが残った。取得元が遅いだけかもしれないので、見つからない答え（キャッシュされる）にしない。
  // 件数の上限（MAX_RELEASES）で止めたのは、毎回同じ答えになるので、これまでどおり no-match
  if (Date.now() >= deadline && queue.some((id) => !visited.has(id))) throw new Error('LinkCore crawl ran out of time');
  return { status: 'no-match', candidates: [...titles].slice(0, MAX_CANDIDATES) };
}
