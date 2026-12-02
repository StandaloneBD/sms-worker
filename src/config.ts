/**
 * Process configuration, read once from the environment at boot. Anything
 * missing or malformed stops the process before it listens, so a bad deploy
 * fails loudly instead of, say, encrypting provider keys with an empty
 * ENCRYPTION_KEY.
 */

export interface Config {
  port: number;
  /** SQLite file. ":memory:" works for tests. */
  databasePath: string;
  /** Directory of static files served at the site root (admin scripts, favicon). */
  publicDir: string;
  /** Dispatch through the fake provider instead of real gateways. */
  fakeSms: boolean;
  /** Comma-separated CORS allowlist for /v1 and /health, "*" for any, "" for none. */
  corsOrigins: string;
  /** AES-GCM key material for provider credentials at rest (ADR 0004). */
  encryptionKey: string;
  /** HMAC key for admin session cookies. */
  sessionSecret: string;
  /** Password for the first admin sign-in, while no admin exists yet. */
  adminBootstrapPassword: string;
}

const MIN_SECRET_LENGTH = 16;

type Source = Record<string, string | undefined>;

function required(env: Source, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

function secret(env: Source, name: string): string {
  const value = required(env, name);
  if (value.length < MIN_SECRET_LENGTH) {
    throw new Error(`${name} must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  return value;
}

function bool(env: Source, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be "true" or "false"`);
}

function port(env: Source): number {
  const raw = env.PORT ?? "3000";
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`PORT must be 1-65535, got "${raw}"`);
  return value;
}

/** SQLite file when DATABASE_PATH is unset. */
export const DEFAULT_DATABASE_PATH = "./data/sms.db";

export function loadConfig(env: Source = process.env): Config {
  return {
    port: port(env),
    databasePath: env.DATABASE_PATH || DEFAULT_DATABASE_PATH,
    publicDir: env.PUBLIC_DIR || "./public",
    fakeSms: bool(env, "FAKE_SMS", false),
    corsOrigins: env.CORS_ORIGINS ?? "",
    encryptionKey: secret(env, "ENCRYPTION_KEY"),
    sessionSecret: secret(env, "SESSION_SECRET"),
    adminBootstrapPassword: env.ADMIN_BOOTSTRAP_PASSWORD ?? "",
  };
}
