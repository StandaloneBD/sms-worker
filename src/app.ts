import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { apiRoutes } from "./api";
import { adminRoutes } from "./ui";
import type { AppEnv } from "./shared/types";

// strict: false — /admin and /admin/ are the same page.
export const app = new Hono<AppEnv>({ strict: false });

/**
 * The CORS origin to allow for a request, from the CORS_ORIGINS var: a
 * comma-separated allowlist, "*" for any origin, empty for none (no CORS
 * headers, so browsers block cross-origin calls).
 */
export function corsOriginFor(requestOrigin: string, configured: string | undefined): string | null {
  const allowed = (configured ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  if (allowed.includes("*")) return "*";
  return allowed.includes(requestOrigin) ? requestOrigin : null;
}

// API + health only: the admin UI is same-origin, cookie-authenticated
// forms and has no business answering cross-origin requests.
const apiCors = cors({
  origin: (origin, c) => corsOriginFor(origin, c.env.config.corsOrigins),
  // Explicit lists: a "*" wildcard never covers Authorization, so browsers
  // would fail the preflight of every authenticated call.
  allowMethods: ["GET", "POST", "PUT", "DELETE"],
  allowHeaders: ["Authorization", "Content-Type", "Idempotency-Key"],
  exposeHeaders: ["Idempotent-Replayed"],
  maxAge: 86400,
});
// HSTS on every response. TLS ends at Caddy, so the request we see is plain
// HTTP whatever the browser used; browsers ignore the header over HTTP
// (local development), and the public site is HTTPS-only.
app.use("*", async (c, next) => {
  await next();
  c.header("Strict-Transport-Security", "max-age=31536000");
});
app.use("/v1/*", apiCors);
app.use("/health", apiCors);

app.get("/", (c) => c.redirect("/admin"));
app.get("/health", (c) => c.json({ ok: true }));

app.route("/v1", apiRoutes);
app.route("/admin", adminRoutes);

app.notFound((c) =>
  c.req.path.startsWith("/v1")
    ? c.json({ error: "not found" }, 404)
    : c.text("Not found", 404),
);

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.req.path.startsWith("/v1") ? c.json({ error: err.message }, err.status) : c.text(err.message, err.status);
  }
  // Explicit structured handling — never passThroughOnException, never leak
  // stack traces to callers.
  console.error(
    JSON.stringify({
      event: "unhandled_error",
      path: c.req.path,
      method: c.req.method,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  return c.req.path.startsWith("/v1")
    ? c.json({ error: "internal error" }, 500)
    : c.text("Internal error", 500);
});
