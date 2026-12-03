# Context — SMS Worker

Glossary of the domain language for this service. Terms here are canonical;
code, API fields, and UI labels use these words. ("SMS Worker" is the
service's name; it no longer runs on Cloudflare Workers.)

## Terms

- **App** — An external service registered with the worker (e.g. the acadion
  backend). Authenticates with an API Key. Owns its provider preferences,
  templates, masking profiles, Daily Quota, and send history.
- **Admin** — A human operator who logs into the worker's UI to manage apps,
  providers, and view history. Changing an Admin's password signs out their
  other sessions.
- **API Key** — Opaque bearer token (`sk_...`) issued once at App
  registration; only its hash is stored. Identifies and authenticates an App.
  Rotation and deactivation take effect on the App's next request.
- **Provider** — An external SMS gateway the worker can dispatch through.
  Currently `bulksmsbd`, `mimsms` and `whiteinfobd`. Disabling a Provider
  globally is a kill switch: no App dispatches through it, whatever its own
  Priority says.
- **Priority** — Per-App ordering of enabled Providers. Dispatch tries
  Providers in priority order.
- **Masking Profile** — A per-App override of a Provider's credentials and
  sender identity (sender id/name, API key), used when an App has bought SMS
  masking from a Provider. Absent a profile, the App Credentials and then
  the global Provider credentials (stored encrypted, managed at Admin →
  Providers) are used — unless the
  request sets `maskingStrict`, which leaves such Providers out instead.
- **App Credentials** — A per-App override of the global Provider
  credentials (API key, sender id, username, sender name), field by field,
  used by every Send and Job of the App — e.g. separate provider accounts for
  a production and a development App. A blank field falls back to the global
  value, but an App API key must come with the App's own sender identity
  (a sender id belongs to one provider account). Resolution per field: Masking Profile (when the request names one)
  → App Credentials → global Provider credentials.
- **Test Send** — A single SMS an Admin sends as an App from the admin UI,
  through the App's Priority order or one chosen Provider (even a disabled
  one), to check its credentials. Recorded in the App's history like a Send,
  as a Job with origin `test`, shown with a "Test" badge in the admin UI; not
  charged to its Daily Quota, not counted in the volume charts or delivery
  stats, and not visible to the App through the API.
- **Send** — A synchronous dispatch request: one message (or per-recipient
  messages), processed inline in the HTTP request, immediate result.
- **Job** — An asynchronous bulk dispatch. Accepted with `202 + jobId` and
  stored whole before the response, then worked off in the background. Split
  into Chunks.
- **Chunk** — A slice of a Job's recipients; the unit of background work and
  idempotency, processed in Send Rounds. Only the round a Chunk is currently
  in may run, and only by the one run holding it, so a rerun of a round that
  already settled, or a run that lost its hold, does nothing. A Chunk whose
  runs keep failing (not its recipients: the service itself) is
  force-finished — its remaining recipients fail, even when its stored
  recipients can no longer be read — so every Job reaches a terminal
  status.
- **Send Round** — One dispatch pass over a Chunk's still-pending
  recipients. Round 0 covers all of them; recipients that fail retryably are
  carried into the next round after a backoff, up to 4 rounds. Each round's
  results are checkpointed so a redelivery replays rather than re-sends.
- **Dispatch** — The provider-failover loop: try each enabled Provider in
  Priority order until a recipient is accepted. At-least-once by design: an
  ambiguous transport failure falls through to the next Provider. Providers
  that keep failing at the transport level are tried last for a minute —
  tracked per provider account (Provider plus a fingerprint of the API key),
  so one App's failing App Credentials don't demote the Provider for other
  Apps.
- **Failure kind** — Why a Provider attempt didn't accept a recipient:
  `transport` (no definitive answer — the SMS may or may not have gone out),
  `provider` (refused for a reason on the Provider's side: account, balance,
  sender config), `recipient` (this recipient rejected, e.g. invalid number).
  A recipient is **retryable** when any Provider failed it with `transport`
  or `provider`.
- **Idempotency Key** — Client-chosen `Idempotency-Key` header on a Send or
  Job; a repeat within 24 h replays the original response instead of
  dispatching again.
- **Daily Quota** — Optional per-App cap on recipients per UTC day across
  Sends and Jobs; requests that would exceed it are rejected with 429.
- **Message** — The per-recipient history record of one attempted delivery:
  recipient (as the caller sent it), Provider used, status, reason, tracking
  id, timestamps.
- **Tracking ID** — The Provider's own id for an accepted message
  (`message_id` / `trackingId`), stored when available.
- **Template** — App-owned stored message text containing `%PLACEHOLDER%`
  tokens, rendered per recipient when a Send or Job references it by id. A
  placeholder with no supplied variable renders as an empty string. A
  recipient's own `message` wins over the template, which wins over the
  request-level `message`.
- **Required Template Token** — A placeholder a Send or Job names as
  mandatory (e.g. an OTP's code): the Template must contain it as it is now,
  and every recipient must supply a non-blank value for it, or the request is
  rejected before anything is sent.
- **Recipient** — A phone number as supplied by the App. Validated with
  `^\+?[0-9]{11,14}$`; never normalized centrally — each Provider adapts the
  number to its own wire format (MimSms requires `880...`).
- **Uniform / dynamic send** — A Send or Job whose recipients all get the
  same body is uniform (one-to-many request); otherwise it is dynamic. A
  Provider without a many-to-many endpoint (WhiteInfoBD) spends a request per
  distinct body on a dynamic send (ADR 0008).

## Statuses

- **Message status**: `sent` | `failed`.
- **Job status**: `queued` | `running` | `completed` | `completed_with_errors`
  | `failed`.
- **Chunk status**: `pending` (in some Send Round) | `done`.
