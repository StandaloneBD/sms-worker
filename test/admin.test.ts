import { beforeEach, describe, expect, it } from "bun:test";
import { app as server } from "../src/app";
import { createAdmin, getAdminByUsername, listApps } from "../src/db";
import type { RequestEnv } from "../src/services";
import { hashPassword, signSession, timingSafeEqualStr, verifySession } from "../src/shared/crypto";
import { SESSION_COOKIE } from "../src/shared/constants";
import { config, env, randomIp, resetDatabase } from "./helpers";

beforeEach(resetDatabase);
const db = env.db;
const SECRET = config.sessionSecret;

/** One request through the whole app; best-effort history writes are
 *  waited for, so the next request sees them. */
async function request(path: string, init: RequestInit = {}, bindings: RequestEnv = env) {
  const res = await server.fetch(new Request(`https://sms.test${path}`, init), bindings);
  await bindings.background.drain(1000);
  return res;
}

function login(password: string, bindings: RequestEnv = env) {
  return request("/admin/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://sms.test", "x-real-ip": randomIp() }, body: new URLSearchParams({ username: "admin", password }) }, bindings);
}

describe("admin sessions", () => {
  it("registers an app, sends with its key, rotates it, and immediately deactivates the replacement", async () => {
    const passwordHash = await hashPassword("admin-password");
    const admin = await createAdmin(db, { username: "admin", passwordHash });
    const token = await signSession(SECRET, { adminId: admin.id, version: admin.sessionVersion }, Math.floor(Date.now() / 1000) + 3600);
    const headers = { cookie: `${SESSION_COOKIE}=${token}`, origin: "https://sms.test", "content-type": "application/x-www-form-urlencoded" };
    const created = await request("/admin/apps", { method: "POST", headers, body: new URLSearchParams({ name: "integration-app" }) });
    expect(created.status).toBe(200);
    const key = (await created.text()).match(/sk_[a-f0-9]{48}/)![0];
    const app = (await listApps(db))[0]!;
    const sent = await request("/v1/sms/send", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ message: "Hi", recipients: ["01712345678"] }) });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ results: [{ accepted: true, provider: "fake" }] });
    const rotated = await request(`/admin/apps/${app.id}/rotate-key`, { method: "POST", headers });
    const replacement = (await rotated.text()).match(/sk_[a-f0-9]{48}/)![0];
    expect((await request("/v1/templates", { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
    expect((await request("/v1/templates", { headers: { authorization: `Bearer ${replacement}` } })).status).toBe(200);
    await request(`/admin/apps/${app.id}/active`, { method: "POST", headers, body: new URLSearchParams({ active: "false" }) });
    expect((await request("/v1/templates", { headers: { authorization: `Bearer ${replacement}` } })).status).toBe(403);
    for (const path of ["/admin", "/admin/apps", `/admin/apps/${app.id}`, `/admin/apps/${app.id}/jobs`, `/admin/apps/${app.id}/messages`, `/admin/apps/${app.id}/messages?status=failed`, `/admin/apps/${app.id}/config`, "/admin/providers", "/admin/settings"]) {
      expect((await request(path, { headers: { cookie: headers.cookie } })).status).toBe(200);
    }
  });
  it("bootstrap rejects the wrong password and creates the first admin only on a correct one", async () => {
    const wrong = await login("incorrect");
    expect(wrong.headers.get("set-cookie")).toBeNull();
    expect(await getAdminByUsername(db, "admin")).toBeUndefined();
    const res = await login(config.adminBootstrapPassword);
    expect(res.status).toBe(303);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
    expect(res.headers.get("set-cookie")).toContain("Secure");
    expect(await getAdminByUsername(db, "admin")).toBeDefined();
  });
  it("revokes other sessions on password change while renewing the current one", async () => {
    const oldHash = await hashPassword("old-password");
    const admin = await createAdmin(db, { username: "admin", passwordHash: oldHash });
    const token = await signSession(SECRET, { adminId: admin.id, version: admin.sessionVersion }, Math.floor(Date.now() / 1000) + 3600);
    const cookie = `${SESSION_COOKIE}=${token}`;
    const res = await request("/admin/settings", { method: "POST", headers: { cookie, origin: "https://sms.test", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ currentPassword: "old-password", newPassword: "new-password" }) });
    expect(res.status).toBe(303);
    const freshCookie = res.headers.get("set-cookie")!.split(";")[0]!;
    expect(freshCookie).not.toBe(cookie);
    expect((await request("/admin", { headers: { cookie } })).headers.get("location")).toBe("/admin/login");
    expect((await request("/admin", { headers: { cookie: freshCookie } })).status).toBe(200);
  });
  it("rejects sessions for deleted admins", async () => {
    const token = await signSession(SECRET, { adminId: 999, version: 0 }, Math.floor(Date.now() / 1000) + 3600);
    expect((await request("/admin", { headers: { cookie: `${SESSION_COOKIE}=${token}` } })).headers.get("location")).toBe("/admin/login");
  });
  it("throttles login attempts before password hashing", async () => {
    const res = await login(config.adminBootstrapPassword, { ...env, loginLimiter: { limit: () => false } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("Too+many+sign-in+attempts");
    expect(await getAdminByUsername(db, "admin")).toBeUndefined();
  });
  it("admin responses containing credentials cannot be cached or framed", async () => {
    const res = await request("/admin/login");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("message history", () => {
  it("shows the text each recipient was sent, whether stored on the message or only on its job", async () => {
    const admin = await createAdmin(db, { username: "admin", passwordHash: await hashPassword("admin-password") });
    const token = await signSession(SECRET, { adminId: admin.id, version: admin.sessionVersion }, Math.floor(Date.now() / 1000) + 3600);
    const cookie = `${SESSION_COOKIE}=${token}`;
    const created = await request("/admin/apps", { method: "POST", headers: { cookie, origin: "https://sms.test", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ name: "history-app" }) });
    const key = (await created.text()).match(/sk_[a-f0-9]{48}/)![0];
    const api = (path: string, body: unknown) => request(path, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const template = (await (await api("/v1/templates", { name: "otp", body: "Code %CODE%" })).json()) as { id: number };
    const plain = (await (await api("/v1/sms/send", { message: "Order shipped", recipients: ["01712345678"] })).json()) as { id: string };
    await api("/v1/sms/send", { templateId: template.id, recipients: [{ to: "01812345678", vars: { CODE: "4829" } }] });

    const app = (await listApps(db))[0]!;
    const page = await (await request(`/admin/apps/${app.id}/messages`, { headers: { cookie } })).text();
    expect(page).toContain(`<p class="msg-text-body">Order shipped</p>`);
    expect(page).toContain(`<p class="msg-text-body">Code 4829</p>`);
    expect(page).toMatch(new RegExp(`href="/admin/apps/\\d+/templates/${template.id}">otp `));
    const byId = await request(`/admin/jobs/${plain.id}`, { headers: { cookie } });
    expect(byId.headers.get("location")).toBe(`/admin/apps/${app.id}/jobs/${plain.id}`);
    const job = await (await request(byId.headers.get("location")!, { headers: { cookie } })).text();
    expect(job).toContain(`<p class="msg-text-body">Order shipped</p>`);
  });
});

describe("CSRF", () => {
  it.each([
    { origin: "https://other.test" },
    { origin: "http://sms.test" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { referer: "https://other.test/page" },
  ])("rejects cross-origin login (%j)", async (headers) => {
    const actualHeaders = new Headers();
    for (const [key, value] of Object.entries(headers)) if (value !== undefined) actualHeaders.set(key, value);
    const res = await request("/admin/login", { method: "POST", headers: actualHeaders });
    expect(res.status).toBe(403);
  });
});

it("compares secret strings and rejects tampered/expired session tokens", async () => {
  expect(await timingSafeEqualStr("short", "much longer")).toBe(false);
  expect(await timingSafeEqualStr("same", "same")).toBe(true);
  const token = await signSession(SECRET, { adminId: 1, version: 2 }, Math.floor(Date.now() / 1000) + 100);
  expect(await verifySession(SECRET, token)).toEqual({ adminId: 1, version: 2 });
  expect(await verifySession(SECRET, token + "tampered")).toBeNull();
  expect(await verifySession(SECRET, await signSession(SECRET, { adminId: 1, version: 2 }, 1))).toBeNull();
});
