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

// noCache を受け取る入口（ast_calls の functionsTakingField）のうち、データの側の検査（data_cache_failure_sweep の noCache の回）が受け持つもの。
// ほかの入口は src/cache_failure_sweep.test.ts が受け持つ（どちらも、この表で分ける）
export const DATA_NO_CACHE_SCOPE: readonly string[] = [...DATA_CACHE_SWEEP_SCOPE, 'src/services/country_intel/'];
