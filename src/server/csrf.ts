/** Local origins accepted besides APP_URL outside production (dev server, e2e harness). */
export const DEV_ORIGINS = [
  "http://localhost:9094",
  "http://127.0.0.1:9094",
  "http://localhost:9194",
  "http://127.0.0.1:9194",
];

/** Origins allowed to send state-changing API requests: APP_URL's origin (+ local ones outside production). */
export function allowedWriteOrigins(appUrl: string | undefined, nodeEnv: string | undefined): string[] {
  const out = new Set<string>();
  if (appUrl) {
    try {
      out.add(new URL(appUrl).origin);
    } catch {
      // invalid APP_URL: server.ts refuses to start in production without a usable one
    }
  }
  if (nodeEnv !== "production") for (const o of DEV_ORIGINS) out.add(o);
  return [...out];
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const isUnder = (p: string, base: string) => p === base || p.startsWith(base + "/");

export interface WriteRequestInfo {
  method: string;
  path: string;
  origin: string | null;
  secFetchSite: string | null;
}

/**
 * CSRF guard for the app's own JSON API (Better Auth under /api/auth checks origins itself).
 * A browser always sends Origin and/or Sec-Fetch-Site on a cross-site POST, so a write is
 * refused when either says it did not come from the app's own origin. Non-browser clients
 * (curl, scripts) send neither and are left to the normal session checks.
 */
export function isCrossSiteApiWrite(r: WriteRequestInfo, allowed: readonly string[]): boolean {
  if (!WRITE_METHODS.has(r.method.toUpperCase())) return false;
  if (!isUnder(r.path, "/api") || isUnder(r.path, "/api/auth")) return false;
  if (r.secFetchSite !== null && r.secFetchSite !== "same-origin") return true;
  if (r.origin !== null) {
    let o: string;
    try {
      o = new URL(r.origin).origin;
    } catch {
      return true; // "null" (sandboxed/opaque) or garbage
    }
    if (o === "null" || !allowed.includes(o)) return true;
  }
  return false;
}
