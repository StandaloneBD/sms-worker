/**
 * Dispatch-plan building: which providers, in what order, with which
 * credentials. Shared by the sync send path and the Chunk runner.
 *
 * Credential resolution per provider (CONTEXT.md "Masking Profile"):
 *   masking profile (app-owned, api key AES-GCM encrypted)
 *     → global provider settings (api key AES-GCM encrypted).
 *
 * Read from SQLite on every dispatch: a local read costs microseconds, and
 * admin changes apply to the very next send (ADR 0007). Only decrypted API
 * keys are cached, by ciphertext, which changes whenever a key does.
 */

import type { Db } from "../db/queries";
import { getAppProviderOverrides, getGlobalProviders, listMaskingProfiles, resolveProviderPlan } from "../db/queries";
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

interface GlobalConfig {
  senderId: string | null;
  senderName: string | null;
  username: string | null;
  apiKeyEnc: string | null;
}

export interface AppDispatchConfig {
  plan: { provider: ProviderName; priority: number }[];
  /** Global provider defaults from provider_settings (ciphertext only; decrypted at use). */
  globals: Partial<Record<ProviderName, GlobalConfig>>;
  profiles: ProfileConfig[];
}

export async function loadAppConfig(db: Db, appId: number): Promise<AppDispatchConfig> {
  const globalRows = await getGlobalProviders(db);
  const profiles = await listMaskingProfiles(db, appId);

  return {
    plan: resolveProviderPlan(await getAppProviderOverrides(db, appId), globalRows),
    globals: Object.fromEntries(
      globalRows.map((g) => [
        g.provider,
        { senderId: g.senderId, senderName: g.senderName, username: g.username, apiKeyEnc: g.apiKeyEnc },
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

export async function buildDispatchPlan(
  env: Pick<Services, "config" | "db">,
  appId: number,
  maskingLabel?: string,
  opts: { maskingStrict?: boolean } = {},
): Promise<BuiltPlan> {
  if (env.config.fakeSms) {
    return { entries: [{ provider: new FakeSms() }], warnings: [] };
  }

  const config = await loadAppConfig(env.db, appId);
  const warnings: string[] = [];
  const entries: DispatchPlanEntry[] = [];
  let maskingMatched = false;

  for (const item of config.plan) {
    const profile = maskingLabel
      ? config.profiles.find((p) => p.provider === item.provider && p.label === maskingLabel)
      : undefined;
    if (profile) maskingMatched = true;
    // Strict masking: a provider without the profile would send under the
    // global sender identity instead, so it is left out of the chain.
    if (maskingLabel && opts.maskingStrict && !profile) {
      warnings.push(`${item.provider} omitted: no "${maskingLabel}" masking profile (maskingStrict)`);
      continue;
    }
    const global = config.globals[item.provider];

    // Credentials resolve masking profile → global provider settings, both
    // stored in the database; there is no environment-variable fallback. A provider without
    // usable credentials (missing, or failing to decrypt) is omitted from
    // the chain rather than failing the whole dispatch — the warning is
    // additive, callers treat warnings as non-fatal.
    try {
      const apiKeyEnc = profile?.apiKeyEnc ?? global?.apiKeyEnc;
      const apiKey = apiKeyEnc ? await decryptCached(env.config.encryptionKey, apiKeyEnc) : undefined;
      if (!apiKey) {
        warnings.push(`${item.provider} omitted: no API key configured (Admin → Providers)`);
        continue;
      }

      if (item.provider === "bulksmsbd" || item.provider === "whiteinfobd") {
        const senderId = profile?.senderId ?? global?.senderId;
        if (!senderId) {
          warnings.push(`${item.provider} omitted: no sender id configured`);
          continue;
        }
        const Adapter = item.provider === "bulksmsbd" ? BulkSmsBd : WhiteInfoBd;
        entries.push({ provider: new Adapter({ apiKey, senderId }) });
      } else {
        const username = profile?.username ?? global?.username;
        const senderName = profile?.senderName ?? global?.senderName;
        if (!username || !senderName) {
          warnings.push("mimsms omitted: username/senderName not configured");
          continue;
        }
        entries.push({ provider: new MimSms({ apiKey, username, senderName }) });
      }
    } catch (err) {
      // Details go to the log only: warnings reach API clients.
      log("error", "provider_credentials_invalid", { provider: item.provider, appId, error: errorMessage(err) });
      warnings.push(`${item.provider} omitted: credentials could not be loaded`);
    }
  }

  if (maskingLabel && !maskingMatched && !opts.maskingStrict) {
    warnings.push(`masking profile "${maskingLabel}" matched no provider; using global credentials`);
  }
  return { entries, warnings };
}
