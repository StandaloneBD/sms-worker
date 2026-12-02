/**
 * Maintenance, every MAINTENANCE_INTERVAL_MS in the server process: a
 * bounded slice of the retention purge — history and finished Jobs past
 * RETENTION_DAYS (their payloads and round results cascade), expired
 * idempotency keys, old usage counters. Logged, never thrown; the next run
 * catches up. Stalled chunks need no sweep: the Chunk runner reclaims them.
 */

import { purgeExpiredKeysAndUsage, purgeOlderThan, type Db } from "../db/queries";
import {
  IDEMPOTENCY_TTL_SECONDS,
  MAINTENANCE_INTERVAL_MS,
  PURGE_BATCH_ROWS,
  PURGE_MAX_BATCHES,
  RETENTION_DAYS,
  USAGE_RETENTION_DAYS,
  usageDay,
} from "../shared/constants";
import { errorMessage, log, nowSeconds } from "../shared/log";

async function purgeExpired(db: Db): Promise<void> {
  try {
    const budget = { batchRows: PURGE_BATCH_ROWS, maxBatches: PURGE_MAX_BATCHES };
    const history = await purgeOlderThan(db, RETENTION_DAYS, budget);
    const keys = await purgeExpiredKeysAndUsage(db, {
      ...budget,
      keysCreatedBefore: nowSeconds() - IDEMPOTENCY_TTL_SECONDS,
      beforeDay: usageDay(new Date(Date.now() - USAGE_RETENTION_DAYS * 86_400_000)),
    });
    log("info", "retention_purge_completed", {
      retentionDays: RETENTION_DAYS,
      deletedMessages: history.messages,
      deletedJobChunks: history.jobChunks,
      deletedJobs: history.jobs,
      deletedIdempotencyKeys: keys.idempotencyKeys,
      deletedUsageRows: keys.appUsage,
    });
  } catch (err) {
    log("error", "retention_purge_failed", { error: errorMessage(err) });
  }
}

/** Runs maintenance a minute after boot, then every MAINTENANCE_INTERVAL_MS.
 *  Returns a function that stops it. The purge is synchronous SQLite work,
 *  so runs can't overlap. */
export function scheduleMaintenance(db: Db): () => void {
  const first = setTimeout(() => void purgeExpired(db), 60_000);
  const interval = setInterval(() => void purgeExpired(db), MAINTENANCE_INTERVAL_MS);
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}
