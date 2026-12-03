/**
 * The SQLite database (ADR 0007): one file on the container's volume, opened
 * once per process. bun:sqlite is synchronous, so every statement runs to
 * completion before any other JavaScript does; a `db.transaction()` callback
 * must therefore be synchronous too (`.run()`, `.all()`, `.get()`, never
 * `await`).
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "./schema";
import type { Db } from "./queries";

/** The drizzle migrations shipped with the app. fileURLToPath, not
 *  URL.pathname, which is "/D:/..." on Windows and not a usable path. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../drizzle", import.meta.url));

export function openDb(path: string): { db: Db; sqlite: Database } {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path, { create: true });
  // WAL: readers never block the writer. NORMAL is durable across process
  // crashes (only an OS crash can lose the last transactions). busy_timeout
  // covers the backup tool or a CLI holding the file for a moment.
  sqlite.run("PRAGMA journal_mode = WAL");
  sqlite.run("PRAGMA synchronous = NORMAL");
  sqlite.run("PRAGMA busy_timeout = 5000");
  sqlite.run("PRAGMA foreign_keys = ON");
  return { db: drizzle({ client: sqlite, schema }), sqlite };
}

/** Applies every migration not yet recorded in `__drizzle_migrations`. */
export function migrateDb(db: Db): void {
  migrate(db, { migrationsFolder: MIGRATIONS_DIR });
}
