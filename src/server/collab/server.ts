import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { Hocuspocus, isTransactionOrigin, type Connection, type Document, type WebSocketLike } from "@hocuspocus/server";
import type { DB } from "@/server/db/client";
import { map } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import type { Auth } from "@/server/auth/auth";
import type { CollabHandle } from "@/server/runtime";
import { onAccessChanged, onUserBanned, onUserRevoked } from "@/server/events";
import { recordMapEdited, recordMapView } from "@/server/services/maps";
import { AUTO_VERSION_LABEL, insertVersion } from "@/server/services/versions";
import { authenticateCollab, parseDocumentName } from "./auth";
import { installStamper, type EditActor } from "./stamps";

export interface CollabServerDeps {
  db: DB;
  auth: Auth;
  /** Store debounce (default 2s). */
  debounceMs?: number;
  /** Continuous editing longer than this produces one '자동 저장' version (default 10 min). */
  autoVersionIntervalMs?: number;
  /** Clock for the auto-version window (tests). */
  now?: () => number;
}

/** Per-connection context set by onAuthenticate. */
interface CollabContext {
  userId?: string;
  mapId?: string;
  projectId?: string;
  nickname?: string;
  /** Revocation counter value when authentication started. */
  authSeq?: number;
  /** Server-side editor of a direct connection (editMap); its writes are stamped with it. */
  actor?: { userId: string; kind: "ai" };
}

interface DocState {
  /** Users whose updates were applied since the last store. */
  editors: Set<string>;
  /** Start of the current auto-version window (first edit after load / last auto version). */
  editStart: number | null;
}

const MAX_PAYLOAD = 4 * 1024 * 1024;
const PING_MS = 30_000;
const RESET = { code: 4205, reason: "access-changed" };

const docName = (mapId: string) => `map:${mapId}`;

function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    try {
      for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
    } catch {
      // skip header names/values the fetch Headers class refuses
    }
  }
  return new Request(new URL(req.url ?? "/", "http://localhost"), { headers });
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data); // copy: messages may sit in Hocuspocus' pre-auth queue
}

/** Deep-copies a Yjs value from one document into a fresh, unintegrated value. */
function cloneY(v: unknown): unknown {
  if (v instanceof Y.Map) {
    const m = new Y.Map<unknown>();
    for (const [k, x] of v.entries()) m.set(k, cloneY(x));
    return m;
  }
  if (v instanceof Y.Array) {
    const a = new Y.Array<unknown>();
    a.push(v.toArray().map(cloneY));
    return a;
  }
  if (v instanceof Y.Text) {
    const t = new Y.Text();
    t.applyDelta(v.toDelta());
    return t;
  }
  return v;
}

/**
 * Who made a transaction, for edit stamps. Hocuspocus 4 applies a client's sync/update
 * messages with origin `{ source: "connection", connection }` and DirectConnection.transact
 * with `{ source: "local", context }`; a document load applies its state with no origin.
 * Only a client connection's user and a direct connection's `actor` are stamped.
 */
function identifyEditor(origin: unknown): EditActor | null {
  if (!isTransactionOrigin(origin)) return null;
  if (origin.source === "connection") {
    const userId = (origin.connection.context as CollabContext | undefined)?.userId;
    return typeof userId === "string" && userId ? { userId, kind: "human" } : null;
  }
  if (origin.source === "local") {
    const actor = (origin.context as CollabContext | undefined)?.actor;
    return actor && typeof actor.userId === "string" && actor.userId && actor.kind === "ai"
      ? { userId: actor.userId, kind: "ai" }
      : null;
  }
  return null;
}

export function createCollabServer(deps: CollabServerDeps): CollabHandle {
  const { db, auth } = deps;
  const now = deps.now ?? Date.now;
  const autoVersionMs = deps.autoVersionIntervalMs ?? 10 * 60_000;
  const docStates = new Map<string, DocState>();
  const stateOf = (name: string) => {
    let s = docStates.get(name);
    if (!s) docStates.set(name, (s = { editors: new Set(), editStart: null }));
    return s;
  };

  // Revocations bump `seq`; a connection whose authentication started before its user's
  // latest revocation is cut in `connected` (closes the auth-in-flight race).
  /** Documents whose last store failed: when the next DB attempt may run. */
  const storeRetry = new Map<string, { failures: number; next: number }>();
  let seq = 0;
  const revokedAt = new Map<string, number>();

  /** Writes the document state; then edit activity and (maybe) an auto version. */
  async function store(documentName: string, document: Y.Doc): Promise<void> {
    const mapId = parseDocumentName(documentName);
    if (!mapId) return;
    const state = Y.encodeStateAsUpdate(document);
    await db.update(map).set({ ydoc: Buffer.from(state) }).where(eq(map.id, mapId));

    const st = docStates.get(documentName);
    if (!st) return;
    const editors = [...st.editors];
    st.editors.clear();
    const at = new Date();
    for (const userId of editors) {
      try {
        await recordMapEdited(db, mapId, userId, at);
      } catch (e) {
        console.error("[collab] recordMapEdited failed", e);
      }
    }
    if (st.editStart !== null && now() - st.editStart >= autoVersionMs) {
      st.editStart = null;
      try {
        await insertVersion(db, { mapId, createdBy: editors.at(-1) ?? null, label: AUTO_VERSION_LABEL, snapshot: state });
      } catch (e) {
        console.error("[collab] auto version failed", e);
      }
    }
  }

  const hocuspocus = new Hocuspocus<CollabContext>({
    name: "mindmap",
    quiet: true,
    debounce: deps.debounceMs ?? 2_000,
    maxDebounce: 10_000,

    async onAuthenticate({ token, documentName, connectionConfig }) {
      const authSeq = seq;
      try {
        const id = await authenticateCollab(db, auth, { token, documentName });
        connectionConfig.readOnly = id.readOnly;
        return { userId: id.userId, mapId: id.mapId, projectId: id.projectId, nickname: id.nickname, authSeq };
      } catch (e) {
        if (!(e instanceof AppError)) console.error("[collab] authentication error", e);
        // no `message`: Hocuspocus would log it; `reason` goes to the client
        throw { reason: e instanceof AppError ? e.code : "FORBIDDEN" };
      }
    },

    async connected({ context, connection }) {
      const { userId, authSeq } = context;
      if (!userId || authSeq === undefined) return;
      if ((revokedAt.get(userId) ?? -1) > authSeq) cut(connection);
      // a real open (not a prefetch): feeds the "recently edited or viewed" order
      if (context.mapId) void recordMapView(db, userId, context.mapId);
    },

    async onLoadDocument({ documentName }) {
      const mapId = parseDocumentName(documentName);
      if (!mapId) throw new Error("invalid document name");
      const [m] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId)).limit(1);
      if (!m) throw new Error("map not found");
      return m.ydoc ? new Uint8Array(m.ydoc) : undefined;
    },

    async afterLoadDocument({ document }) {
      // installed after the load, so the loaded state itself is never stamped
      const detach = installStamper(document, identifyEditor);
      document.once("destroy", detach);
    },

    async onChange({ documentName, context, connection }) {
      // read-only connections never get updates applied; this is defence in depth
      if (connection?.readOnly) return;
      const st = stateOf(documentName);
      if (context?.userId) st.editors.add(context.userId);
      st.editStart ??= now();
    },

    async onStoreDocument(payload) {
      const name = payload.documentName;
      // Hocuspocus keeps a document whose store failed but never stores it again, and unloads it unsaved once the
      // last tab closes. A failed store re-arms the (debounced) store, which also keeps the document loaded; the DB
      // is retried with backoff (2 s .. 60 s) and the waits in between skip the write quietly.
      const retry = () => setTimeout(() => void hocuspocus.storeDocumentHooks(payload.document, payload), 0).unref?.();
      const r = storeRetry.get(name);
      if (r && now() < r.next) return void retry();
      try {
        await store(name, payload.document);
        storeRetry.delete(name);
      } catch (e) {
        const failures = (r?.failures ?? 0) + 1;
        storeRetry.set(name, { failures, next: now() + Math.min(2_000 * 2 ** (failures - 1), 60_000) });
        retry();
        throw e;
      }
    },

    async afterUnloadDocument({ documentName }) {
      docStates.delete(documentName);
      storeRetry.delete(documentName);
    },
  });

  /** Drops one document connection and its socket; the provider reconnects and re-authenticates. */
  function cut(connection: Connection<CollabContext>) {
    connection.readOnly = true; // ignore anything still queued from this client
    connection.close(RESET);
    try {
      connection.webSocket.close(RESET.code, RESET.reason);
    } catch {
      // already closed
    }
  }

  function disconnectUser(userId: string, scope?: { mapId?: string; projectId?: string }) {
    revokedAt.set(userId, ++seq);
    const all = !scope?.mapId && !scope?.projectId;
    for (const document of hocuspocus.documents.values()) {
      for (const connection of document.getConnections() as Connection<CollabContext>[]) {
        const c = connection.context;
        if (c?.userId !== userId) continue;
        const hit =
          all || (!!scope?.mapId && c.mapId === scope.mapId) || (!!scope?.projectId && c.projectId === scope.projectId);
        if (hit) cut(connection);
      }
    }
  }

  const unsubscribe = [
    onUserBanned((userId) => disconnectUser(userId)),
    onUserRevoked((userId) => disconnectUser(userId)),
    onAccessChanged((change) => disconnectUser(change.userId, { mapId: change.mapId, projectId: change.projectId })),
  ];

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      try {
        ws.ping();
      } catch {
        // closing
      }
    }
  }, PING_MS);
  pinger.unref?.();

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      const client = hocuspocus.handleConnection(ws as unknown as WebSocketLike, toRequest(req));
      ws.on("message", (data) => client.handleMessage(toBytes(data)));
      ws.on("pong", () => client.touch());
      ws.on("close", (code, reason) => client.handleClose({ code, reason: reason.toString() }));
      ws.on("error", (e) => console.error("[collab] websocket error", e));
    });
  }

  async function replaceDocument(mapId: string, snapshot: Uint8Array): Promise<void> {
    const name = docName(mapId);
    const source = new Y.Doc();
    Y.applyUpdate(source, snapshot);
    const direct = await hocuspocus.openDirectConnection(name, {});
    try {
      await direct.transact((doc) => {
        const nodes = doc.getMap("nodes");
        const meta = doc.getMap("meta");
        nodes.clear();
        meta.clear();
        for (const [k, v] of source.getMap("nodes").entries()) nodes.set(k, cloneY(v));
        for (const [k, v] of source.getMap("meta").entries()) meta.set(k, cloneY(v));
      });
      // Persist now and surface failures (the debounced store only logs them). Runs under
      // the document's save mutex so an older in-flight store cannot land after this one.
      const document = direct.document as Document;
      await document.saveMutex.runExclusive(() => store(name, document));
    } finally {
      await direct.disconnect();
      source.destroy();
    }
  }

  /**
   * Edits the map as a server-side actor; see CollabHandle.editMap.
   *
   * WARNING: Yjs has no rollback. If `fn` throws partway, the writes it already made stay in
   * the live document, reach connected clients and are persisted (`disconnect()` runs the
   * store hooks). Callers must validate everything (ids, sizes, permissions) before the
   * first write, and `fn` must not throw after writing. Run that validation inside `fn`,
   * against the `doc` it receives: the live document can change (other clients' edits)
   * between a caller's own check and the moment `fn` runs.
   *
   * The document is kept warm after the call (`unloadImmediately: false`), so a burst of
   * calls reuses it; it unloads after the debounced store. The explicit store below still
   * persists each call before it resolves.
   */
  async function editMap(mapId: string, actor: { userId: string; kind: "ai" }, fn: (doc: Y.Doc) => void): Promise<void> {
    const name = docName(mapId);
    const direct = await hocuspocus.openDirectConnection(name, { actor });
    // onChange only sees context.userId; credit the actor so store() records the edit
    stateOf(name).editors.add(actor.userId);
    try {
      await direct.transact((doc) => fn(doc));
      // the stamper wrote its stamps synchronously after the transaction; persist both now
      const document = direct.document as Document;
      await document.saveMutex.runExclusive(() => store(name, document));
    } finally {
      await direct.disconnect({ unloadImmediately: false });
    }
  }

  function getLiveState(mapId: string): Uint8Array | null {
    const d = hocuspocus.documents.get(docName(mapId));
    return d && !d.isLoading ? Y.encodeStateAsUpdate(d) : null;
  }

  async function destroy() {
    for (const off of unsubscribe) off();
    clearInterval(pinger);
    hocuspocus.closeConnections();
    for (const ws of wss.clients) ws.terminate();
    hocuspocus.flushPendingStores();
    const deadline = Date.now() + 5_000;
    while (hocuspocus.getDocumentsCount() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise<void>((r) => wss.close(() => r()));
  }

  return { hocuspocus, handleUpgrade, disconnectUser, replaceDocument, editMap, getLiveState, destroy };
}
