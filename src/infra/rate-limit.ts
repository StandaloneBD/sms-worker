/**
 * Fixed-window rate limiter kept in process memory. Enough for one instance
 * (ADR 0007); a second instance would need a shared store (Redis) behind the
 * same interface.
 */

export interface RateLimiter {
  /** Counts one hit against `key`; false once the window's limit is used up. */
  limit(key: string): boolean;
}

/** Above this many tracked keys, expired windows are swept before adding one. */
const SWEEP_AT_KEYS = 10_000;

export class FixedWindowRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly periodMs: number,
  ) {}

  limit(key: string): boolean {
    const now = Date.now();
    let window = this.windows.get(key);
    if (!window || now - window.start >= this.periodMs) {
      if (!window && this.windows.size >= SWEEP_AT_KEYS) this.sweep(now);
      window = { start: now, count: 0 };
      this.windows.set(key, window);
    }
    window.count++;
    return window.count <= this.max;
  }

  private sweep(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.periodMs) this.windows.delete(key);
    }
  }
}
