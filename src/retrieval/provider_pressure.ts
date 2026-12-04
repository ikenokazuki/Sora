/**
 * Yahoo provider pressure controller (Retrieval v2, spec section 3-15).
 *
 * Replaces a fixed retry wait plus a request-local `waitedOnce` flag
 * with a provider-wide AIMD controller:
 * successes and quiet time shrink the spacing, 429s grow it, and a sliding-window
 * circuit stops all Yahoo Web traffic while the provider is hot.
 * X Realtime has its own discipline and never shares this instance.
 */

export type ProviderPressureLevel = 'low' | 'medium' | 'high';

export type ProviderCircuit = 'closed' | 'open' | 'half-open';

export interface ProviderPressureSnapshot {
  level: ProviderPressureLevel;
  spacingMs: number;
  cooldownUntil: number;
  recentSuccesses: number;
  recentRateLimits: number;
  circuit: ProviderCircuit;
}

export interface ProviderPressureOptions {
  minSpacingMs: number;
  maxSpacingMs: number;
  initialSpacingMs: number;
  increaseStepMs: number;
  decreaseMultiplier: number;
  circuitThreshold: number;
  circuitCooldownMs: number;
  /** Sliding window for 429 counting. Old 429s must not linger forever. */
  windowMs?: number;
}

interface ProviderEvent {
  at: number;
  type: 'success' | 'rate_limit';
}

export function defaultYahooPressureOptions(): ProviderPressureOptions {
  return {
    minSpacingMs: 150,
    initialSpacingMs: 400,
    maxSpacingMs: 5000,
    increaseStepMs: 50,
    decreaseMultiplier: 2,
    circuitThreshold: 3,
    circuitCooldownMs: 15_000,
    windowMs: 30_000,
  };
}

export class ProviderPressureController {
  private spacingMs: number;
  private cooldownUntil = 0;
  private circuit: ProviderCircuit = 'closed';
  private events: ProviderEvent[] = [];
  /** 半開きで試しの 1 件を通した時刻 */
  private probeAt = 0;
  /** 429 の無い窓を数え始めた時刻（最後の 429 か、最後に間隔を戻した時刻） */
  private quietSince = 0;

  constructor(private readonly options: ProviderPressureOptions) {
    this.spacingMs = options.initialSpacingMs;
  }

  private prune(now: number): void {
    const windowMs = this.options.windowMs ?? 30_000;
    while (this.events.length > 0 && now - this.events[0].at > windowMs) {
      this.events.shift();
    }
    // 間隔は時間でも戻す: 429 の無い窓（windowMs）が 1 つ過ぎるごとに半分にする（429 の 2 倍の逆。初めの間隔より下げない）。
    // 成功が来なくても、静かになれば、ふつうの候補の数（low）に戻る（3200ms からなら 90 秒）。429 が来たら、数え直す
    const quietWindows = Math.floor((now - this.quietSince) / windowMs);
    if (quietWindows > 0) {
      if (this.spacingMs > this.options.initialSpacingMs) {
        this.spacingMs = Math.max(this.options.initialSpacingMs, Math.ceil(this.spacingMs / 2 ** quietWindows));
      }
      this.quietSince += quietWindows * windowMs;
    }
  }

  private rateLimitsInWindow(): number {
    let n = 0;
    for (const e of this.events) if (e.type === 'rate_limit') n++;
    return n;
  }

  private successesInWindow(): number {
    let n = 0;
    for (const e of this.events) if (e.type === 'success') n++;
    return n;
  }

  onSuccess(now: number = Date.now()): void {
    this.prune(now);
    this.events.push({ at: now, type: 'success' });
    this.spacingMs = Math.max(
      this.options.minSpacingMs,
      this.spacingMs - this.options.increaseStepMs,
    );
    if (this.circuit === 'half-open') {
      this.circuit = 'closed';
      this.events = this.events.filter((e) => e.type !== 'rate_limit');
    }
  }

  onRateLimit(retryAfterMs?: number, now: number = Date.now()): void {
    this.prune(now);
    this.quietSince = now;
    this.events.push({ at: now, type: 'rate_limit' });
    this.spacingMs = Math.min(
      this.options.maxSpacingMs,
      Math.ceil(this.spacingMs * this.options.decreaseMultiplier),
    );
    if (retryAfterMs !== undefined && retryAfterMs > 0) {
      this.cooldownUntil = Math.max(this.cooldownUntil, now + retryAfterMs);
    }
    if (this.circuit === 'half-open' || this.rateLimitsInWindow() >= this.options.circuitThreshold) {
      this.circuit = 'open';
      this.cooldownUntil = Math.max(this.cooldownUntil, now + this.options.circuitCooldownMs);
    }
  }

  /** No long sleeps: callers check this before firing another request. */
  canRequest(now: number = Date.now()): boolean {
    if (this.circuit === 'open') {
      if (now < this.cooldownUntil) return false;
      // Cooldown expired: allow exactly one probe.
      this.circuit = 'half-open';
      this.probeAt = now;
      return true;
    }
    if (this.circuit === 'half-open') {
      // 試しの 1 件の結果（onSuccess・onRateLimit）を待つ。429 以外で失敗して結果が来ないまま冷却期間を過ぎたら、次の 1 件を試しに通す
      if (now - this.probeAt < this.options.circuitCooldownMs) return false;
      this.probeAt = now;
      return true;
    }
    return now >= this.cooldownUntil;
  }

  /**
   * canRequest(takenAt) で取った半開きの試しの 1 件が、提供元へ出す前に終わった（Sora の側の断り）ときに呼ぶ。結果は来ないので、権利を返し、次の要求がすぐ試せるようにする。
   * takenAt が試しの時刻と違う（閉じていたときに通った要求・別の要求の試し）なら、何もしない
   */
  releaseProbe(takenAt: number): void {
    if (this.circuit === 'half-open' && this.probeAt === takenAt) this.probeAt = Number.NEGATIVE_INFINITY;
  }

  getLevel(now: number = Date.now()): ProviderPressureLevel {
    this.prune(now);
    if (this.circuit === 'open') return 'high';
    const recentRateLimits = this.rateLimitsInWindow();
    if (recentRateLimits >= 2 || this.spacingMs >= 1500) return 'high';
    if (recentRateLimits >= 1 || this.spacingMs >= 700) return 'medium';
    return 'low';
  }

  snapshot(now: number = Date.now()): ProviderPressureSnapshot {
    this.prune(now);
    return {
      level: this.getLevel(now),
      spacingMs: this.spacingMs,
      cooldownUntil: this.cooldownUntil,
      recentSuccesses: this.successesInWindow(),
      recentRateLimits: this.rateLimitsInWindow(),
      circuit: this.circuit,
    };
  }

  /** Test/support escape hatch: restore fresh state. */
  reset(): void {
    this.spacingMs = this.options.initialSpacingMs;
    this.cooldownUntil = 0;
    this.circuit = 'closed';
    this.events = [];
    this.probeAt = 0;
    this.quietSince = 0;
  }
}

/** Pressure-aware Yahoo Web query budget: the more loaded the provider, the fewer queries (high 1, medium 2, low 3). */
export function getYahooQueryBudget(pressure: ProviderPressureLevel): number {
  switch (pressure) {
    case 'high':
      return 1;
    case 'medium':
      return 2;
    default:
      return 3;
  }
}
