/**
 * Global provider credentials in the database (docs/adr/0004-provider-credentials-in-d1.md).
 *
 * Drives `upsertGlobalProvider`/`buildDispatchPlan` directly against the
 * real migrated schema (test/helpers.ts).
 */

import { beforeEach, describe, expect, it } from "bun:test";

import { buildDispatchPlan } from "../src/core/plan";
import { createMaskingProfile, upsertGlobalProvider } from "../src/db";
import { encryptSecret } from "../src/shared/crypto";
import { config, env, resetDatabase } from "./helpers";

beforeEach(resetDatabase);

const db = env.db;
// buildDispatchPlan short-circuits to FakeSms when FAKE_SMS is on (the test
// config); force the real dispatch path for these tests.
const testEnv = { ...env, config: { ...config, fakeSms: false } };
const KEY = config.encryptionKey;

describe("upsertGlobalProvider", () => {
  it("apiKeyEnc: string sets, undefined keeps, null clears", async () => {
    const row1 = await upsertGlobalProvider(db, {
      provider: "bulksmsbd",
      enabled: true,
      priority: 1,
      apiKeyEnc: "enc1",
    });
    expect(row1.apiKeyEnc).toBe("enc1");
    expect(row1.updatedAt).toEqual(expect.any(Number));

    const row2 = await upsertGlobalProvider(db, {
      provider: "bulksmsbd",
      enabled: true,
      priority: 1,
      apiKeyEnc: undefined,
    });
    expect(row2.apiKeyEnc).toBe("enc1");

    const row3 = await upsertGlobalProvider(db, {
      provider: "bulksmsbd",
      enabled: true,
      priority: 1,
      apiKeyEnc: null,
    });
    expect(row3.apiKeyEnc).toBeNull();
  });

  it("username: string sets, undefined keeps, null clears", async () => {
    const row1 = await upsertGlobalProvider(db, {
      provider: "mimsms",
      enabled: true,
      priority: 1,
      username: "user1",
    });
    expect(row1.username).toBe("user1");

    const row2 = await upsertGlobalProvider(db, {
      provider: "mimsms",
      enabled: true,
      priority: 1,
      username: undefined,
    });
    expect(row2.username).toBe("user1");

    const row3 = await upsertGlobalProvider(db, {
      provider: "mimsms",
      enabled: true,
      priority: 1,
      username: null,
    });
    expect(row3.username).toBeNull();
  });
});

describe("buildDispatchPlan", () => {
  it("a damaged credential cannot block a healthy fallback provider", async () => {
    await upsertGlobalProvider(db, { provider: "bulksmsbd", enabled: true, priority: 1, apiKeyEnc: "broken", senderId: "123" });
    await upsertGlobalProvider(db, { provider: "mimsms", enabled: true, priority: 2, apiKeyEnc: await encryptSecret(KEY, "valid"), username: "user", senderName: "brand" });
    const plan = await buildDispatchPlan(testEnv, 1);
    expect(plan.entries.map((entry) => entry.provider.name)).toEqual(["mimsms"]);
    expect(plan.warnings).toEqual(["bulksmsbd omitted: credentials could not be loaded"]);
  });
  it("bulksmsbd with api key + sender id: 1 entry, no warnings", async () => {
    await upsertGlobalProvider(db, {
      provider: "bulksmsbd",
      enabled: true,
      priority: 1,
      apiKeyEnc: await encryptSecret(KEY, "k"),
      senderId: "8809",
    });

    const { entries, warnings } = await buildDispatchPlan(testEnv, 1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.provider.name).toBe("bulksmsbd");
    expect(warnings).toEqual([]);
  });

  it("bulksmsbd without api key: 0 entries, warning about missing key", async () => {
    await upsertGlobalProvider(db, {
      provider: "bulksmsbd",
      enabled: true,
      priority: 1,
      senderId: "8809",
    });

    const { entries, warnings } = await buildDispatchPlan(testEnv, 1);
    expect(entries).toHaveLength(0);
    expect(warnings).toEqual([expect.stringMatching(/no API key configured/)]);
  });

  it("bulksmsbd with api key but no sender id: 0 entries, warning about missing sender id", async () => {
    await upsertGlobalProvider(db, {
      provider: "bulksmsbd",
      enabled: true,
      priority: 1,
      apiKeyEnc: await encryptSecret(KEY, "k"),
    });

    const { entries, warnings } = await buildDispatchPlan(testEnv, 1);
    expect(entries).toHaveLength(0);
    expect(warnings).toEqual([expect.stringMatching(/no sender id/)]);
  });

  it("mimsms with api key + username + senderName: 1 entry", async () => {
    await upsertGlobalProvider(db, {
      provider: "mimsms",
      enabled: true,
      priority: 1,
      apiKeyEnc: await encryptSecret(KEY, "k"),
      username: "muser",
      senderName: "MSENDER",
    });

    const { entries, warnings } = await buildDispatchPlan(testEnv, 1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.provider.name).toBe("mimsms");
    expect(warnings).toEqual([]);
  });

  it("masking profile matching the label overrides global credentials: 1 entry, no 'matched no provider' warning", async () => {
    await upsertGlobalProvider(db, {
      provider: "bulksmsbd",
      enabled: true,
      priority: 1,
      apiKeyEnc: await encryptSecret(KEY, "global-key"),
      senderId: "8809",
    });
    await createMaskingProfile(db, {
      appId: 1,
      provider: "bulksmsbd",
      label: "brand",
      senderId: "1234",
    });

    const { entries, warnings } = await buildDispatchPlan(testEnv, 1, "brand");
    expect(entries).toHaveLength(1);
    expect(warnings.some((w) => w.includes("matched no provider"))).toBe(false);
  });

  it("masking label that matches no profile: warning, falls back to global credentials", async () => {
    await upsertGlobalProvider(db, {
      provider: "bulksmsbd",
      enabled: true,
      priority: 1,
      apiKeyEnc: await encryptSecret(KEY, "global-key"),
      senderId: "8809",
    });
    await createMaskingProfile(db, {
      appId: 1,
      provider: "bulksmsbd",
      label: "brand",
      senderId: "1234",
    });

    const { warnings } = await buildDispatchPlan(testEnv, 1, "nope");
    expect(warnings.some((w) => w.match(/matched no provider/))).toBe(true);
  });
});

describe("provider settings are read on every dispatch", () => {
  it("a saved credential applies to the very next plan", async () => {
    await upsertGlobalProvider(db, { provider: "bulksmsbd", enabled: true, priority: 1, senderId: "8809" });
    expect((await buildDispatchPlan(testEnv, 1)).entries).toHaveLength(0);

    await upsertGlobalProvider(db, { provider: "bulksmsbd", enabled: true, priority: 1, apiKeyEnc: await encryptSecret(KEY, "k") });
    expect((await buildDispatchPlan(testEnv, 1)).entries).toHaveLength(1);
  });
});
