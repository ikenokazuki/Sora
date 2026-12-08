// 取得の失敗をキャッシュに入れない検査（src/data_cache_failure_sweep.test.ts）が受け持つファイル（src からのパスの頭）。
// 検索・本文の取得・歌詞の側は、別の検査が受け持つ。どのキャッシュの書き込みも、どちらかの範囲に入る
export const DATA_CACHE_SWEEP_SCOPE: readonly string[] = [
  'src/services/gov.ts',
  'src/services/disaster.ts',
  'src/services/traffic.ts',
  'src/services/life.ts',
  'src/services/geocoding.ts',
  'src/services/tracking/',
  'src/services/country_intel/provider_registry.ts',
];
