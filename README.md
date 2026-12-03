# sms-worker

Standalone SMS gateway: one Bun server in a container on our VPS. Any
backend ("App") registers once, gets an API key, and sends SMS through a
provider-failover pipeline (BulkSMSBD, MiMSMS, WhiteInfoBD, in per-app order) with
per-recipient history, bulk Jobs with retries for provider outages,
`%TOKEN%` templating, per-app provider priorities, per-app masking profiles
(custom sender identity / credentials), idempotency keys, and per-app rate
limits and daily quotas. A valid API key is all an App needs; anything
stricter (who may reach the service at all) is done at the network level:
Cloudflare, Caddy, the VPS firewall.

It runs on our own server because Bangladeshi SMS providers only accept
calls from allowlisted IP addresses; the VPS gives every provider one fixed
address to allowlist (ADR 0007). It used to be a Cloudflare Worker — see
"Moving from Cloudflare Workers" below for the one-time cutover.

Domain language: [CONTEXT.md](./CONTEXT.md). Key decisions:
[docs/adr/](./docs/adr/).

## Architecture

One process (`src/server.ts`), one SQLite file, exactly one instance:

- **Hono** on `Bun.serve` — API (`/v1/*`, bearer `sk_...` keys) and the
  server-rendered **admin UI** (`/admin`, session cookie). `public/` is
  served as static routes.
- **SQLite** (`bun:sqlite` + drizzle-orm, WAL) on the container's volume —
  apps, providers, masking profiles, templates, jobs, chunks and their
  payloads, per-recipient message history (90-day retention), idempotency
  keys, daily usage counters. Migrations in `drizzle/` are applied at boot.
- **Chunk runner** (`src/jobs/runner.ts`) — a bulk Job is split into
  250-recipient Chunks stored with the Job; the runner leases due chunks
  (5 at a time, the lease renewed while the round runs) and runs one Send
  Round each. Recipients that fail for a
  transport or provider-side reason are retried in later rounds (60 s,
  120 s, 240 s); each round's results are checkpointed so a rerun never sends
  them twice (ADR 0005). Errors retry with backoff; a chunk that keeps
  failing is force-finished, even if its stored data can't be read, so
  every Job ends.
- **Maintenance** (every 15 min, in-process) — purges a bounded slice of
  expired history, jobs, idempotency keys and usage rows.
- Rate limits live in memory. Nothing is cached: auth and provider config
  are read from SQLite on every request.
- **Caddy** (already on the VPS) terminates TLS for `sms.shihabmridha.com`
  behind Cloudflare and proxies to the app, passing the caller's address in
  `X-Real-IP` (used for the admin login rate limit) and the scheme in
  `X-Forwarded-Proto`. The app believes those headers only from peers on a
  private network or loopback, so there is nothing to configure.

## Local development

```sh
bun install
cp .env.example .env     # FAKE_SMS=true: no provider calls
bun run dev              # http://localhost:3000/admin, restarts on change
```

The database is created at `./data/sms.db` and migrated on start. First
admin login: username `admin` + the `ADMIN_BOOTSTRAP_PASSWORD` value (only
works while no admin exists; change the password in Settings after).
Register an App in the UI — the API key is shown exactly once.

```sh
bun run typecheck        # app (TypeScript 7)
bun run typecheck:test   # tests
bun test
```

After editing `src/db/schema.ts`: `bun run db:generate` writes a migration
into `drizzle/`; it is applied the next time the server starts (or with
`bun run db:migrate`).

The admin session cookie is `__Host-` prefixed (Secure only); Chrome and
Firefox accept it on `http://localhost`, Safari may not.

## Configuration

Environment variables (`.env` locally, the stack's environment variables in
Portainer):

| Variable                   | Purpose                                                        |
| -------------------------- | -------------------------------------------------------------- |
| `ENCRYPTION_KEY`           | Encrypts stored provider API keys (≥ 16 chars)                 |
| `SESSION_SECRET`           | Signs admin session cookies (≥ 16 chars)                       |
| `ADMIN_BOOTSTRAP_PASSWORD` | First admin sign-in (only while no admin exists)               |
| `CORS_ORIGINS`             | Browser origins allowed to call `/v1`, `*` for any, empty none |
| `FAKE_SMS`                 | `true` dispatches through a fake provider (default `false`)    |
| `DATABASE_PATH`            | SQLite file (default `./data/sms.db`; `/data/sms.db` in Docker) |
| `PORT`                     | Listen port (default `3000`)                                   |

The server refuses to start with a missing or short secret. Changing
`ENCRYPTION_KEY` makes stored provider keys unreadable; changing
`SESSION_SECRET` signs every admin out.

The API is server-to-server; any key used from a browser is readable by that
page's visitors, so set `CORS_ORIGINS` only for origins that truly need it.

Provider credentials are not environment variables — after first login, open
Admin → Providers and enter each provider's API key and sender identity
(sender id for BulkSMSBD and WhiteInfoBD; username + sender name for
MiMSMS). They're stored AES-GCM-encrypted (`ENCRYPTION_KEY`) and changes
apply to the next send. Disabling a provider there is a kill switch: no app
dispatches through it, whatever its own provider plan says. A provider added
in a new release (WhiteInfoBD) starts disabled until it is saved enabled
there.

An app can override those credentials with its own (Admin → Apps → app →
Configuration → Provider credentials), e.g. a production and a development
app on different provider accounts. Blank fields use the global value. An
app API key needs the app's own sender identity, since a sender id belongs
to one provider account. A masking profile named by a request overrides
both (ADR 0009); sends warn when its sender and the key in use come from
different accounts.

To check a provider, open the app's **Test send** tab: it sends one SMS with
that app's credentials, through its provider plan or one chosen provider
(even one switched off), and shows the outcome and any configuration
warnings. Test sends are recorded in the app's history with a **Test** badge,
but not charged to its daily quota, left out of the volume charts and the
24-hour delivery stats, and invisible to the app's own API
(`GET /v1/sms/jobs/:id` answers 404).

## Deploy on the VPS

1. **Image.** CI (`.github/workflows/ci.yml`) typechecks and tests every
   push, and on `master` publishes `ghcr.io/standalonebd/sms-worker:latest`
   (and `:<sha>`). A GitHub release tagged `v1.2.3` publishes `:1.2.3` and
   `:1.2`; pin one in `compose.yaml` to stay on it, and set an earlier one to
   roll back.
2. **Stack.** The app runs as a Portainer stack: paste `compose.yaml` into
   the stack's web editor. It joins Caddy's existing `tunnel` network with
   no published port; Caddy reaches it as `sms-worker:3000`.
3. **Data folder.** `mkdir -p ~/sms-worker/data` on the VPS, owned by uid
   1000 (the image's `bun` user; `sudo chown -R 1000:1000 ~/sms-worker/data`
   if `id -u` isn't 1000). The stack mounts it at `/data` by absolute path.
   The stack's environment variables hold `ENCRYPTION_KEY`, `SESSION_SECRET`
   and, for an empty database, `ADMIN_BOOTSTRAP_PASSWORD`.
4. **Caddy and Cloudflare.** Add the blocks from `deploy/Caddyfile.example`
   and reload Caddy. The DNS record for `sms.shihabmridha.com` can be
   proxied (orange cloud): set SSL/TLS to **Full (strict)**, and keep Bot
   Fight Mode or "Under Attack" challenges off `sms.`, since Apps' servers
   can't solve them.
5. **Start.** Deploy the stack, check the container's logs in Portainer, and
   sign in to the admin UI once.
6. **Provider allowlisting.** Give each provider the VPS's outbound address
   (`curl -4 https://ifconfig.me` on the VPS).

Updating: redeploy the stack with "Re-pull image" on. Shutdown stops
accepting connections, then waits up to 20 s for requests in progress (a
Send waiting on a provider) and running Send Rounds, then up to 5 s for
their history writes. A round cut off is picked up again at the next start
(at-least-once, see Notes).

**Backups.** The SQLite file is the whole system of record. Nightly, from the
VPS's crontab, and copy the result off the machine:

```sh
docker exec sms-worker bun scripts/backup.ts /data/backups/sms-$(date +%F).db
```

The result lands in `~/sms-worker/data/backups/`. Don't copy `sms.db` itself
while the app runs: recent writes may still be in `sms.db-wal`. Exactly one
container may run against the data folder at a time.

## Moving from Cloudflare Workers

One-time cutover from the old Worker (D1, KV, R2, Queues):

1. Get the VPS address allowlisted at every provider (step 6 above).
2. Stop submitting Jobs to the Worker and wait until none is `queued` or
   `running` (Admin dashboard): Job payloads lived in R2 and are not moved.
3. Export D1 and import it into a new SQLite file, on your own machine (it
   has wrangler's Cloudflare login and this repo):

   ```sh
   npx wrangler d1 export sms-worker --remote --output d1.sql
   bun scripts/import-d1.ts d1.sql ./data/sms.db
   ```

   The script records the migrations D1 had applied, then applies the newer
   ones. Before cutover, run it once against a real export and check the
   printed row counts against the admin dashboard. Then, before the stack's
   first deploy, copy the file into the data folder and give it to uid 1000:

   ```sh
   scp ./data/sms.db <vps>:~/sms-worker/data/sms.db
   ```

   If the stack already ran on an empty database, stop it first and delete
   any `sms.db-wal` and `sms.db-shm` next to it.
4. Use the **same** `ENCRYPTION_KEY` and `SESSION_SECRET` as the Worker, or
   stored provider credentials stop decrypting.
5. Start the container and send a test SMS through each provider.
6. Remove the Worker's custom domain, then add a proxied A record for
   `sms.shihabmridha.com` pointing at the VPS.
7. Keep the Worker deployed but unrouted for a week as a rollback, then delete
   the D1 database, KV namespace, R2 bucket and queues.

API keys are stored as hashes and carried over; Apps change nothing. Admin
passwords carry over too, and are re-hashed with argon2id at the next
sign-in.

## API

`Authorization: Bearer sk_...` on everything.

```sh
# Sync send (OTPs etc., ≤100 recipients, immediate result)
curl -X POST https://sms.shihabmridha.com/v1/sms/send \
  -H "Authorization: Bearer sk_..." -H "Content-Type: application/json" \
  -H "Idempotency-Key: otp-7f3a91" \
  -d '{"message": "Your code is 1234", "recipients": ["01712345678"]}'

# Bulk job (≤50,000 recipients, queued) — returns 202 {jobId}
curl -X POST https://sms.shihabmridha.com/v1/sms/jobs \
  -H "Authorization: Bearer sk_..." -H "Content-Type: application/json" \
  -H "Idempotency-Key: fee-reminder-2026-10" \
  -d '{"templateId": 1, "recipients": [{"to": "01712345678", "vars": {"NAME": "Rahim"}}]}'

curl https://sms.shihabmridha.com/v1/sms/jobs/<jobId>          # progress
curl https://sms.shihabmridha.com/v1/sms/jobs/<jobId>/messages # per-recipient
```

`/messages` pages newest first (`limit` 1-200, default 50). Page with
`?before=<nextBefore>`: each response carries `nextBefore`, the cursor for
the next page, and it is `null` once a page comes back short. Each cursor
page costs only `limit` rows however deep it is. `?offset=` still works,
but each page reads every row before it too, so a large job costs far
more to walk that way. `offset` is ignored when `before` is given.

Each recipient's body is its own `message` if given, else the rendered
template, else the request-level `message`.

Sync results are `{to, accepted, provider, reason, trackingId, retryable}`
per recipient. `retryable: true` means some provider failed it for a
transport or provider-side reason (not a rejected number), so retrying
later may succeed.

Also: `/v1/templates` CRUD (`%NAME%` placeholders; missing vars render
empty), `GET|PUT /v1/providers` (per-app enable/priority, within the
globally enabled providers), `GET /v1/masking-profiles`. Add
`"maskingProfile": "<label>"` to a send/job to dispatch with that profile's
sender identity/credentials — an unknown label is a 400. Providers without
that profile fall back to the app's own credentials, then the global ones, unless
`"maskingStrict": true`, which leaves them out of the chain.

Add `"requiredTemplateTokens": ["OTP"]` to a template send/job to require
that the template (as it is now) contains each named placeholder and every
recipient has a non-blank `vars` value for it — otherwise a 400, so an
edited template can never send an OTP without its code.

### Idempotency

Send `Idempotency-Key: <1-255 chars>` on `/sms/send` and `/sms/jobs` to make
retries safe. A repeat with the same key and body within 24 h returns the
original response (header `Idempotent-Replayed: true`) instead of sending
again; 409 while the first request is still running; 422 if the key was used
for a different body. Failed (non-2xx) requests don't keep the key.
If the key can't be recorded, `/sms/jobs` returns 503 rather than submitting
without it; `/sms/send` can proceed without idempotency.

### Request limits

- `/sms/send`: body ≤ 256 KiB, ≤ 100 recipients.
- `/sms/jobs`: body ≤ 25 MiB, ≤ 50,000 recipients — a job whose per-recipient
  bodies would exceed 25 MiB combined (e.g. 50,000 recipients each near the
  1,000-char message cap) must be split into multiple `/sms/jobs`
  submissions.
- `vars`: at most 20 keys per recipient, each value a string of at most 1,000
  characters.
- An oversized body is rejected before it's read, as `413 {"error": "request
  body too large"}`.
- Send/job requests per app are rate limited (`429`), and an app with a
  daily quota (Admin → Apps) gets `429` once its recipients for the UTC day
  would exceed it.

## Notes

- Delivery is **at-least-once** end to end (provider failover, send rounds,
  chunks rerun after a crash or restart); duplicates are preferred over
  silent loss, and are confined to a crash during a send itself. See
  CONTEXT.md "Dispatch" and ADR 0005.
- Phone numbers: `^\+?[0-9]{11,14}$`, stored as given; MiMSMS 880-prefixing
  happens inside its adapter only.
- WhiteInfoBD has no many-to-many endpoint, so a templated (dynamic) send
  through it costs one request per distinct body, 4 at a time. Put it after
  a provider with a dynamic endpoint if you send templated bulk (ADR 0008).
- Chunk size (250) and chunk concurrency (5) bound how hard one Job hits the
  providers — see `src/shared/constants.ts` before raising.
- Every admin or API change (key rotation, activate/deactivate, quota,
  provider credentials and plans, app credentials, masking profiles, templates)
  applies to the very next request: nothing is cached.
- Changing an admin password signs out that admin's other sessions.
