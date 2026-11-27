import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import WebSocket from "ws";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import type { DB } from "@/server/db/client";
import { map } from "@/server/db/schema";
import { createCollabServer, type CollabServerDeps } from "@/server/collab/server";
import type { CollabHandle } from "@/server/runtime";

/** `ws` emits 'error' when a still-connecting socket is closed; keep that from going unhandled. */
class TestWebSocket extends WebSocket {
  constructor(...args: ConstructorParameters<typeof WebSocket>) {
    super(...args);
    this.on("error", () => {});
  }
}

export const TEST_SECRET = "test-secret-test-secret-test-secret-1234";

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 8000, label = "condition"): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export interface TestClient {
  provider: HocuspocusProvider;
  doc: Y.Doc;
  /** Socket-level disconnects seen so far. */
  disconnects: number;
  authFailed: boolean;
  scope: string | undefined;
  destroy(): void;
}

export interface CollabTestEnv {
  handle: CollabHandle;
  url: string;
  connect(token: string, mapId: string): TestClient;
  /** Destroys all clients and waits until every document is stored and unloaded. */
  settle(): Promise<void>;
  close(): Promise<void>;
}

export async function startCollab(deps: CollabServerDeps): Promise<CollabTestEnv> {
  const handle = createCollabServer(deps);
  const server: Server = createServer((_req, res) => res.end());
  server.on("upgrade", (req, socket, head) => handle.handleUpgrade(req, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/collab`;
  const clients: TestClient[] = [];

  const connect = (token: string, mapId: string): TestClient => {
    const websocketProvider = new HocuspocusProviderWebsocket({
      url,
      WebSocketPolyfill: TestWebSocket,
      delay: 50,
      minDelay: 50,
      maxDelay: 200,
    });
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({ websocketProvider, name: `map:${mapId}`, document: doc, token });
    const c: TestClient = {
      provider,
      doc,
      disconnects: 0,
      authFailed: false,
      scope: undefined,
      destroy() {
        provider.destroy();
        websocketProvider.destroy();
      },
    };
    websocketProvider.on("disconnect", () => void c.disconnects++);
    provider.on("authenticationFailed", () => void (c.authFailed = true));
    provider.on("authenticated", ({ scope }: { scope: string }) => void (c.scope = scope));
    provider.attach();
    clients.push(c);
    return c;
  };

  const settle = async () => {
    for (const c of clients.splice(0)) c.destroy();
    await waitFor(() => handle.hocuspocus.getDocumentsCount() === 0, 8000, "documents unloaded");
  };

  return {
    handle,
    url,
    connect,
    settle,
    async close() {
      await settle().catch(() => {});
      await handle.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** Node texts in the stored map document. */
export async function storedTexts(db: DB, mapId: string): Promise<string[]> {
  const [r] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId));
  return docTexts(r.ydoc!);
}

export function docTexts(state: Uint8Array | Y.Doc): string[] {
  let d: Y.Doc;
  if (state instanceof Y.Doc) d = state;
  else {
    d = new Y.Doc();
    Y.applyUpdate(d, state);
  }
  return [...(d.getMap("nodes") as Y.Map<Y.Map<unknown>>).values()].map((n) => String(n.get("text")));
}

export const rootOf = (doc: Y.Doc) => doc.getMap("meta").get("rootId") as string;
