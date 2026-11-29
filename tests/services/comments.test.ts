import { beforeEach, describe, expect, it } from "vitest";
import type { DB } from "@/server/db/client";
import { projectMember, mapMember } from "@/server/db/schema";
import { addComment, deleteComment, listComments, moveComments, resolveComment } from "@/server/services/comments";
import { createTestDb } from "../helpers/testDb";
import { createMapRow, createProjectFor, createUser } from "../helpers/fixtures";

let db: DB;
let owner: { id: string };
let editor: { id: string };
let viewer: { id: string };
let stranger: { id: string };
let mapId: string;

const mk = (name: string) => createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });

beforeEach(async () => {
  db = await createTestDb();
  owner = await mk("owner");
  editor = await mk("editor");
  viewer = await mk("viewer");
  stranger = await mk("stranger");
  const p = await createProjectFor(db, owner.id, "P");
  await db.insert(projectMember).values([
    { projectId: p.id, userId: editor.id, role: "editor" },
    { projectId: p.id, userId: viewer.id, role: "viewer" },
  ]);
  mapId = (await createMapRow(db, p.id, owner.id)).id;
});

describe("comments", () => {
  it("viewer can comment", async () => {
    const c = await addComment(db, viewer.id, { mapId, nodeId: "n1", body: "  좋아요  " });
    expect(c.body).toBe("좋아요");
    const list = await listComments(db, viewer.id, mapId);
    expect(list).toHaveLength(1);
    expect(list[0].nickname).toBeTruthy();
  });

  it("map-only viewer invitee can comment", async () => {
    await db.insert(mapMember).values({ mapId, userId: stranger.id, role: "viewer" });
    await expect(addComment(db, stranger.id, { mapId, nodeId: "n1", body: "hi" })).resolves.toBeTruthy();
  });

  it("no-access user cannot comment", async () => {
    await expect(addComment(db, stranger.id, { mapId, nodeId: "n1", body: "hi" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(listComments(db, stranger.id, mapId)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("empty body rejected", async () => {
    await expect(addComment(db, viewer.id, { mapId, nodeId: "n1", body: "   " })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(addComment(db, viewer.id, { mapId, nodeId: "n1", body: "a".repeat(2001) })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(addComment(db, viewer.id, { mapId, nodeId: "n1", body: "a".repeat(2000) })).resolves.toBeTruthy();
    await expect(addComment(db, viewer.id, { mapId, nodeId: "", body: "x" })).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("only author or owner can delete", async () => {
    const c = await addComment(db, viewer.id, { mapId, nodeId: "n1", body: "x" });
    await expect(deleteComment(db, editor.id, c.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(deleteComment(db, stranger.id, c.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await deleteComment(db, owner.id, c.id);
    expect(await listComments(db, owner.id, mapId)).toHaveLength(0);
    const c2 = await addComment(db, viewer.id, { mapId, nodeId: "n1", body: "y" });
    await deleteComment(db, viewer.id, c2.id);
    expect(await listComments(db, owner.id, mapId)).toHaveLength(0);
  });

  it("resolve: author or editor, toggles", async () => {
    const c = await addComment(db, viewer.id, { mapId, nodeId: "n1", body: "x" });
    await expect(resolveComment(db, stranger.id, c.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const other = await addComment(db, editor.id, { mapId, nodeId: "n1", body: "z" });
    await expect(resolveComment(db, viewer.id, other.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const r = await resolveComment(db, viewer.id, c.id);
    expect(r.resolvedAt).toBeTruthy();
    const r2 = await resolveComment(db, editor.id, c.id, false);
    expect(r2.resolvedAt).toBeNull();
  });

  describe("move (가지 줄이기)", () => {
    it("moves this map's comments from merged-away nodes to the survivor", async () => {
      const a = await addComment(db, viewer.id, { mapId, nodeId: "gone1", body: "a" });
      const b = await addComment(db, editor.id, { mapId, nodeId: "gone2", body: "b" });
      const c = await addComment(db, viewer.id, { mapId, nodeId: "keep", body: "c" });
      const d = await addComment(db, viewer.id, { mapId, nodeId: "gone3", body: "d" });
      const p2 = await createProjectFor(db, owner.id, "P2");
      const other = (await createMapRow(db, p2.id, owner.id)).id;
      const elsewhere = await addComment(db, owner.id, { mapId: other, nodeId: "gone1", body: "다른 맵" });

      const n = await moveComments(db, editor.id, { mapId, moves: [{ to: "survivor", from: ["gone1", "gone2"] }, { to: "s2", from: ["gone3", "none"] }] });
      expect(n).toBe(3);
      const byId = new Map((await listComments(db, owner.id, mapId)).map((x) => [x.id, x.nodeId]));
      expect(byId.get(a.id)).toBe("survivor");
      expect(byId.get(b.id)).toBe("survivor");
      expect(byId.get(c.id)).toBe("keep");
      expect(byId.get(d.id)).toBe("s2");
      expect((await listComments(db, owner.id, other)).find((x) => x.id === elsewhere.id)?.nodeId).toBe("gone1");
    });

    it("needs edit rights on the map (viewers and strangers are refused)", async () => {
      const a = await addComment(db, viewer.id, { mapId, nodeId: "gone1", body: "a" });
      const moves = [{ to: "survivor", from: ["gone1"] }];
      await expect(moveComments(db, viewer.id, { mapId, moves })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(moveComments(db, stranger.id, { mapId, moves })).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect((await listComments(db, owner.id, mapId)).find((x) => x.id === a.id)?.nodeId).toBe("gone1");
      await expect(moveComments(db, owner.id, { mapId, moves })).resolves.toBe(1);
    });

    it("rejects malformed moves", async () => {
      const bad: unknown[] = [
        [],
        "x",
        [{ to: "s", from: [] }],
        [{ to: "s", from: ["s"] }], // onto itself
        [{ to: "s", from: ["a"] }, { to: "t", from: ["a"] }], // same node twice
        [{ to: "s", from: ["a"] }, { to: "a", from: ["b"] }], // a removed node as a survivor
        [{ to: "", from: ["a"] }],
        [{ to: "s", from: [1] }],
        [{ to: "s", from: ["x".repeat(101)] }],
        [{ to: "s", from: Array.from({ length: 601 }, (_, i) => `n${i}`) }],
      ];
      for (const moves of bad) {
        await expect(moveComments(db, editor.id, { mapId, moves })).rejects.toMatchObject({ code: "VALIDATION" });
      }
      await expect(moveComments(db, editor.id, { mapId: 5, moves: [{ to: "s", from: ["a"] }] })).rejects.toMatchObject({ code: "VALIDATION" });
    });
  });
});
