# 0008: Providers without a many-to-many endpoint

Status: accepted (2026-12-03). Supersedes the Workers-era draft in PR #1,
which also capped requests per dispatch at 40 to fit the Workers Free limit
of 50 subrequests per invocation; the Bun server has no such limit (ADR 0007).

## Context

BulkSMSBD and MiMSMS each take a list of `{number, message}` pairs in one
request, so a dynamic send (per-recipient bodies, e.g. a rendered template)
costs one request per 1,000 recipients. WhiteInfoBD only sends one body to
one or more comma-separated numbers per request, so a dynamic send through
it needs a request per distinct body: up to 250 for a Job Chunk, up to 100
for a sync Send.

## Decision

- The adapter groups recipients by body: recipients that share a body share
  a request (split at 1,000 numbers), so a uniform send stays one request.
- Requests run 4 at a time, so a sync Send doesn't wait out every round trip
  in series, while staying gentle on a provider whose rate limits are
  undocumented.
- After the first request that fails for a reason other than its recipient
  (bad key, no balance, IP not allowlisted, timeout, 5xx), no further
  requests are started: they would fail the same way, and against a dead
  provider each would wait out its own timeout. Those recipients are declined
  with failure kind `provider` (definitely not sent, retryable), so Dispatch
  hands them to the next Provider, and a Job retries what is left in its next
  Send Round (ADR 0005).
- The provider returns one `message_id` per request, so only a
  single-recipient request records it as the tracking id; "Invalid Mobile
  Number" is blamed on the recipient only in a single-recipient request.

## Consequences

- A templated Chunk through WhiteInfoBD costs up to 250 requests and takes
  roughly 60 round trips; the Chunk lease is renewed meanwhile, so it is
  slower, not stuck. With WhiteInfoBD ahead of a provider that has a dynamic
  endpoint, a failing WhiteInfoBD hands the whole send over in one step.
- A sync Send's per-recipient `reason` names the earlier failure, so a
  caller can tell "not attempted" from "refused".
