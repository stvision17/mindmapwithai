import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq } from "drizzle-orm";
import * as Y from "yjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { DB } from "@/server/db/client";
import { map, mapVersion, project, projectMember } from "@/server/db/schema";
import { createAuth } from "@/server/auth/auth";
import { createMap } from "@/server/services/maps";
import { issueToken } from "@/server/services/apiTokens";
import { addChild, getTree, updateNode, type TreeNode } from "@/lib/mindmap/doc";
import { createMcpHandler, isMcpRequest } from "@/server/mcp/handler";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { TEST_SECRET, rootOf, startCollab, waitFor, type CollabTestEnv } from "../helpers/collab";
import { signCollabToken } from "@/server/collab/auth";

const signToken = (userId: string) => signCollabToken(TEST_SECRET, userId);

let db: DB;
let env: CollabTestEnv;
let http: Server;
let url: string;
let owner: { id: string; name: string };
let editor: { id: string; name: string };
let viewer: { id: string; name: string };
let projectId: string;
let mapId: string;
let editorToken: string;
let viewerToken: string;
const clients: Client[] = [];

const mk = (name: string) => createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });

beforeEach(async () => {
  db = await createTestDb();
  const auth = createAuth(db, { secret: TEST_SECRET, baseURL: "http://localhost:9194" });
  owner = await mk("owner");
  editor = await mk("editor");
  viewer = await mk("viewer");
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  await db.insert(projectMember).values([
    { projectId, userId: editor.id, role: "editor" },
    { projectId, userId: viewer.id, role: "viewer" },
  ]);
  mapId = (await createMap(db, owner.id, { projectId, title: "M", templateKey: "blank" })).id;
  editorToken = (await issueToken(db, editor.id, "cli")).token;
  viewerToken = (await issueToken(db, viewer.id, "cli")).token;
  env = await startCollab({ db, auth });
  const handler = createMcpHandler({ db, getCollab: () => env.handle });
  http = createServer((req, res) => {
    if (isMcpRequest(req)) return void handler(req, res);
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await new Promise<void>((r) => http.close(() => r()));
  await env.close();
});

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  clients.push(client);
  return client;
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

async function callJson<T = Record<string, unknown>>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = await call(client, name, args);
  if (r.isError) throw new Error(`tool ${name} failed: ${r.content[0]?.text}`);
  return JSON.parse(r.content[0].text) as T;
}

async function storedDoc(id: string): Promise<Y.Doc> {
  const [r] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, id));
  const d = new Y.Doc();
  Y.applyUpdate(d, r.ydoc!);
  return d;
}

const find = (t: TreeNode, text: string): TreeNode | undefined =>
  t.text === text ? t : t.children.map((c) => find(c, text)).find(Boolean);

const rawPost = (headers: Record<string, string>) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });

describe("/mcp transport guards", () => {
  it("401 without or with an invalid bearer token", async () => {
    const none = await rawPost({});
    expect(none.status).toBe(401);
    expect(await none.json()).toMatchObject({ error: expect.any(String) });
    const bad = await rawPost({ authorization: "Bearer smm_" + "x".repeat(43) });
    expect(bad.status).toBe(401);
    const basic = await rawPost({ authorization: "Basic abc" });
    expect(basic.status).toBe(401);
  });

  it("403 when the request carries an Origin header", async () => {
    const r = await rawPost({ authorization: `Bearer ${editorToken}`, origin: "http://evil.example" });
    expect(r.status).toBe(403);
  });

  it("rate-limits the 61st request in a minute per token", async () => {
    for (let i = 0; i < 60; i++) {
      const r = await rawPost({ authorization: `Bearer ${editorToken}` });
      expect(r.status, `request ${i + 1}`).toBe(200);
      await r.arrayBuffer();
    }
    const over = await rawPost({ authorization: `Bearer ${editorToken}` });
    expect(over.status).toBe(429);
    expect(JSON.stringify(await over.json())).toMatch(/요청이 너무 많/);
    // another token has its own window
    const other = await rawPost({ authorization: `Bearer ${viewerToken}` });
    expect(other.status).not.toBe(429);
  }, 30_000);
});

describe("/mcp tools", () => {
  it("lists the nine tools", async () => {
    const c = await connect(editorToken);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "add_branches",
        "create_map",
        "delete_branch",
        "list_maps",
        "list_projects",
        "map_changes",
        "move_branch",
        "read_map",
        "update_branch",
      ].sort(),
    );
  });

  it("list_projects and list_maps show what the token owner can see", async () => {
    const c = await connect(viewerToken);
    const projects = await callJson<{ projects: { id: string; myRole: string }[] }>(c, "list_projects");
    expect(projects.projects).toContainEqual(expect.objectContaining({ id: projectId, myRole: "viewer" }));
    const maps = await callJson<{ maps: { id: string; title: string }[] }>(c, "list_maps", { projectId });
    expect(maps.maps.map((m) => m.id)).toEqual([mapId]);
  });

  it("viewer token cannot add branches", async () => {
    const c = await connect(viewerToken);
    const read = await callJson<{ rootId: string }>(c, "read_map", { mapId });
    const r = await call(c, "add_branches", { mapId, parentId: read.rootId, outline: "- nope" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/권한/);
    expect(r.content[0].text).not.toMatch(/at \w+ \(/); // no stack trace
    const tree = getTree(await storedDoc(mapId));
    expect(find(tree, "nope")).toBeUndefined();
  });

  it("editor adds branches with nobody connected: stored, stamped ai, seen on next open", async () => {
    const c = await connect(editorToken);
    const read = await callJson<{ rootId: string; title: string; nodes: unknown[] }>(c, "read_map", { mapId });
    expect(read.title).toBe("M");
    const added = await callJson<{ added: { id: string; text: string; parentId: string }[] }>(c, "add_branches", {
      mapId,
      parentId: read.rootId,
      outline: "- 기능\n  - 하위1\n  - 하위2\n- 둘째",
    });
    expect(added.added.map((a) => a.text)).toEqual(["기능", "하위1", "하위2", "둘째"]);

    const tree = getTree(await storedDoc(mapId));
    const feat = find(tree, "기능")!;
    expect(feat.children.map((n) => n.text)).toEqual(["하위1", "하위2"]);
    for (const n of [feat, ...feat.children]) {
      expect(n.editedKind).toBe("ai");
      expect(n.editedBy).toBe(editor.id);
    }

    // a browser opening the map afterwards sees the branches
    await env.settle();
    const browser = env.connect(signToken(owner.id), mapId);
    await waitFor(() => browser.provider.isSynced, 8000, "synced");
    expect(find(getTree(browser.doc), "하위2")).toBeTruthy();

    const again = await callJson<{ nodes: { text: string; editedKind: string; editedByName: string | null; depth: number }[] }>(
      c,
      "read_map",
      { mapId },
    );
    const sub = again.nodes.find((n) => n.text === "하위1")!;
    expect(sub).toMatchObject({ editedKind: "ai", editedByName: editor.name, depth: 2 });
  }, 30_000);

  it("refuses more than 500 branches in one call", async () => {
    const c = await connect(editorToken);
    const { rootId } = await callJson<{ rootId: string }>(c, "read_map", { mapId });
    const outline = Array.from({ length: 501 }, (_, i) => `- b${i}`).join("\n");
    const r = await call(c, "add_branches", { mapId, parentId: rootId, outline });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/500/);
  });

  it("update_branch and move_branch edit the doc; a cycle is refused in Korean", async () => {
    const c = await connect(editorToken);
    const { rootId } = await callJson<{ rootId: string }>(c, "read_map", { mapId });
    const { added } = await callJson<{ added: { id: string; text: string }[] }>(c, "add_branches", {
      mapId,
      parentId: rootId,
      outline: "- A\n  - A1\n- B",
    });
    const [a, a1, b] = added.map((x) => x.id);
    await callJson(c, "update_branch", { mapId, id: a1, text: "A1 고침", note: "메모" });
    await callJson(c, "move_branch", { mapId, id: a, newParentId: b });
    const cyc = await call(c, "move_branch", { mapId, id: b, newParentId: a1 });
    expect(cyc.isError).toBe(true);
    expect(cyc.content[0].text).toMatch(/하위/);
    const tree = getTree(await storedDoc(mapId));
    const bNode = find(tree, "B")!;
    expect(bNode.children[0].text).toBe("A");
    expect(bNode.children[0].children[0]).toMatchObject({ text: "A1 고침", note: "메모", editedKind: "ai" });
  }, 20_000);

  it("delete_branch saves a version first, then removes the subtree", async () => {
    const c = await connect(editorToken);
    const { rootId } = await callJson<{ rootId: string }>(c, "read_map", { mapId });
    const { added } = await callJson<{ added: { id: string }[] }>(c, "add_branches", {
      mapId,
      parentId: rootId,
      outline: "- X\n  - X1",
    });
    await callJson(c, "delete_branch", { mapId, id: added[0].id });
    const versions = await db.select().from(mapVersion).where(and(eq(mapVersion.mapId, mapId), eq(mapVersion.label, "Claude 삭제 전")));
    expect(versions).toHaveLength(1);
    expect(versions[0].createdBy).toBe(editor.id);
    const before = new Y.Doc();
    Y.applyUpdate(before, versions[0].snapshot);
    expect(find(getTree(before), "X1")).toBeTruthy();
    const tree = getTree(await storedDoc(mapId));
    expect(find(tree, "X")).toBeUndefined();
    expect(find(tree, "X1")).toBeUndefined();

    const root = await call(c, "delete_branch", { mapId, id: rootId });
    expect(root.isError).toBe(true);
    expect(root.content[0].text).toMatch(/제목/);
  }, 20_000);

  it("map_changes: first read, then only later edits (human edit, move, delete)", async () => {
    const c = await connect(editorToken);
    const first = await callJson<{ firstRead: boolean; nodes: unknown[] }>(c, "map_changes", { mapId });
    expect(first.firstRead).toBe(true);
    const { rootId } = await callJson<{ rootId: string }>(c, "read_map", { mapId });
    const { added } = await callJson<{ added: { id: string }[] }>(c, "add_branches", {
      mapId,
      parentId: rootId,
      outline: "- P\n  - P1\n- Q\n- R",
    });
    const [p, , q, r] = added.map((x) => x.id);
    await callJson(c, "read_map", { mapId }); // the baseline now includes P, P1, Q, R

    const browser = env.connect(signToken(owner.id), mapId);
    await waitFor(() => browser.provider.isSynced, 8000, "synced");
    updateNode(browser.doc, q, { text: "Q 사람이 고침" });
    addChild(browser.doc, rootOf(browser.doc), "새 가지");
    await waitFor(() => {
      const live = env.handle.getLiveState(mapId);
      if (!live) return false;
      const d = new Y.Doc();
      Y.applyUpdate(d, live);
      return !!find(getTree(d), "새 가지") && !!find(getTree(d), "Q 사람이 고침");
    }, 8000, "human edits on the server");
    await callJson(c, "move_branch", { mapId, id: p, newParentId: q });
    await callJson(c, "delete_branch", { mapId, id: r });

    type Item = { id: string; text: string; editedKind?: string | null; editedByName?: string | null };
    const changes = await callJson<{ added: Item[]; updated: Item[]; moved: Item[]; deleted: Item[] }>(c, "map_changes", { mapId });
    expect(changes.added.map((x) => x.text)).toEqual(["새 가지"]);
    expect(changes.added[0]).toMatchObject({ editedKind: "human", editedByName: owner.name });
    expect(changes.updated.map((x) => x.text)).toEqual(["Q 사람이 고침"]);
    expect(changes.moved.map((x) => x.id)).toEqual([p]); // not P1
    expect(changes.deleted.map((x) => x.text)).toEqual(["R"]);

    const none = await callJson<{ added: Item[]; updated: Item[]; moved: Item[]; deleted: Item[] }>(c, "map_changes", { mapId });
    expect(none).toMatchObject({ added: [], updated: [], moved: [], deleted: [] });
  }, 30_000);

  it("create_map personal: root layout right, outline branches stamped ai", async () => {
    const c = await connect(editorToken);
    const made = await callJson<{ mapId: string; rootId: string }>(c, "create_map", {
      projectId: "personal",
      title: "설계 맵",
      outline: "- 기능\n  - 상태",
    });
    const [row] = await db
      .select({ title: map.title, projectId: map.projectId, isPersonal: project.isPersonal, createdBy: map.createdBy })
      .from(map)
      .innerJoin(project, eq(project.id, map.projectId))
      .where(eq(map.id, made.mapId));
    expect(row).toMatchObject({ title: "설계 맵", isPersonal: true, createdBy: editor.id });
    const tree = getTree(await storedDoc(made.mapId));
    expect(tree.text).toBe("설계 맵");
    expect(tree.layout).toBe("right");
    expect(tree.children.map((n) => n.text)).toEqual(["기능"]);
    expect(tree.children[0].editedKind).toBe("ai");
    expect(tree.children[0].children[0]).toMatchObject({ text: "상태", editedKind: "ai", editedBy: editor.id });

    const bare = await callJson<{ mapId: string }>(c, "create_map", { projectId, title: "빈 맵" });
    expect(getTree(await storedDoc(bare.mapId)).layout).toBe("right");
  }, 20_000);

  it("create_map refuses a viewer's project and an oversized outline without creating a map", async () => {
    const v = await connect(viewerToken);
    const r = await call(v, "create_map", { projectId, title: "몰래" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/권한/);
    const e = await connect(editorToken);
    const big = Array.from({ length: 501 }, (_, i) => `- b${i}`).join("\n");
    const r2 = await call(e, "create_map", { projectId, title: "큰 맵", outline: big });
    expect(r2.isError).toBe(true);
    const titles = (await db.select({ title: map.title }).from(map)).map((m) => m.title);
    expect(titles).not.toContain("몰래");
    expect(titles).not.toContain("큰 맵");
  });

  it("a trashed map is refused, even for an admin", async () => {
    const admin = await createUser(db, { username: `adm_${Math.random().toString(36).slice(2, 7)}`, role: "admin" });
    const adminToken = (await issueToken(db, admin.id, "cli")).token;
    const c = await connect(adminToken);
    const { rootId } = await callJson<{ rootId: string }>(c, "read_map", { mapId });
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, mapId));
    for (const [name, args] of [
      ["read_map", { mapId }],
      ["add_branches", { mapId, parentId: rootId, outline: "- x" }],
    ] as const) {
      const r = await call(c, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.content[0].text).toMatch(/맵을 찾을 수 없/);
    }
  });
});
