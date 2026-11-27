import { expect, test } from "@playwright/test";
import { E2E_USERS } from "./seed";

const APP = "http://localhost:9194";

async function apiLogin(request: import("@playwright/test").APIRequestContext) {
  const u = E2E_USERS.alice;
  const res = await request.post("/api/auth/sign-in/username", {
    data: { username: u.username, password: u.password },
    headers: { origin: APP },
  });
  expect(res.status()).toBe(200);
}

test("every response carries the anti-framing and hardening headers", async ({ request }) => {
  for (const path of ["/login", "/api/health"]) {
    const res = await request.get(path);
    const h = res.headers();
    expect(h["x-frame-options"], path).toBe("DENY");
    expect(h["content-security-policy"], path).toContain("frame-ancestors 'none'");
    expect(h["referrer-policy"], path).toBe("strict-origin-when-cross-origin");
    expect(h["x-content-type-options"], path).toBe("nosniff");
  }
});

test("cross-origin API writes are rejected; same-origin writes work", async ({ page, request }) => {
  await apiLogin(request);
  // foreign Origin
  const evil = await request.patch("/api/account/profile", {
    data: { theme: "kids" },
    headers: { origin: "https://evil.example" },
  });
  expect(evil.status()).toBe(403);
  expect((await evil.json()).message).toBe("CROSS_ORIGIN_REQUEST");
  // a browser's cross-site fetch metadata, even without Origin
  const site = await request.patch("/api/account/profile", {
    data: { theme: "kids" },
    headers: { "sec-fetch-site": "cross-site" },
  });
  expect(site.status()).toBe(403);
  // logout is covered too: the session survives a cross-site logout attempt
  const out = await request.post("/api/account/logout", { headers: { origin: "https://evil.example" }, maxRedirects: 0 });
  expect(out.status()).toBe(403);
  expect((await (await request.get("/api/auth/get-session")).json())?.user?.username).toBe(E2E_USERS.alice.username);
  // signup is covered
  const su = await request.post("/api/account/signup", {
    data: { username: "csrf_probe", password: "password-1234", nickname: "x" },
    headers: { origin: "https://evil.example" },
  });
  expect(su.status()).toBe(403);

  // same-origin: a real browser fetch from the app's own page (sends Origin + Sec-Fetch-Site: same-origin)
  await page.goto("/login");
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1);
  const r = await page.evaluate(async ({ username, password }) => {
    const login = await fetch("/api/auth/sign-in/username", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const patch = await fetch("/api/account/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "default" }),
    });
    return { login: login.status, patch: patch.status };
  }, E2E_USERS.alice);
  expect(r).toEqual({ login: 200, patch: 200 });
});
