/**
 * A back-off shared by the tool gate and the launch router: once the gateway fails to give a
 * decision, calls that would wait on it are skipped for `BREAKER_MS` so agents are not slowed.
 */

export const BREAKER_MS = 30_000;

export interface Breaker {
  /** True while a tripped breaker has not expired at `at` (default: now). */
  isOpen(at?: number): boolean;
  /** Skip the gateway for `BREAKER_MS` from now. */
  trip(): void;
  /** Forget a tripped breaker, e.g. after the gateway was started. */
  reset(): void;
}

export function createBreaker(now: () => number): Breaker {
  let openUntil = 0;
  return {
    isOpen: (at = now()) => at < openUntil,
    trip() {
      openUntil = now() + BREAKER_MS;
    },
    reset() {
      openUntil = 0;
    },
  };
}
