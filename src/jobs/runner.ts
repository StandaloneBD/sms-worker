/**
 * Chunk runner (ADR 0007). `job_chunks` is the queue: a pending chunk is due
 * in its current Send Round at `next_run_at`. The runner claims due chunks
 * with a lease, at most CHUNK_CONCURRENCY at a time, and runs one round of
 * each (ADR 0005):
 *
 *  - the round finishes the chunk, or schedules the next round after its
 *    backoff (retryable failures, up to SEND_ROUNDS);
 *  - an infrastructure error (database or code) drops the lease, counts an
 *    attempt and makes the chunk due again after RETRY_* backoff;
 *  - the lease is renewed while the round runs, and every write that
 *    settles or releases the chunk checks it still holds that lease, so a
 *    run that lost it changes nothing; a lease that expires (the process
 *    died or stalled mid-round) makes the chunk claimable again, also
 *    counting an attempt; at boot every leftover lease is released at once;
 *  - a chunk claimed with CHUNK_MAX_ATTEMPTS used up is force-finished.
 *
 * Ordering within a round is load-bearing (ADR 0002: prefer duplicate sends
 * over lost sends): dispatch happens BEFORE `settleChunkRound` (which claims
 * the round and rolls up job counters atomically); in between, the round's
 * results are checkpointed so running the round again replays them instead
 * of sending again; history writes after the settle are best-effort.
 */

import {
  claimDueChunks,
  getJobChunk,
  insertMessages,
  releaseAbandonedLeases,
  releaseChunkForRetry,
  renewChunkLease,
  settleChunkRound,
  type NewMessageRow,
} from "../db/queries";
import { buildDispatchPlan } from "../core/plan";
import {
  deleteJobPayloads,
  deleteRoundResults,
  readChunkPayload,
  readRoundResults,
  writeRoundResults,
} from "../core/payload";
import { settleWithin } from "../infra/background";
import type { Services } from "../services";
import { dispatch, toDispatchInput } from "../sms/dispatch";
import { resolveBody } from "../sms/template";
import {
  CHUNK_CONCURRENCY,
  CHUNK_LEASE_RENEW_SECONDS,
  CHUNK_LEASE_SECONDS,
  CHUNK_MAX_ATTEMPTS,
  CHUNK_POLL_MS,
  MAX_REASON_LENGTH,
  RETRY_BASE_SECONDS,
  RETRY_MAX_SECONDS,
  SEND_RETRY_BASE_SECONDS,
  SEND_ROUNDS,
} from "../shared/constants";
import { errorMessage, log, nowSeconds } from "../shared/log";
import type { ChunkPayload, DispatchResultItem } from "../shared/types";

type RunnerEnv = Pick<Services, "config" | "db">;

/** `base * 2^n` seconds, capped at RETRY_MAX_SECONDS. */
const backoff = (base: number, n: number): number => Math.min(base * 2 ** n, RETRY_MAX_SECONDS);

const truncateReason = (reason: string): string => reason.slice(0, MAX_REASON_LENGTH);

/** A chunk the runner holds a lease on. */
interface ClaimedChunk {
  jobId: string;
  chunkIndex: number;
  round: number;
  /** Failed runs of this round so far. */
  attempts: number;
  /** The lease held, as written to the row. Renewal updates it; settling
   *  and releasing only apply while the row still carries it. */
  leaseUntil: number;
}

type ChunkRow = NonNullable<Awaited<ReturnType<typeof getJobChunk>>>;

/** Whether `row` is still pending in the claimed round, under our lease. */
const stillHeld = (row: ChunkRow, claimed: ClaimedChunk): boolean =>
  row.status === "pending" && row.round === claimed.round && row.leaseUntil === claimed.leaseUntil;

/* ------------------------------------------------------------------ */
/* The runner loop                                                      */
/* ------------------------------------------------------------------ */

export class ChunkRunner {
  private readonly running = new Set<Promise<void>>();
  private stopped = true;
  private claiming = false;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly env: RunnerEnv) {}

  /** Releases leases a previous process left behind, then starts polling. */
  async start(): Promise<void> {
    const released = await releaseAbandonedLeases(this.env.db);
    if (released > 0) log("warn", "chunk_leases_released_at_boot", { count: released });
    this.stopped = false;
    this.wake();
  }

  /** Looks for due chunks now instead of at the next poll. */
  wake(): void {
    if (this.stopped) return;
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.fill(), 0);
  }

  /** Stops claiming and waits up to `timeoutMs` for running rounds. Rounds
   *  still running after that keep their lease and are released at the next
   *  boot. */
  async stop(timeoutMs: number): Promise<void> {
    this.stopped = true;
    clearTimeout(this.pollTimer);
    if (this.running.size > 0) await settleWithin(Promise.allSettled([...this.running]), timeoutMs);
  }

  /** Claims due chunks into the free slots and starts them. */
  private async fill(): Promise<void> {
    if (this.stopped || this.claiming) return;
    this.claiming = true;
    let claimed: ClaimedChunk[] = [];
    try {
      const free = CHUNK_CONCURRENCY - this.running.size;
      if (free > 0) {
        const now = nowSeconds();
        claimed = await claimDueChunks(this.env.db, { now, leaseUntil: now + CHUNK_LEASE_SECONDS, limit: free });
      }
    } catch (err) {
      log("error", "chunk_claim_failed", { error: errorMessage(err) });
    } finally {
      this.claiming = false;
    }

    for (const chunk of claimed) {
      const run: Promise<void> = runChunk(this.env, chunk).finally(() => {
        this.running.delete(run);
        // A slot opened: there may be more due work right away.
        this.wake();
      });
      this.running.add(run);
    }
    if (!this.stopped && claimed.length === 0) {
      clearTimeout(this.pollTimer);
      this.pollTimer = setTimeout(() => void this.fill(), CHUNK_POLL_MS);
    }
  }
}

/** Runs one claimed chunk: force-finishes it when out of attempts, else runs
 *  its round; an error drops the lease for a retry after backoff. Never
 *  throws. */
async function runChunk(env: RunnerEnv, chunk: ClaimedChunk): Promise<void> {
  const { jobId, chunkIndex, round, attempts } = chunk;
  const renewal = setInterval(() => renewLease(env, chunk), CHUNK_LEASE_RENEW_SECONDS * 1000);
  try {
    if (attempts >= CHUNK_MAX_ATTEMPTS) {
      await forceFinishChunk(env, chunk, `gave up after ${attempts} failed attempts`);
    } else {
      await runRound(env, chunk);
    }
  } catch (err) {
    const retryInSeconds = backoff(RETRY_BASE_SECONDS, attempts + 1);
    log("error", "chunk_run_failed", {
      jobId,
      chunkIndex,
      round,
      attempts: attempts + 1,
      retryInSeconds,
      error: errorMessage(err),
    });
    const nextRunAt = nowSeconds() + retryInSeconds;
    await releaseChunkForRetry(env.db, { jobId, chunkIndex, round, leaseUntil: chunk.leaseUntil, nextRunAt }).catch(
      // The lease expires on its own; the chunk is claimable again then.
      (releaseErr: unknown) => log("error", "chunk_release_failed", { jobId, chunkIndex, error: errorMessage(releaseErr) }),
    );
  } finally {
    clearInterval(renewal);
  }
}

/** Extends the lease of a running chunk. Synchronous, so the new value is
 *  recorded before any settle or release can read the old one. Losing the
 *  lease is only logged: the settle and release that follow are refused. */
function renewLease(env: RunnerEnv, chunk: ClaimedChunk): void {
  const { jobId, chunkIndex, round } = chunk;
  const newLeaseUntil = nowSeconds() + CHUNK_LEASE_SECONDS;
  try {
    if (renewChunkLease(env.db, { jobId, chunkIndex, round, leaseUntil: chunk.leaseUntil, newLeaseUntil })) {
      chunk.leaseUntil = newLeaseUntil;
    } else {
      log("warn", "chunk_lease_lost", { jobId, chunkIndex, round });
    }
  } catch (err) {
    log("error", "chunk_lease_renew_failed", { jobId, chunkIndex, error: errorMessage(err) });
  }
}

/* ------------------------------------------------------------------ */
/* Shared: which recipients a round covers, and how it settles          */
/* ------------------------------------------------------------------ */

interface RoundTarget {
  /** Chunk-relative recipient index. */
  index: number;
  to: string;
  /** Undefined when no body resolves (immediate failure, never dispatched). */
  body: string | undefined;
  /** Whether the history row keeps the body: an explicit recipient.message
   *  override, or a template render (vars aren't stored, so the row is the
   *  only record of the text). A plain request-level message is on the job. */
  storeBody: boolean;
}

/** Chunk-relative indexes still to send: all of them in round 0, the
 *  retryable leftovers recorded by the previous round otherwise. */
function pendingIndexes(chunk: { retryIndexes: string | null }, total: number): number[] {
  if (chunk.retryIndexes === null) return Array.from({ length: total }, (_, index) => index);
  const parsed: unknown = JSON.parse(chunk.retryIndexes);
  if (!Array.isArray(parsed) || !parsed.every((index) => Number.isInteger(index))) {
    throw new Error("retry_indexes is not a list of recipient indexes");
  }
  return parsed as number[];
}

function resolveTargets(payload: ChunkPayload, indexes: readonly number[]): RoundTarget[] {
  const targets: RoundTarget[] = [];
  for (const index of indexes) {
    const recipient = payload.recipients[index];
    if (!recipient) {
      log("error", "chunk_index_out_of_range", { jobId: payload.jobId, chunkIndex: payload.chunkIndex, index });
      continue;
    }
    targets.push({
      index,
      to: recipient.to,
      body: resolveBody(recipient, payload) || undefined,
      storeBody: recipient.message !== undefined || payload.templateBody !== undefined,
    });
  }
  return targets;
}

interface RoundSettlement {
  rows: NewMessageRow[];
  sent: number;
  failed: number;
  /** Recipients held back for the next round. */
  retryIndexes: number[];
}

/**
 * Turns one round's dispatch results into history rows and counts.
 * `results` lines up, in order, with the targets that resolved a body
 * (dispatch() returns exactly one result per input); null means the round
 * was never dispatched, and each such target fails with `unsentReason`.
 * With `allowRetry`, retryable failures are held back for the next round
 * instead of being recorded.
 */
function settleRound(
  appId: number,
  jobId: string,
  targets: readonly RoundTarget[],
  results: readonly DispatchResultItem[] | null,
  opts: { allowRetry: boolean; unsentReason: string },
): RoundSettlement {
  const settlement: RoundSettlement = { rows: [], sent: 0, failed: 0, retryIndexes: [] };
  const failedRow = (target: RoundTarget, reason: string): NewMessageRow => ({
    jobId,
    appId,
    recipient: target.to,
    body: target.storeBody ? (target.body ?? null) : null,
    provider: null,
    status: "failed",
    reason: truncateReason(reason),
    trackingId: null,
  });

  let resultIndex = 0;
  for (const target of targets) {
    if (target.body === undefined || results === null) {
      settlement.failed++;
      settlement.rows.push(failedRow(target, target.body === undefined ? "no message body resolved for recipient" : opts.unsentReason));
      continue;
    }

    const outcome = results[resultIndex++];
    if (!outcome) {
      // Invariant: dispatch() returns exactly one result per dispatchable
      // recipient, in order — a bug in the dispatch module, so fail loudly.
      throw new Error(`dispatch() returned no result for recipient at index ${resultIndex - 1}`);
    }

    if (outcome.accepted) {
      settlement.sent++;
    } else if (outcome.retryable && opts.allowRetry) {
      settlement.retryIndexes.push(target.index);
      continue;
    } else {
      settlement.failed++;
    }
    settlement.rows.push({
      jobId,
      appId,
      recipient: target.to,
      body: target.storeBody ? target.body : null,
      provider: outcome.provider,
      status: outcome.accepted ? "sent" : "failed",
      reason: outcome.reason ? truncateReason(outcome.reason) : null,
      trackingId: outcome.trackingId ?? null,
    });
  }
  return settlement;
}

/** Best-effort follow-ups once a round is settled. A failure is only logged:
 *  the chunk and job counters are already committed; at most per-recipient
 *  detail is lost (ADR 0002 accepts history gaps, never blocked sends). */
async function afterSettle(
  env: RunnerEnv,
  input: { jobId: string; chunkIndex: number; round: number; rows: NewMessageRow[]; jobFinished: boolean },
): Promise<void> {
  const { jobId, chunkIndex, round } = input;
  const attempt = async (event: string, task: () => Promise<unknown>) => {
    try {
      await task();
    } catch (err) {
      log("warn", event, { jobId, chunkIndex, round, error: errorMessage(err) });
    }
  };
  // The settle made the checkpoint obsolete: the chunk has left this round.
  await attempt("round_results_delete_failed", () => deleteRoundResults(env.db, jobId, chunkIndex, round));
  await attempt("chunk_history_failed", () => insertMessages(env.db, input.rows));
  if (input.jobFinished) await attempt("job_payload_delete_failed", () => deleteJobPayloads(env.db, jobId));
}

/* ------------------------------------------------------------------ */
/* One Send Round                                                       */
/* ------------------------------------------------------------------ */

async function runRound(env: RunnerEnv, claimed: ClaimedChunk): Promise<void> {
  const { jobId, chunkIndex, round } = claimed;
  const db = env.db;

  // (a) Pre-send skip check: a finished chunk, a round another run already
  // settled, or a chunk another run took over is left alone.
  const chunk = await getJobChunk(db, jobId, chunkIndex);
  if (!chunk || !stillHeld(chunk, claimed)) {
    log("info", "chunk_already_handled", {
      jobId,
      chunkIndex,
      status: chunk?.status ?? null,
      chunkRound: chunk?.round ?? null,
      claimedRound: round,
      leaseLost: chunk ? chunk.leaseUntil !== claimed.leaseUntil : null,
    });
    return;
  }

  // (b) Load this chunk's payload. It is written in the same transaction as
  // the chunk row, so a missing one was deleted and can't come back.
  const payload = await readChunkPayload(db, jobId, chunkIndex);
  if (!payload) {
    log("error", "job_payload_missing", { jobId, chunkIndex });
    await forceFinishChunk(env, claimed, "job payload missing");
    return;
  }

  const targets = resolveTargets(payload, pendingIndexes(chunk, payload.recipients.length));
  const sends = targets.flatMap((target) => (target.body === undefined ? [] : [{ to: target.to, body: target.body }]));

  // (c) Dispatch — unless this round already did and checkpointed its
  // results before a failure further down. Skipped when nothing resolved a
  // body.
  let results = await readRoundResults(db, jobId, chunkIndex, round);
  if (results) {
    log("warn", "round_results_replayed", { jobId, chunkIndex, round });
  } else {
    results = [];
    if (sends.length > 0) {
      const plan = await buildDispatchPlan(env, payload.appId, payload.maskingProfile, {
        maskingStrict: payload.maskingStrict,
      });
      if (plan.warnings.length > 0) log("warn", "dispatch_plan_warnings", { jobId, chunkIndex, warnings: plan.warnings });
      results = await dispatch(plan.entries, toDispatchInput(sends));
      // Best-effort: without the checkpoint a rerun re-sends this round
      // (duplicates over loss).
      await writeRoundResults(db, jobId, chunkIndex, round, results).catch((err: unknown) =>
        log("warn", "round_results_write_failed", { jobId, chunkIndex, round, error: errorMessage(err) }),
      );
    }
  }

  // (d) Settle gate + counter rollup, atomically, AFTER the send — never
  // before (ADR 0002). If this throws, nothing was committed: runChunk
  // schedules a retry and the rerun replays the checkpoint.
  const settled = settleRound(payload.appId, jobId, targets, results, {
    allowRetry: round + 1 < SEND_ROUNDS,
    unsentReason: "not dispatched",
  });
  const delaySeconds = backoff(SEND_RETRY_BASE_SECONDS, round);
  const { claimed: won, jobFinished } = await settleChunkRound(db, {
    jobId,
    chunkIndex,
    round,
    sent: settled.sent,
    failed: settled.failed,
    retryIndexes: settled.retryIndexes,
    nextRunAt: nowSeconds() + delaySeconds,
    leaseUntil: claimed.leaseUntil,
  });
  if (!won) {
    log("warn", "chunk_claim_lost", { jobId, chunkIndex, round });
    return;
  }

  // (e) History, checkpoint and payload cleanup — best-effort.
  await afterSettle(env, { jobId, chunkIndex, round, rows: settled.rows, jobFinished });

  if (settled.retryIndexes.length > 0) {
    log("info", "chunk_round_scheduled", {
      jobId,
      chunkIndex,
      round: round + 1,
      recipients: settled.retryIndexes.length,
      delaySeconds,
    });
  }
}

/* ------------------------------------------------------------------ */
/* Force-finish: chunks out of attempts, or whose payload is gone       */
/* ------------------------------------------------------------------ */

/**
 * Finishes a claimed chunk that won't complete normally. If its round was
 * dispatched (a results checkpoint exists), those sends happened and are
 * recorded as such; every other recipient still pending fails with
 * `reason`. Only acts while the chunk is still held in the claimed round.
 *
 * Nothing stored is trusted to parse: a payload, checkpoint or retry list
 * that can't be read is what sent the chunk here in the first place, and
 * throwing again would retry it forever. Unreadable pieces degrade to a
 * counts-only finish from the chunk row.
 */
async function forceFinishChunk(env: RunnerEnv, claimed: ClaimedChunk, reason: string): Promise<void> {
  const { jobId, chunkIndex, round } = claimed;
  const db = env.db;
  const chunk = await getJobChunk(db, jobId, chunkIndex);
  if (!chunk || !stillHeld(chunk, claimed)) return;

  const unreadable = (what: string) => (err: unknown) => {
    log("error", "force_finish_unreadable", { jobId, chunkIndex, round, what, error: errorMessage(err) });
    return null;
  };
  const payload = await readChunkPayload(db, jobId, chunkIndex).catch(unreadable("payload"));
  const results = await readRoundResults(db, jobId, chunkIndex, round).catch(unreadable("round results"));

  let settled: RoundSettlement | null = null;
  if (payload) {
    try {
      const targets = resolveTargets(payload, pendingIndexes(chunk, payload.recipients.length));
      settled = settleRound(payload.appId, jobId, targets, results, { allowRetry: false, unsentReason: reason });
    } catch (err) {
      unreadable("payload recipients")(err);
    }
  }
  if (!settled) {
    // Counts only, from the chunk row: no history rows.
    let remaining: number;
    try {
      remaining = pendingIndexes(chunk, chunk.total).length;
    } catch (err) {
      unreadable("retry indexes")(err);
      remaining = chunk.total - chunk.sent - chunk.failed;
    }
    const sent = results?.filter((result) => result.accepted).length ?? 0;
    settled = { rows: [], sent, failed: Math.max(0, remaining - sent), retryIndexes: [] };
  }

  const { claimed: won, jobFinished } = await settleChunkRound(db, {
    jobId,
    chunkIndex,
    round,
    sent: settled.sent,
    failed: settled.failed,
    retryIndexes: [],
    leaseUntil: claimed.leaseUntil,
  });
  if (!won) return;

  await afterSettle(env, { jobId, chunkIndex, round, rows: settled.rows, jobFinished });
  log("warn", "chunk_force_finished", { jobId, chunkIndex, round, reason, sent: settled.sent, failed: settled.failed });
}
