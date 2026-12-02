/** Structured logging: one JSON line per event on stdout/stderr, with `ts`. */

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function log(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ event, ts: nowSeconds(), ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
