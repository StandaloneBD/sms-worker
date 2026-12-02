import { defineConfig } from "drizzle-kit";

// drizzle-kit generates migrations into ./drizzle; the server applies them at
// boot (src/db/client.ts), and `bun run db:migrate` applies them by hand.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_PATH || "./data/sms.db" },
});
