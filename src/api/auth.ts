/**
 * Bearer-token auth for the app-facing API. Every request reads the App's
 * row from SQLite (ADR 0007, superseding ADR 0003's KV fallback): key
 * rotation and deactivation take effect on the very next request.
 */

import { createMiddleware } from "hono/factory";
import { getAppByKeyHash, type apps } from "../db";
import { sha256Hex } from "../shared/crypto";
import type { AppEnv, AuthedApp } from "../shared/types";

type AppAuthFields = Pick<
  typeof apps.$inferSelect,
  "id" | "name" | "isActive" | "dailyQuota"
>;

/** The auth verdict for an apps row, as the API sees it in c.var.app. */
export function toAuthedApp(app: AppAuthFields): AuthedApp {
  return {
    id: app.id,
    name: app.name,
    isActive: app.isActive,
    dailyQuota: app.dailyQuota,
  };
}

function parseBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

export const authMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  const token = parseBearerToken(c.req.header("authorization"));
  if (!token || !token.startsWith("sk_")) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const row = await getAppByKeyHash(c.env.db, await sha256Hex(token));
  if (!row) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const authed = toAuthedApp(row);
  if (!authed.isActive) {
    return c.json({ error: "forbidden" }, 403);
  }

  c.set("app", authed);
  await next();
});
