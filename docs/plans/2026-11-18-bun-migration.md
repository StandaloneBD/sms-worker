# Plan: move sms-worker from Cloudflare Workers to a Bun server in a container

Status: implemented 2026-11-18 (phases 0–8); cutover (phase 9) not done. See "As built" at the end for where the code differs from this plan.

## Why

BulkSMSBD, MiMSMS and most other Bangladeshi SMS providers only accept calls
from allowlisted IP addresses. A Worker's outbound calls come from Cloudflare's
shared address ranges, which providers won't allowlist. Running the app on our
own VPS gives it **one fixed outbound IP** to hand to every provider.

Target: Bun only (no Workers compatibility layer, no Node-portability shims),
latest TypeScript, one container on the VPS, SQLite on a volume.

Versions on npm today: `bun` 1.4.4, `typescript` 7.0.2 (the native Go
compiler), `drizzle-orm` 0.45.4, `drizzle-kit` 0.31.11, `hono` 4.13.19.

## What we keep

Most of the code isn't Cloudflare-specific and moves as-is:

- **Hono** and the whole admin UI (Hono JSX). Hono runs on Bun natively.
- **drizzle** and `src/db/schema.ts`. D1 is SQLite, so the schema and the
  existing `drizzle/*.sql` migrations work unchanged on `bun:sqlite`.
- Provider adapters (`src/sms/*`), dispatch and failover, templates,
  validation, IP allowlist matching, idempotency, Daily Quota, the domain
  vocabulary in CONTEXT.md.
- WebCrypto calls (`crypto.subtle.*`). Bun implements WebCrypto, with one
  exception (see below).

## Cloudflare pieces and what replaces them

| Cloudflare today | Used for | On the VPS | Why |
|---|---|---|---|
| D1 (`DB`) | everything durable | **`bun:sqlite` file on a volume** (WAL), drizzle `bun-sqlite` driver | Same SQL dialect; no network hop; real transactions |
| KV (`CACHE`) | auth verdict + per-App dispatch config, as a D1-outage shield (ADR 0002/0003) | **Removed** | The shield exists because D1 is a remote service that can be down while the Worker is up. A local SQLite file is down only when the process or disk is, and then a cache in the same process or in Redis doesn't save a send. |
| R2 (`PAYLOADS`) | Job payload NDJSON + round checkpoints (ADR 0005) | **SQLite tables** `job_chunk_payloads`, `chunk_round_results` | One store, one backup, written in the same transaction as the Job; deleting a Job cascades, so no orphan objects |
| Queues + DLQ | one message per Chunk Send Round; retries; dead-lettering | **Lease-based Chunk runner over `job_chunks`** (in-process) | `job_chunks` already holds the durable state (status, round, retry indexes, re-enqueue count). A queue only duplicates it. Details below. |
| Cron trigger | Reaper + retention purge | **In-process timer** (every 15 min) | Single instance; no scheduler needed |
| Rate Limiting (`SEND_LIMITER`, `LOGIN_LIMITER`) | per-App sends, per-IP logins | **In-memory fixed window** behind a small interface | Single instance. Swap for Redis if we ever run more than one. |
| Static Assets + `_headers` | `public/` | `serveStatic` from `hono/bun` + a header middleware | |
| `waitUntil` | background KV writes, best-effort history | plain un-awaited promise, tracked for graceful shutdown | Process is long-lived |
| `CF-Connecting-IP` | caller address for the IP Allowlist (ADR 0006) and login limiter | `X-Real-IP`, set by Caddy to the TCP peer, trusted only when the request comes from Caddy's address | Security-relevant: must not trust a client-settable header |
| `crypto.subtle.timingSafeEqual` | constant-time compares | `timingSafeEqual` from `node:crypto` (Bun implements it) | Cloudflare-only extension |
| Workers Logs / traces | observability | JSON lines on stdout (already the format), read with `docker logs` or shipped by whatever the VPS uses | |
| `wrangler secret`, `vars` | config | env vars, validated once at boot into a typed `Config` | |

### On Redis

Redis is available on the VPS, but with **one app instance** nothing here
needs it: SQLite holds all durable state and the rate limiter fits in memory.
Adding Redis would add a second thing that can be down without making any
send safer. Keep the rate limiter and Chunk runner behind interfaces so a
Redis-backed version (Bun has a built-in client, `Bun.redis`; BullMQ for a
real queue) is a contained change if we ever scale out. Using Cloudflare
Queues/KV over their REST APIs from the VPS is possible but is the worst of
both: remote latency, a Cloudflare dependency, and pull-consumer plumbing.

## The Chunk runner (replaces Queues, DLQ and the Reaper's re-enqueue)

Add to `job_chunks`: `next_run_at` (when the current round may run),
`lease_until` (null when not leased), `attempts` (infrastructure-error tries
in the current round).

- **Claim.** A loop in the server process, at most `CHUNK_CONCURRENCY` (5,
  same as today's `max_concurrency`) in flight:
  `UPDATE job_chunks SET lease_until = now + LEASE, attempts = attempts + 1
  WHERE (job_id, chunk_index) IN (SELECT … WHERE status = 'pending' AND
  next_run_at <= now AND (lease_until IS NULL OR lease_until < now)
  ORDER BY next_run_at LIMIT n) RETURNING …`. Poll every ~1 s when idle; also
  wake immediately when a Job is accepted.
- **Run a round.** Exactly today's `processChunkMessage` body: read payload,
  replay checkpoint or dispatch, write checkpoint, `settleChunkRound`, write
  history. Ordering (dispatch → checkpoint → settle → history) is unchanged,
  so at-least-once and checkpoint replay (ADR 0002/0005) hold.
- **Next round.** `settleChunkRound` sets `next_run_at = now + backoff`
  (60/120/240 s), clears the lease, resets `attempts`. No enqueue step, so the
  "failed enqueue → mark idle" path disappears.
- **Infrastructure error.** Clear the lease, `next_run_at = now +
  backoffSeconds(attempts)`.
- **Dead letter.** When `attempts` passes `MAX_ATTEMPTS` (5 today), call the
  existing `forceFinishChunk` instead of retrying.
- **Crash or kill mid-round.** The lease expires and the chunk is claimed
  again: checkpoint replay if the dispatch finished, a duplicate send if it
  didn't — the same guarantee as a Queues redelivery today.
- **Reaper.** Lease expiry replaces "re-enqueue stale chunks". The 15-minute
  job keeps force-finishing chunks stuck past `CHUNK_MAX_REQUEUES` (now:
  leased-and-expired too many times) and the retention purge.

Concept changes for CONTEXT.md: "queue message for a round" goes away; a
Chunk is simply due in its current Send Round at `next_run_at`.

## New layout

```
src/
  server.ts          boot: load Config, open DB + migrate, build Services,
                     Bun.serve(app), start Chunk runner + maintenance timer,
                     SIGTERM → stop claiming, drain, close DB
  config.ts          env → typed Config, fail fast on missing/invalid
  services.ts        { config, db, limiter, runner } — replaces `Env`
  db/client.ts       bun:sqlite + PRAGMAs (WAL, busy_timeout, foreign_keys,
                     synchronous=NORMAL) + drizzle
  jobs/runner.ts     lease-based Chunk runner (from queue/consumer.ts)
  jobs/maintenance.ts force-finish + retention (from queue/scheduled.ts)
  infra/rate-limit.ts in-memory fixed window, `RateLimiter` interface
  infra/client-ip.ts  one place that decides the caller address
  api/ ui/ sms/ core/ shared/   as today, `env: Env` → `svc: Services`
```

Deleted: `wrangler.jsonc`, `worker-configuration.d.ts`, `vitest.config.ts`,
`public/_headers`, `src/core/auth-cache.ts`, the KV halves of
`src/core/plan.ts` and `src/api/auth.ts`, `src/core/payload.ts`'s R2 code.

`Env` is threaded through ~24 files today (`c.env`, `env: Env`). Replace it
with a `Services` object set once as a Hono variable (`c.var.svc`) and passed
explicitly to the runner and maintenance code. Mostly mechanical.

## Changes in detail

### Database
- Driver: `drizzle-orm/bun-sqlite`. Migrations: `drizzle-orm/bun-sqlite/migrator`
  at boot against `drizzle/`. `drizzle.config.ts` gets `dbCredentials.url`
  for drizzle-kit.
- **`db.batch()` doesn't exist on bun-sqlite**, and its transactions are
  synchronous (`db.transaction((tx) => …)` must not return a promise). The
  six batch call sites in `src/db/queries.ts` (`runBatched`,
  `settleChunkRound`, message inserts, purge) become sync transactions using
  `.run()` / `.all()`. The claim-token trick in `settleChunkRound` can become
  a plain "claim, and only if a row changed, roll up" inside one transaction.
- D1-sized limits relax: `bun:sqlite` allows ~32k bound params (D1: 100), so
  message inserts can batch the whole chunk in one statement; purge and
  reaper budgets (`PURGE_*`, `REAPER_*`) can grow. Not urgent.
- Payload tables: `job_chunk_payloads(job_id, chunk_index, body)` and
  `chunk_round_results(job_id, chunk_index, round, body)`, both
  `ON DELETE CASCADE` from `jobs`. Drop `payload_offset/payload_length` and
  the legacy `jobs/{jobId}.json` read path. Job acceptance writes the Job,
  its chunks and their payloads in one transaction.

### Auth and caching (supersedes ADR 0003, amends ADR 0002/0006)
- `authMiddleware`: one SQLite read per request, no cache, no fallback.
  Rotation and deactivation are immediate, always.
- `buildDispatchPlan`: read config from SQLite each time (microseconds).
  `invalidateAppConfig`, `invalidateAllAppConfigs` and their admin-UI calls
  go away.
- ADR 0006's "allowlist holds during a D1 outage via the KV verdict" no
  longer applies; there's no separate outage.

### Caller IP (ADR 0006, amended by ADR 0007)
Caddy terminates TLS for `sms.shihabmridha.com` and proxies to the app.
Caddy sets the caller's address in its own header, replacing any value the
client sent:

```
sms.shihabmridha.com {
	reverse_proxy sms-worker:3000 {
		header_up X-Real-IP {remote_host}
	}
}
```

`{remote_host}` is the TCP peer Caddy saw, never a forwarded header. (Caddy's
`{client_ip}` honours `trusted_proxies`, which we don't configure.)

`infra/client-ip.ts`:
- Reads the direct peer with `getConnInfo` (`hono/bun`, backed by
  `server.requestIP`).
- Trusts `X-Real-IP` only when that peer is inside `TRUSTED_PROXY_CIDRS`
  (Caddy's address: the Docker network subnet, or `127.0.0.1/32` if Caddy
  runs on the host). Matching reuses `src/shared/ip.ts`.
- Otherwise, or when the header is missing or not a valid address, there is
  no caller address: Write Requests are refused (as today when
  `CF-Connecting-IP` is missing) and the login limiter uses one shared
  "unknown" bucket.
- `X-Forwarded-For` is never read.

The peer check means a mistakenly published port, or another container on
the network that isn't Caddy, can't forge an allowlisted address.

**DNS must be DNS-only (grey cloud) in Cloudflare.** If the record were
proxied (orange cloud), Caddy's peer would be a Cloudflare edge IP and every
App would look like it calls from Cloudflare's ranges: the allowlist would
refuse real callers, and an entry covering those ranges would let anyone in.
Proxied DNS would need Caddy's `trusted_proxies` set to Cloudflare's ranges
and `{client_ip}` instead. Out of scope unless we decide to proxy.

Apps that already have an IP Allowlist: Cloudflare used to see their egress
address, and now Caddy does, so their entries normally still match. An App
that reaches Cloudflare over IPv6 but the VPS over IPv4 (or the reverse,
depending on the VPS's A/AAAA records) will see a 403 that names its new
address. Check each enabled list before cutover.

### Crypto and admin passwords
- `timingSafeEqual` → `node:crypto`.
- PBKDF2 at 40k iterations was sized for Workers Free's 10 ms CPU. Move new
  hashes to `Bun.password` (argon2id); keep verifying the old PBKDF2 format
  and rehash on successful login, so no one is locked out.
- Keep `ENCRYPTION_KEY` and `SESSION_SECRET` **identical** across the move,
  or every stored provider credential and every session breaks (ADR 0004).

### HTTP details
- HSTS middleware: always set it (TLS ends at the proxy or Cloudflare, so
  `c.req.url` will say `http:`).
- Session cookie keeps `secure: true` (`__Host-` prefix); browsers accept it
  on `http://localhost`, so local dev needs no switch.
- Body limits (256 KiB / 25 MiB) stay; also set `Bun.serve({ maxRequestBodySize })`.
- `export default { fetch: app.fetch, port }` or explicit `Bun.serve` in
  `server.ts` (needed anyway for the runner and shutdown).

### Graceful shutdown
SIGTERM: stop accepting connections (`server.stop()`), stop claiming chunks,
wait up to ~25 s for in-flight rounds and fire-and-forget writes, then close
the DB. Docker's default stop timeout is 10 s, so set `stop_grace_period: 30s`.
Anything still running when killed is covered by lease expiry.

### Tooling
- `package.json` scripts: `dev` (`bun --watch src/server.ts`), `start`,
  `typecheck` (`tsc --noEmit`, TS 7), `test` (`bun test`), `db:generate`,
  `db:migrate` (local file).
- Remove `wrangler`, `@cloudflare/vitest-plugin`, `vitest`, the overrides.
  Add `@types/bun`, `typescript@7`.
- `tsconfig.json`: `"types": ["bun"]`, `module: "Preserve"`,
  `moduleResolution: "bundler"`, `verbatimModuleSyntax`, keep strict +
  `noUncheckedIndexedAccess`, keep `jsxImportSource: "hono/jsx"`. Check
  drizzle-kit still runs with TS 7 installed (it bundles its own esbuild, so
  it should).
- Tests: port the 15 existing test files from workerd/vitest to `bun test`
  (`vi.mock` → `mock.module`; real bindings → a temp SQLite file per test).
  This is porting, not new tests.

### Container and VPS
- `Dockerfile`: `oven/bun:1.4.4-alpine` (pinned), `bun install --production
  --frozen-lockfile`, run as non-root, `CMD ["bun", "src/server.ts"]`.
  `bun build --compile` into a single binary is an option later.
- `compose.yaml`: one service, `restart: unless-stopped`, volume `/data`
  (`DATABASE_PATH=/data/sms.db`), env file for secrets, healthcheck on
  `/health`, `stop_grace_period: 30s`. **Exactly one replica**: the SQLite
  file and in-process runner assume a single writer.
- No `ports:` to the public interface. If Caddy runs in Docker, join the app
  to Caddy's network (a dedicated one) and set `TRUSTED_PROXY_CIDRS` to that
  network's subnet (pin it in compose). If Caddy runs on the host, publish
  `127.0.0.1:3000:3000` and trust `127.0.0.1/32`.
- Add the `sms.shihabmridha.com` site block to the existing Caddyfile. Caddy
  gets the TLS certificate itself, and HSTS can stay in the app.
- Backups: Litestream streaming the SQLite file to R2 (or S3), or a nightly
  `sqlite3 .backup` cron on the host. Without one, a lost volume loses all
  Apps, keys and history.
- Outbound IP: confirm the VPS egress address (IPv4 and IPv6 — providers
  usually want IPv4; force IPv4 for provider calls if the host prefers v6).
- CI: build and push the image (GHCR), VPS pulls. Replaces the Git-connected
  Workers build; keep `typecheck && test` as the gate.

## Phases

Each phase ends with `typecheck` and tests green.

0. **Decisions + ADR.** Done: decisions below, ADR 0007, status notes on
   0003/0005/0006. (ADR 0002 lives only in code comments; update those
   comments as the code they sit on changes.)
1. **Bun skeleton.** Tooling, `config.ts`, `services.ts`, `server.ts`,
   static assets, health. `Env` → `Services` across the codebase.
2. **SQLite.** `bun:sqlite` client, boot migrations, batch → transactions.
3. **Drop KV.** Auth and dispatch config read straight from SQLite.
4. **Payloads into SQLite.** New tables + migration; rewrite `core/payload.ts`.
5. **Chunk runner + maintenance.** Lease columns, runner, timer, shutdown.
   Delete `queue/`.
6. **Edges.** Rate limiter, client IP, crypto/password rehash, HSTS, cookie.
7. **Tests** ported to `bun test`; CONTEXT.md and README updated.
8. **Container.** Dockerfile, compose, backups, CI image build. Run it on the
   VPS against `FAKE_SMS=true`, then with real providers once they've
   allowlisted the IP.
9. **Cutover** (below).

Phases 3, 4 and 6 are independent of each other once 2 is done.

## Data migration and cutover

1. Give providers the VPS IP and get it allowlisted (lead time — start now).
2. Stop new Jobs on the Worker and let running ones finish (no `pending`
   chunks), so no R2 payloads need copying.
3. `wrangler d1 export sms-worker --remote --output d1.sql`, import into a
   fresh SQLite file, then run the new migrations on top (payload tables,
   lease columns). Copy the same `ENCRYPTION_KEY` / `SESSION_SECRET`.
4. Start the container on that file; smoke-test a Send through each provider.
5. Remove the Worker's custom-domain route, then point `sms.shihabmridha.com`
   at the VPS with DNS-only A (and AAAA, if the VPS has IPv6) records. Lower
   the TTL beforehand. Caddy issues the certificate on the first request.
6. Keep the Worker deployed but unrouted for a week as a rollback, then
   delete the D1/KV/R2/Queues resources.

API Keys are stored as hashes and carried over, so Apps change nothing.

## Decisions (settled 2026-11-18)

1. **Ingress: Caddy** on the VPS, serving `sms.shihabmridha.com` with DNS-only
   records. Caller address from `X-Real-IP`, trusted only from Caddy's
   address (see "Caller IP"). Cloudflare Tunnel was the alternative.
2. **Queue: SQLite lease runner** over `job_chunks`, not Redis/BullMQ or
   Cloudflare Queues over REST.
3. **No cache shield.** Auth and dispatch config read SQLite directly.
4. **Payloads and round checkpoints in SQLite tables**, not files on the
   volume or R2.
5. **Constants:** keep `CHUNK_SIZE` (250) and chunk concurrency (5) for
   provider rate limits; relax the D1-driven ones (insert batch sizes, purge
   and reaper budgets, PBKDF2 → argon2id).

CONTEXT.md still describes the Worker (D1 outage fallback on API Key, Job
payloads in R2, Chunk as the unit of queue delivery, Reaper re-enqueueing).
Update those entries in the phase that changes the behaviour, not before.

## As built (2026-11-18)

Where the implementation differs from the plan above:

- **Services are Hono's `c.env`**, not a `c.var.svc` variable: `src/server.ts`
  calls `app.fetch(request, { ...services, peerAddress })`, so handlers read
  `c.env.db`, `c.env.config`, and tests pass the same object to
  `app.request(path, init, env)`.
- **No `COOKIE_SECURE` switch.** The session cookie is `__Host-`/Secure, and
  browsers already accept that on `http://localhost`.
- **Lease semantics.** `job_chunks.attempts` counts failed runs of the current
  round: an infrastructure error, or a lease taken over after it expired.
  The runner force-finishes a chunk claimed with `CHUNK_MAX_ATTEMPTS` (6) used
  up. At boot every leftover lease is released at once (one instance, so
  nothing else holds it). Settling a round clears the lease and attempts.
- **Maintenance is only the retention purge.** The Reaper's two jobs are both
  covered by the runner (lease expiry, attempt limit), so CONTEXT.md no
  longer has a Reaper.
- **Static files** are `Bun.serve` static routes built from `public/` at
  boot, not `serveStatic` (`hono/bun` is deprecated).
- **History writes** (`c.env.background.run`) start a tick later than the
  response, since bun:sqlite statements are synchronous.
- **Tests** were ported to `bun test` over an in-memory migrated database
  (`test/helpers.ts`); tests of KV behaviour became their SQLite equivalents.
  No new tests (AGENTS.md); the runner, D1 import, PBKDF2→argon2id upgrade
  and Caddy trust model were verified with throwaway scripts instead.
- **Extra scripts:** `scripts/import-d1.ts` (D1 export → SQLite, records D1's
  applied migrations for drizzle, stages `sqlite_sequence` rows),
  `scripts/backup.ts` (`VACUUM INTO`), `scripts/migrate.ts`.
- **Caddy on Docker, IPv6:** if Docker's IPv6 support is off, IPv6 clients
  reach Caddy through docker-proxy and appear as the bridge gateway. README
  "Deploy on the VPS" step 6 checks for it.

### Review fixes (2026-11-18, before deploy)

- **Admin same-origin check behind TLS.** Behind Caddy the URL the app sees
  is `http://`, so comparing the browser's `https://` Origin with it refused
  every admin POST. The check now takes the scheme from `X-Forwarded-Proto`,
  believed only from a trusted proxy (`requestOrigin` in
  `src/infra/client-ip.ts`).
- **Shutdown waits for requests in progress** (up to 20 s, alongside running
  rounds) before draining history writes; it used to exit while a Send
  could still be waiting on a provider.
- **Trusted proxy is one address.** `TRUSTED_PROXY_CIDRS` lists Caddy's
  fixed address, not the Docker subnet, which would also trust the bridge
  gateway and other containers. The server warns at boot about an empty
  list or a range.
- **Leases are renewed and owned.** The runner renews a chunk's lease every
  `CHUNK_LEASE_RENEW_SECONDS` (5 min) while its round runs. Settle, release
  and renewal match the run's own `lease_until` value, and the pre-send
  check skips a chunk another run took over.
- **Force-finish survives corrupt rows.** An unreadable payload,
  checkpoint or `retry_indexes` falls back to counts from the chunk row
  instead of throwing, which used to retry the chunk forever.
- **Login limiter without a Caller Address** keys on the TCP peer instead
  of one shared "unknown" bucket.
- **D1 import** redirects `sqlite_sequence` INSERTs in any form (column
  list, quoting) into a staging table and copies them over, instead of
  matching one exact line format.
- `claimDueChunks` now bumps `updated_at`, as the schema comment says.

### IP Allowlist removed (2026-12-03)

The per-App IP Allowlist (ADR 0006) was removed: the service is internal,
and access is controlled at the network level. The `apps` columns are
dropped by migration 0007. With it went `TRUSTED_PROXY_CIDRS`: the app now
believes `X-Real-IP` and `X-Forwarded-Proto` from any private-network or
loopback peer (Caddy), so nothing needs configuring, and the domain is
proxied by Cloudflare. Sections above that describe the allowlist or
`TRUSTED_PROXY_CIDRS` are history.
