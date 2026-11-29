import { readFileSync } from "node:fs";
import { and, eq, isNull } from "drizzle-orm";
import * as Y from "yjs";
import type { DB } from "../src/server/db/client";
import { map, mapMember, user } from "../src/server/db/schema";
import { createMap } from "../src/server/services/maps";
import { ensurePersonalProject } from "../src/server/services/projects";
import { BOT_USERNAME } from "../src/server/services/bot";
import { emitAccessChanged } from "../src/server/events";
import { addChild, initDoc } from "../src/lib/mindmap/doc";
import { parseOutline } from "../src/lib/mindmap/outline";

export const DESIGN_MAP_TITLE = "StvisionMindmap 설계";

export interface SeedResult {
  mapId: string;
  created: boolean;
  /** False when the bot account is missing or not active (nothing was invited). */
  botAdded: boolean;
}

/** Builds the starting document: root layout "right", no edit stamps (so nothing starts highlighted). */
function buildDoc(outlineText: string): Y.Doc {
  const items = parseOutline(outlineText);
  if (items.length === 0 || items[0].depth !== 0 || items.slice(1).some((i) => i.depth === 0)) {
    throw new Error("개요에는 맨 위 줄(제목)이 하나만 있어야 합니다");
  }
  const doc = new Y.Doc();
  doc.transact(() => {
    const rootId = initDoc(doc, items[0].text, { layout: "right" });
    const stack = [rootId]; // stack[d] = latest node id at depth d
    for (const item of items.slice(1)) {
      const depth = Math.min(item.depth, stack.length);
      stack.length = depth;
      stack[depth] = addChild(doc, stack[depth - 1], item.text);
    }
  });
  return doc;
}

async function ensureBotEditor(db: DB, mapId: string, botUsername: string): Promise<boolean> {
  const [bot] = await db
    .select({ id: user.id, status: user.status })
    .from(user)
    .where(eq(user.username, botUsername))
    .limit(1);
  if (!bot || bot.status !== "active") return false;
  // Direct insert: inviteToMap refuses personal projects, and the bot needs no acceptance step.
  await db
    .insert(mapMember)
    .values({ mapId, userId: bot.id, role: "editor" })
    .onConflictDoUpdate({ target: [mapMember.mapId, mapMember.userId], set: { role: "editor" } });
  emitAccessChanged({ userId: bot.id, mapId });
  return true;
}

export async function seedDesignMap(
  db: DB,
  opts: { ownerUsername: string; botUsername?: string; title?: string; outlinePath: string },
): Promise<SeedResult> {
  const title = opts.title ?? DESIGN_MAP_TITLE;
  const botUsername = opts.botUsername ?? BOT_USERNAME;
  const [owner] = await db
    .select({ id: user.id, status: user.status })
    .from(user)
    .where(eq(user.username, opts.ownerUsername))
    .limit(1);
  if (!owner || owner.status !== "active") {
    throw new Error(`'${opts.ownerUsername}' 계정을 찾을 수 없습니다`);
  }
  const personal = await ensurePersonalProject(db, owner.id);

  const [existing] = await db
    .select({ id: map.id })
    .from(map)
    .where(and(eq(map.projectId, personal.id), eq(map.title, title), isNull(map.deletedAt)))
    .limit(1);
  if (existing) {
    return { mapId: existing.id, created: false, botAdded: await ensureBotEditor(db, existing.id, botUsername) };
  }

  const doc = buildDoc(readFileSync(opts.outlinePath, "utf8"));
  const ydoc = Buffer.from(Y.encodeStateAsUpdate(doc));
  doc.destroy();

  const row = await createMap(db, owner.id, { projectId: personal.id, title, templateKey: "blank" });
  try {
    await db.update(map).set({ ydoc }).where(eq(map.id, row.id));
  } catch (e) {
    await db.delete(map).where(eq(map.id, row.id)); // never leave a blank map that a re-run would accept
    throw e;
  }
  return { mapId: row.id, created: true, botAdded: await ensureBotEditor(db, row.id, botUsername) };
}
