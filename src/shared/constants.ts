/**
 * Sizing constants. Chunk size and concurrency are kept from the Workers
 * days on purpose: they bound how hard one Job hits the providers.
 */

/** Recipients per Chunk. */
export const CHUNK_SIZE = 250;

/** Hard cap on recipients per bulk Job (v1 guardrail, Q21). */
export const MAX_JOB_RECIPIENTS = 50_000;

/** Sync /send cap; bigger sends must use the job path. */
export const MAX_SYNC_RECIPIENTS = 100;

/**
 * Max accepted JSON body for a sync /sms/send request. Derived from the
 * worst legitimate shape: MAX_SYNC_RECIPIENTS (100) recipients, each up to
 * ~1 KB of message text (MAX_MESSAGE_LENGTH) plus its `to` string and a
 * bounded `vars` object (MAX_VARS_KEYS × MAX_VAR_VALUE_LENGTH) — comfortably
 * under 200 KiB with JSON overhead; 256 KiB leaves headroom without opening
 * the door to much larger inline payloads on the synchronous path.
 */
export const MAX_SYNC_BODY_BYTES = 256 * 1024;

/**
 * Max accepted JSON body for job submission (25 MiB). The body is read,
 * JSON-parsed and written back out as chunk payloads in one transaction, so
 * a request briefly holds several copies of it; the cap keeps that bounded
 * (Bun.serve's maxRequestBodySize is set just above it, src/server.ts).
 *
 * This does mean the theoretical worst case — MAX_JOB_RECIPIENTS (50,000)
 * recipients each carrying a per-recipient message at MAX_MESSAGE_LENGTH
 * (1,000 chars) — is ~50 MB of message text alone, well over this cap. Such
 * jobs must be split into multiple /sms/jobs submissions; see README.
 */
export const MAX_BODY_BYTES = 25 * 1024 * 1024;

/** Message body length cap (matches acadion's contract). */
export const MAX_MESSAGE_LENGTH = 1000;

/** Cap on a stored/returned failure reason. */
export const MAX_REASON_LENGTH = 500;

/** Template name length cap. */
export const MAX_TEMPLATE_NAME_LENGTH = 64;

/** Max distinct keys accepted in one recipient's `vars` object. */
export const MAX_VARS_KEYS = 20;

/** Max length of a single `vars` value; shares the message-body cap since a
 *  rendered template value ends up inline in the message body anyway. */
export const MAX_VAR_VALUE_LENGTH = MAX_MESSAGE_LENGTH;

/** History retention (Q9); enforced by the maintenance purge. */
export const RETENTION_DAYS = 90;

/** Daily-quota usage rows are kept this long (for the admin view), then purged. */
export const USAGE_RETENTION_DAYS = 7;
/** UTC calendar day (YYYY-MM-DD) that daily-quota usage is counted under. */
export const usageDay = (date: Date = new Date()): string => date.toISOString().slice(0, 10);

/** Chunk retry backoff after an infrastructure error (a database or code
 *  error while running a round): RETRY_BASE_SECONDS * 2^attempts, capped. */
export const RETRY_BASE_SECONDS = 30;
export const RETRY_MAX_SECONDS = 3600;

/** Send rounds per chunk: round 0 plus up to SEND_ROUNDS - 1 retries of the
 *  recipients every provider failed retryably (transport or provider-side,
 *  see FailureKind). Round n ≥ 1 is due SEND_RETRY_BASE_SECONDS * 2^(n-1)
 *  after the previous round settled: 60s, 120s, 240s. */
export const SEND_ROUNDS = 4;
export const SEND_RETRY_BASE_SECONDS = 60;

/** Chunk runner (src/jobs/runner.ts): chunks run at once, across all Jobs.
 *  Protects provider rate limits: ~5 × 250 recipients in flight. */
export const CHUNK_CONCURRENCY = 5;
/** How long a claim holds a chunk before another run may take it over.
 *  Renewed every CHUNK_LEASE_RENEW_SECONDS while the round runs. */
export const CHUNK_LEASE_SECONDS = 15 * 60;
/** While a round runs, its lease is extended this often, so only a run the
 *  process lost (crash, kill, a stalled event loop) ever lets it expire. */
export const CHUNK_LEASE_RENEW_SECONDS = 5 * 60;
/** Runs of one round that may fail (infrastructure error or lost lease)
 *  before the chunk is force-finished: about an hour of RETRY_* backoff
 *  (60 + 120 + … + 1920 s). */
export const CHUNK_MAX_ATTEMPTS = 6;
/** How often an idle runner looks for due chunks. Accepting a Job wakes it
 *  at once; the poll catches retry rounds and backoffs coming due. */
export const CHUNK_POLL_MS = 1000;

/** Maintenance (src/jobs/maintenance.ts): how often the retention purge runs. */
export const MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000;

/** Retention purge, per table per maintenance run: up to PURGE_MAX_BATCHES
 *  deletes of PURGE_BATCH_ROWS rows each. Each delete blocks the event loop
 *  while it runs (bun:sqlite is synchronous), so they stay small and the
 *  purge catches up across runs. */
export const PURGE_BATCH_ROWS = 1000;
export const PURGE_MAX_BATCHES = 20;

/** Idempotency-Key: how long a stored response is replayed, and how long a
 *  claim whose request never finished (crashed process) blocks a retry
 *  before the retry may take it over. */
export const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
export const IDEMPOTENCY_LOCK_SECONDS = 120;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/** Provider circuit breaker (per process): after this many consecutive
 *  attempts that ended in transport failures only, the provider is tried
 *  last for BREAKER_OPEN_SECONDS. */
export const BREAKER_FAILURE_THRESHOLD = 3;
export const BREAKER_OPEN_SECONDS = 60;

/** Permissive phone validation ported from acadion (BD-flavored, not enforced). */
export const PHONE_REGEX = /^\+?[0-9]{11,14}$/;

/** Characters of a template token name (uppercase alnum + underscore). */
const TEMPLATE_TOKEN_CHARS = "[A-Z0-9_]";

/** Template placeholder token: %NAME%. */
export const TEMPLATE_TOKEN_REGEX = new RegExp(`%(${TEMPLATE_TOKEN_CHARS}+)%`, "g");

/** A bare token name as an API field names it (e.g. `requiredTemplateTokens`). */
export const TEMPLATE_TOKEN_NAME_REGEX = new RegExp(`^${TEMPLATE_TOKEN_CHARS}{1,64}$`);

/** Session cookie name for the admin UI. The __Host- prefix makes browsers
 *  accept it only Secure, host-only, and Path=/, so a sibling subdomain
 *  can't set or shadow it. (http://localhost still works: browsers treat it
 *  as a secure context.) */
export const SESSION_COOKIE = "__Host-sms_admin_session";
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
/** Upper bound on admin password input (hashing cost grows with it). */
export const MAX_PASSWORD_LENGTH = 1024;
