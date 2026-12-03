/**
 * Provider circuit breaker, kept in process memory. When a provider's
 * attempts keep ending in transport failures (timeouts, 5xx, network), every
 * dispatch would otherwise wait out its full 10–30 s timeout before failing
 * over. After BREAKER_FAILURE_THRESHOLD such attempts in a row the provider
 * is moved to the back of the order for BREAKER_OPEN_SECONDS — demoted, not
 * removed, so it is still tried when everything ahead of it fails.
 *
 * Keyed by provider account, not provider: a DispatchPlanEntry's `healthKey`
 * (provider name + a short fingerprint of its API key, built in
 * core/plan.ts), falling back to the provider name (FakeSms). With App
 * Credentials (ADR 0009) Apps can send through different accounts of the
 * same provider; one account that keeps failing (429s, an IP allowlist that
 * drops connections) must not demote the provider for every other App.
 *
 * In memory on purpose: it costs no storage round trip on the send path,
 * and the one process (ADR 0007) learns within a few requests. A provider that answers at
 * all (accepting or declining) is reachable and resets its streak.
 */

import { BREAKER_FAILURE_THRESHOLD, BREAKER_OPEN_SECONDS } from "../shared/constants";

interface BreakerState {
  consecutiveFailures: number;
  openUntil: number;
}

const states = new Map<string, BreakerState>();

/** The breaker key of a plan entry: its account `healthKey`, else the provider name. */
export function healthKeyOf(entry: { provider: { name: string }; healthKey?: string }): string {
  return entry.healthKey ?? entry.provider.name;
}

export function isBreakerOpen(key: string, now = Date.now()): boolean {
  const state = states.get(key);
  return state !== undefined && state.openUntil > now;
}

export function recordTransportFailure(key: string, now = Date.now()): void {
  const state = states.get(key) ?? { consecutiveFailures: 0, openUntil: 0 };
  state.consecutiveFailures++;
  if (state.consecutiveFailures >= BREAKER_FAILURE_THRESHOLD && state.openUntil <= now) {
    state.openUntil = now + BREAKER_OPEN_SECONDS * 1000;
    console.warn(
      JSON.stringify({
        event: "provider_circuit_open",
        // Provider name plus API-key fingerprint; never the key itself.
        account: key,
        consecutiveFailures: state.consecutiveFailures,
        openSeconds: BREAKER_OPEN_SECONDS,
      }),
    );
  }
  states.set(key, state);
}

export function recordReachable(key: string): void {
  states.delete(key);
}

/** Entries with a closed breaker first, open ones after; priority order is
 *  kept within each group. */
export function orderByHealth<T extends { provider: { name: string }; healthKey?: string }>(
  entries: T[],
  now = Date.now(),
): T[] {
  const closed = entries.filter((entry) => !isBreakerOpen(healthKeyOf(entry), now));
  if (closed.length === entries.length) return entries;
  return [...closed, ...entries.filter((entry) => isBreakerOpen(healthKeyOf(entry), now))];
}
