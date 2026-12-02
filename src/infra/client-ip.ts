/**
 * What the front proxy tells us about a request: the caller's address, for
 * the admin login rate limit, and the scheme the browser used, for the
 * admin same-origin check (ADR 0007).
 *
 * Caddy terminates TLS and proxies to us over a Docker network, setting
 * X-Real-IP to the caller and X-Forwarded-Proto to the scheme (both replace
 * anything the client sent). Those headers are believed only when the TCP
 * peer is on a private network or loopback, i.e. Caddy or something else on
 * our own host, so nothing needs configuring. A peer anywhere else (the
 * internet, a Tailscale tailnet) is itself the caller and its headers are
 * ignored. X-Forwarded-For is never read.
 */

import type { Context } from "hono";
import { isIP } from "node:net";
import type { AppEnv } from "../shared/types";

/** A bare IPv4/IPv6 address in canonical form (an IPv4-mapped IPv6 address
 *  as its IPv4), or null. */
function parseIp(raw: string): string | null {
  const ip = raw.trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  return isIP(ip) ? ip : null;
}

/** Loopback, RFC 1918 private ranges (Docker networks live here), and IPv6
 *  loopback, unique-local (fc00::/7) and link-local (fe80::/10). Tailscale's
 *  100.64.0.0/10 is not local: a tailnet peer is a caller, not our proxy. */
function isLocal(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
  }
  return ip === "::1" || /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip);
}

/** Whether the request came through our own proxy, whose X-Real-IP and
 *  X-Forwarded-Proto headers are then believed. */
function fromLocalProxy(c: Context<AppEnv>): boolean {
  const peer = c.env.peerAddress === null ? null : parseIp(c.env.peerAddress);
  return peer !== null && isLocal(peer);
}

/** The caller's address: X-Real-IP from our proxy when it sent one, else the
 *  TCP peer itself; null only when neither is known. */
export function clientIp(c: Context<AppEnv>): string | null {
  const header = fromLocalProxy(c) ? c.req.header("x-real-ip") : undefined;
  return (header && parseIp(header)) || c.env.peerAddress;
}

/**
 * The origin the browser used. Caddy terminates TLS, so the URL Bun sees is
 * http; Caddy reports the real scheme in X-Forwarded-Proto, believed only
 * from our own proxy like X-Real-IP.
 */
export function requestOrigin(c: Context<AppEnv>): string {
  const url = new URL(c.req.url);
  const forwarded = fromLocalProxy(c) ? c.req.header("x-forwarded-proto")?.trim().toLowerCase() : undefined;
  const scheme = forwarded === "https" || forwarded === "http" ? forwarded : url.protocol.slice(0, -1);
  return new URL(`${scheme}://${url.host}`).origin;
}
