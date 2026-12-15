import { getFromCache, setToCache, CACHE_TTL_DEFAULT } from '../cache.js';
import { DEFAULT_MAX_BODY_BYTES, readJsonWithLimit } from '../net/safe_transport.js';

export interface MusicItem {
  id: string;
  type: 'song' | 'album' | 'artist';
  title: string;
  artist: string;
  artistId?: number;     // iTunes のアーティスト ID
  album?: string;
  artwork?: {
    thumbnail?: string; // 100x100
    highRes?: string;   // 600x600
  };
  previewUrl?: string;  // 30秒試聴音源 URL
  releaseDate?: string; // ISO 8601
  genre?: string;
  trackNumber?: number;
  trackTimeMillis?: number;
  url?: string;         // Apple Music / iTunes Web リンク
}

export interface MusicSearchResult {
  query: string;
  country: string;
  entity: string;
  attribute?: string;
  count: number;
  items: MusicItem[];
  source: 'itunes';
}

/** iTunes の 1 件を読めるか（曲・アルバム・アーティストの名前のどれかがある）。欄の名前が変わった項目は読めない */
export function isReadableItunesItem(r: unknown): boolean {
  const o = (typeof r === 'object' && r !== null ? r : {}) as Record<string, unknown>;
  return [o.trackName, o.collectionName, o.artistName].some((v) => typeof v === 'string' && v.trim() !== '');
}

/** iTunes Search / Lookup API の 1 件を MusicItem にする（検索と、Shazam の曲の lookup で共用）。 */
export function toMusicItem(r: any, entity: string): MusicItem {
  const isSong = r.wrapperType === 'track' || r.kind === 'song';
  const isAlbum = r.wrapperType === 'collection' || entity === 'album';

  const thumb = r.artworkUrl100 || r.artworkUrl60;
  const highRes = thumb ? thumb.replace(/\/\d+x\d+bb\./, '/600x600bb.') : undefined;

  return {
    id: String(r.trackId || r.collectionId || r.artistId || ''),
    type: isSong ? 'song' : isAlbum ? 'album' : 'artist',
    title: r.trackName || r.collectionName || r.artistName || 'Unknown Title',
    artist: r.artistName || 'Unknown Artist',
    artistId: typeof r.artistId === 'number' ? r.artistId : undefined,
    album: r.collectionName || undefined,
    artwork: thumb ? { thumbnail: thumb, highRes } : undefined,
    previewUrl: r.previewUrl || undefined,
    releaseDate: r.releaseDate || undefined,
    genre: r.primaryGenreName || undefined,
    trackNumber: typeof r.trackNumber === 'number' ? r.trackNumber : undefined,
    trackTimeMillis: typeof r.trackTimeMillis === 'number' ? r.trackTimeMillis : undefined,
    url: r.trackViewUrl || r.collectionViewUrl || r.artistViewUrl || undefined,
  };
}

/** iTunes Search API による音楽・アルバム・アーティストメタデータ検索 (汎用) */
export async function searchMusic(options: {
  query: string;
  country?: string;
  entity?: 'song' | 'album' | 'musicArtist';
  attribute?: 'songTerm' | 'artistTerm' | 'albumTerm';
  limit?: number;
  noCache?: boolean;
}): Promise<MusicSearchResult> {
  const query = options.query?.trim();
  if (!query) {
    throw new Error('query is required for music search');
  }

  const country = options.country || 'jp';
  const entity = options.entity || 'song';
  const attribute = options.attribute?.trim();
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);

  // 検索語と国は自由な文字列なので、項目は JSON の配列にする
  const cacheKey = `music:v2:${JSON.stringify([query, country, entity, attribute || 'all', limit])}`;
  if (!options.noCache) {
    const cached = getFromCache<MusicSearchResult>(cacheKey);
    if (cached) return cached;
  }

  let itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&country=${encodeURIComponent(country)}&entity=${encodeURIComponent(entity)}&limit=${limit}`;
  if (attribute) {
    itunesUrl += `&attribute=${encodeURIComponent(attribute)}`;
  }

  const res = await fetch(itunesUrl, {
    headers: { 'User-Agent': 'Sora-Music-Metadata-Fetcher/1.0' },
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    throw new Error(`iTunes Search API failed (HTTP ${res.status}): ${itunesUrl}`);
  }

  const data = await readJsonWithLimit(res, DEFAULT_MAX_BODY_BYTES, { timeoutMs: 8000 }) as any;
  // 結果の一覧の無い応答（保守・エラーの知らせ）は、0 件の答えにせず失敗にする（30 分キャッシュしない）
  if (!Array.isArray(data?.results)) throw new Error(`iTunes Search API answered without a result list: ${itunesUrl}`);
  const rawResults = data.results;
  // 項目はあるのに 1 つも読めない一覧（欄の名前の変化など）も、名前の無い項目（Unknown Title）の答えにせず失敗にする（本当の 0 件は 0 件のまま）
  if (rawResults.length > 0 && !rawResults.some(isReadableItunesItem)) throw new Error(`iTunes Search API answered a list without a readable item: ${itunesUrl}`);

  const items: MusicItem[] = rawResults.map((r: any) => toMusicItem(r, entity));

  const result: MusicSearchResult = {
    query,
    country,
    entity,
    ...(attribute ? { attribute } : {}),
    count: items.length,
    items,
    source: 'itunes',
  };

  if (!options.noCache) {
    setToCache(cacheKey, result, CACHE_TTL_DEFAULT);
  }

  return result;
}

/** 曲名指定での楽曲メタデータ検索 (iTunes attribute=songTerm) */
export async function searchSong(options: {
  query: string;
  country?: string;
  limit?: number;
  noCache?: boolean;
}): Promise<MusicSearchResult> {
  return searchMusic({
    ...options,
    entity: 'song',
    attribute: 'songTerm',
  });
}

/** アーティスト名指定での音楽メタデータ検索 (iTunes attribute=artistTerm または entity=musicArtist) */
export async function searchArtist(options: {
  query: string;
  country?: string;
  entity?: 'song' | 'album' | 'musicArtist';
  limit?: number;
  noCache?: boolean;
}): Promise<MusicSearchResult> {
  const entity = options.entity || 'song';
  return searchMusic({
    ...options,
    entity,
    ...(entity !== 'musicArtist' ? { attribute: 'artistTerm' } : {}),
  });
}

