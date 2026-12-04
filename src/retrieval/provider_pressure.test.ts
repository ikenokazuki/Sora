import { describe, expect, test } from 'bun:test';
import {
  ProviderPressureController,
  defaultYahooPressureOptions,
  getYahooQueryBudget,
  type ProviderPressureOptions,
} from './provider_pressure.js';

const opts = (): ProviderPressureOptions => ({
  minSpacingMs: 150,
  initialSpacingMs: 400,
  maxSpacingMs: 5000,
  increaseStepMs: 50,
  decreaseMultiplier: 2,
  circuitThreshold: 3,
  circuitCooldownMs: 15_000,
  windowMs: 30_000,
});

describe('provider pressure controller', () => {
  test('success slowly decreases spacing toward the floor', () => {
    const c = new ProviderPressureController(opts());
    expect(c.snapshot(0).spacingMs).toBe(400);
    c.onSuccess(10);
    expect(c.snapshot(10).spacingMs).toBe(350);
    for (let t = 20; t < 200; t += 10) c.onSuccess(t);
    expect(c.snapshot(200).spacingMs).toBe(150);
  });

  test('429 increases spacing geometrically up to the ceiling', () => {
    const c = new ProviderPressureController(opts());
    c.onRateLimit(undefined, 0);
    expect(c.snapshot(0).spacingMs).toBe(800);
    c.onRateLimit(undefined, 10);
    expect(c.snapshot(10).spacingMs).toBe(1600);
    for (let t = 20; t < 200; t += 10) c.onRateLimit(undefined, t);
    expect(c.snapshot(200).spacingMs).toBe(5000);
  });

  test('Retry-After updates cooldownUntil', () => {
    const c = new ProviderPressureController(opts());
    c.onRateLimit(2000, 1000);
    expect(c.snapshot(1000).cooldownUntil).toBe(3000);
    expect(c.canRequest(2000)).toBe(false);
    expect(c.canRequest(3000)).toBe(true);
  });

  test('old 429s leave the sliding window', () => {
    const c = new ProviderPressureController({ ...opts(), circuitThreshold: 99 });
    c.onRateLimit(undefined, 0);
    c.onRateLimit(undefined, 1000);
    expect(c.snapshot(2000).recentRateLimits).toBe(2);
    expect(c.snapshot(2000).level).toBe('high');
    // 窓を過ぎると 429 の数は消え、間隔（1600ms）は 429 の無い窓ごとに半分へ戻る（30 秒で 800ms = medium）。成功でも戻る
    expect(c.snapshot(40_000).recentRateLimits).toBe(0);
    expect(c.snapshot(40_000).level).toBe('medium');
    for (let t = 40_010; t < 41_000; t += 10) c.onSuccess(t);
    expect(c.snapshot(41_000).level).toBe('low');
  });

  // 以前は、間隔が成功でしか戻らず、429 が 3 回続くと、1 日何も来なくても high（候補 1 つ）のまま、戻るには成功が 51 回要った
  test('a quiet provider returns to the normal spacing without successes', () => {
    const c = new ProviderPressureController(opts());
    for (const t of [0, 100, 200]) c.onRateLimit(undefined, t); // 3200ms
    expect(c.snapshot(30_100).spacingMs).toBe(3200); // まだ 1 つの窓も過ぎていない
    expect(c.snapshot(30_200).spacingMs).toBe(1600);
    expect(c.snapshot(60_200).spacingMs).toBe(800);
    expect(c.snapshot(90_200).spacingMs).toBe(400); // 初めの間隔より下げない
    expect(c.snapshot(24 * 3600_000).spacingMs).toBe(400);
    expect(c.getLevel(24 * 3600_000)).toBe('high'); // 回路はまだ開いている（次の要求が試す）
    expect(c.canRequest(24 * 3600_000)).toBe(true);
    expect(c.getLevel(24 * 3600_000)).toBe('low');
    // 429 が来れば、静かな時間を数え直す
    c.onRateLimit(undefined, 24 * 3600_000);
    expect(c.snapshot(24 * 3600_000 + 29_999).spacingMs).toBe(800);
  });

  test('circuit opens at threshold and half-opens after cooldown', () => {
    const c = new ProviderPressureController(opts());
    c.onRateLimit(undefined, 0);
    c.onRateLimit(undefined, 100);
    expect(c.snapshot(100).circuit).toBe('closed');
    c.onRateLimit(undefined, 200);
    const opened = c.snapshot(200);
    expect(opened.circuit).toBe('open');
    expect(c.canRequest(300)).toBe(false);
    // Cooldown expiry admits exactly one probe.
    expect(c.canRequest(200 + 15_000)).toBe(true);
    expect(c.snapshot(200 + 15_000).circuit).toBe('half-open');
  });

  // 以前は、冷却期間のあと、半開きの間に呼んだ全員を通していた（試しの 1 件にならなかった）
  test('half-open lets exactly one probe through until it reports back', () => {
    const c = new ProviderPressureController(opts());
    for (const t of [0, 100, 200]) c.onRateLimit(undefined, t);
    const after = 200 + 15_000;
    expect([c.canRequest(after), c.canRequest(after), c.canRequest(after + 1)]).toEqual([true, false, false]);
    c.onSuccess(after + 2);
    expect(c.canRequest(after + 3)).toBe(true);
    expect(c.canRequest(after + 3)).toBe(true);
  });

  test('a half-open probe that never reports back admits the next probe after another cooldown', () => {
    const c = new ProviderPressureController(opts());
    for (const t of [0, 100, 200]) c.onRateLimit(undefined, t);
    const after = 200 + 15_000;
    expect(c.canRequest(after)).toBe(true); // the probe fails with a non-429 error: neither onSuccess nor onRateLimit
    expect(c.canRequest(after + 14_999)).toBe(false);
    expect(c.canRequest(after + 15_000)).toBe(true);
    expect(c.canRequest(after + 15_000)).toBe(false);
  });

  test('half-open success closes, half-open 429 reopens', () => {
    const c = new ProviderPressureController(opts());
    c.onRateLimit(undefined, 0);
    c.onRateLimit(undefined, 100);
    c.onRateLimit(undefined, 200);
    expect(c.canRequest(200 + 15_000)).toBe(true);
    c.onSuccess(200 + 15_000);
    expect(c.snapshot(200 + 15_000).circuit).toBe('closed');
    c.onRateLimit(undefined, 300 + 15_000);
    c.onRateLimit(undefined, 400 + 15_000);
    c.onRateLimit(undefined, 500 + 15_000);
    expect(c.canRequest(600 + 15_000)).toBe(false);
  });

  test('query budget follows pressure level', () => {
    expect(getYahooQueryBudget('low')).toBe(3);
    expect(getYahooQueryBudget('medium')).toBe(2);
    expect(getYahooQueryBudget('high')).toBe(1);
  });

  test('level thresholds combine recent 429s and spacing', () => {
    const c = new ProviderPressureController(opts());
    expect(c.getLevel(0)).toBe('low');
    c.onRateLimit(undefined, 0);
    expect(c.getLevel(0)).toBe('medium');
    c.onRateLimit(undefined, 10);
    expect(c.getLevel(10)).toBe('high');
  });

  // 以前は環境変数が未設定だと Number('') が 0 になり、初期の間隔が 0（429 で 2 倍にしても 0 のまま）だった
  test('Yahoo defaults start at 400 ms and a 429 doubles the spacing', () => {
    expect(defaultYahooPressureOptions().initialSpacingMs).toBe(400);
    const c = new ProviderPressureController(defaultYahooPressureOptions());
    c.onRateLimit(undefined, 0);
    expect(c.snapshot(0).spacingMs).toBe(800);
  });
});
