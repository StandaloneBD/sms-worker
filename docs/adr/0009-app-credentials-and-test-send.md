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
  shown inline; the send is written to the App's history as a sync Job, and
  not charged to the Daily Quota.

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
- A test send of a single Provider records transport failures in its
  health state like any dispatch.
- Reloading the test-send result page resubmits the form (the browser asks
  first) and sends again.
- Admin test sends are stored as ordinary sync sends, so they count in the
  App's history and charts, and a test send works for an inactive App (the
  page says so).
- The circuit breaker (src/sms/health.ts) is keyed by provider only, so one
  App's failing account makes every App try that provider last for a
  minute.
