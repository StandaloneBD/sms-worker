/**
 * Writes a consistent copy of the live database while the server keeps
 * running (SQLite's VACUUM INTO), for a nightly cron on the VPS:
 *
 *   docker compose exec sms-worker bun scripts/backup.ts /data/backups/sms-$(date +%F).db
 *
 * Copy the result off the machine: a backup on the same volume doesn't
 * survive losing the volume.
 */

import { DEFAULT_DATABASE_PATH } from "../src/config";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const target = process.argv[2];
if (!target) {
  console.error("usage: bun scripts/backup.ts <target.db>");
  process.exit(2);
}
if (existsSync(target)) {
  console.error(`${target} already exists`);
  process.exit(1);
}
const source = process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH;
mkdirSync(dirname(target), { recursive: true });
const db = new Database(source, { readonly: true });
db.run("VACUUM INTO ?", [target]);
db.close();
console.log(`backed up ${source} to ${target}`);
