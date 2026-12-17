import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import { map, mapActivity, mapMember, mapVersion, projectMember, user } from "@/server/db/schema";
import { createAuth, type Auth } from "@/server/auth/auth";
import { authenticateCollab, signCollabToken } from "@/server/collab/auth";
import { emitUserBanned } from "@/server/events";
import { createMap } from "@/server/services/maps";
import { createActiveUser, resetPassword } from "@/server/services/accounts";
import { removeMember, setMemberRole, softDeleteProject } from "@/server/services/projects";
import { AI_MARK, addChild, initDoc, markAi, moveNode, reorderSibling, updateNode } from "@/lib/mindmap/doc";
import { applyOrganize } from "@/lib/mindmap/aiApply";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { TEST_SECRET, rootOf, startCollab, storedTexts, waitFor, type CollabTestEnv } from "../helpers/collab";

let db: DB;
let auth: Auth;
let env: CollabTestEnv;
let owner: { id: string };
let editor: { id: string };
let viewer: { id: string };
let stranger: { id: string };
let projectId: string;
let mapId: string;

const mk = (name: string) => createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });
const tokenFor = (userId: string, now?: number) => signCollabToken(TEST_SECRET, userId, now);

beforeEach(async () => {
  db = await createTestDb();
  auth = createAuth(db, { secret: TEST_SECRET, baseURL: "http://localhost:9194" });
  owner = await mk("owner");
  editor = await mk("editor");
  viewer = await mk("viewer");
  stranger = await mk("stranger");
  const p = await createProjectFor(db, owner.id, "P");
  projectId = p.id;
  await db.insert(projectMember).values([
    { projectId, userId: editor.id, role: "editor" },
    { projectId, userId: viewer.id, role: "viewer" },
  ]);
  mapId = (await createMap(db, owner.id, { projectId, title: "M", templateKey: "blank" })).id;
  env = await startCollab({ db, auth });
});

afterEach(async () => {
  await env.close();
});

const synced = (c: { provider: { isSynced: boolean } }) => waitFor(() => c.provider.isSynced, 8000, "synced");

describe("authenticateCollab", () => {
  it("rejects tampered, expired and foreign-document tokens", async () => {
    const good = tokenFor(editor.id);
    await expect(authenticateCollab(db, auth, { token: good, documentName: `map:${mapId}` })).resolves.toMatchObject({
      userId: editor.id,
      readOnly: false,
    });
    const tampered = good.slice(0, -2) + (good.endsWith("A") ? "BB" : "AA");
    await expect(authenticateCollab(db, auth, { token: tampered, documentName: `map:${mapId}` })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    const expired = tokenFor(editor.id, Date.now() - 6 * 60_000);
    await expect(authenticateCollab(db, auth, { token: expired, documentName: `map:${mapId}` })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(authenticateCollab(db, auth, { token: good, documentName: `other:${mapId}` })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(authenticateCollab(db, auth, { token: tokenFor(viewer.id), documentName: `map:${mapId}` })).resolves.toMatchObject({
      readOnly: true,
    });
  });
});

describe("collab server", () => {
  it("editor edit is persisted", async () => {
    const c = env.connect(tokenFor(editor.id), mapId);
    await synced(c);
    addChild(c.doc, rootOf(c.doc), "from-editor");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("from-editor"), 8000, "editor edit stored");
    const acts = await db
      .select()
      .from(mapActivity)
      .where(and(eq(mapActivity.mapId, mapId), eq(mapActivity.userId, editor.id), eq(mapActivity.kind, "edited")));
    expect(acts).toHaveLength(1);
  }, 20_000);

  it("a failed save is retried: closing the tab after a database blip does not lose the edit", async () => {
    await env.close();
    let failNext = true;
    const flaky = new Proxy(db, {
      get(target, prop, recv) {
        if (prop === "update" && failNext) {
          failNext = false;
          return () => {
            throw new Error("db blip");
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
    env = await startCollab({ db: flaky, auth, debounceMs: 200 });
    const c = env.connect(tokenFor(editor.id), mapId);
    await synced(c);
    addChild(c.doc, rootOf(c.doc), "after-blip");
    await waitFor(() => !failNext, 8000, "first save attempted (and failed)");
    c.destroy();
    await waitFor(async () => (await storedTexts(db, mapId)).includes("after-blip"), 8000, "edit stored on retry");
  }, 20_000);

  it("a store that keeps failing backs off instead of hitting the database every debounce", async () => {
    await env.close();
    let attempts = 0;
    const broken = new Proxy(db, {
      get(target, prop, recv) {
        if (prop === "update") {
          return () => {
            attempts++;
            throw new Error("db down");
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
    env = await startCollab({ db: broken, auth, debounceMs: 100 });
    const c = env.connect(tokenFor(editor.id), mapId);
    await synced(c);
    addChild(c.doc, rootOf(c.doc), "x");
    await waitFor(() => attempts > 0, 8000, "first attempt");
    await new Promise((r) => setTimeout(r, 2_500));
    expect(attempts).toBeLessThanOrEqual(3); // 0 s, 2 s (then 4 s ...) — not every 100 ms
    c.destroy();
  }, 20_000);

  it("viewer connection is read-only", async () => {
    const v = env.connect(tokenFor(viewer.id), mapId);
    const e = env.connect(tokenFor(editor.id), mapId);
    await synced(v);
    await synced(e);
    expect(v.scope).toBe("readonly");
    addChild(v.doc, rootOf(v.doc), "from-viewer");
    addChild(e.doc, rootOf(e.doc), "from-editor");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("from-editor"), 8000, "editor edit stored");
    await env.settle();
    const texts = await storedTexts(db, mapId);
    expect(texts).toContain("from-editor");
    expect(texts).not.toContain("from-viewer");
    const acts = await db.select().from(mapActivity).where(and(eq(mapActivity.mapId, mapId), eq(mapActivity.userId, viewer.id)));
    expect(acts).toHaveLength(0);
  }, 30_000);

  it("no access is rejected", async () => {
    const c = env.connect(tokenFor(stranger.id), mapId);
    await waitFor(() => c.authFailed, 8000, "authenticationFailed");
    expect(c.provider.isSynced).toBe(false);
  }, 20_000);

  it("banned user is disconnected", async () => {
    const token = tokenFor(editor.id);
    const c = env.connect(token, mapId);
    const o = env.connect(tokenFor(owner.id), mapId);
    await synced(c);
    await synced(o);
    await db.update(user).set({ banned: true }).where(eq(user.id, editor.id));
    emitUserBanned(editor.id);
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    // the auto-reconnect with the same token is refused
    await waitFor(() => c.authFailed, 8000, "authenticationFailed on reconnect");
    const again = env.connect(token, mapId);
    await waitFor(() => again.authFailed, 8000, "fresh connection rejected");
    expect(o.disconnects).toBe(0);
  }, 30_000);

  it("admin password reset disconnects the user's live sockets and refuses reconnects", async () => {
    const r = await createActiveUser(db, auth, { username: `rp_${Math.random().toString(36).slice(2, 7)}`, nickname: "r", password: "password-1234" });
    await db.insert(projectMember).values({ projectId, userId: r.userId, role: "editor" });
    const c = env.connect(tokenFor(r.userId), mapId);
    const o = env.connect(tokenFor(owner.id), mapId);
    await synced(c);
    await synced(o);
    await resetPassword(db, auth, owner.id, r.userId);
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    const again = env.connect(tokenFor(r.userId), mapId);
    await waitFor(() => again.authFailed, 8000, "reconnect rejected until the password is changed");
    expect(o.disconnects).toBe(0);
  }, 30_000);

  it("removed member is disconnected and cannot reconnect", async () => {
    const c = env.connect(tokenFor(editor.id), mapId);
    const o = env.connect(tokenFor(owner.id), mapId);
    await synced(c);
    await synced(o);
    await removeMember(db, owner.id, projectId, editor.id);
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    const again = env.connect(tokenFor(editor.id), mapId);
    await waitFor(() => again.authFailed, 8000, "reconnect rejected");
    expect(o.disconnects).toBe(0);
  }, 30_000);

  it("demoted to viewer reconnects read-only", async () => {
    const c = env.connect(tokenFor(editor.id), mapId);
    const o = env.connect(tokenFor(owner.id), mapId);
    await synced(c);
    await synced(o);
    expect(c.scope).toBe("read-write");
    await setMemberRole(db, owner.id, projectId, editor.id, "viewer");
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    c.destroy();
    const again = env.connect(tokenFor(editor.id), mapId);
    await synced(again);
    expect(again.scope).toBe("readonly");
    addChild(again.doc, rootOf(again.doc), "demoted-edit");
    addChild(o.doc, rootOf(o.doc), "owner-edit");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("owner-edit"), 8000, "owner edit stored");
    await env.settle();
    const texts = await storedTexts(db, mapId);
    expect(texts).toContain("owner-edit");
    expect(texts).not.toContain("demoted-edit");
  }, 30_000);

  it("banned user's still-valid token is rejected", async () => {
    const token = tokenFor(editor.id);
    await db.update(user).set({ banned: true }).where(eq(user.id, editor.id));
    const c = env.connect(token, mapId);
    await waitFor(() => c.authFailed, 8000, "authenticationFailed");
    expect(c.provider.isSynced).toBe(false);
  }, 20_000);

  it("map-only invitee is disconnected when the project is soft-deleted", async () => {
    const invitee = await mk("invitee");
    await db.insert(mapMember).values({ mapId, userId: invitee.id, role: "editor" });
    const c = env.connect(tokenFor(invitee.id), mapId);
    await synced(c);
    expect(c.scope).toBe("read-write");
    await softDeleteProject(db, owner.id, projectId);
    await waitFor(() => c.disconnects > 0, 8000, "socket disconnect");
    const again = env.connect(tokenFor(invitee.id), mapId);
    await waitFor(() => again.authFailed, 8000, "reconnect rejected");
  }, 30_000);

  it("access change for another project leaves the connection alone", async () => {
    const c = env.connect(tokenFor(editor.id), mapId);
    await synced(c);
    const other = await createProjectFor(db, owner.id, "Other");
    await db.insert(projectMember).values({ projectId: other.id, userId: editor.id, role: "editor" });
    await removeMember(db, owner.id, other.id, editor.id);
    // a disconnect would be immediate; give it a moment, then prove the session still edits
    addChild(c.doc, rootOf(c.doc), "still-here");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("still-here"), 8000, "edit stored");
    expect(c.disconnects).toBe(0);
  }, 20_000);
});

describe("auto version", () => {
  it("long editing session creates one auto version", async () => {
    await env.close();
    let now = 1_000_000;
    env = await startCollab({ db, auth, autoVersionIntervalMs: 10 * 60_000, now: () => now });
    const c = env.connect(tokenFor(editor.id), mapId);
    await synced(c);
    addChild(c.doc, rootOf(c.doc), "first");
    await waitFor(async () => (await storedTexts(db, mapId)).includes("first"), 8000, "first stored");
    expect(await db.select().from(mapVersion).where(eq(mapVersion.mapId, mapId))).toHaveLength(0);
    now += 11 * 60_000;
    addChild(c.doc, rootOf(c.doc), "eleven-minutes-later");
    await waitFor(async () => (await db.select().from(mapVersion).where(eq(mapVersion.mapId, mapId))).length > 0, 8000, "auto version");
    const versions = await db.select().from(mapVersion).where(eq(mapVersion.mapId, mapId));
    expect(versions).toHaveLength(1);
    expect(versions[0].label).toBe("자동 저장");
  }, 30_000);
});

describe("edit stamps", () => {
  type Stamp = { editedBy: unknown; editedKind: unknown; editedAt: unknown };
  const serverNode = (id: string) =>
    (env.handle.hocuspocus.documents.get(`map:${mapId}`)?.getMap("nodes") as Y.Map<Y.Map<unknown>> | undefined)?.get(id);
  const stampOf = (m: Y.Map<unknown> | undefined): Stamp | null =>
    m ? { editedBy: m.get("editedBy"), editedKind: m.get("editedKind"), editedAt: m.get("editedAt") } : null;
  const stampedBy = (id: string, userId: string, kind = "human"): Promise<Stamp> =>
    waitFor<Stamp | null>(() => {
      const s = stampOf(serverNode(id));
      return s?.editedBy === userId && s.editedKind === kind ? s : null;
    }, 8000, `stamp by ${userId}`) as Promise<Stamp>;
  const nodeOf = (doc: Y.Doc, id: string) => (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(id)!;

  it("stamps a node created by a client with that user, kind human, and server time", async () => {
    const a = env.connect(tokenFor(editor.id), mapId);
    const b = env.connect(tokenFor(owner.id), mapId);
    await synced(a);
    await synced(b);
    const id = addChild(a.doc, rootOf(a.doc), "from-a");
    const s = await stampedBy(id, editor.id);
    expect(Math.abs((s.editedAt as number) - Date.now())).toBeLessThan(2000);
    // the stamp reaches the other client, and the root (only loaded) is not stamped
    await waitFor(() => nodeOf(b.doc, id)?.get("editedBy") === editor.id, 8000, "stamp at b");
    expect(serverNode(rootOf(a.doc))!.has("editedBy")).toBe(false);
  }, 20_000);

  it("stamps text, note, move and reorder but not collapsed or color", async () => {
    const a = env.connect(tokenFor(editor.id), mapId);
    const b = env.connect(tokenFor(owner.id), mapId);
    await synced(a);
    await synced(b);
    const root = rootOf(a.doc);
    const x = addChild(a.doc, root, "x");
    addChild(a.doc, root, "y");
    const p = addChild(a.doc, root, "p");
    await stampedBy(p, editor.id);
    await waitFor(() => nodeOf(b.doc, p), 8000, "p at b");

    updateNode(b.doc, x, { text: "x2" });
    await stampedBy(x, owner.id);
    updateNode(a.doc, x, { note: "memo" });
    await stampedBy(x, editor.id);
    expect(reorderSibling(b.doc, x, 1)).toBe(true);
    await stampedBy(x, owner.id);
    await waitFor(() => nodeOf(a.doc, x).get("editedBy") === owner.id, 8000, "reorder stamp at a");
    moveNode(a.doc, x, p, 0);
    const before = await stampedBy(x, editor.id);
    await waitFor(() => nodeOf(b.doc, x).get("parentId") === p && nodeOf(b.doc, x).get("editedBy") === editor.id, 8000, "move at b");

    updateNode(b.doc, x, { collapsed: true });
    await waitFor(() => serverNode(x)?.get("collapsed") === true, 8000, "collapsed at server");
    updateNode(b.doc, x, { color: "c2" });
    await waitFor(() => serverNode(x)?.get("color") === "c2", 8000, "color at server");
    expect(stampOf(serverNode(x))).toEqual(before);
  }, 30_000);

  it("a client that forges editedBy/editedKind is re-stamped with its own identity", async () => {
    const a = env.connect(tokenFor(editor.id), mapId);
    const b = env.connect(tokenFor(owner.id), mapId);
    await synced(a);
    await synced(b);
    const id = addChild(a.doc, rootOf(a.doc), "n");
    await stampedBy(id, editor.id);
    await waitFor(() => nodeOf(b.doc, id)?.get("editedBy") === editor.id, 8000, "stamp at b");
    b.doc.transact(() => {
      const m = nodeOf(b.doc, id);
      m.set("editedBy", editor.id);
      m.set("editedKind", "ai");
      m.set("editedAt", 0);
    });
    const s = await stampedBy(id, owner.id, "human");
    expect(Math.abs((s.editedAt as number) - Date.now())).toBeLessThan(2000);
    await waitFor(() => nodeOf(b.doc, id).get("editedBy") === owner.id, 8000, "re-stamp at b");
    // deleting a stamp key is a forge too
    nodeOf(a.doc, id).delete("editedKind");
    await stampedBy(id, editor.id, "human");
  }, 20_000);

  it("aiMark from a client yields kind ai and the mark is removed", async () => {
    const a = env.connect(tokenFor(editor.id), mapId);
    await synced(a);
    let id = "";
    a.doc.transact(() => {
      id = addChild(a.doc, rootOf(a.doc), "ai-idea");
      markAi(a.doc, id);
    });
    await stampedBy(id, editor.id, "ai");
    expect(serverNode(id)!.has(AI_MARK)).toBe(false);
    await waitFor(() => !nodeOf(a.doc, id).has(AI_MARK), 8000, "mark removed at a");
  }, 20_000);

  it("editMap stamps kind ai with the actor and persists when no client is connected", async () => {
    expect(env.handle.hocuspocus.getDocumentsCount()).toBe(0);
    let id = "";
    await env.handle.editMap(mapId, { userId: owner.id, kind: "ai" }, (doc) => {
      id = addChild(doc, rootOf(doc), "from-mcp");
    });
    const [row] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId));
    const stored = new Y.Doc();
    Y.applyUpdate(stored, new Uint8Array(row.ydoc!));
    const n = nodeOf(stored, id);
    expect(n.get("text")).toBe("from-mcp");
    expect(n.get("editedBy")).toBe(owner.id);
    expect(n.get("editedKind")).toBe("ai");
    expect(Math.abs((n.get("editedAt") as number) - Date.now())).toBeLessThan(2000);
    expect(nodeOf(stored, rootOf(stored)).has("editedBy")).toBe(false);
    await waitFor(() => env.handle.hocuspocus.getDocumentsCount() === 0, 8000, "unloaded");
  }, 20_000);

  it("editMap records edit activity and bumps updatedAt for the actor", async () => {
    const [before] = await db.select({ u: map.updatedAt }).from(map).where(eq(map.id, mapId));
    await new Promise((r) => setTimeout(r, 20));
    await env.handle.editMap(mapId, { userId: editor.id, kind: "ai" }, (doc) => void addChild(doc, rootOf(doc), "act"));
    const [after] = await db.select({ u: map.updatedAt }).from(map).where(eq(map.id, mapId));
    expect(after.u.getTime()).toBeGreaterThan(before.u.getTime());
    const rows = await db
      .select()
      .from(mapActivity)
      .where(and(eq(mapActivity.mapId, mapId), eq(mapActivity.userId, editor.id), eq(mapActivity.kind, "edited")));
    expect(rows).toHaveLength(1);
  }, 20_000);

  it("a plain sibling swap stamps only the moved node", async () => {
    const a = env.connect(tokenFor(editor.id), mapId);
    const b = env.connect(tokenFor(owner.id), mapId);
    await synced(a);
    await synced(b);
    const root = rootOf(a.doc);
    const x = addChild(a.doc, root, "x");
    const y = addChild(a.doc, root, "y");
    const before = await stampedBy(y, editor.id);
    await stampedBy(x, editor.id);
    await waitFor(() => nodeOf(b.doc, y)?.get("editedBy") === editor.id, 8000, "y at b");
    expect(reorderSibling(b.doc, x, 1)).toBe(true);
    await stampedBy(x, owner.id);
    expect(stampOf(serverNode(y))).toEqual(before);
    const order = (id: string) => serverNode(id)!.get("order") as number;
    expect(order(x)).toBeGreaterThan(order(y));
  }, 20_000);

  it("a client editing the text of an ai-stamped node makes it human", async () => {
    const a = env.connect(tokenFor(editor.id), mapId);
    const b = env.connect(tokenFor(owner.id), mapId);
    await synced(a);
    await synced(b);
    let id = "";
    a.doc.transact(() => {
      id = addChild(a.doc, rootOf(a.doc), "ai-idea");
      markAi(a.doc, id);
    });
    await stampedBy(id, editor.id, "ai");
    await waitFor(() => nodeOf(b.doc, id)?.get("editedKind") === "ai", 8000, "ai stamp at b");
    updateNode(b.doc, id, { text: "사람이 고침" });
    await stampedBy(id, owner.id, "human");
  }, 20_000);

  it("organize applied by a client: re-grouped nodes stay human, relabelled ones become ai", async () => {
    const a = env.connect(tokenFor(editor.id), mapId);
    const b = env.connect(tokenFor(owner.id), mapId);
    await synced(a);
    await synced(b);
    const branch = addChild(a.doc, rootOf(a.doc), "branch");
    const keep = addChild(a.doc, branch, "keep");
    const long = addChild(a.doc, branch, "아주 긴 이름");
    await stampedBy(long, editor.id);
    await waitFor(() => nodeOf(b.doc, long)?.get("editedBy") === editor.id, 8000, "nodes at b");
    applyOrganize(b.doc, branch, [
      { depth: 0, text: "group" },
      { depth: 1, text: "keep", id: keep },
      { depth: 1, text: "긴 이름", id: long, from: "아주 긴 이름" },
    ]);
    await stampedBy(long, owner.id, "ai");
    const k = await stampedBy(keep, owner.id, "human");
    expect(k.editedKind).toBe("human");
    expect(serverNode(keep)!.get("parentId")).not.toBe(branch);
  }, 20_000);

  const bot = () => ({ userId: owner.id, kind: "ai" as const });

  it("an editMap that only moves a human-stamped node leaves its stamp unchanged", async () => {
    const a = env.connect(tokenFor(editor.id), mapId);
    await synced(a);
    const root = rootOf(a.doc);
    const p = addChild(a.doc, root, "p");
    const x = addChild(a.doc, root, "x");
    await stampedBy(p, editor.id);
    const before = await stampedBy(x, editor.id);
    await env.handle.editMap(mapId, bot(), (doc) => moveNode(doc, x, p, 0));
    expect(serverNode(x)!.get("parentId")).toBe(p);
    expect(stampOf(serverNode(x))).toEqual(before);
  }, 20_000);

  it("an editMap that only moves an unstamped node leaves it unstamped", async () => {
    const snap = new Y.Doc();
    const root = initDoc(snap, "r");
    const p = addChild(snap, root, "p");
    const x = addChild(snap, root, "x");
    await env.handle.replaceDocument(mapId, Y.encodeStateAsUpdate(snap));
    await env.handle.editMap(mapId, bot(), (doc) => moveNode(doc, x, p, 0));
    const [row] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId));
    const stored = new Y.Doc();
    Y.applyUpdate(stored, new Uint8Array(row.ydoc!));
    expect(nodeOf(stored, x).get("parentId")).toBe(p);
    expect(nodeOf(stored, x).has("editedBy")).toBe(false);
    expect(nodeOf(stored, x).has("editedKind")).toBe(false);
  }, 20_000);

  it("an editMap that edits the text of a human node stamps it ai", async () => {
    const a = env.connect(tokenFor(editor.id), mapId);
    await synced(a);
    const x = addChild(a.doc, rootOf(a.doc), "x");
    await stampedBy(x, editor.id);
    await env.handle.editMap(mapId, bot(), (doc) => updateNode(doc, x, { text: "claude" }));
    expect(stampOf(serverNode(x))).toMatchObject({ editedBy: owner.id, editedKind: "ai" });
  }, 20_000);

  it("a stale aiMark (not set in the same transaction) does not make a human edit ai", async () => {
    const snap = new Y.Doc();
    const root = initDoc(snap, "r");
    const x = addChild(snap, root, "x");
    markAi(snap, x);
    await env.handle.replaceDocument(mapId, Y.encodeStateAsUpdate(snap)); // unattributed: mark stays
    const a = env.connect(tokenFor(editor.id), mapId);
    await synced(a);
    expect(nodeOf(a.doc, x).get(AI_MARK)).toBe(true);
    updateNode(a.doc, x, { text: "사람" });
    await stampedBy(x, editor.id, "human");
    expect(serverNode(x)!.has(AI_MARK)).toBe(false);
  }, 20_000);

  it("editMap keeps the document warm, then it unloads after the debounced store", async () => {
    expect(env.handle.hocuspocus.getDocumentsCount()).toBe(0);
    await env.handle.editMap(mapId, bot(), (doc) => void addChild(doc, rootOf(doc), "one"));
    expect(env.handle.hocuspocus.getDocumentsCount()).toBe(1);
    await env.handle.editMap(mapId, bot(), (doc) => void addChild(doc, rootOf(doc), "two"));
    expect(await storedTexts(db, mapId)).toEqual(expect.arrayContaining(["one", "two"]));
    await waitFor(() => env.handle.hocuspocus.getDocumentsCount() === 0, 8000, "unloaded");
  }, 20_000);

  it("version restore (replaceDocument) writes no stamps", async () => {
    const snap = new Y.Doc();
    const root = initDoc(snap, "restored");
    const child = addChild(snap, root, "restored-child");
    await env.handle.replaceDocument(mapId, Y.encodeStateAsUpdate(snap));
    const [row] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId));
    const stored = new Y.Doc();
    Y.applyUpdate(stored, new Uint8Array(row.ydoc!));
    expect(nodeOf(stored, child).get("text")).toBe("restored-child");
    expect(nodeOf(stored, child).has("editedBy")).toBe(false);
    expect(nodeOf(stored, root).has("editedBy")).toBe(false);
  }, 20_000);
});
