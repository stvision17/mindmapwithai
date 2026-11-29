import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { createSttClient } from "@/server/meetings/stt-client";

/** A tiny stand-in for stt/stt_service/app.py that records request headers. */
let server: Server;
let wss: WebSocketServer;
let base: string;
const seen: { path: string; headers: IncomingHttpHeaders }[] = [];

beforeEach(async () => {
  seen.length = 0;
  server = createServer((req, res) => {
    seen.push({ path: `${req.method} ${req.url}`, headers: req.headers });
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") return res.end(JSON.stringify({ ok: true }));
    if (req.url === "/jobs") return res.end(JSON.stringify({ jobId: "j1" }));
    return res.end(JSON.stringify({ state: "queued", progress: 0 }));
  });
  wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    seen.push({ path: `WS ${req.url}`, headers: req.headers });
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (d, isBinary) => {
        if (!isBinary && d.toString() === "end") {
          ws.send(JSON.stringify({ type: "final", segments: [{ startMs: 0, endMs: 900, text: "끝" }] }));
          ws.close(1000);
        } else if (isBinary && (d as Buffer).length === 2) ws.close(1011, "RuntimeError: decode failed");
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => server.close(() => r()));
  delete process.env.STT_SECRET;
});

describe("STT client", () => {
  it("sends X-STT-Key on HTTP and the live upgrade, and no Origin", async () => {
    process.env.STT_SECRET = "s3cret-key";
    const stt = createSttClient(base);
    expect(await stt.health()).toBe(true);
    expect(await stt.startJob({ audioPath: "x.wav", hotwords: [], model: "large-v3-turbo" })).toBe("j1");
    await stt.getJob("j1");
    const live = await stt.openLive(["김철수"]);
    const finals: string[] = [];
    live.onFinal((s) => finals.push(...s.map((x) => x.text)));
    let closeErr: Error | undefined | null = null;
    live.onClose((e) => (closeErr = e));
    await live.end();
    expect(finals).toEqual(["끝"]);
    expect(closeErr).toBeUndefined();

    expect(seen.map((r) => r.path.split("?")[0])).toEqual(["GET /health", "POST /jobs", "GET /jobs/j1", "WS /live"]);
    for (const r of seen) {
      expect(r.headers["x-stt-key"]).toBe("s3cret-key");
      expect(r.headers.origin).toBeUndefined();
    }
  });

  it("sends no key header when STT_SECRET is unset; a 1011 close reports an error", async () => {
    const stt = createSttClient(base);
    await stt.health();
    const live = await stt.openLive([]);
    const closed = new Promise<Error | undefined>((r) => live.onClose(r));
    live.send(Buffer.alloc(2));
    const err = await closed;
    expect(err?.message).toContain("1011");
    for (const r of seen) {
      expect(r.headers["x-stt-key"]).toBeUndefined();
      expect(r.headers.origin).toBeUndefined();
    }
  });
});
