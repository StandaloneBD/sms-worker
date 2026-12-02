/**
 * One-off: turns a Cloudflare D1 export into the server's SQLite file
 * (ADR 0007, cutover step in README "Moving from Cloudflare Workers").
 *
 *   npx wrangler d1 export sms-worker --remote --output d1.sql
 *   bun scripts/import-d1.ts d1.sql ./data/sms.db
 *
 * D1 tracked applied migrations in its own `d1_migrations` table; drizzle's
 * migrator uses `__drizzle_migrations`. This loads the dump into a new file,
 * records the migrations D1 had applied in drizzle's table (same hash and
 * timestamp drizzle's migrator would write), drops D1's bookkeeping, and
 * then applies the migrations added since (the Chunk runner columns and
 * payload tables). Run it only after every Job on the Worker has finished:
 * Job payloads lived in R2 and are not carried over.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MIGRATIONS_DIR, migrateDb, openDb } from "../src/db";

const [dumpPath, targetPath] = process.argv.slice(2);
if (!dumpPath || !targetPath) {
  console.error("usage: bun scripts/import-d1.ts <d1-export.sql> <target.db>");
  process.exit(2);
}
if (existsSync(targetPath)) {
  console.error(`${targetPath} already exists; refusing to overwrite it`);
  process.exit(1);
}

const migrationsFolder = MIGRATIONS_DIR;
const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8")) as {
  entries: { tag: string; when: number }[];
};

/** Holds the dump's sqlite_sequence rows until the tables exist. */
const SEQUENCE_STAGING = "_import_sqlite_sequence";

/** The dump with SQLite's own sqlite_sequence bookkeeping redirected: SQL
 *  can't create that table (SQLite does, with the first AUTOINCREMENT table),
 *  so its CREATE and DELETE are dropped and its INSERTs, in whatever form the
 *  export writes them (with or without a column list or quoting), go to a
 *  staging table that is copied over once the tables exist. D1's internal
 *  `_cf_*` tables, if any, are skipped. */
function prepareDump(text: string): string {
  const table = String.raw`["\`\[]?sqlite_sequence["\`\]]?`;
  const insert = new RegExp(String.raw`^INSERT\s+INTO\s+${table}`, "i");
  const skip = new RegExp(String.raw`^(CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?${table}|DELETE\s+FROM\s+${table}\s*;)`, "i");
  const kept = [`CREATE TABLE "${SEQUENCE_STAGING}" (name, seq);`];
  for (const line of text.split("\n")) {
    if (insert.test(line)) {
      kept.push(line.replace(insert, `INSERT INTO "${SEQUENCE_STAGING}"`));
      continue;
    }
    if (skip.test(line)) continue;
    if (/^(CREATE TABLE (IF NOT EXISTS )?|INSERT INTO )["`]?_cf_/i.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n");
}

mkdirSync(dirname(targetPath), { recursive: true });
const sqlite = new Database(targetPath, { create: true });
sqlite.run(prepareDump(readFileSync(dumpPath, "utf8")));
sqlite.transaction(() => {
  const staged = sqlite.query<{ name: string; seq: number }, []>(`SELECT name, seq FROM "${SEQUENCE_STAGING}"`).all();
  for (const { name, seq } of staged) {
    sqlite.run("DELETE FROM sqlite_sequence WHERE name = ?", [name]);
    sqlite.run("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", [name, seq]);
  }
  sqlite.run(`DROP TABLE "${SEQUENCE_STAGING}"`);
})();

const pending = sqlite
  .query<{ count: number }, []>(
    "SELECT count(*) AS count FROM job_chunks WHERE status = 'pending'",
  )
  .get();
if (pending && pending.count > 0) {
  console.warn(
    `warning: ${pending.count} chunk(s) are still pending; their payloads were in R2 and are gone. ` +
      "The server will force-finish them as failed.",
  );
}

const applied = new Set(
  sqlite
    .query<{ name: string }, []>("SELECT name FROM d1_migrations")
    .all()
    .map((row) => row.name.replace(/\.sql$/, "")),
);
sqlite.run(`CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)`);
const record = sqlite.prepare(`INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)`);
for (const entry of journal.entries) {
  if (!applied.has(entry.tag)) continue;
  const sql = readFileSync(join(migrationsFolder, `${entry.tag}.sql`), "utf8");
  record.run(createHash("sha256").update(sql).digest("hex"), entry.when);
  console.log(`recorded ${entry.tag} (applied on D1)`);
}
for (const tag of applied) {
  if (!journal.entries.some((entry) => entry.tag === tag)) console.warn(`warning: D1 applied ${tag}, which is not in the journal`);
}
sqlite.run("DROP TABLE IF EXISTS d1_migrations");
sqlite.close();

const { db, sqlite: opened } = openDb(targetPath);
migrateDb(db);
const counts = Object.fromEntries(
  ["apps", "admins", "provider_settings", "masking_profiles", "templates", "jobs", "messages"].map((table) => [
    table,
    opened.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${table}`).get()?.count ?? 0,
  ]),
);
opened.close();
console.log(`imported into ${targetPath}:`, counts);
