import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import next from "next";
import { getRuntime } from "./src/server/runtime";
import { getAuth } from "./src/server/auth/auth";
import { createCollabServer } from "./src/server/collab/server";
import { getAi } from "./src/server/ai/runtime";
import { applyClientIp, describeTrustedProxies } from "./src/server/clientIp";
import { createGracefulShutdown } from "./src/server/shutdown";

loadEnv({ path: path.resolve(process.cwd(), process.env.ENV_FILE ?? ".env") });

const port = parseInt(process.env.PORT || "9094", 10);
const dev = process.env.NODE_ENV !== "production";
const hostname = process.env.HOSTNAME_BIND || "0.0.0.0";
const proxyInfo = describeTrustedProxies(process.env.TRUSTED_PROXY_IPS);
const trustedProxies = proxyInfo.proxies;

if (!dev) {
  // No silent localhost fallback in production: auth origins, cookies and redirects use APP_URL.
  const missing = ["APP_URL", "BETTER_AUTH_SECRET", "DATABASE_URL"].filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`> missing required settings: ${missing.join(", ")} (ENV_FILE=${process.env.ENV_FILE ?? ".env"})`);
    process.exit(1);
  }
}

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

const isCollab = (req: IncomingMessage) =>
  new URL(req.url ?? "/", "http://localhost").pathname === "/collab";

app.prepare().then(() => {
  const runtime = getRuntime();
  runtime.collab = createCollabServer({ db: runtime.db, auth: getAuth() });
  getAi(); // starts the hourly AI credit recheck (not with AI_FAKE=1)

  const server = createServer((req, res) => {
    applyClientIp(req, trustedProxies);
    handle(req, res);
  });

  // Next registers its own 'upgrade' listener (HMR etc.) on the first request.
  // Wrap every later 'upgrade' listener so it never sees /collab.
  const originalOn = server.on.bind(server);
  server.on = ((event: string, listener: (...args: never[]) => void) => {
    if (event === "upgrade") {
      return originalOn(event, (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (isCollab(req)) return;
        (listener as (r: IncomingMessage, s: Duplex, h: Buffer) => void)(req, socket, head);
      });
    }
    return originalOn(event, listener as never);
  }) as typeof server.on;

  originalOn("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    applyClientIp(req, trustedProxies);
    if (!isCollab(req)) return;
    const collab = getRuntime().collab;
    if (collab) collab.handleUpgrade(req, socket, head);
    else socket.destroy();
  });

  server.listen(port, hostname, () => {
    console.log(`> Ready on http://localhost:${port} (${dev ? "development" : "production"})`);
    console.log(
      `> trusted proxies (${proxyInfo.source}): ${trustedProxies.length ? trustedProxies.join(", ") : "(none — X-Forwarded-For ignored)"}`,
    );
    if (proxyInfo.dropped.length) {
      console.warn(`> WARNING: ignored invalid TRUSTED_PROXY_IPS entries: ${proxyInfo.dropped.join(", ")} (IP addresses only)`);
    }
  });

  const shutdown = createGracefulShutdown({
    server,
    getCollab: () => getRuntime().collab,
    closeDb: async () => getRuntime().closeDb?.(),
    // Windows kills the process ~10s after the console window is closed (SIGHUP).
    timeoutMs: 8_000,
  });
  // SIGBREAK = Ctrl+Break on Windows; SIGINT covers Ctrl+C there too; SIGHUP = console window closed.
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) process.on(sig, () => void shutdown(sig));
});
