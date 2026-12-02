/**
 * Applies pending migrations to DATABASE_PATH (default ./data/sms.db). The
 * server does this at boot too; this is for preparing a database by hand.
 *
 *   bun run db:migrate
 */

import { DEFAULT_DATABASE_PATH } from "../src/config";
import { migrateDb, openDb } from "../src/db";

const path = process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH;
const { db, sqlite } = openDb(path);
migrateDb(db);
sqlite.close();
console.log(`migrations applied to ${path}`);
