import { beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import { map, mapMember } from "@/server/db/schema";
import { getMapAccess, can } from "@/server/authz/permissions";
import { getTree } from "@/lib/mindmap/doc";
import { ensurePersonalProject } from "@/server/services/projects";
import { softDeleteMap } from "@/server/services/maps";
import { seedDesignMap } from "../../scripts/seedDesignMap";
import { createTestDb } from "../helpers/testDb";
import { createUser } from "../helpers/fixtures";

const OUTLINE = path.resolve(__dirname, "../../docs/design-map/outline.md");
let db: DB;
let owner: { id: string };
let bot: { id: string };

const run = (o: Partial<Parameters<typeof seedDesignMap>[1]> = {}) =>
  seedDesignMap(db, { ownerUsername: "master", outlinePath: OUTLINE, ...o });

async function load(mapId: string) {
  const [m] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId));
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(m.ydoc!));
  return doc;
}

beforeEach(async () => {
  db = await createTestDb();
  owner = await createUser(db, { username: "master", role: "admin" });
  bot = await createUser(db, { username: "claude" });
});

describe("seedDesignMap", () => {
  it("creates the map once in the owner's personal project", async () => {
    const r = await run();
    expect(r.created).toBe(true);
    const personal = await ensurePersonalProject(db, owner.id);
    const [m] = await db.select().from(map).where(eq(map.id, r.mapId));
    expect(m.projectId).toBe(personal.id);
    expect(m.title).toBe("StvisionMindmap 설계");
  });

  it("is a no-op when run again", async () => {
    const a = await run();
    const b = await run();
    expect(b).toMatchObject({ created: false, mapId: a.mapId });
    expect(await db.select().from(map)).toHaveLength(1);
  });

  it("creates a new map if the old one was deleted", async () => {
    const a = await run();
    await softDeleteMap(db, owner.id, a.mapId);
    const b = await run();
    expect(b.created).toBe(true);
    expect(b.mapId).not.toBe(a.mapId);
  });

  it("lets the bot edit, also on a re-run", async () => {
    const a = await run();
    const access = await getMapAccess(db, bot.id, a.mapId);
    expect(access && can(access, "edit")).toBe(true);
    await db.delete(mapMember).where(and(eq(mapMember.mapId, a.mapId), eq(mapMember.userId, bot.id)));
    expect(await getMapAccess(db, bot.id, a.mapId)).toBeNull();
    const b = await run();
    expect(b.created).toBe(false);
    const again = await getMapAccess(db, bot.id, a.mapId);
    expect(again && can(again, "edit")).toBe(true);
  });

  it("skips the bot with a note when it does not exist", async () => {
    const r = await run({ botUsername: "nobody" });
    expect(r.created).toBe(true);
    expect(r.botAdded).toBe(false);
  });

  it("turns outline levels into branches under a right-layout root, unstamped", async () => {
    const r = await run();
    const tree = getTree(await load(r.mapId));
    expect(tree.text).toBe("StvisionMindmap 설계");
    expect(tree.layout).toBe("right");
    expect(tree.children.map((c) => c.text)).toEqual([
      "사용 방법", "완료", "진행 중", "예정", "사용 피드백", "사용자 확인 필요", "아이디어",
    ]);
    const confirm = tree.children.find((c) => c.text === "사용자 확인 필요")!;
    expect(confirm.children.map((c) => c.text)).toEqual(["(아직 없음)"]);
    expect(tree.children.find((c) => c.text === "아이디어")!.children).toEqual([]);
    const done = tree.children.find((c) => c.text === "완료")!;
    expect(done.children.length).toBeGreaterThan(3);
    const all: (typeof tree)[] = [];
    const walk = (n: typeof tree) => { all.push(n); n.children.forEach(walk); };
    walk(tree);
    expect(all.every((n) => !n.editedKind)).toBe(true);
  });

  it("fails clearly for an unknown owner", async () => {
    await expect(run({ ownerUsername: "ghost" })).rejects.toThrow(/ghost/);
  });
});
