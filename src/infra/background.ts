/**
 * Work started on the request path but not awaited by it (best-effort
 * history writes). Tracking it lets shutdown wait for it instead of cutting
 * it off.
 */

import { errorMessage, log } from "../shared/log";

/** Waits for `promise` to settle, at most `ms`. True if it settled in time. */
export async function settleWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]);
  clearTimeout(timer);
  return settled;
}

export class Background {
  private readonly pending = new Set<Promise<unknown>>();

  /** Runs `task` without blocking the caller; failures are logged, never
   *  thrown. Started on a later turn of the event loop: bun:sqlite is
   *  synchronous, and running it inline would delay the response. */
  run(name: string, task: () => unknown): void {
    const promise = new Promise((resolve) => setTimeout(resolve, 0))
      .then(task)
      .catch((err: unknown) => log("error", "background_task_failed", { task: name, error: errorMessage(err) }))
      .finally(() => this.pending.delete(promise));
    this.pending.add(promise);
  }

  /** Resolves once every task has settled or `timeoutMs` has passed. */
  async drain(timeoutMs: number): Promise<void> {
    if (this.pending.size > 0) await settleWithin(Promise.allSettled([...this.pending]), timeoutMs);
  }
}
