import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import next from "next";
import { getRuntime } from "./src/server/runtime";
import { getAuth } from "./src/server/auth/auth";
import { createCollabServer } from "./src/server/collab/server";
import { collabSecret } from "./src/server/collab/auth";
import { createMeetingAudioServer } from "./src/server/meetings/audio-socket";
import { startMeetingQueue } from "./src/server/meetings/queue";
import { sttClientFromEnv } from "./src/server/meetings/stt-client";
import { meetingsEnabled } from "./src/server/meetings/flag";
import { getAi } from "./src/server/ai/runtime";
import { applyClientIp, describeTrustedProxies } from "./src/server/clientIp";
import { createGracefulShutdown, shutdownOnStdinEnd } from "./src/server/shutdown";
import { createKeyedQueue, createMcpHandler, isMcpRequest } from "./src/server/mcp/handler";
import { generateFinalReport, reorganizeMeeting } from "./src/server/meetings/ai";
import { applyTermInMap, renameSpeakersInMap, revertTermInMap } from "./src/server/meetings/map-writer";
import { pathOf } from "./src/server/requestPath";
import { startMailWorker } from "./src/server/mail/worker";
import { startAttachmentSweep } from "./src/server/storage/attachments";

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

// pathOf never throws: `new URL()` on a target like `GET // HTTP/1.1` would crash the process.
const isCollab = (req: IncomingMessage) => pathOf(req) === "/collab";
const isMeetingAudio = (req: IncomingMessage) => pathOf(req) === "/meeting-audio";

app.prepare().then(() => {
  const runtime = getRuntime();
  runtime.collab = createCollabServer({ db: runtime.db, auth: getAuth() });
  runtime.stt = sttClientFromEnv();
  // one per-map write queue for MCP and the meeting AI (carry-in e); MCP keeps its own while meetings are off
  runtime.mapWrites = meetingsEnabled() ? createKeyedQueue() : undefined;
  const mapWrites = runtime.mapWrites;
  // dark until the meetings feature ships: no audio socket, routes answer 404 (meetings/flag.ts)
  runtime.meetingAudio = !mapWrites ? null : createMeetingAudioServer({
    db: runtime.db,
    stt: runtime.stt,
    secret: collabSecret(getAuth()),
    // read at call time: the job queue swaps in its own handler later
    onRecordingFinished: (id) => getRuntime().onRecordingFinished?.(id),
    // meeting map creation + the per-meeting interim timer (AI clients are read at tick time)
    collab: runtime.collab,
    mapWrites,
  });
  // final pass (re-transcribe + speakers); it also sweeps upload / job leftovers before its first job.
  // onTranscribed is wired here, not in runtime.ts: the final report writes maps (editMap, server.ts graph only).
  runtime.meetingQueue = !mapWrites ? null : startMeetingQueue({
    db: runtime.db,
    stt: runtime.stt,
    onTranscribed: (id) => {
      const ai = getAi();
      return generateFinalReport({ db: runtime.db, api: ai.api, cli: ai.cli, collab: getRuntime().collab, mapWrites }, id);
    },
  });
  if (runtime.meetingQueue) runtime.onRecordingFinished = runtime.meetingQueue.kick;
  // 「자료로 다시 정리」 / 맵 정리 다시 시도: no STT; the meeting is `reporting` until it ends (always back to `done`)
  if (mapWrites) {
    runtime.onReorganize = (id, scope) => {
      const ai = getAi();
      reorganizeMeeting({ db: runtime.db, api: ai.api, cli: ai.cli, collab: getRuntime().collab, mapWrites }, id, scope).catch((e) =>
        console.error(`[meetings] ${id} reorganize failed`, e),
      );
    };
  }
  // materials added / removed → a recording's live STT session is swapped for the new hotwords (no audio lost)
  runtime.onMaterialsChanged = (id) =>
    void runtime.meetingAudio?.refreshHotwords(id).catch((e) => console.error(`[meetings] ${id} hotwords not refreshed`, e));
  // speaker names → `화자n` in meeting-ai nodes (no AI call); the map write stays in this module graph (carry-in d)
  if (mapWrites) {
    runtime.onSpeakersNamed = (id) => {
      renameSpeakersInMap({ db: runtime.db, collab: getRuntime().collab, mapWrites }, id).catch((e) =>
        console.error(`[meetings] ${id} speaker names not applied to the map`, e),
      );
    };
    // 🟣 term review → node texts and notes of the meeting map (applyTerm calls it after its transaction)
    const mapDeps = () => ({ db: runtime.db, collab: getRuntime().collab, mapWrites });
    runtime.meetingMapTerms = {
      apply: (id, userId, from, to) => applyTermInMap(mapDeps(), id, userId, from, to),
      revert: (id, userId, changes) => revertTermInMap(mapDeps(), id, userId, changes),
    };
  }
  getAi(); // starts the hourly AI credit recheck (not with AI_FAKE=1)
  // email alerts: null (no loop) until SMTP_HOST and MAIL_FROM are set; independent of the meetings flag
  runtime.mailWorker = startMailWorker(runtime.db);
  // node attachments no node points at for 30 days (spec 2026-12-15-external-storage 4.10)
  startAttachmentSweep(runtime.db, (mapId) => getRuntime().collab?.getLiveState(mapId));

  // Served before Next: proxy.ts (middleware) never sees /mcp, so Bearer-only requests are not sent to /login.
  const mcp = createMcpHandler({ db: runtime.db, getCollab: () => getRuntime().collab, writeQueue: mapWrites });

  const server = createServer((req, res) => {
    applyClientIp(req, trustedProxies);
    if (isMcpRequest(req)) return void mcp(req, res);
    if (pathOf(req) === null) {
      res.writeHead(400).end();
      return;
    }
    Promise.resolve()
      .then(() => handle(req, res))
      .catch((err: unknown) => {
        console.error("> request failed:", err instanceof Error ? err.message : err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
  });

  // Next registers its own 'upgrade' listener (HMR etc.) on the first request.
  // Wrap every later 'upgrade' listener so it never sees /collab or /meeting-audio.
  const originalOn = server.on.bind(server);
  server.on = ((event: string, listener: (...args: never[]) => void) => {
    if (event === "upgrade") {
      return originalOn(event, (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (pathOf(req) === null || isCollab(req) || isMeetingAudio(req)) return;
        (listener as (r: IncomingMessage, s: Duplex, h: Buffer) => void)(req, socket, head);
      });
    }
    return originalOn(event, listener as never);
  }) as typeof server.on;

  originalOn("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    applyClientIp(req, trustedProxies);
    if (pathOf(req) === null) {
      socket.destroy(); // malformed target: never handed to Next or the sockets
      return;
    }
    if (isMeetingAudio(req)) {
      const audio = getRuntime().meetingAudio;
      if (audio) audio.handleUpgrade(req, socket, head);
      else socket.destroy();
      return;
    }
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
    getMeetingAudio: () => getRuntime().meetingAudio,
    getMeetingQueue: () => getRuntime().meetingQueue,
    getMailWorker: () => getRuntime().mailWorker,
    closeDb: async () => getRuntime().closeDb?.(),
    // Windows kills the process ~10s after the console window is closed (SIGHUP).
    timeoutMs: 8_000,
  });
  // SIGBREAK = Ctrl+Break on Windows; SIGINT covers Ctrl+C there too; SIGHUP = console window closed.
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) process.on(sig, () => void shutdown(sig));
  // the tray (ServerTray) closes our stdin to stop us; see shutdownOnStdinEnd
  if (shutdownOnStdinEnd(process.env, process.stdin, shutdown)) console.log("> stops when stdin closes (tray)");
});
