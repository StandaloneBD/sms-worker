/**
 * Spend guards for the send routes: a per-App request rate limit (in
 * memory, src/infra/rate-limit.ts) against a runaway client, and a per-App
 * daily recipient quota (apps.daily_quota, counted in SQLite) that bounds
 * what a leaked key can cost. The quota fails open if its write errors —
 * ADR 0002, sending outranks record-keeping.
 */

import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { consumeDailyQuota, type Db } from "../db";
import { usageDay } from "../shared/constants";
import type { AppEnv } from "../shared/types";
import { fail } from "./validate";

export const sendRateLimit = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.env.sendLimiter.limit(`app:${c.var.app.id}`)) return fail(429, "rate limit exceeded; slow down");
  await next();
});

/** Charges `count` recipients to the App's daily quota, failing the request
 *  with 429 when it would go over. No-op for an App without a quota. */
export async function chargeDailyQuota(c: Context<AppEnv>, db: Db, count: number): Promise<void> {
  const quota = c.var.app.dailyQuota;
  if (quota === null || quota === undefined || count === 0) return;

  let charged: boolean;
  try {
    charged = await consumeDailyQuota(db, { appId: c.var.app.id, day: usageDay(), count, quota });
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "daily_quota_check_failed",
        appId: c.var.app.id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return;
  }
  if (!charged) fail(429, `daily quota of ${quota} recipients exceeded`);
}
