# sms-worker

Bun server (one container on our VPS, behind Caddy) that sends SMS for registered apps through
BulkSMSBD, MiMSMS and WhiteInfoBD, with an admin UI. README.md covers setup, deployment and the HTTP API.
CONTEXT.md is the glossary: use its terms in code, API fields and UI labels. docs/adr/ records
design decisions; read the relevant ADR before changing auth, caller-IP handling, provider
credentials, send rounds or the Chunk runner (ADR 0007 is the current architecture).

Bun only: no Cloudflare Workers APIs, no Node-portability shims. All state is one SQLite file
(bun:sqlite is synchronous: `db.transaction()` callbacks must not await).

## Commands
- `bun run typecheck` and `bun run typecheck:test`: type-check the app and the tests
- `bun test`: the test suite (CI runs both typechecks and the tests)
- `bun run dev`: local server on http://localhost:3000 with `.env` (copy `.env.example`)
- After editing `src/db/schema.ts`: `bun run db:generate` (applied at the next server start, or
  `bun run db:migrate`). drizzle-kit asks interactively about renames; answer in a real terminal.

## Rules
Do not write tests unless asked.
Don't deploy or push images; that changes production.
Only look at the VPS when asked, read-only: never change its containers, config or database.
