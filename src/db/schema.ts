/**
 * Drizzle schema (SQLite, bun:sqlite). Column names are snake_case in SQL,
 * fields are camelCase in TS — see the explicit column-name argument on
 * every column below. Timestamps are unix seconds everywhere (integer
 * columns, computed via `Math.floor(Date.now() / 1000)` by callers).
 */

import { sql } from "drizzle-orm";
import { foreignKey, index, int, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { PROVIDER_NAMES } from "../shared/types";

/** Closed enumerations that don't have a shared/types.ts export of their own. */
const JOB_KINDS = ["sync", "bulk"] as const;
/** Who created a Job other than the App's own API; null = the API. */
export const JOB_ORIGINS = ["test"] as const;
const JOB_STATUSES = ["queued", "running", "completed", "completed_with_errors", "failed"] as const;
const JOB_CHUNK_STATUSES = ["pending", "done", "failed"] as const;
const MESSAGE_STATUSES = ["sent", "failed"] as const;

export const admins = sqliteTable("admins", {
  id: int("id").primaryKey({ autoIncrement: true }),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  /** Bumped on password change; session cookies signed with an older version
   *  stop verifying, so a password change logs out every other session. */
  sessionVersion: int("session_version").notNull().default(0),
  createdAt: int("created_at").notNull(),
  updatedAt: int("updated_at").notNull(),
});

export const apps = sqliteTable("apps", {
  id: int("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  /** sha256 hex of the full API key; the key itself is never stored. */
  keyHash: text("key_hash").notNull().unique(),
  keyPrefix: text("key_prefix").notNull(),
  isActive: int("is_active", { mode: "boolean" }).notNull().default(true),
  /** Max recipients per UTC day across sends and jobs; null = unlimited. */
  dailyQuota: int("daily_quota"),
  createdAt: int("created_at").notNull(),
});

export const providerSettings = sqliteTable("provider_settings", {
  provider: text("provider", { enum: PROVIDER_NAMES }).primaryKey(),
  enabled: int("enabled", { mode: "boolean" }).notNull().default(true),
  priority: int("priority").notNull(),
  /** Nullable global default sender id. */
  senderId: text("sender_id"),
  /** AES-GCM ciphertext, same format as masking_profiles.api_key_enc. */
  apiKeyEnc: text("api_key_enc"),
  /** mimsms account username. */
  username: text("username"),
  /** mimsms sender name. */
  senderName: text("sender_name"),
  updatedAt: int("updated_at"),
});

export const appProviders = sqliteTable(
  "app_providers",
  {
    appId: int("app_id").notNull(),
    provider: text("provider", { enum: PROVIDER_NAMES }).notNull(),
    enabled: int("enabled", { mode: "boolean" }).notNull().default(true),
    priority: int("priority").notNull(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.provider] })],
);

/** App Credentials: an App's own override of the global provider_settings
 *  credentials, field by field (null = use the global value). Applies to
 *  every Send and Job of the App; a Masking Profile overrides it in turn. */
export const appProviderCredentials = sqliteTable(
  "app_provider_credentials",
  {
    appId: int("app_id").notNull(),
    provider: text("provider", { enum: PROVIDER_NAMES }).notNull(),
    senderId: text("sender_id"),
    senderName: text("sender_name"),
    username: text("username"),
    /** AES-GCM ciphertext, same format as provider_settings.api_key_enc. */
    apiKeyEnc: text("api_key_enc"),
    updatedAt: int("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.provider] })],
);

export const maskingProfiles = sqliteTable(
  "masking_profiles",
  {
    id: int("id").primaryKey({ autoIncrement: true }),
    appId: int("app_id").notNull(),
    provider: text("provider", { enum: PROVIDER_NAMES }).notNull(),
    label: text("label").notNull(),
    senderId: text("sender_id"),
    senderName: text("sender_name"),
    username: text("username"),
    /** AES-GCM ciphertext; null when the profile only overrides sender identity. */
    apiKeyEnc: text("api_key_enc"),
    createdAt: int("created_at").notNull(),
  },
  (t) => [uniqueIndex("masking_profiles_app_provider_label_unique").on(t.appId, t.provider, t.label)],
);

export const templates = sqliteTable(
  "templates",
  {
    id: int("id").primaryKey({ autoIncrement: true }),
    appId: int("app_id").notNull(),
    name: text("name").notNull(),
    body: text("body").notNull(),
    createdAt: int("created_at").notNull(),
    updatedAt: int("updated_at").notNull(),
  },
  (t) => [uniqueIndex("templates_app_name_unique").on(t.appId, t.name)],
);

export const jobs = sqliteTable(
  "jobs",
  {
    /** uuid */
    id: text("id").primaryKey(),
    appId: int("app_id").notNull(),
    kind: text("kind", { enum: JOB_KINDS }).notNull(),
    /** null = sent by the App through the API; "test" = an Admin's Test
     *  Send. Test sends are hidden from the App's API and left out of the
     *  volume charts and delivery stats. */
    origin: text("origin", { enum: JOB_ORIGINS }),
    status: text("status", { enum: JOB_STATUSES }).notNull(),
    body: text("body"),
    templateId: int("template_id"),
    maskingProfile: text("masking_profile"),
    total: int("total").notNull().default(0),
    sent: int("sent").notNull().default(0),
    failed: int("failed").notNull().default(0),
    chunkCount: int("chunk_count").notNull().default(0),
    chunksDone: int("chunks_done").notNull().default(0),
    error: text("error"),
    createdAt: int("created_at").notNull(),
    completedAt: int("completed_at"),
  },
  (t) => [
    // id breaks created_at ties so paginated listings are stable.
    index("jobs_app_created_idx").on(t.appId, t.createdAt, t.id),
    index("jobs_created_idx").on(t.createdAt, t.id),
    // Partial: only queued/running jobs are in it, so the sync sends that
    // make up most rows never write to it. Queries must repeat the predicate
    // as literals (not bound parameters) for SQLite to use the index.
    index("jobs_unfinished_idx")
      .on(t.appId, t.status)
      .where(sql`status IN ('queued', 'running')`),
  ],
);

export const jobChunks = sqliteTable(
  "job_chunks",
  {
    jobId: text("job_id").notNull(),
    chunkIndex: int("chunk_index").notNull(),
    status: text("status", { enum: JOB_CHUNK_STATUSES }).notNull().default("pending"),
    sent: int("sent").notNull().default(0),
    failed: int("failed").notNull().default(0),
    completedAt: int("completed_at"),
    /** Recipients in this chunk. */
    total: int("total").notNull().default(0),
    /** Send round, 0 = first attempt. */
    round: int("round").notNull().default(0),
    /** JSON array of chunk-relative recipient indexes still to send in
     *  `round`; null means every recipient (round 0). */
    retryIndexes: text("retry_indexes"),
    /** Last progress: insert, round settle, or claim. */
    updatedAt: int("updated_at").notNull().default(0),
    /** When the current round may run (unix seconds): now for round 0, after
     *  the round backoff for later rounds, after the infrastructure-error
     *  backoff when a run failed. */
    nextRunAt: int("next_run_at").notNull().default(0),
    /** Set while the Chunk runner holds the chunk; once it passes, the chunk
     *  is claimable again (a crashed or killed run is redelivered). */
    leaseUntil: int("lease_until"),
    /** Runs of the current round that ended in an infrastructure error or an
     *  expired lease. Past CHUNK_MAX_ATTEMPTS the chunk is force-finished. */
    attempts: int("attempts").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.chunkIndex] }),
    // Partial: only pending chunks, which is all the runner ever claims.
    index("job_chunks_due_idx")
      .on(t.nextRunAt)
      .where(sql`status = 'pending'`),
  ],
);

/** One Chunk's payload (a ChunkPayload as JSON), written with its Job and
 *  deleted when the Job finishes or is purged (ADR 0007). */
export const jobChunkPayloads = sqliteTable(
  "job_chunk_payloads",
  {
    jobId: text("job_id").notNull(),
    chunkIndex: int("chunk_index").notNull(),
    body: text("body").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.chunkIndex] }),
    foreignKey({ columns: [t.jobId], foreignColumns: [jobs.id] }).onDelete("cascade"),
  ],
);

/** Dispatch results of one Send Round, written right after the dispatch and
 *  deleted once the round is settled, so running the round again replays
 *  them instead of sending again (ADR 0005). */
export const chunkRoundResults = sqliteTable(
  "chunk_round_results",
  {
    jobId: text("job_id").notNull(),
    chunkIndex: int("chunk_index").notNull(),
    round: int("round").notNull(),
    /** JSON array of DispatchResultItem. */
    body: text("body").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.chunkIndex, t.round] }),
    foreignKey({ columns: [t.jobId], foreignColumns: [jobs.id] }).onDelete("cascade"),
  ],
);

export const messages = sqliteTable(
  "messages",
  {
    id: int("id").primaryKey({ autoIncrement: true }),
    jobId: text("job_id").notNull(),
    appId: int("app_id").notNull(),
    recipient: text("recipient").notNull(),
    body: text("body"),
    /** Plain text, not the ProviderName enum: dev/test dispatch may record "fake". */
    provider: text("provider"),
    status: text("status", { enum: MESSAGE_STATUSES }).notNull(),
    reason: text("reason"),
    trackingId: text("tracking_id"),
    createdAt: int("created_at").notNull(),
  },
  // Messages are the highest-volume write (one row per recipient), so each
  // index here is paid for on every recipient. Nothing indexes created_at
  // alone: retention purges messages through their jobs, and the stats read
  // the jobs rollup instead.
  (t) => [
    // An App's messages newest first. The rowid trails every index, so
    // ORDER BY created_at DESC, id DESC needs no sort.
    index("messages_app_created_idx").on(t.appId, t.createdAt),
    // A Job's messages (ORDER BY id DESC, from the trailing rowid), and the
    // retention purge.
    index("messages_job_idx").on(t.jobId),
    // Partial: an App's failed messages, written only for failures, so the
    // Failed filter and failure reasons never walk the sent ones.
    index("messages_app_failed_idx")
      .on(t.appId, t.createdAt)
      .where(sql`status = 'failed'`),
  ],
);

/** Stored responses for `Idempotency-Key` requests (src/api/idempotency.ts). */
export const idempotencyKeys = sqliteTable(
  "idempotency_keys",
  {
    appId: int("app_id").notNull(),
    key: text("key").notNull(),
    /** sha256 of method + path + raw body; a reused key with a different
     *  request is rejected rather than replayed. */
    requestHash: text("request_hash").notNull(),
    /** Null while the first request is still in flight. */
    responseStatus: int("response_status"),
    responseBody: text("response_body"),
    createdAt: int("created_at").notNull(),
    lockedAt: int("locked_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.key] }), index("idempotency_keys_created_idx").on(t.createdAt)],
);

/** Per-App recipient counter for the daily quota (apps.daily_quota). */
export const appUsage = sqliteTable(
  "app_usage",
  {
    appId: int("app_id").notNull(),
    /** UTC calendar day, YYYY-MM-DD. */
    day: text("day").notNull(),
    recipients: int("recipients").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.appId, t.day] })],
);
