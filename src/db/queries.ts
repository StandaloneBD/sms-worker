/**
 * Typed query helpers. Every function takes the drizzle db (`c.env.db`, see
 * src/db/client.ts) as its first argument.
 *
 * bun:sqlite is synchronous: statements that must apply together run in one
 * `db.transaction()` whose callback is synchronous (`.run()` / `.all()`),
 * and nothing else can interleave with it.
 */

import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { nowSeconds as now } from "../shared/log";
import type { JobStatus, ProviderName } from "../shared/types";
import {
  admins,
  appProviderCredentials,
  appProviders,
  appUsage,
  apps,
  idempotencyKeys,
  jobChunkPayloads,
  jobChunks,
  jobs,
  maskingProfiles,
  messages,
  providerSettings,
  templates,
} from "./schema";
import * as schema from "./schema";

export type Db = BunSQLiteDatabase<typeof schema>;

/** A statement prepared once per database and reused: drizzle otherwise
 *  rebuilds the SQL and re-prepares it on every call. For hot paths. */
function prepared<T>(build: (db: Db) => T): (db: Db) => T {
  const cache = new WeakMap<Db, T>();
  return (db) => {
    let statement = cache.get(db);
    if (statement === undefined) cache.set(db, (statement = build(db)));
    return statement;
  };
}

/** SQLite reports a unique-index violation as an error naming the
 *  constraint, but drizzle wraps it in a DrizzleQueryError whose own message
 *  is just "Failed query: ..." — the SQLite error lives on the `cause` chain,
 *  so walk it. */
export function isUniqueConstraintError(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    // Drizzle's outer message includes SQL/parameters: an app named "Unique"
    // must not turn an unrelated error into an apparent name conflict.
    if ((e as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") return true;
    if (/^UNIQUE constraint failed:/i.test(e.message)) return true;
  }
  return false;
}

/** Rows a write statement changed. drizzle types bun:sqlite run results as
 *  void, but at runtime they are bun:sqlite's `Changes`. */
export function changes(result: unknown): number {
  return (result as { changes: number }).changes;
}

function firstOrThrow<T>(rows: T[], what: string): T {
  const row = rows[0];
  if (!row) throw new Error(`${what}: expected a row, got none`);
  return row;
}

/* ------------------------------------------------------------------ */
/* Apps                                                                */
/* ------------------------------------------------------------------ */

export async function createApp(
  db: Db,
  input: { name: string; keyHash: string; keyPrefix: string },
) {
  const rows = await db
    .insert(apps)
    .values({ name: input.name, keyHash: input.keyHash, keyPrefix: input.keyPrefix, createdAt: now() })
    .returning();
  return firstOrThrow(rows, "createApp");
}

const appByKeyHash = prepared((db) =>
  db.select().from(apps).where(eq(apps.keyHash, sql.placeholder("keyHash"))).limit(1).prepare(),
);

/** Auth's one read per API request. */
export async function getAppByKeyHash(db: Db, keyHash: string) {
  return appByKeyHash(db).get({ keyHash });
}

export async function getAppById(db: Db, id: number) {
  const rows = await db.select().from(apps).where(eq(apps.id, id)).limit(1);
  return rows[0];
}

export async function listApps(db: Db) {
  return db.select().from(apps).orderBy(asc(apps.id));
}

export async function setAppActive(db: Db, id: number, active: boolean): Promise<boolean> {
  const result = await db.update(apps).set({ isActive: active }).where(eq(apps.id, id));
  return changes(result) > 0;
}

export async function rotateAppKey(
  db: Db,
  id: number,
  keyHash: string,
  keyPrefix: string,
): Promise<boolean> {
  const result = await db.update(apps).set({ keyHash, keyPrefix }).where(eq(apps.id, id));
  return changes(result) > 0;
}

/* ------------------------------------------------------------------ */
/* Providers                                                           */
/* ------------------------------------------------------------------ */

const globalProviders = prepared((db) =>
  db.select().from(providerSettings).orderBy(asc(providerSettings.priority)).prepare(),
);

export async function getGlobalProviders(db: Db) {
  return globalProviders(db).all();
}

export interface GlobalProviderInput {
  provider: ProviderName;
  enabled: boolean;
  priority: number;
  /** For each optional field: undefined = keep existing value, null = clear, string = set. */
  senderId?: string | null;
  username?: string | null;
  senderName?: string | null;
  apiKeyEnc?: string | null;
}

function globalProviderStatement(db: Pick<Db, "insert">, input: GlobalProviderInput) {
  const ts = now();
  return db
    .insert(providerSettings)
    .values({
      provider: input.provider,
      enabled: input.enabled,
      priority: input.priority,
      senderId: input.senderId ?? null,
      username: input.username ?? null,
      senderName: input.senderName ?? null,
      apiKeyEnc: input.apiKeyEnc ?? null,
      updatedAt: ts,
    })
    .onConflictDoUpdate({
      target: providerSettings.provider,
      set: {
        enabled: input.enabled,
        priority: input.priority,
        updatedAt: ts,
        ...(input.senderId !== undefined ? { senderId: input.senderId } : {}),
        ...(input.username !== undefined ? { username: input.username } : {}),
        ...(input.senderName !== undefined ? { senderName: input.senderName } : {}),
        ...(input.apiKeyEnc !== undefined ? { apiKeyEnc: input.apiKeyEnc } : {}),
      },
    })
    .returning();
}

export async function upsertGlobalProvider(db: Db, input: GlobalProviderInput) {
  const rows = await globalProviderStatement(db, input);
  return firstOrThrow(rows, "upsertGlobalProvider");
}

/** Saves every provider row in one transaction, so a failure can't half-apply. */
export async function upsertGlobalProviders(db: Db, inputs: GlobalProviderInput[]): Promise<void> {
  db.transaction((tx) => {
    for (const input of inputs) globalProviderStatement(tx, input).run();
  });
}

/**
 * Per-App dispatch plan: enabled providers in priority order. An App with
 * any appProviders rows uses those exclusively (filtered to enabled,
 * ordered by priority); an App with none inherits the global
 * providerSettings defaults.
 *
 * The global `enabled` flag is a kill switch either way: a provider the
 * admin disabled globally is never in any App's plan, whatever the App's
 * own rows say.
 */
export type ProviderPlan = { provider: ProviderName; priority: number }[];

const appProviderOverrides = prepared((db) =>
  db
    .select({ provider: appProviders.provider, priority: appProviders.priority, enabled: appProviders.enabled })
    .from(appProviders)
    .where(eq(appProviders.appId, sql.placeholder("appId")))
    .prepare(),
);

/** The plan from an App's own rows (if any) and the global rows, sorted by
 *  priority: see getAppProviderPlan. */
export function resolveProviderPlan(
  overrides: readonly { provider: ProviderName; priority: number; enabled: boolean }[],
  globals: readonly { provider: ProviderName; priority: number; enabled: boolean }[],
): ProviderPlan {
  const globallyEnabled = new Set(globals.filter((row) => row.enabled).map((row) => row.provider));
  const rows = overrides.length > 0 ? [...overrides].sort((a, b) => a.priority - b.priority) : globals;
  return rows
    .filter((row) => row.enabled && globallyEnabled.has(row.provider))
    .map((row) => ({ provider: row.provider, priority: row.priority }));
}

export async function getAppProviderOverrides(db: Db, appId: number) {
  return appProviderOverrides(db).all({ appId });
}

export async function getAppProviderPlan(db: Db, appId: number): Promise<ProviderPlan> {
  return resolveProviderPlan(await getAppProviderOverrides(db, appId), await getGlobalProviders(db));
}

/** Saves an App's whole provider plan in one transaction. */
export async function upsertAppProviders(
  db: Db,
  inputs: { appId: number; provider: ProviderName; enabled: boolean; priority: number }[],
): Promise<void> {
  db.transaction((tx) => {
    for (const input of inputs) {
      tx.insert(appProviders)
        .values(input)
        .onConflictDoUpdate({
          target: [appProviders.appId, appProviders.provider],
          set: { enabled: input.enabled, priority: input.priority },
        })
        .run();
    }
  });
}

/* ------------------------------------------------------------------ */
/* App Credentials                                                     */
/* ------------------------------------------------------------------ */

export async function listAppCredentials(db: Db, appId: number) {
  return db
    .select()
    .from(appProviderCredentials)
    .where(eq(appProviderCredentials.appId, appId))
    .orderBy(asc(appProviderCredentials.provider));
}

export interface AppCredentialsInput {
  appId: number;
  provider: ProviderName;
  /** For each field: undefined = keep existing value, null = clear (inherit
   *  the global value), string = set. */
  senderId?: string | null;
  username?: string | null;
  senderName?: string | null;
  apiKeyEnc?: string | null;
}

/** Saves an App's credential overrides in one transaction. A row left with
 *  no field set is deleted: the App then follows the global credentials. */
export async function upsertAppCredentials(db: Db, inputs: AppCredentialsInput[]): Promise<void> {
  const ts = now();
  db.transaction((tx) => {
    for (const input of inputs) {
      tx.insert(appProviderCredentials)
        .values({
          appId: input.appId,
          provider: input.provider,
          senderId: input.senderId ?? null,
          username: input.username ?? null,
          senderName: input.senderName ?? null,
          apiKeyEnc: input.apiKeyEnc ?? null,
          updatedAt: ts,
        })
        .onConflictDoUpdate({
          target: [appProviderCredentials.appId, appProviderCredentials.provider],
          set: {
            updatedAt: ts,
            ...(input.senderId !== undefined ? { senderId: input.senderId } : {}),
            ...(input.username !== undefined ? { username: input.username } : {}),
            ...(input.senderName !== undefined ? { senderName: input.senderName } : {}),
            ...(input.apiKeyEnc !== undefined ? { apiKeyEnc: input.apiKeyEnc } : {}),
          },
        })
        .run();
      tx.delete(appProviderCredentials)
        .where(
          and(
            eq(appProviderCredentials.appId, input.appId),
            eq(appProviderCredentials.provider, input.provider),
            isNull(appProviderCredentials.senderId),
            isNull(appProviderCredentials.username),
            isNull(appProviderCredentials.senderName),
            isNull(appProviderCredentials.apiKeyEnc),
          ),
        )
        .run();
    }
  });
}

/* ------------------------------------------------------------------ */
/* Masking profiles                                                    */
/* ------------------------------------------------------------------ */

export async function listMaskingProfiles(db: Db, appId: number) {
  return db
    .select()
    .from(maskingProfiles)
    .where(eq(maskingProfiles.appId, appId))
    .orderBy(asc(maskingProfiles.provider), asc(maskingProfiles.label));
}

const maskingLabel = prepared((db) =>
  db
    .select({ id: maskingProfiles.id })
    .from(maskingProfiles)
    .where(and(eq(maskingProfiles.appId, sql.placeholder("appId")), eq(maskingProfiles.label, sql.placeholder("label"))))
    .limit(1)
    .prepare(),
);

/** Whether the App has a masking profile with this label (for any provider). */
export async function maskingProfileExists(db: Db, appId: number, label: string): Promise<boolean> {
  return maskingLabel(db).get({ appId, label }) !== undefined;
}

export async function createMaskingProfile(
  db: Db,
  input: {
    appId: number;
    provider: ProviderName;
    label: string;
    senderId?: string | null;
    senderName?: string | null;
    username?: string | null;
    apiKeyEnc?: string | null;
  },
) {
  const rows = await db
    .insert(maskingProfiles)
    .values({
      appId: input.appId,
      provider: input.provider,
      label: input.label,
      senderId: input.senderId ?? null,
      senderName: input.senderName ?? null,
      username: input.username ?? null,
      apiKeyEnc: input.apiKeyEnc ?? null,
      createdAt: now(),
    })
    .returning();
  return firstOrThrow(rows, "createMaskingProfile");
}

export async function deleteMaskingProfile(db: Db, appId: number, id: number): Promise<boolean> {
  const result = await db
    .delete(maskingProfiles)
    .where(and(eq(maskingProfiles.appId, appId), eq(maskingProfiles.id, id)));
  return changes(result) > 0;
}

/* ------------------------------------------------------------------ */
/* Templates                                                           */
/* ------------------------------------------------------------------ */

export async function createTemplate(db: Db, input: { appId: number; name: string; body: string }) {
  const ts = now();
  const rows = await db
    .insert(templates)
    .values({ appId: input.appId, name: input.name, body: input.body, createdAt: ts, updatedAt: ts })
    .returning();
  return firstOrThrow(rows, "createTemplate");
}

export async function updateTemplate(
  db: Db,
  appId: number,
  id: number,
  patch: { name?: string; body?: string },
) {
  const rows = await db
    .update(templates)
    .set({ ...patch, updatedAt: now() })
    .where(and(eq(templates.appId, appId), eq(templates.id, id)))
    .returning();
  return rows[0];
}

export async function deleteTemplate(db: Db, appId: number, id: number): Promise<boolean> {
  const result = await db.delete(templates).where(and(eq(templates.appId, appId), eq(templates.id, id)));
  return changes(result) > 0;
}

export async function getTemplate(db: Db, appId: number, id: number) {
  const rows = await db
    .select()
    .from(templates)
    .where(and(eq(templates.appId, appId), eq(templates.id, id)))
    .limit(1);
  return rows[0];
}

export async function listTemplates(db: Db, appId: number) {
  return db.select().from(templates).where(eq(templates.appId, appId)).orderBy(asc(templates.name));
}

/* ------------------------------------------------------------------ */
/* Jobs                                                                 */
/* ------------------------------------------------------------------ */

export type NewJobInput = Omit<
  typeof jobs.$inferInsert,
  "createdAt" | "sent" | "failed" | "chunksDone" | "completedAt" | "error"
>;

/** One chunk at Job creation: its recipient count and its payload (a
 *  ChunkPayload as JSON). */
export interface NewChunk {
  total: number;
  payload: string;
}

/** Rows per multi-row INSERT for chunk rows and payloads. */
const CHUNK_INSERT_ROWS = 100;

/**
 * Inserts a bulk Job, its chunk rows and their payloads in one transaction,
 * so a failure can't leave a 'queued' Job without chunks (that nothing would
 * ever finish) or a chunk without its payload. Every chunk is due now.
 */
export async function insertBulkJob(db: Db, job: NewJobInput, chunks: readonly NewChunk[]): Promise<void> {
  const ts = now();
  db.transaction((tx) => {
    tx.insert(jobs).values({ ...job, chunkCount: chunks.length, createdAt: ts }).run();
    for (let start = 0; start < chunks.length; start += CHUNK_INSERT_ROWS) {
      const slice = chunks.slice(start, start + CHUNK_INSERT_ROWS);
      tx.insert(jobChunks)
        .values(
          slice.map((chunk, i) => ({
            jobId: job.id,
            chunkIndex: start + i,
            total: chunk.total,
            updatedAt: ts,
            nextRunAt: ts,
          })),
        )
        .run();
      tx.insert(jobChunkPayloads)
        .values(slice.map((chunk, i) => ({ jobId: job.id, chunkIndex: start + i, body: chunk.payload })))
        .run();
    }
  });
}

export async function getJob(db: Db, id: string) {
  const rows = await db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
  return rows[0];
}

/** An App's Job by id. Test Sends are left out unless `includeTests`: the
 *  App's own API never sees them, only the admin UI does. */
export async function getJobForApp(db: Db, appId: number, id: string, opts: { includeTests?: boolean } = {}) {
  const rows = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.appId, appId), eq(jobs.id, id), opts.includeTests ? undefined : isNull(jobs.origin)))
    .limit(1);
  return rows[0];
}

export async function listJobs(db: Db, opts: { appId?: number; limit: number; offset: number }) {
  const where = opts.appId !== undefined ? eq(jobs.appId, opts.appId) : undefined;
  return db
    .select()
    .from(jobs)
    .where(where)
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(opts.limit)
    .offset(opts.offset);
}

/* ------------------------------------------------------------------ */
/* Chunk processing                                                     */
/* ------------------------------------------------------------------ */

/** Pre-send skip check: a chunk that is no longer 'pending', or no longer in
 *  the round that was claimed, was already handled. */
const jobChunk = prepared((db) =>
  db
    .select()
    .from(jobChunks)
    .where(and(eq(jobChunks.jobId, sql.placeholder("jobId")), eq(jobChunks.chunkIndex, sql.placeholder("chunkIndex"))))
    .prepare(),
);

export async function getJobChunk(db: Db, jobId: string, chunkIndex: number) {
  return jobChunk(db).get({ jobId, chunkIndex });
}

/**
 * Settles one send round of a chunk: the at-least-once idempotency gate and
 * the job counter rollup in ONE transaction, called AFTER the round's
 * dispatch — claiming first would turn a crash mid-send into silent message
 * loss, and ADR 0002 prefers duplicates over loss.
 *
 * The claim matches only while the chunk is still 'pending' in `round`: it
 * adds this round's settled counts and either finishes the chunk ('done') or,
 * when `retryIndexes` is non-empty, advances it to the next round with those
 * recipients still to send, due at `nextRunAt`. Either way the lease and the
 * attempt count are cleared. Only when the claim matched does the parent
 * job's rollup apply: counters incremented (O(1) rows however many chunks
 * the job has), status moved queued → running, or to its terminal status
 * when this was the last chunk to finish.
 *
 * `claimed` is false when another run already settled this round — the
 * caller then skips history writes (the winner wrote them).
 * `jobFinished` is true when this call moved the job to a terminal status.
 */
export async function settleChunkRound(
  db: Db,
  input: {
    jobId: string;
    chunkIndex: number;
    round: number;
    sent: number;
    failed: number;
    retryIndexes: readonly number[];
    /** When the next round may run; ignored when the chunk finishes. */
    nextRunAt?: number;
    /** The lease the caller holds: the settle only applies while the chunk
     *  is still held under it. */
    leaseUntil: number;
  },
): Promise<{ claimed: boolean; jobFinished: boolean }> {
  const ts = now();
  const finishing = input.retryIndexes.length === 0;
  const chunkDone = finishing ? 1 : 0;
  const lastChunk = sql`${jobs.chunksDone} + ${chunkDone} >= ${jobs.chunkCount}`;

  return db.transaction((tx) => {
    const claim = tx
      .update(jobChunks)
      .set({
        status: finishing ? "done" : "pending",
        round: input.round + 1,
        retryIndexes: finishing ? null : JSON.stringify(input.retryIndexes),
        sent: sql`${jobChunks.sent} + ${input.sent}`,
        failed: sql`${jobChunks.failed} + ${input.failed}`,
        completedAt: finishing ? ts : null,
        updatedAt: ts,
        nextRunAt: finishing ? ts : (input.nextRunAt ?? ts),
        leaseUntil: null,
        attempts: 0,
      })
      .where(
        and(
          eq(jobChunks.jobId, input.jobId),
          eq(jobChunks.chunkIndex, input.chunkIndex),
          eq(jobChunks.status, "pending"),
          eq(jobChunks.round, input.round),
          eq(jobChunks.leaseUntil, input.leaseUntil),
        ),
      )
      .run();
    if (changes(claim) === 0) return { claimed: false, jobFinished: false };

    const rollup = tx
      .update(jobs)
      .set({
        sent: sql`${jobs.sent} + ${input.sent}`,
        failed: sql`${jobs.failed} + ${input.failed}`,
        chunksDone: sql`${jobs.chunksDone} + ${chunkDone}`,
        status: sql`CASE WHEN ${lastChunk} THEN (CASE WHEN ${jobs.failed} + ${input.failed} > 0 THEN 'completed_with_errors' ELSE 'completed' END) WHEN ${jobs.status} = 'queued' THEN 'running' ELSE ${jobs.status} END`,
        completedAt: sql`CASE WHEN ${lastChunk} THEN ${ts} ELSE ${jobs.completedAt} END`,
      })
      .where(eq(jobs.id, input.jobId))
      .returning({ status: jobs.status })
      .all();
    const status: JobStatus | undefined = rollup[0]?.status;
    return {
      claimed: true,
      jobFinished: finishing && (status === "completed" || status === "completed_with_errors"),
    };
  });
}

/* ------------------------------------------------------------------ */
/* Chunk runner leases                                                  */
/* ------------------------------------------------------------------ */

/**
 * Claims up to `limit` pending chunks that are due and not leased (or whose
 * lease has expired), leasing them until `leaseUntil`, oldest due first. One
 * statement, so two claims can never take the same chunk. Taking over an
 * expired lease counts as an attempt: the run that held it never finished.
 */
export async function claimDueChunks(db: Db, opts: { now: number; leaseUntil: number; limit: number }) {
  return db
    .update(jobChunks)
    .set({
      leaseUntil: opts.leaseUntil,
      attempts: sql`${jobChunks.attempts} + (CASE WHEN ${jobChunks.leaseUntil} IS NULL THEN 0 ELSE 1 END)`,
      updatedAt: opts.now,
    })
    .where(
      sql`rowid IN (SELECT rowid FROM ${jobChunks} WHERE ${jobChunks.status} = 'pending' AND ${jobChunks.nextRunAt} <= ${opts.now} AND (${jobChunks.leaseUntil} IS NULL OR ${jobChunks.leaseUntil} <= ${opts.now}) ORDER BY ${jobChunks.nextRunAt} LIMIT ${opts.limit})`,
    )
    .returning({
      jobId: jobChunks.jobId,
      chunkIndex: jobChunks.chunkIndex,
      round: jobChunks.round,
      attempts: jobChunks.attempts,
      leaseUntil: sql<number>`${jobChunks.leaseUntil}`,
    });
}

/** A run of `round` failed for an infrastructure reason: drop the lease,
 *  count the attempt, and make the chunk due again at `nextRunAt`. */
export async function releaseChunkForRetry(
  db: Db,
  input: { jobId: string; chunkIndex: number; round: number; leaseUntil: number; nextRunAt: number },
): Promise<void> {
  await db
    .update(jobChunks)
    .set({ leaseUntil: null, attempts: sql`${jobChunks.attempts} + 1`, nextRunAt: input.nextRunAt, updatedAt: now() })
    .where(
      and(
        eq(jobChunks.jobId, input.jobId),
        eq(jobChunks.chunkIndex, input.chunkIndex),
        eq(jobChunks.status, "pending"),
        eq(jobChunks.round, input.round),
        eq(jobChunks.leaseUntil, input.leaseUntil),
      ),
    );
}

/**
 * Extends a lease the caller still holds (same round, same lease value).
 * Returns false when it no longer does: the round settled, or the lease
 * expired and another run took the chunk over. Synchronous on purpose: the
 * caller records the new lease before anything else can read the old one.
 */
export function renewChunkLease(
  db: Db,
  input: { jobId: string; chunkIndex: number; round: number; leaseUntil: number; newLeaseUntil: number },
): boolean {
  const result = db
    .update(jobChunks)
    .set({ leaseUntil: input.newLeaseUntil })
    .where(
      and(
        eq(jobChunks.jobId, input.jobId),
        eq(jobChunks.chunkIndex, input.chunkIndex),
        eq(jobChunks.status, "pending"),
        eq(jobChunks.round, input.round),
        eq(jobChunks.leaseUntil, input.leaseUntil),
      ),
    )
    .run();
  return changes(result) > 0;
}

/** At boot nothing is running (one instance, ADR 0007), so every lease left
 *  behind belongs to a run the previous process never finished: release them
 *  now, counting the attempt, instead of waiting for them to expire. */
export async function releaseAbandonedLeases(db: Db): Promise<number> {
  const result = await db
    .update(jobChunks)
    .set({ leaseUntil: null, attempts: sql`${jobChunks.attempts} + 1` })
    .where(and(eq(jobChunks.status, "pending"), isNotNull(jobChunks.leaseUntil)));
  return changes(result);
}

/* ------------------------------------------------------------------ */
/* Messages                                                             */
/* ------------------------------------------------------------------ */

export type NewMessageRow = Omit<typeof messages.$inferInsert, "id" | "createdAt">;

const insertMessage = prepared((db) =>
  db
    .insert(messages)
    .values({
      jobId: sql.placeholder("jobId"),
      appId: sql.placeholder("appId"),
      recipient: sql.placeholder("recipient"),
      body: sql.placeholder("body"),
      provider: sql.placeholder("provider"),
      status: sql.placeholder("status"),
      reason: sql.placeholder("reason"),
      trackingId: sql.placeholder("trackingId"),
      createdAt: sql.placeholder("createdAt"),
    })
    .prepare(),
);

/** One prepared single-row insert per message, all in one transaction:
 *  faster than multi-row INSERTs that drizzle would build and prepare anew
 *  for every group. */
export async function insertMessages(db: Db, rows: readonly NewMessageRow[]): Promise<void> {
  if (rows.length === 0) return;
  const statement = insertMessage(db);
  const createdAt = now();
  db.transaction(() => {
    for (const row of rows) {
      statement.run({
        jobId: row.jobId,
        appId: row.appId,
        recipient: row.recipient,
        body: row.body ?? null,
        provider: row.provider ?? null,
        status: row.status,
        reason: row.reason ?? null,
        trackingId: row.trackingId ?? null,
        createdAt,
      });
    }
  });
}

/* ------------------------------------------------------------------ */
/* History                                                              */
/* ------------------------------------------------------------------ */

/** Newest first by id, which within a Job tracks insert time: that order
 *  comes straight off messages_job_idx (its trailing rowid), so a page reads
 *  offset + limit rows rather than sorting every message in the Job.
 *
 *  `before` (a message id) is the keyset cursor: the page starts just below
 *  it on the same index, so any page reads only `limit` rows however deep it
 *  is. When it is given, `offset` is ignored. */
export async function listMessagesByJob(
  db: Db,
  jobId: string,
  opts: { limit: number; offset?: number; before?: number },
) {
  return db
    .select()
    .from(messages)
    .where(and(eq(messages.jobId, jobId), opts.before === undefined ? undefined : lt(messages.id, opts.before)))
    .orderBy(desc(messages.id))
    .limit(opts.limit)
    .offset(opts.before === undefined ? (opts.offset ?? 0) : 0);
}

/**
 * Each row also carries its job's body: a plain request-level message is
 * stored once on the job, not repeated on every message row, so
 * `body ?? jobBody` is the text that went out. `templateName` is the
 * template's current name, null once it has been deleted.
 *
 * Always scoped to one App: messages_app_created_idx serves the order, and
 * `failedOnly` reads messages_app_failed_idx instead — its predicate is a
 * literal because SQLite only uses a partial index when the query states it.
 */
export async function listRecentMessages(
  db: Db,
  opts: { appId: number; failedOnly?: boolean; limit: number; offset: number },
) {
  const where = and(eq(messages.appId, opts.appId), opts.failedOnly ? sql`${messages.status} = 'failed'` : undefined);
  return db
    .select({
      ...getTableColumns(messages),
      jobBody: jobs.body,
      jobOrigin: jobs.origin,
      templateId: jobs.templateId,
      templateName: templates.name,
    })
    .from(messages)
    .leftJoin(jobs, eq(jobs.id, messages.jobId))
    .leftJoin(templates, and(eq(templates.id, jobs.templateId), eq(templates.appId, messages.appId)))
    .where(where)
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(opts.limit)
    .offset(opts.offset);
}

/* ------------------------------------------------------------------ */
/* Admins                                                               */
/* ------------------------------------------------------------------ */

export async function countAdmins(db: Db): Promise<number> {
  const rows = await db.select({ count: sql<number>`count(*)` }).from(admins);
  return rows[0]?.count ?? 0;
}

export async function getAdminByUsername(db: Db, username: string) {
  const rows = await db.select().from(admins).where(eq(admins.username, username)).limit(1);
  return rows[0];
}

export async function createAdmin(db: Db, input: { username: string; passwordHash: string }) {
  const ts = now();
  const rows = await db
    .insert(admins)
    .values({ username: input.username, passwordHash: input.passwordHash, createdAt: ts, updatedAt: ts })
    .returning();
  return firstOrThrow(rows, "createAdmin");
}

/** Replaces a password hash with a stronger one for the same password (the
 *  argon2id upgrade at sign-in). Sessions stay valid. */
export async function upgradeAdminPasswordHash(db: Db, id: number, passwordHash: string): Promise<void> {
  await db.update(admins).set({ passwordHash, updatedAt: now() }).where(eq(admins.id, id));
}

/** Sets a new password and bumps the session version, which signs out every
 *  existing session. Returns the new version, or undefined for no such admin. */
export async function updateAdminPassword(db: Db, id: number, passwordHash: string): Promise<number | undefined> {
  const rows = await db
    .update(admins)
    .set({ passwordHash, sessionVersion: sql`${admins.sessionVersion} + 1`, updatedAt: now() })
    .where(eq(admins.id, id))
    .returning({ sessionVersion: admins.sessionVersion });
  return rows[0]?.sessionVersion;
}

/* ------------------------------------------------------------------ */
/* Idempotency keys                                                     */
/* ------------------------------------------------------------------ */

/**
 * Claims `key` for a request. Succeeds for a new key, and takes over an
 * existing one when it has expired (created before `expiredBefore`) or when
 * the same request claimed it but never finished (locked before
 * `lockExpiredBefore`, e.g. a crashed process). False means another request
 * holds it — the caller reads the row to replay, reject, or report it busy.
 */
export async function claimIdempotencyKey(
  db: Db,
  input: { appId: number; key: string; requestHash: string; expiredBefore: number; lockExpiredBefore: number },
): Promise<boolean> {
  const ts = now();
  const result = await db
    .insert(idempotencyKeys)
    .values({ appId: input.appId, key: input.key, requestHash: input.requestHash, createdAt: ts, lockedAt: ts })
    .onConflictDoUpdate({
      target: [idempotencyKeys.appId, idempotencyKeys.key],
      set: { requestHash: input.requestHash, responseStatus: null, responseBody: null, createdAt: ts, lockedAt: ts },
      setWhere: sql`${idempotencyKeys.createdAt} < ${input.expiredBefore} OR (${idempotencyKeys.responseStatus} IS NULL AND ${idempotencyKeys.lockedAt} < ${input.lockExpiredBefore} AND ${idempotencyKeys.requestHash} = ${input.requestHash})`,
    });
  return changes(result) > 0;
}

export async function getIdempotencyKey(db: Db, appId: number, key: string) {
  const rows = await db
    .select()
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.appId, appId), eq(idempotencyKeys.key, key)))
    .limit(1);
  return rows[0];
}

export async function completeIdempotencyKey(
  db: Db,
  input: { appId: number; key: string; status: number; body: string },
): Promise<void> {
  await db
    .update(idempotencyKeys)
    .set({ responseStatus: input.status, responseBody: input.body })
    .where(and(eq(idempotencyKeys.appId, input.appId), eq(idempotencyKeys.key, input.key)));
}

/** Drops an unfinished claim so the client can retry the request. */
export async function releaseIdempotencyKey(db: Db, appId: number, key: string): Promise<void> {
  await db
    .delete(idempotencyKeys)
    .where(
      and(eq(idempotencyKeys.appId, appId), eq(idempotencyKeys.key, key), isNull(idempotencyKeys.responseStatus)),
    );
}

/* ------------------------------------------------------------------ */
/* Daily quota                                                          */
/* ------------------------------------------------------------------ */

/**
 * Adds `count` recipients to the App's usage for `day` unless that would
 * take it past `quota` — atomically, so concurrent requests can't both slip
 * under. False means over quota; nothing was added.
 */
export async function consumeDailyQuota(
  db: Db,
  input: { appId: number; day: string; count: number; quota: number },
): Promise<boolean> {
  if (input.count > input.quota) return false;
  const result = await db
    .insert(appUsage)
    .values({ appId: input.appId, day: input.day, recipients: input.count })
    .onConflictDoUpdate({
      target: [appUsage.appId, appUsage.day],
      set: { recipients: sql`${appUsage.recipients} + ${input.count}` },
      setWhere: sql`${appUsage.recipients} + ${input.count} <= ${input.quota}`,
    });
  return changes(result) > 0;
}

export async function getAppUsage(db: Db, appId: number, day: string): Promise<number> {
  const rows = await db
    .select({ recipients: appUsage.recipients })
    .from(appUsage)
    .where(and(eq(appUsage.appId, appId), eq(appUsage.day, day)))
    .limit(1);
  return rows[0]?.recipients ?? 0;
}

export async function setAppDailyQuota(db: Db, id: number, quota: number | null): Promise<boolean> {
  const result = await db.update(apps).set({ dailyQuota: quota }).where(eq(apps.id, id));
  return changes(result) > 0;
}

/* ------------------------------------------------------------------ */
/* Retention                                                            */
/* ------------------------------------------------------------------ */

/**
 * One maintenance run's slice of the retention purge (RETENTION_DAYS): finished
 * jobs created before the cutoff, oldest first, with their messages and
 * chunk rows. Messages are found through their job (messages_job_idx), so
 * no index on messages.created_at is paid for on every recipient insert.
 *
 * Each round is one transaction: up to `batchRows` messages of the oldest
 * purgeable jobs — picked by a LIMITed subquery — then the chunks and rows
 * of those jobs left with no messages (payloads and round results go with
 * the job row, ON DELETE CASCADE). A job with more messages than one round
 * deletes stays until a later round empties it, so no message outlives its
 * job. At most `maxBatches` rounds per run keep each run short: bun:sqlite
 * blocks the event loop while a statement runs. Unfinished jobs are never
 * purged; the Chunk runner finishes every chunk eventually.
 */
export async function purgeOlderThan(
  db: Db,
  days: number,
  opts: { batchRows: number; maxBatches: number },
): Promise<{ messages: number; jobChunks: number; jobs: number }> {
  const cutoff = now() - days * 86400;

  let messagesDeleted = 0;
  let jobChunksDeleted = 0;
  let jobsDeleted = 0;
  for (let batch = 0; batch < opts.maxBatches; batch++) {
    // Deterministic, so every statement of the batch agrees on the set.
    const purgeable = db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(lt(jobs.createdAt, cutoff), isNotNull(jobs.completedAt)))
      .orderBy(asc(jobs.createdAt), asc(jobs.id))
      .limit(opts.batchRows);
    const messageIds = db
      .select({ id: messages.id })
      .from(messages)
      .where(inArray(messages.jobId, purgeable))
      .limit(opts.batchRows);
    const [messagesChanged, chunksChanged, jobsChanged] = db.transaction((tx) => [
      changes(tx.delete(messages).where(inArray(messages.id, messageIds)).run()),
      changes(
        tx
          .delete(jobChunks)
          .where(
            and(
              inArray(jobChunks.jobId, purgeable),
              sql`NOT EXISTS (SELECT 1 FROM ${messages} WHERE ${messages.jobId} = ${jobChunks.jobId})`,
            ),
          )
          .run(),
      ),
      changes(
        tx
          .delete(jobs)
          .where(
            and(inArray(jobs.id, purgeable), sql`NOT EXISTS (SELECT 1 FROM ${messages} WHERE ${messages.jobId} = ${jobs.id})`),
          )
          .run(),
      ),
    ]);
    messagesDeleted += messagesChanged;
    jobChunksDeleted += chunksChanged;
    jobsDeleted += jobsChanged;
    if (messagesChanged < opts.batchRows && jobsChanged < opts.batchRows) break;
  }

  return { messages: messagesDeleted, jobChunks: jobChunksDeleted, jobs: jobsDeleted };
}

/** Idempotency keys past their replay window, and usage rows for days
 *  before `beforeDay` (YYYY-MM-DD). */
export async function purgeExpiredKeysAndUsage(
  db: Db,
  opts: { keysCreatedBefore: number; beforeDay: string; batchRows: number; maxBatches: number },
): Promise<{ idempotencyKeys: number; appUsage: number }> {
  let keysDeleted = 0;
  for (let batch = 0; batch < opts.maxBatches; batch++) {
    const result = await db.run(
      sql`DELETE FROM ${idempotencyKeys} WHERE rowid IN (SELECT rowid FROM ${idempotencyKeys} WHERE ${idempotencyKeys.createdAt} < ${opts.keysCreatedBefore} LIMIT ${opts.batchRows})`,
    );
    keysDeleted += changes(result);
    if (changes(result) < opts.batchRows) break;
  }
  const usageResult = await db.delete(appUsage).where(lt(appUsage.day, opts.beforeDay));
  return { idempotencyKeys: keysDeleted, appUsage: changes(usageResult) };
}
