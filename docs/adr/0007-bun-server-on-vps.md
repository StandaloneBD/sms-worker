# 0007: Run as one Bun server on our VPS, with all state in SQLite

Status: accepted (2026-11-18); implemented, see
`docs/plans/2026-11-18-bun-migration.md` ("As built"). Revised the same day
after review, before deploy: chunk leases are renewed and owned, and the
admin same-origin check takes the scheme from Caddy. Revised 2026-12-03:
the IP Allowlist was removed (ADR 0006, withdrawn), so there is no
`TRUSTED_PROXY_CIDRS` setting; the domain is proxied by Cloudflare.

## Context

Most Bangladeshi SMS providers, BulkSMSBD and MiMSMS included, only accept
API calls from allowlisted IP addresses. A Worker's outbound requests leave
from Cloudflare's shared address ranges, which providers won't allowlist, so
on Workers the service can't reach the providers it exists for. Our VPS has
one fixed outbound address we can give them.

## Decision

The service becomes a long-running **Bun** server (Hono on `Bun.serve`,
latest TypeScript) in **one container** on the VPS, behind the **Caddy**
that already runs there for `sms.shihabmridha.com`. It targets Bun only: no
Workers compatibility layer, no shims to keep it runnable on Cloudflare.

- **All durable state in one SQLite file** (`bun:sqlite`, WAL) on a volume:
  the existing schema, plus Job payloads and Send Round checkpoints, which
  move out of R2 into tables that are deleted along with their Job.
- **No cache shield.** ADR 0002's KV cache, and ADR 0003's KV fallback for
  auth, exist because D1 is a remote service that can be down while the
  Worker is up. A local SQLite file is unavailable only when the process or
  disk is, and then no cache saves a send. Auth and dispatch config read
  SQLite on every request.
- **Chunks are run by an in-process, lease-based runner over `job_chunks`**
  instead of Queues. A Chunk is due in its current Send Round at
  `next_run_at`. The runner leases it, runs the round exactly as before
  (dispatch → checkpoint → settle → history), and either finishes it or
  schedules the next round. The lease is renewed while the round runs, and
  settling or releasing the chunk only applies while the row still carries
  the run's own lease, so a run that lost it (the process stalled past the
  lease) changes nothing and skips dispatch if it hasn't started. An expired
  lease means the chunk is redelivered. Too many infrastructure failures in
  a round force-finish it (formerly the DLQ); force-finish trusts nothing
  stored to parse and falls back to counts from the chunk row, since
  unreadable data is often why it got there. Lease expiry replaces the
  Reaper's re-enqueue.
- **Rate limits and the 15-minute maintenance run in-process.**
- **Exactly one instance.** SQLite's single writer, the in-process runner
  and the in-memory rate limiter all assume it.
- **Cloudflare proxies the domain** (orange cloud) for its DDoS protection;
  Caddy believes `CF-Connecting-IP` only from Cloudflare's ranges
  (`trusted_proxies`) and passes the caller on as `X-Real-IP {client_ip}`.
  Outbound provider calls still leave from the VPS's own address.
- **Proxy headers without configuration.** The caller's address (only the
  admin login rate limit uses it) is `X-Real-IP`, and the scheme for the
  admin UI's same-origin check is `X-Forwarded-Proto`: Caddy terminates
  TLS, so the URL the app sees is `http://` while the browser's `Origin` is
  `https://`. Both headers are believed only when the TCP peer is on a
  private network or loopback, i.e. Caddy or something else on our host;
  any other peer (the internet, a Tailscale tailnet) is itself the caller.
  `X-Forwarded-For` is never read. Other containers on Caddy's network
  could set these headers too; they are all ours, and with no IP Allowlist
  the most they could skew is the login rate limit.
- **Graceful shutdown** stops listening, then waits (up to 20 s, together)
  for requests in progress and running rounds, then for their best-effort
  history writes, within compose's 30 s grace period. Cutting off a Send
  waiting on a provider would lose its history and invite a duplicate retry.

## Considered options

- **Stay portable between Workers and Bun** (Node-compatible APIs, adapters
  for each binding). Rejected: we are leaving Cloudflare, so we'd pay for an
  abstraction nobody uses.
- **Keep Cloudflare Queues, KV and D1 through their REST APIs** from the VPS.
  Rejected: every operation becomes a remote call to a service we're moving
  away from, and Queues would need pull-consumer polling and acking over
  HTTP.
- **Redis (already on the VPS) for the queue (BullMQ), cache and rate
  limits.** Rejected for now: with one instance it adds a second thing that
  can be down without making any send safer. `job_chunks` already holds the
  durable state a queue would duplicate. The runner and limiter sit behind
  interfaces, so Redis is a contained change if we ever run more than one
  instance.
- **Cloudflare Tunnel** for ingress, which would have kept
  `CF-Connecting-IP`. Rejected in favour of the Caddy we already run.
- **Payloads as files on the volume.** Rejected: a second store to back up
  and clean up, and no transaction with the Job row.

## Consequences

- Provider calls leave from the VPS's address, which providers can allowlist.
- At-least-once delivery (ADR 0002) and checkpoint replay (ADR 0005) are
  unchanged. A process killed mid-dispatch duplicates sends exactly as a
  Queues redelivery did.
- Key rotation and App deactivation always take effect on the next request.
  ADR 0003's outage-window caveats no longer exist.
- One SQLite file is the whole system of record: it needs backups
  (Litestream or `sqlite3 .backup`). A lost volume without them loses every
  App, API Key and provider credential.
- Scaling out means revisiting this ADR (shared database, Redis-backed
  runner and limiter), not just adding replicas.
- Without Caddy's `trusted_proxies` for Cloudflare, `{client_ip}` is a
  Cloudflare edge address: nothing breaks, but the login rate limit counts
  per edge instead of per caller.
- A round can run longer than its lease only if the process stops renewing
  it (stalled or killed); then the duplicate-send window is the same as a
  crash mid-dispatch.
- `ENCRYPTION_KEY` and `SESSION_SECRET` move to the VPS unchanged, or every
  stored provider credential (ADR 0004) and every session breaks.
- Workers Free sizing (D1 query budgets, 100 bound parameters, 10 ms CPU)
  no longer constrains anything. Chunk size and chunk concurrency stay as
  they are for provider rate limits.
