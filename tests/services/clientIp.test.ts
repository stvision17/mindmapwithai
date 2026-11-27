import { beforeAll, describe, expect, it } from "vitest";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DB } from "@/server/db/client";
import { createAuth, type Auth } from "@/server/auth/auth";
import { CLIENT_IP_HEADER, applyClientIp, describeTrustedProxies, parseTrustedProxies, resolveClientIp } from "@/server/clientIp";
import { createTestDb } from "../helpers/testDb";

describe("resolveClientIp", () => {
  const trusted = parseTrustedProxies("192.168.0.10");

  it("uses the socket address when there is no forwarded header", () => {
    expect(resolveClientIp("203.0.113.5", undefined, trusted)).toBe("203.0.113.5");
    expect(resolveClientIp("::ffff:203.0.113.5", undefined, trusted)).toBe("203.0.113.5");
  });

  it("trusts X-Forwarded-For only from a trusted proxy, taking the hop the proxy appended", () => {
    expect(resolveClientIp("192.168.0.10", "198.51.100.7", trusted)).toBe("198.51.100.7");
    expect(resolveClientIp("::ffff:192.168.0.10", "198.51.100.7", trusted)).toBe("198.51.100.7");
    // the client sent its own X-Forwarded-For; the NAS appended the real address
    expect(resolveClientIp("192.168.0.10", "1.2.3.4, 198.51.100.7", trusted)).toBe("198.51.100.7");
    // garbage from the proxy falls back to the proxy address, never to the garbage
    expect(resolveClientIp("192.168.0.10", "not-an-ip", trusted)).toBe("192.168.0.10");
  });

  it("ignores X-Forwarded-For from an untrusted peer", () => {
    expect(resolveClientIp("203.0.113.5", "1.2.3.4", trusted)).toBe("203.0.113.5");
    expect(resolveClientIp("192.168.0.11", "1.2.3.4", trusted)).toBe("192.168.0.11");
  });

  it("parses the configured list", () => {
    expect(parseTrustedProxies(undefined)).toEqual(["192.168.0.10"]);
    expect(parseTrustedProxies(" 10.0.0.1 , ::ffff:10.0.0.2 ,")).toEqual(["10.0.0.1", "10.0.0.2"]);
  });

  it("describeTrustedProxies reports the parsed list and the entries it dropped (startup log)", () => {
    expect(describeTrustedProxies(undefined)).toEqual({ proxies: ["192.168.0.10"], dropped: [], source: "default" });
    expect(describeTrustedProxies("192.168.0.10, nas.local, 10.0.0.0/8,")).toEqual({
      proxies: ["192.168.0.10"],
      dropped: ["nas.local", "10.0.0.0/8"],
      source: "TRUSTED_PROXY_IPS",
    });
  });
});

/**
 * A real HTTP server (peer address always 127.0.0.1) running the same header rewrite
 * server.ts does, in front of Better Auth's handler with its rate limiter on.
 */
async function startAuthServer(auth: Auth, trustedProxies: string[]) {
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    applyClientIp(req, trustedProxies);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = await auth.handler(
      new Request(`http://localhost:9194${req.url}`, {
        method: req.method,
        headers,
        body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
      }),
    );
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const failLogin = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const body = JSON.stringify({ username: "nobody_here", password: "wrong-password" });
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/api/auth/sign-in/username",
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:9194", ...headers },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end(body);
    });

  return { failLogin, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("auth rate limit behind the NAS proxy", () => {
  let db: DB;
  let auth: Auth;
  beforeAll(async () => {
    db = await createTestDb();
    auth = createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:9194" });
  });

  const attempts = async (fn: (i: number) => Promise<number>, n: number) => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(await fn(i));
    return out;
  };

  it("rate-limits two forwarded clients via the trusted proxy independently", async () => {
    const srv = await startAuthServer(auth, ["127.0.0.1"]);
    try {
      const a = await attempts(() => srv.failLogin({ "x-forwarded-for": "198.51.100.21" }), 12); // limit: 10 per 15 min
      expect(a).toContain(429);
      expect(a.filter((s) => s !== 429).every((s) => s === 401)).toBe(true);
      // another client behind the same proxy is not throttled by the first one's failures
      expect(await srv.failLogin({ "x-forwarded-for": "198.51.100.22" })).toBe(401);
      // a client-supplied leading hop does not get the attacker a fresh bucket
      expect(await srv.failLogin({ "x-forwarded-for": "9.9.9.9, 198.51.100.21" })).toBe(429);
    } finally {
      await srv.close();
    }
  });

  it("ignores a spoofed X-Forwarded-For from an untrusted peer", async () => {
    const srv = await startAuthServer(auth, ["192.168.0.10"]);
    try {
      // rotating the header does not escape the limit: the socket address (127.0.0.1) is the key
      const codes = await attempts((i) => srv.failLogin({ "x-forwarded-for": `203.0.113.${10 + i}` }), 12);
      expect(codes).toContain(429);
      // and a forged private header is overwritten too
      expect(await srv.failLogin({ [CLIENT_IP_HEADER]: "203.0.113.99" })).toBe(429);
    } finally {
      await srv.close();
    }
  });
});
