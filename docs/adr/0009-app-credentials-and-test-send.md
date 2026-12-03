# 0009: Per-App provider credentials and admin test sends

Status: accepted (2026-12-03)

## Context

Provider credentials were global (`provider_settings`, ADR 0004), with
Masking Profiles as the only per-App override — and those apply only when a
request names one. Two Apps on different provider accounts (a production and
a development App, say) could not each have their own API key without every
request carrying a masking label. There was also no way to check that a
Provider's credentials work short of calling the API with an App's key.

## Decision

- New table `app_provider_credentials` (`app_id`, `provider` primary key;
  `sender_id`, `sender_name`, `username`, `api_key_enc`, `updated_at`):
  **App Credentials**. Same columns and encryption as `provider_settings`
  and `masking_profiles`, rather than new columns on `app_providers`, whose
  rows existing means "this App has its own provider plan".
- `buildDispatchPlan` resolves each field as
  `profile?.field ?? appCredentials?.field ?? global?.field`. The Provider
  plan, the global kill switch and `maskingStrict` are unchanged.
- Admin → Apps → Configuration → Provider credentials edits them with the
  global page's semantics: a blank text field clears the override (inherit),
  a blank API key keeps the saved one, "Use the global key" clears it. A row
  left with no field set is deleted.
- Admin → Apps → **Test send** sends one SMS to one recipient through the
  same `buildDispatchPlan` + `dispatch` as a Send, either through the App's
  plan or through one chosen Provider (`buildDispatchPlan(..., { only })`),
  which is tried even when disabled for the App or globally, so a Provider
  can be checked before it is enabled. The outcome and plan warnings are
  shown inline; the send is written to the App's history as a sync Job with
  `jobs.origin = 'test'` (null for everything the App sends through the
  API), and not charged to the Daily Quota.

## Amendment (2026-12-03): keys and sender identities stay together

Fields resolve independently, so a send could use one account's API key with
another account's sender identity: a masking profile bought on the global
account, with no key of its own, started sending with an App's key as soon as
the App got one; an App key with an inherited global sender did the same.

- Saving App Credentials refuses an App API key without the App's own sender
  identity (sender id; MiMSMS username and sender name), and a MiMSMS
  username without the App's own key. A typed key wins over the "use the
  global key" box.
- `buildDispatchPlan` adds a warning when the key comes from a masking
  profile or the App's credentials and a sender field from another level.
  A global key with an overridden sender stays silent: that is how masking
  profiles have always worked. It is a warning, not an omission, because two
  levels can legitimately hold the same account.
- A test send records its history in one transaction and, if that fails,
  still shows the outcome instead of an error page that would invite a
  second SMS; its form disables its button once submitted.

## Consequences

- Rotating `ENCRYPTION_KEY` now also breaks App Credentials keys.
- Test sends carry a "Test" badge in the admin Jobs, Messages and overview
  lists and the job detail page. The dashboard and overview volume charts and
  the 24-hour sent/failed stats leave them out: they are an Admin checking
  credentials, not the App's traffic. Provider health still counts them (see
  the circuit-breaker amendment below).
- The App's API does not see them: `GET /v1/sms/jobs/:id` and
  `/messages` answer 404 for a test send's job id, and the job response has
  no `origin` field. A nullable column rather than a third `kind`, because
  `kind` says how a Job is processed (inline or in Chunks), which a test send
  shares with a Send.
- Reloading the test-send result page resubmits the form (the browser asks
  first) and sends again.
- A test send works for an inactive App (the page says so): the App's API
  key is refused, but an Admin's test send still goes out.

## Amendment (2026-12-03): circuit breaker per provider account

The transport circuit breaker (`src/sms/health.ts`) was keyed by provider
name, so one App's account failing at the transport level (429s, an IP
allowlist dropping connections) demoted that Provider for every App for a
minute. Each plan entry built by `buildDispatchPlan` now carries a
`healthKey` — the provider name plus the first 8 hex of the API key's
SHA-256 — and the breaker is keyed by it. Apps sharing the global key still
share a breaker; an App on its own key has its own. A test send of a single
Provider records transport failures against the account it used, like any
dispatch. FakeSms has no key and uses the provider name as before. The key
itself is never logged or stored; the fingerprint appears in the
`provider_circuit_open` log line.
