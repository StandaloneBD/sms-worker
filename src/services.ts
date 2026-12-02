/**
 * Everything a request handler, the Chunk runner or maintenance needs,
 * built once at boot. Handlers get it as Hono's `c.env` (src/server.ts
 * passes it to `app.fetch`), together with the request's TCP peer address.
 */

import type { Config } from "./config";
import type { Db } from "./db/queries";
import { Background } from "./infra/background";
import { FixedWindowRateLimiter, type RateLimiter } from "./infra/rate-limit";

export interface Services {
  config: Config;
  db: Db;
  /** Per App, on POST /v1/sms/send and /v1/sms/jobs: bounds a runaway client.
   *  The Daily Quota bounds spend. */
  sendLimiter: RateLimiter;
  /** Per caller address, on admin sign-in attempts. */
  loginLimiter: RateLimiter;
  background: Background;
  /** Tells the Chunk runner new work is due (a Job was just accepted). */
  wakeChunkRunner: () => void;
}

/** `c.env` for one request. */
export interface RequestEnv extends Services {
  /** TCP peer of this request (Caddy in production), or null if unknown. */
  peerAddress: string | null;
}

export function createServices(config: Config, db: Db): Services {
  return {
    config,
    db,
    sendLimiter: new FixedWindowRateLimiter(120, 60_000),
    loginLimiter: new FixedWindowRateLimiter(5, 60_000),
    background: new Background(),
    wakeChunkRunner: () => {},
  };
}
