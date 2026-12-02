/**
 * authMiddleware (src/api/auth.ts): every request reads the App's row
 * (ADR 0007), so rotation and deactivation apply to the very next request.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { authMiddleware } from "../src/api/auth";
import { createApp, rotateAppKey, setAppActive } from "../src/db";
import { generateApiKey } from "../src/shared/crypto";
import type { AppEnv } from "../src/shared/types";
import { env, resetDatabase } from "./helpers";

function makeApp() {
  const app = new Hono<AppEnv>();
  app.use("*", authMiddleware);
  app.get("/", (c) => c.json(c.var.app));
  return app;
}

const call = (token?: string) =>
  makeApp().request("/", { headers: token ? { authorization: `Bearer ${token}` } : {} }, env);

async function registerApp() {
  const key = await generateApiKey();
  const row = await createApp(env.db, { name: "Acme", keyHash: key.hash, keyPrefix: key.prefix });
  return { key: key.key, row };
}

beforeEach(resetDatabase);

describe("authMiddleware", () => {
  it("valid key -> 200 with the App's verdict", async () => {
    const { key, row } = await registerApp();
    const res = await call(key);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: row.id, name: "Acme", isActive: true, dailyQuota: null });
  });

  it("rotated key -> 401 on the next request", async () => {
    const { key, row } = await registerApp();
    expect((await call(key)).status).toBe(200);
    const replacement = await generateApiKey();
    await rotateAppKey(env.db, row.id, replacement.hash, replacement.prefix);
    expect((await call(key)).status).toBe(401);
    expect((await call(replacement.key)).status).toBe(200);
  });

  it("deactivated App -> 403 on the next request", async () => {
    const { key, row } = await registerApp();
    await setAppActive(env.db, row.id, false);
    expect((await call(key)).status).toBe(403);
  });

  it("unknown, missing or malformed bearer token -> 401", async () => {
    expect((await call("sk_unknown")).status).toBe(401);
    expect((await call()).status).toBe(401);
    expect((await call("not-a-key")).status).toBe(401);
  });
});
