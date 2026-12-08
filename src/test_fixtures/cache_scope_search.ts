/**
 * 検索・取得・メディアの範囲のキャッシュへの書き込み（setToCache・setToTenantCache）を持つファイル（src からの相対パスの接頭辞）。
 * この範囲の書き込みは、src/cache_failure_sweep.test.ts が、上流の失敗のあとに失敗の結果を返し続けないことを確かめる。
 */
export const SEARCH_CACHE_SCOPE: readonly string[] = [
  'src/scraper.ts',
  'src/search_web_formats.ts',
  'src/yahoo_search_cache.ts',
  'src/services/youtube.ts',
  'src/services/yahoo.ts',
  'src/services/x_detail.ts',
  'src/services/song_recognition.ts',
  'src/services/music.ts',
  'src/services/lyrics.ts',
  'src/services/lyrics_linkcore.ts',
  'src/services/image_inspect.ts',
];
