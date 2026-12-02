/**
 * WebCrypto (Bun implements it natively) plus Bun.password for admin
 * passwords and node:crypto's constant-time compare. No `Math.random`.
 */

import { timingSafeEqual } from "node:crypto";

const API_KEY_RANDOM_BYTES = 24; // -> 48 hex chars
const API_KEY_PREFIX_LENGTH = 10; // "sk_" + 7 hex chars
const GCM_IV_BYTES = 12;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Constant-time byte compare; false (not a throw) on a length mismatch. */
function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/** Compares SHA-256 digests, so neither the content nor the length of the
 *  secret side leaks through timing. */
export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return timingSafeEqual(new Uint8Array(aHash), new Uint8Array(bHash));
}

/* ------------------------------------------------------------------ */
/* API keys                                                             */
/* ------------------------------------------------------------------ */

export interface GeneratedApiKey {
  /** Full secret key — shown to the caller once, never persisted. */
  key: string;
  /** First 10 chars of `key`, safe to persist/display for identification. */
  prefix: string;
  /** sha256 hex of the full key — what actually gets persisted. */
  hash: string;
}

export async function generateApiKey(): Promise<GeneratedApiKey> {
  const bytes = new Uint8Array(API_KEY_RANDOM_BYTES);
  crypto.getRandomValues(bytes);
  const key = `sk_${toHex(bytes)}`;
  const prefix = key.slice(0, API_KEY_PREFIX_LENGTH);
  const hash = await sha256Hex(key);
  return { key, prefix, hash };
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return toHex(new Uint8Array(digest));
}

/* ------------------------------------------------------------------ */
/* Passwords                                                            */
/* ------------------------------------------------------------------ */

/**
 * New hashes are argon2id via Bun.password (its own encoded format,
 * `$argon2id$...`). Admins created on Cloudflare Workers have PBKDF2 hashes
 * (`pbkdf2$<iterations>$<saltB64>$<hashB64>`, sized for the Workers Free CPU
 * limit); those still verify, and `needsRehash` tells the login to replace
 * them with argon2id.
 */
export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "argon2id" });
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (stored.startsWith("pbkdf2$")) return verifyLegacyPbkdf2(password, stored);
  try {
    return await Bun.password.verify(password, stored);
  } catch {
    // Unrecognized hash format.
    return false;
  }
}

/** Whether a stored hash predates argon2id and should be replaced. */
export function needsRehash(stored: string): boolean {
  return !stored.startsWith("$argon2id$");
}

async function verifyLegacyPbkdf2(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  const saltB64 = parts[2];
  const hashB64 = parts[3];
  if (!Number.isInteger(iterations) || iterations <= 0 || !saltB64 || !hashB64) return false;

  let salt: Uint8Array<ArrayBuffer>;
  let expected: Uint8Array;
  try {
    salt = fromBase64(saltB64);
    expected = fromBase64(hashB64);
  } catch {
    return false;
  }

  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, keyMaterial, 256);
  return timingSafeEqualBytes(new Uint8Array(bits), expected);
}

/* ------------------------------------------------------------------ */
/* Secrets at rest (provider + masking profile API keys)               */
/* ------------------------------------------------------------------ */

/** Imported once per process (per secret value) rather than per call — the
 *  dispatch plan decrypts a key per provider on every send. ENCRYPTION_KEY
 *  is validated at boot (src/config.ts). */
let aesKeyCache: { secret: string; key: Promise<CryptoKey> } | undefined;

async function getAesKey(secret: string): Promise<CryptoKey> {
  if (aesKeyCache?.secret !== secret) {
    const key = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(secret))
      .then((digest) => crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]));
    aesKeyCache = { secret, key };
  }
  return aesKeyCache.key;
}

/** Output format: `base64(iv):base64(ciphertext)`. AES-256-GCM. */
export async function encryptSecret(encryptionKey: string, plaintext: string): Promise<string> {
  const key = await getAesKey(encryptionKey);
  const iv = new Uint8Array(GCM_IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return `${toBase64(iv)}:${toBase64(new Uint8Array(ciphertext))}`;
}

export async function decryptSecret(encryptionKey: string, ciphertext: string): Promise<string> {
  const [ivB64, ctB64] = ciphertext.split(":");
  if (!ivB64 || !ctB64) throw new Error("decryptSecret: malformed ciphertext");
  const key = await getAesKey(encryptionKey);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(ivB64) },
    key,
    fromBase64(ctB64),
  );
  return new TextDecoder().decode(plaintext);
}

/* ------------------------------------------------------------------ */
/* Admin sessions                                                       */
/* ------------------------------------------------------------------ */

async function getHmacKey(sessionSecret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(sessionSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export interface SessionClaims {
  adminId: number;
  /** admins.session_version at sign-in; a password change bumps the row's
   *  version, which invalidates every token signed with an older one. */
  version: number;
}

/** Format: `<adminId>.<version>.<exp>.<base64url(HMAC-SHA256(SESSION_SECRET, adminId.version.exp))>`. */
export async function signSession(
  sessionSecret: string,
  claims: SessionClaims,
  expiresAtEpochSeconds: number,
): Promise<string> {
  const payload = `${claims.adminId}.${claims.version}.${expiresAtEpochSeconds}`;
  const key = await getHmacKey(sessionSecret);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

/** Verifies the HMAC (timing-safe) and expiry, returning the claims or null.
 *  The caller still checks `version` against the admin row. */
export async function verifySession(sessionSecret: string, token: string): Promise<SessionClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [adminIdStr, versionStr, expStr, sig] = parts;
  if (!adminIdStr || !versionStr || !expStr || !sig) return null;

  const adminId = Number(adminIdStr);
  const version = Number(versionStr);
  const exp = Number(expStr);
  if (!Number.isSafeInteger(adminId) || adminId <= 0 || !Number.isSafeInteger(version) || !Number.isSafeInteger(exp)) {
    return null;
  }
  if (Math.floor(Date.now() / 1000) >= exp) return null;

  const key = await getHmacKey(sessionSecret);
  const expectedSig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${adminIdStr}.${versionStr}.${expStr}`),
  );
  const expected = toBase64Url(new Uint8Array(expectedSig));

  return (await timingSafeEqualStr(sig, expected)) ? { adminId, version } : null;
}
