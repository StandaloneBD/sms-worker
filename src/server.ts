/**
 * Process entry point (ADR 0007): one Bun server that answers HTTP, runs
 * bulk Job chunks and does periodic maintenance, all against one SQLite file.
 *
 *   config → database (+ migrations) → services → HTTP server
 *          → Chunk runner → maintenance timer
 *
 * SIGTERM/SIGINT: stop listening and stop claiming chunks, wait for requests
 * in progress and running rounds, let best-effort writes finish, close the
 * database.
 */

import { app } from "./app";
import { loadConfig } from "./config";
import { migrateDb, openDb } from "./db";
import { ChunkRunner } from "./jobs/runner";
import { scheduleMaintenance } from "./jobs/maintenance";
import { settleWithin } from "./infra/background";
import { createServices } from "./services";
import { MAX_BODY_BYTES } from "./shared/constants";
import { log } from "./shared/log";

/** Shutdown budgets: requests in progress and running rounds (waited on
 *  together), then best-effort writes; compose's stop_grace_period is 30 s. */
const SHUTDOWN_WORK_MS = 20_000;
const SHUTDOWN_BACKGROUND_MS = 5_000;

/** Every file under `dir` as a static route, with long-standing headers. */
async function staticRoutes(dir: string): Promise<Record<string, Response>> {
  const routes: Record<string, Response> = {};
  try {
    for await (const path of new Bun.Glob("**/*").scan(dir)) {
      const file = Bun.file(`${dir}/${path}`);
      routes[`/${path}`] = new Response(await file.bytes(), {
        headers: {
          "Content-Type": file.type,
          "Cache-Control": "public, max-age=300",
          "Strict-Transport-Security": "max-age=31536000",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
  } catch {
    // No public/ directory: no static routes.
  }
  return routes;
}

const config = loadConfig();
const { db, sqlite } = openDb(config.databasePath);
migrateDb(db);

const services = createServices(config, db);
const runner = new ChunkRunner(services);
services.wakeChunkRunner = () => runner.wake();

const server = Bun.serve({
  port: config.port,
  // Room for the largest Job body plus headers; the routes enforce their own
  // limits (src/shared/body-limit.ts).
  maxRequestBodySize: MAX_BODY_BYTES + 1024 * 1024,
  routes: await staticRoutes(config.publicDir),
  fetch(request, srv) {
    return app.fetch(request, { ...services, peerAddress: srv.requestIP(request)?.address ?? null });
  },
  error(err) {
    log("error", "server_error", { error: err.message });
    return new Response("Internal error", { status: 500 });
  },
});

await runner.start();
const stopMaintenance = scheduleMaintenance(db);
log("info", "server_started", { port: server.port, databasePath: config.databasePath, fakeSms: config.fakeSms });

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", "server_stopping", { signal });
  stopMaintenance();
  // Stop listening and let requests in progress finish (a sync send can be
  // waiting on a provider) while running rounds finish too, then drain the
  // best-effort writes they started. Requests still open are cut off.
  const stopServer = async () => {
    if (!(await settleWithin(server.stop(), SHUTDOWN_WORK_MS))) {
      log("warn", "server_requests_cut_off", { afterMs: SHUTDOWN_WORK_MS });
      await server.stop(true);
    }
  };
  await Promise.all([stopServer(), runner.stop(SHUTDOWN_WORK_MS)]);
  await services.background.drain(SHUTDOWN_BACKGROUND_MS);
  sqlite.close();
  log("info", "server_stopped");
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
