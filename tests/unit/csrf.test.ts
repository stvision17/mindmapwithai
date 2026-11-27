import { describe, expect, it } from "vitest";
import { allowedWriteOrigins, isCrossSiteApiWrite } from "@/server/csrf";

const APP = "https://stvision.synology.me:9094";
const prod = allowedWriteOrigins(APP, "production");
const req = (o: { method?: string; path?: string; origin?: string | null; site?: string | null }) =>
  isCrossSiteApiWrite(
    { method: o.method ?? "POST", path: o.path ?? "/api/maps", origin: o.origin ?? null, secFetchSite: o.site ?? null },
    prod,
  );

describe("cross-site API write guard", () => {
  it("allows same-origin browser writes and non-browser clients", () => {
    expect(req({ origin: APP, site: "same-origin" })).toBe(false);
    expect(req({ origin: `${APP}/`, site: null })).toBe(false);
    expect(req({})).toBe(false); // curl/scripts send neither header
    expect(req({ method: "DELETE", origin: APP, site: "same-origin" })).toBe(false);
  });

  it("rejects a foreign or opaque Origin", () => {
    expect(req({ origin: "https://evil.example" })).toBe(true);
    expect(req({ origin: "https://stvision.synology.me:5001" })).toBe(true); // same site, other port
    expect(req({ origin: "http://stvision.synology.me:9094" })).toBe(true); // scheme differs
    expect(req({ origin: "null" })).toBe(true);
    expect(req({ origin: "http://localhost:9094" })).toBe(true); // dev origins are not allowed in production
  });

  it("rejects Sec-Fetch-Site other than same-origin", () => {
    expect(req({ site: "cross-site" })).toBe(true);
    expect(req({ site: "same-site" })).toBe(true);
    expect(req({ site: "none" })).toBe(true);
    expect(req({ origin: APP, site: "cross-site" })).toBe(true);
  });

  it("covers every mutating method under /api, including logout and signup, but not Better Auth or reads", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(req({ method, origin: "https://evil.example" })).toBe(true);
    for (const method of ["GET", "HEAD", "OPTIONS"]) expect(req({ method, origin: "https://evil.example" })).toBe(false);
    expect(req({ path: "/api/account/logout", origin: "https://evil.example" })).toBe(true);
    expect(req({ path: "/api/account/signup", site: "cross-site" })).toBe(true);
    expect(req({ path: "/api/auth/sign-in/username", origin: "https://evil.example" })).toBe(false);
    expect(req({ path: "/login", origin: "https://evil.example" })).toBe(false);
  });

  it("outside production also accepts the local dev/e2e origins", () => {
    const dev = allowedWriteOrigins("http://localhost:9194", "development");
    const w = (origin: string) =>
      isCrossSiteApiWrite({ method: "POST", path: "/api/maps", origin, secFetchSite: "same-origin" }, dev);
    expect(w("http://localhost:9194")).toBe(false);
    expect(w("http://127.0.0.1:9094")).toBe(false);
    expect(w("https://evil.example")).toBe(true);
  });
});
