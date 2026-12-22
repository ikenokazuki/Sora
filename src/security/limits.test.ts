import { describe, expect, test } from 'bun:test';
import { checkEnv } from '../config.js';
import { isolationLevel, limits, STANDARD_LIMITS, STRICT_LIMITS } from './limits.js';

/**
 * 増幅の上限（設計 6。穴 11・21・23・24・26）の値。水準（SORA_ISOLATION）で 2 組の組み込みの値を切り替える。
 * standard（既定）: ユーザーが 1 人か、互いに信頼できる少数。今までの使い方を止めない緩い値（異常な入力だけを止める）。
 * strict: 互いに信頼できない利用者に公開する共有のサービス。設計書の値。
 */

describe('isolationLevel', () => {
  test('未設定は standard。strict を設定すると strict（大文字小文字は問わない）', () => {
    expect(isolationLevel({})).toBe('standard');
    expect(isolationLevel({ SORA_ISOLATION: 'strict' })).toBe('strict');
    expect(isolationLevel({ SORA_ISOLATION: 'STRICT' })).toBe('strict');
    expect(isolationLevel({ SORA_ISOLATION: 'standard' })).toBe('standard');
  });

  test('空・空白だけは、未設定と同じ standard。前後の空白は取り除く（strict の前後の空白は strict）', () => {
    expect(isolationLevel({ SORA_ISOLATION: '' })).toBe('standard');
    expect(isolationLevel({ SORA_ISOLATION: '   ' })).toBe('standard');
    expect(isolationLevel({ SORA_ISOLATION: ' strict ' })).toBe('strict');
  });

  test('書き方の誤り（strcit などの打ち間違い）は、緩い側の standard にせず、エラーにする（起動の検査を通らない経路でも）', () => {
    for (const typo of ['strcit', 'paranoid', 'stricter', 'on', '1']) {
      expect(() => isolationLevel({ SORA_ISOLATION: typo }), typo).toThrow(/SORA_ISOLATION の値/);
      expect(() => limits({ SORA_ISOLATION: typo }), typo).toThrow(/正しい形: standard・strict/);
    }
  });

  test('起動の検査（checkEnv）も、同じ文で errors にする（起動を止める）。正しい値・未設定では出さない', () => {
    const { errors } = checkEnv({ SORA_ISOLATION: 'strcit' });
    expect(errors).toContain('SORA_ISOLATION の値（"strcit"）は不正です。正しい形: standard・strict のどれか');
    expect(checkEnv({ SORA_ISOLATION: 'strict' }).errors.filter((e) => e.includes('SORA_ISOLATION'))).toEqual([]);
    expect(checkEnv({}).errors.filter((e) => e.includes('SORA_ISOLATION'))).toEqual([]);
  });
});

describe('limits', () => {
  test('水準に応じた値の組を返す', () => {
    expect(limits({})).toBe(STANDARD_LIMITS);
    expect(limits({ SORA_ISOLATION: 'strict' })).toBe(STRICT_LIMITS);
  });

  test('strict の値は、設計書の値（未決 7）', () => {
    expect(STRICT_LIMITS).toMatchObject({
      sitemapRobotsLines: 5,
      sitemapChildren: 20,
      sitemapBytes: 10 * 1024 * 1024,
      mapDeadlineMs: 30_000,
      patternCount: 20,
      selectorCount: 20,
    });
  });

  test('ブラウザの枠の値（待つ数・待ち時間・tenant の割合）: strict は設計の値、standard は緩い値。割合は 1〜100 のパーセント', () => {
    expect(STRICT_LIMITS).toMatchObject({ browserQueuePerTenant: 10, browserQueueTotal: 100, browserQueueWaitMs: 60_000, browserTenantSharePercent: 50 });
    expect(STANDARD_LIMITS).toMatchObject({ browserQueuePerTenant: 100, browserQueueTotal: 500, browserQueueWaitMs: 600_000, browserTenantSharePercent: 100 });
    for (const table of [STANDARD_LIMITS, STRICT_LIMITS]) {
      expect(table.browserTenantSharePercent).toBeGreaterThanOrEqual(1);
      expect(table.browserTenantSharePercent).toBeLessThanOrEqual(100);
      // 1 人の待ちが、全体の待ちを超える値にはしない（超えても全体の上限が先に効くだけで、意味がない）
      expect(table.browserQueuePerTenant).toBeLessThanOrEqual(table.browserQueueTotal);
    }
  });

  test('browser_action の値（件数・待ち・間隔・文字数・遷移の待ち・全体の時間・抽出の文字数）: strict は設計の値、standard は緩い値', () => {
    expect(STRICT_LIMITS).toMatchObject({
      browserActionCount: 20,
      browserActionWaitMs: 15_000,
      browserActionDelayMs: 2_000,
      browserActionTextLength: 10_000,
      browserActionTimeoutMs: 60_000,
      browserActionTotalMs: 120_000,
      browserExtractChars: 100_000,
    });
    expect(STANDARD_LIMITS).toMatchObject({
      browserActionCount: 100,
      browserActionWaitMs: 120_000,
      browserActionDelayMs: 10_000,
      browserActionTextLength: 100_000,
      browserActionTimeoutMs: 180_000,
      browserActionTotalMs: 600_000,
      browserExtractChars: 1_000_000,
    });
    for (const table of [STANDARD_LIMITS, STRICT_LIMITS]) {
      // 1 回の待ちや遷移の待ちが、全体の時間を超える値にはしない（超えても、全体の時間が先に効くだけで、意味がない）
      expect(table.browserActionWaitMs).toBeLessThanOrEqual(table.browserActionTotalMs);
      expect(table.browserActionTimeoutMs).toBeLessThanOrEqual(table.browserActionTotalMs);
    }
  });

  test('ブラウザセッションの数の値（利用者ごと・全体）: strict は利用者ごとに 5・全体 20、standard は利用者ごとも全体と同じ 20（利用者が 1 人なら、今までと同じ）', () => {
    expect(STRICT_LIMITS).toMatchObject({ browserSessionsPerTenant: 5, browserSessionsTotal: 20 });
    expect(STANDARD_LIMITS).toMatchObject({ browserSessionsPerTenant: 20, browserSessionsTotal: 20 });
    for (const table of [STANDARD_LIMITS, STRICT_LIMITS]) {
      // 1 人の上限が、全体を超える値にはしない（超えても、全体の上限が先に効くだけで、意味がない）
      expect(table.browserSessionsPerTenant).toBeLessThanOrEqual(table.browserSessionsTotal);
    }
  });

  test('ブラウザセッションの最長の時間（作成から。使い続けても延びない）: strict は 1 時間、standard は 24 時間', () => {
    expect(STRICT_LIMITS.browserSessionMaxMs).toBe(3_600_000);
    expect(STANDARD_LIMITS.browserSessionMaxMs).toBe(86_400_000);
  });

  test('tenant ごとのブラウザのプロセス: strict は最大 4 つで、全部が使用中なら 5 秒まで空くのを待ち、使われない 1 分で閉じる。standard は 0（全員で 1 つの共有プロセス。今までどおり）', () => {
    expect(STRICT_LIMITS).toMatchObject({ browserProcessMax: 4, browserProcessWaitMs: 5_000, browserProcessIdleMs: 60_000 });
    expect(STANDARD_LIMITS).toMatchObject({ browserProcessMax: 0, browserProcessWaitMs: 0, browserProcessIdleMs: 300_000 });
  });

  test('ウォッチ: 1 人の登録数は strict が 50 件、standard が 1000 件。同じウォッチの確認の最小の間隔は strict が 15 分、standard は無し（0）', () => {
    expect(STRICT_LIMITS).toMatchObject({ watchTargetsPerTenant: 50, watchMinIntervalMs: 900_000 });
    expect(STANDARD_LIMITS).toMatchObject({ watchTargetsPerTenant: 1000, watchMinIntervalMs: 0 });
  });

  test('キャッシュ（5e-1）: SQLite は strict が 5,000 行・128 MiB、standard が 20,000 行・512 MiB。メモリは strict が 64 MiB、standard が 256 MiB', () => {
    expect(STRICT_LIMITS).toMatchObject({ cacheDbMaxRows: 5_000, cacheDbMaxBytes: 128 * 1024 * 1024, cacheMemoryMaxBytes: 64 * 1024 * 1024 });
    expect(STANDARD_LIMITS).toMatchObject({ cacheDbMaxRows: 20_000, cacheDbMaxBytes: 512 * 1024 * 1024, cacheMemoryMaxBytes: 256 * 1024 * 1024 });
  });

  test('保存した Cookie・localStorage（5e-2）: 1 行の大きさは strict が 128 KiB、standard が 256 KiB。1 人あたりの行数は strict が 100、standard が 5,000。期間は strict が 14 日、standard が 90 日', () => {
    expect(STRICT_LIMITS).toMatchObject({ savedStateMaxBytes: 128 * 1024, savedStateRowsPerTenant: 100, savedStateMaxAgeMs: 14 * 86_400_000 });
    expect(STANDARD_LIMITS).toMatchObject({ savedStateMaxBytes: 256 * 1024, savedStateRowsPerTenant: 5000, savedStateMaxAgeMs: 90 * 86_400_000 });
  });

  test('ホスト名ごとの Map（5e-3）: 件数は strict が 2,000、standard が 10,000。ウォッチの履歴は、対象ごとに strict が 100、standard が 1,000', () => {
    expect(STRICT_LIMITS).toMatchObject({ hostMapMaxEntries: 2000 });
    expect(STANDARD_LIMITS).toMatchObject({ hostMapMaxEntries: 10_000 });
  });

  test('地名の検索（5f-1）: 待てる数は 1 人が strict 5・standard 100、全体が strict 30・standard 300。待ち時間は strict 20 秒・standard 120 秒。1 人の予算は strict が 1 分に 20 回、standard は無し（0）', () => {
    expect(STRICT_LIMITS).toMatchObject({ geocodeQueuePerTenant: 5, geocodeQueueTotal: 30, geocodeQueueWaitMs: 20_000, geocodeBudgetPerMinute: 20 });
    expect(STANDARD_LIMITS).toMatchObject({ geocodeQueuePerTenant: 100, geocodeQueueTotal: 300, geocodeQueueWaitMs: 120_000, geocodeBudgetPerMinute: 0 });
  });

  test('Yahoo（5f-2）: 順番を待てる数は 1 人が strict 5・standard 100、全体が strict 30・standard 300。待ち時間は strict 20 秒・standard 120 秒。1 人の予算は strict が 1 分に 60 回、standard は無し（0）', () => {
    expect(STRICT_LIMITS).toMatchObject({ yahooQueuePerTenant: 5, yahooQueueTotal: 30, yahooQueueWaitMs: 20_000, yahooBudgetPerMinute: 60 });
    expect(STANDARD_LIMITS).toMatchObject({ yahooQueuePerTenant: 100, yahooQueueTotal: 300, yahooQueueWaitMs: 120_000, yahooBudgetPerMinute: 0 });
  });

  test('国の情報の提供元（5f-3）: 順番を待てる数は 1 人が strict 30・standard 100、全体が strict 120・standard 300。待ち時間は strict 10 秒・standard 30 秒。1 人の予算は strict が 1 分に 120 回、standard は無し（0）。strict の 1 人の数は、1 回の報告が出す取得（SNS ありで 24 件）が通る大きさ', () => {
    expect(STRICT_LIMITS).toMatchObject({ countryIntelQueuePerTenant: 30, countryIntelQueueTotal: 120, countryIntelQueueWaitMs: 10_000, countryIntelBudgetPerMinute: 120 });
    expect(STANDARD_LIMITS).toMatchObject({ countryIntelQueuePerTenant: 100, countryIntelQueueTotal: 300, countryIntelQueueWaitMs: 30_000, countryIntelBudgetPerMinute: 0 });
    expect(STRICT_LIMITS.countryIntelQueuePerTenant).toBeGreaterThanOrEqual(24);
  });

  test('住所データの構築（5f-4）: 待てる構築は 1 人が strict 30・standard 100、全体が strict 120・standard 300。1 人の予算は strict が 1 分に 60 回、standard は無し（0）。1 回の問い合わせが頼む構築は最大 15 件（逆ジオコーディング: 全国の 3 件と、最大 4 市区町村 × 3 種）で、strict の 1 人の数は、その 2 回分', () => {
    expect(STRICT_LIMITS).toMatchObject({ addressQueuePerTenant: 30, addressQueueTotal: 120, addressBudgetPerMinute: 60 });
    expect(STANDARD_LIMITS).toMatchObject({ addressQueuePerTenant: 100, addressQueueTotal: 300, addressBudgetPerMinute: 0 });
    expect(STRICT_LIMITS.addressQueuePerTenant).toBeGreaterThanOrEqual(2 * 15);
  });

  test('重い処理（5g）: PDF は 1 回に読むページが strict 200・standard 1,000、1 回の解析の時間が strict 15 秒・standard 60 秒まで、順番を待つ解析が 1 人 strict 20・standard 50、全体 strict 80・standard 200、待ち時間 strict 30 秒・standard 60 秒。音声は、長さが strict 15 分・standard 1 時間まで', () => {
    expect(STRICT_LIMITS).toMatchObject({ pdfMaxPages: 200, pdfMaxParseMs: 15_000, pdfQueuePerTenant: 20, pdfQueueTotal: 80, pdfQueueWaitMs: 30_000, audioMaxDurationSec: 900 });
    expect(STANDARD_LIMITS).toMatchObject({ pdfMaxPages: 1000, pdfMaxParseMs: 60_000, pdfQueuePerTenant: 50, pdfQueueTotal: 200, pdfQueueWaitMs: 60_000, audioMaxDurationSec: 3600 });
    // 1 回の呼び出しが並列に頼む PDF の最大（search_deep・search_web の limit の上限）が、自分の分だけで断られずに通る大きさ
    expect(STRICT_LIMITS.pdfQueuePerTenant).toBeGreaterThanOrEqual(20);
  });

  test('PDF の解析の別プロセスのメモリ（RSS）の上限は strict 768 MB・standard 1,536 MB。実在の論文（最大 11MB）の 94〜154MB の数倍で、同時 2 件の最悪でも strict は約 1.5GB', () => {
    expect(STRICT_LIMITS.pdfMaxChildMemoryMb).toBe(768);
    expect(STANDARD_LIMITS.pdfMaxChildMemoryMb).toBe(1536);
    // 正当な PDF（実測の最大 154MB）が止まらない大きさ
    expect(STRICT_LIMITS.pdfMaxChildMemoryMb).toBeGreaterThanOrEqual(4 * 154);
  });

  test('HTML の変換の別プロセス: 1 件の時間は strict 30 秒・standard 60 秒、順番を待つ変換は 1 人 strict 30・standard 100、全体 strict 100・standard 400、待ち時間 strict 60 秒・standard 120 秒、1 人が同時に使える枠の割合は strict 50%・standard 100%', () => {
    expect(STRICT_LIMITS).toMatchObject({ convertMaxMs: 30_000, convertQueuePerTenant: 30, convertQueueTotal: 100, convertQueueWaitMs: 60_000, convertTenantSharePercent: 50 });
    expect(STANDARD_LIMITS).toMatchObject({ convertMaxMs: 60_000, convertQueuePerTenant: 100, convertQueueTotal: 400, convertQueueWaitMs: 120_000, convertTenantSharePercent: 100 });
    // 1 回の呼び出しが並列に読むページの最大（search_deep・search_web の limit の上限 20）と、ブラウザの描画の待ちの確認が、自分の分だけで断られずに通る大きさ
    expect(STRICT_LIMITS.convertQueuePerTenant).toBeGreaterThanOrEqual(20);
  });

  test('関税分類モデル: 順番を待つ分類は 1 人 strict 20・standard 50、全体 strict 80・standard 200、待ち時間 strict 30 秒・standard 60 秒、1 人が同時に使える枠の割合は strict 50%・standard 100%', () => {
    expect(STRICT_LIMITS).toMatchObject({ htsQueuePerTenant: 20, htsQueueTotal: 80, htsQueueWaitMs: 30_000, htsTenantSharePercent: 50 });
    expect(STANDARD_LIMITS).toMatchObject({ htsQueuePerTenant: 50, htsQueueTotal: 200, htsQueueWaitMs: 60_000, htsTenantSharePercent: 100 });
  });

  test('出口のゲートウェイで、1 人が同時に持てる接続の割合は strict 25%（全体 2,048 本のうち 512 本）・standard 100%（利用者ごとの上限なし）', () => {
    expect(STRICT_LIMITS.egressTenantSharePercent).toBe(25);
    expect(STANDARD_LIMITS.egressTenantSharePercent).toBe(100);
  });

  test('国の情報の提供元への取得の枠のうち、1 人が同時に持てる割合は strict 50%（4 枠のうち 2 つ。ブラウザ・PDF・変換の枠と同じ）・standard 100%', () => {
    expect(STRICT_LIMITS.countryIntelTenantSharePercent).toBe(50);
    expect(STANDARD_LIMITS.countryIntelTenantSharePercent).toBe(100);
  });

  test('静的な取得のセッションの池のうち、1 人が持てる数の割合は strict 25%（全体 50 個のうち 12 個。crawl の並行 10 本は通る）・standard 100%（利用者ごとの上限なし）', () => {
    expect(STRICT_LIMITS.staticSessionTenantSharePercent).toBe(25);
    expect(STANDARD_LIMITS.staticSessionTenantSharePercent).toBe(100);
  });

  test('MCP のセッションのうち、1 人が持てる数の割合は strict 10%（全体 100 個なら 10 個）・standard 100%（利用者ごとの上限なし）', () => {
    expect(STRICT_LIMITS.mcpSessionTenantSharePercent).toBe(10);
    expect(STANDARD_LIMITS.mcpSessionTenantSharePercent).toBe(100);
  });

  test('読み込み中の本文の量の、1 人分の上限は strict 64MB（最大の本文 30MB が 2 本読める）・standard 0（制限なし）', () => {
    expect(STRICT_LIMITS.bodyBytesPerTenantMb).toBe(64);
    expect(STANDARD_LIMITS.bodyBytesPerTenantMb).toBe(0);
  });

  // 最小の間隔は「下限」なので、standard（緩い）が小さい（0 = 無し）。ほかの値は、大きいほど緩い上限
  const LOWER_BOUNDS = ['watchMinIntervalMs'];
  // 0 が「制限なし」の上限（予算）。standard は 0（制限なし）か、strict 以上
  const ZERO_IS_NONE = ['geocodeBudgetPerMinute', 'yahooBudgetPerMinute', 'countryIntelBudgetPerMinute', 'addressBudgetPerMinute', 'bodyBytesPerTenantMb', 'authDailyLimit'];
  // 0 が「切り替えない」（tenant ごとのブラウザのプロセス。standard は 0 = 全員で 1 つの共有プロセス）。strict は正の数
  const ZERO_IS_OFF = ['browserProcessMax', 'browserProcessWaitMs'];

  test('すべての値は正の整数（下限の値は standard が 0 でもよい）。standard は strict より緩い（上限は同じか大きい、下限は同じか小さい）', () => {
    const keys = Object.keys(STRICT_LIMITS) as Array<keyof typeof STRICT_LIMITS>;
    expect(keys.toSorted()).toEqual((Object.keys(STANDARD_LIMITS) as Array<keyof typeof STANDARD_LIMITS>).toSorted());
    for (const key of keys) {
      const lowerBound = LOWER_BOUNDS.includes(key);
      const zeroIsNone = ZERO_IS_NONE.includes(key);
      const zeroIsOff = ZERO_IS_OFF.includes(key);
      expect(Number.isInteger(STRICT_LIMITS[key]) && STRICT_LIMITS[key] > 0, `strict.${key}`).toBe(true);
      expect(Number.isInteger(STANDARD_LIMITS[key]) && STANDARD_LIMITS[key] >= (lowerBound || zeroIsNone || zeroIsOff ? 0 : 1), `standard.${key}`).toBe(true);
      if (zeroIsOff) expect(STANDARD_LIMITS[key], key).toBe(0);
      else if (lowerBound) expect(STANDARD_LIMITS[key], key).toBeLessThanOrEqual(STRICT_LIMITS[key]);
      else if (zeroIsNone) expect(STANDARD_LIMITS[key] === 0 || STANDARD_LIMITS[key] >= STRICT_LIMITS[key], key).toBe(true);
      else expect(STANDARD_LIMITS[key], key).toBeGreaterThanOrEqual(STRICT_LIMITS[key]);
    }
  });

  test('値の組は書き換えられない（呼び出し側が、共有の値を壊さない）', () => {
    expect(Object.isFrozen(STANDARD_LIMITS)).toBe(true);
    expect(Object.isFrozen(STRICT_LIMITS)).toBe(true);
  });
});
