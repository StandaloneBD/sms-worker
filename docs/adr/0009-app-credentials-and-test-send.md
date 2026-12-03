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

## Consequences

- Rotating `ENCRYPTION_KEY` now also breaks App Credentials keys.
- A test send of a single Provider records transport failures in its
  health state like any dispatch.
- Reloading the test-send result page resubmits the form (the browser asks
  first) and sends again.
