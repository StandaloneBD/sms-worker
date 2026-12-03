/**
 * Test harness: the real app wiring (config, migrations, services) over an
 * in-memory SQLite database, shared by every test file in the run.
 * `resetDatabase` empties every table between tests.
 */

import { loadConfig } from "../src/config";
import { migrateDb, openDb } from "../src/db";
import { createServices, type RequestEnv } from "../src/services";

export const config = loadConfig({
  DATABASE_PATH: ":memory:",
  FAKE_SMS: "true",
  CORS_ORIGINS: "*",
  ENCRYPTION_KEY: "test-encryption-key",
  SESSION_SECRET: "test-session-secret",
  ADMIN_BOOTSTRAP_PASSWORD: "test-bootstrap-password",
});

export const { db, sqlite } = openDb(config.databasePath);
migrateDb(db);

export const services = createServices(config, db);

/** What src/server.ts passes to app.fetch, for a request from Caddy (a
 *  local peer, so its X-Real-IP is believed). */
export const env: RequestEnv = { ...services, peerAddress: "127.0.0.1" };

const TABLES = [
  "chunk_round_results",
  "job_chunk_payloads",
  "idempotency_keys",
  "app_usage",
  "messages",
  "job_chunks",
  "jobs",
  "templates",
  "app_providers",
  "app_provider_credentials",
  "masking_profiles",
  "provider_settings",
  "apps",
  "admins",
];

export async function resetDatabase() {
  // History writes of the previous test may still be pending.
  await env.background.drain(1000);
  sqlite.transaction(() => {
    for (const table of TABLES) sqlite.run(`DELETE FROM ${table}`);
  })();
}

/** A random address, so per-address rate limits don't carry across tests. */
export function randomIp(): string {
  const octet = () => Math.floor(Math.random() * 254) + 1;
  return `10.${octet()}.${octet()}.${octet()}`;
}
