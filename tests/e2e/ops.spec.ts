import { request as httpRequest } from "node:http";
import { expect, test } from "@playwright/test";
import { E2E_USERS } from "./seed";

const PORT = 9194;

/** Raw GET so the Host header can be forged (no redirect following). */
function rawGet(path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; location: string | undefined }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: PORT, path, method: "GET", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, location: res.headers.location }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("auth redirects ignore forged Host / X-Forwarded-* headers", async () => {
  const r = await rawGet("/", {
    host: "evil.example",
    "x-forwarded-host": "evil.example",
    "x-forwarded-proto": "https",
  });
  expect(r.status).toBeGreaterThanOrEqual(300);
  expect(r.status).toBeLessThan(400);
  expect(r.location).toBeDefined();
  expect(r.location).not.toContain("evil.example");
  // relative, or absolute on APP_URL
  expect(new URL(r.location!, "http://localhost:9194").href).toBe("http://localhost:9194/login");
});

test("Better Auth sees the socket address, not a spoofed X-Forwarded-For from an untrusted peer", async ({
  request,
}) => {
  const u = E2E_USERS.alice;
  const res = await request.post("/api/auth/sign-in/username", {
    data: { username: u.username, password: u.password },
    headers: {
      origin: `http://localhost:${PORT}`,
      "x-forwarded-for": "6.6.6.6",
      "x-mindmap-client-ip": "7.7.7.7",
    },
  });
  expect(res.status()).toBe(200);
  const s = await (await request.get("/api/auth/get-session")).json();
  const ip = s?.session?.ipAddress as string;
  expect(ip).toBeTruthy();
  expect(["127.0.0.1", "::1"]).toContain(ip);
});
