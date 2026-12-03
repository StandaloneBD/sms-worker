/**
 * Dispatch-plan building: which providers, in what order, with which
 * credentials. Shared by the sync send path and the Chunk runner.
 *
 * Credential resolution per provider, field by field (CONTEXT.md "Masking
 * Profile", "App Credentials"):
 *   masking profile (app-owned, named by the request)
 *     → App Credentials (app-owned, every send of the App)
 *     → global provider settings.
 * API keys are AES-GCM encrypted at every level.
 *
 * Read from SQLite on every dispatch: a local read costs microseconds, and
 * admin changes apply to the very next send (ADR 0007). Only decrypted API
 * keys are cached, by ciphertext, which changes whenever a key does.
 */

import type { Db } from "../db/queries";
import {
  getAppProviderOverrides,
  getGlobalProviders,
  listAppCredentials,
  listMaskingProfiles,
  resolveProviderPlan,
} from "../db/queries";
import type { Services } from "../services";
import { decryptSecret } from "../shared/crypto";
import { errorMessage, log } from "../shared/log";
import type { DispatchPlanEntry, ProviderName } from "../shared/types";
import { BulkSmsBd } from "../sms/bulksmsbd";
import { MimSms } from "../sms/mimsms";
import { WhiteInfoBd } from "../sms/whiteinfobd";
import { FakeSms } from "../sms/fake";

interface ProfileConfig {
  provider: ProviderName;
  label: string;
  senderId: string | null;
  senderName: string | null;
  username: string | null;
  apiKeyEnc: string | null;
}

/** Credential fields shared by global settings and App Credentials. */
interface CredentialConfig {
  senderId: string | null;
  senderName: string | null;
  username: string | null;
  apiKeyEnc: string | null;
}

export interface AppDispatchConfig {
  plan: { provider: ProviderName; priority: number }[];
  /** Global provider defaults from provider_settings (ciphertext only; decrypted at use). */
  globals: Partial<Record<ProviderName, CredentialConfig>>;
  /** The App's own credential overrides (App Credentials), per provider. */
  appCredentials: Partial<Record<ProviderName, CredentialConfig>>;
  profiles: ProfileConfig[];
}

export async function loadAppConfig(db: Db, appId: number): Promise<AppDispatchConfig> {
  const globalRows = await getGlobalProviders(db);
  const profiles = await listMaskingProfiles(db, appId);
  const appRows = await listAppCredentials(db, appId);

  return {
    plan: resolveProviderPlan(await getAppProviderOverrides(db, appId), globalRows),
    globals: Object.fromEntries(
      globalRows.map((g) => [
        g.provider,
        { senderId: g.senderId, senderName: g.senderName, username: g.username, apiKeyEnc: g.apiKeyEnc },
      ]),
    ),
    appCredentials: Object.fromEntries(
      appRows.map((a) => [
        a.provider,
        { senderId: a.senderId, senderName: a.senderName, username: a.username, apiKeyEnc: a.apiKeyEnc },
      ]),
    ),
    profiles: profiles.map((p) => ({
      provider: p.provider,
      label: p.label,
      senderId: p.senderId,
      senderName: p.senderName,
      username: p.username,
      apiKeyEnc: p.apiKeyEnc,
    })),
  };
}

type CredentialSource = "profile" | "app" | "global";

function describeSource(from: CredentialSource, maskingLabel: string | undefined): string {
  if (from === "profile") return `masking profile "${maskingLabel ?? ""}"`;
  return from === "app" ? "the App's credentials" : "the global settings";
}

export interface BuiltPlan {
  entries: DispatchPlanEntry[];
  /** Non-fatal resolution notes (e.g. masking label matched no profile). */
  warnings: string[];
}

/** Decrypted provider keys by ciphertext. A changed key is a new ciphertext
 *  (fresh IV), so entries never go stale; old ones are only dead weight,
 *  bounded by clearing the map when it grows past a few hundred. */
const decrypted = new Map<string, string>();

async function decryptCached(encryptionKey: string, ciphertext: string): Promise<string> {
  const cacheKey = `${encryptionKey}\u0000${ciphertext}`;
  let plain = decrypted.get(cacheKey);
  if (plain === undefined) {
    plain = await decryptSecret(encryptionKey, ciphertext);
    if (decrypted.size >= 256) decrypted.clear();
    decrypted.set(cacheKey, plain);
  }
  return plain;
}

/** Circuit-breaker key for a provider account: the provider name plus the
 *  first 8 hex of the API key's SHA-256. Enough to tell accounts apart in
 *  one process, not enough to recover the key; it appears in logs, the key
 *  never does. */
function accountHealthKey(provider: ProviderName, apiKey: string): string {
  const fingerprint = new Bun.CryptoHasher("sha256").update(apiKey).digest("hex").slice(0, 8);
  return `${provider}:${fingerprint}`;
}

export async function buildDispatchPlan(
  env: Pick<Services, "config" | "db">,
  appId: number,
  maskingLabel?: string,
  opts: {
    maskingStrict?: boolean;
    /** Build a chain of just this provider, whether or not it is enabled
     *  for the App or globally (an admin's test send of one provider). */
    only?: ProviderName;
  } = {},
): Promise<BuiltPlan> {
  if (env.config.fakeSms) {
    return { entries: [{ provider: new FakeSms() }], warnings: [] };
  }

  const config = await loadAppConfig(env.db, appId);
  const warnings: string[] = [];
  const entries: DispatchPlanEntry[] = [];
  let maskingMatched = false;

  const items = opts.only ? [{ provider: opts.only }] : config.plan;
  for (const item of items) {
    const profile = maskingLabel
      ? config.profiles.find((p) => p.provider === item.provider && p.label === maskingLabel)
      : undefined;
    if (profile) maskingMatched = true;
    // Strict masking: a provider without the profile would send under the
    // App's or the global sender identity instead, so it is left out of the chain.
    if (maskingLabel && opts.maskingStrict && !profile) {
      warnings.push(`${item.provider} omitted: no "${maskingLabel}" masking profile (maskingStrict)`);
      continue;
    }
    const global = config.globals[item.provider];
    const own = config.appCredentials[item.provider];
    const levels: [CredentialSource, CredentialConfig | undefined][] = [
      ["profile", profile],
      ["app", own],
      ["global", global],
    ];
    /** Where a field resolves from: the first level that sets it. */
    const source = (field: keyof CredentialConfig): CredentialSource | undefined =>
      levels.find(([, level]) => level?.[field])?.[0];
    const pick = (field: keyof CredentialConfig): string | null | undefined =>
      profile?.[field] ?? own?.[field] ?? global?.[field];

    // Credentials resolve masking profile → App Credentials → global provider
    // settings, all stored in the database; there is no environment-variable fallback. A provider without
    // usable credentials (missing, or failing to decrypt) is omitted from
    // the chain rather than failing the whole dispatch — the warning is
    // additive, callers treat warnings as non-fatal.
    try {
      const apiKeyEnc = pick("apiKeyEnc");
      const apiKey = apiKeyEnc ? await decryptCached(env.config.encryptionKey, apiKeyEnc) : undefined;
      if (!apiKey) {
        warnings.push(`${item.provider} omitted: no API key configured (Admin → Providers, or the App's credentials)`);
        continue;
      }

      // Fields resolve independently, so the key can come from one provider
      // account and the sender identity from another (e.g. a masking profile
      // bought on the global account, sent with the App's own key). A key
      // from the global settings with an overridden sender is how masking
      // profiles always worked, so only a key from a profile or the App is
      // checked.
      const keyFrom = source("apiKeyEnc") as CredentialSource;
      const identity: (keyof CredentialConfig)[] =
        item.provider === "mimsms" ? ["username", "senderName"] : ["senderId"];
      const mixedFrom = identity.map(source).find((from) => from !== undefined && from !== keyFrom);
      if (keyFrom !== "global" && mixedFrom) {
        warnings.push(
          `${item.provider}: API key from ${describeSource(keyFrom, maskingLabel)} but sender identity from ` +
            `${describeSource(mixedFrom, maskingLabel)}; check both belong to the same provider account`,
        );
      }

      if (item.provider === "bulksmsbd" || item.provider === "whiteinfobd") {
        const senderId = pick("senderId");
        if (!senderId) {
          warnings.push(`${item.provider} omitted: no sender id configured`);
          continue;
        }
        const Adapter = item.provider === "bulksmsbd" ? BulkSmsBd : WhiteInfoBd;
        entries.push({ provider: new Adapter({ apiKey, senderId }), healthKey: accountHealthKey(item.provider, apiKey) });
      } else {
        const username = pick("username");
        const senderName = pick("senderName");
        if (!username || !senderName) {
          warnings.push("mimsms omitted: username/senderName not configured");
          continue;
        }
        entries.push({
          provider: new MimSms({ apiKey, username, senderName }),
          healthKey: accountHealthKey(item.provider, apiKey),
        });
      }
    } catch (err) {
      // Details go to the log only: warnings reach API clients.
      log("error", "provider_credentials_invalid", { provider: item.provider, appId, error: errorMessage(err) });
      warnings.push(`${item.provider} omitted: credentials could not be loaded`);
    }
  }

  if (maskingLabel && !maskingMatched && !opts.maskingStrict) {
    warnings.push(`masking profile "${maskingLabel}" matched no provider; using the App's credentials or the global ones`);
  }
  return { entries, warnings };
}
