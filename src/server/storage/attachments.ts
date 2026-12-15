import * as Y from "yjs";
import { and, eq, isNotNull, isNull, lt } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { map, storedFile } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { can, getMapAccess } from "@/server/authz/permissions";
import { getTree, type NodeData, type TreeNode } from "@/lib/mindmap/doc";
import { removeFile, saveFile, type StoredFileDto } from "./files";

/**
 * Node attachments (spec 2026-12-15-external-storage 4.8, 4.10). A node deletion is a Yjs edit the server never sees
 * as such, and undo can bring the node back: an attachment no node points at is kept ORPHAN_KEEP_MS before removal.
 */

export const ORPHAN_KEEP_MS = 30 * 86_400_000;
// hourly: a removed attachment stops counting toward the quota within the hour
const SWEEP_EVERY_MS = 60 * 60_000;
const FIRST_SWEEP_MS = 5 * 60_000;

/** Edit access to the map, checked before an upload body is read. */
export async function checkAttachmentUpload(db: DB, userId: string, mapId: string): Promise<void> {
  const access = await getMapAccess(db, userId, mapId);
  if (!access || !can(access, "view")) throw new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");
  if (!can(access, "edit")) throw new AppError("FORBIDDEN", "권한이 없습니다");
}

/** Stores a file for a node of the map (edit access). The node's `file` key is set by the client afterwards. */
export async function saveAttachment(db: DB, userId: string, mapId: string, name: string, bytes: Uint8Array): Promise<StoredFileDto> {
  await checkAttachmentUpload(db, userId, mapId);
  const [m] = await db.select({ projectId: map.projectId }).from(map).where(eq(map.id, mapId)).limit(1);
  if (!m) throw new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");
  return saveFile(db, { projectId: m.projectId, kind: "attachment", mapId, name, bytes, uploadedBy: userId });
}

/**
 * Marks attachments no node points at (orphanSince = now), clears the mark of those in use again, and removes those
 * marked longer than ORPHAN_KEEP_MS. `readNodes` answers null when the map's document can't be read: its attachments
 * are left alone that round.
 */
export async function sweepOrphanAttachments(db: DB, readNodes: (mapId: string) => Promise<NodeData[] | null>, now = new Date()): Promise<void> {
  const rows = await db
    .select({ id: storedFile.id, mapId: storedFile.mapId, orphanSince: storedFile.orphanSince })
    .from(storedFile)
    .where(and(eq(storedFile.kind, "attachment"), isNotNull(storedFile.mapId)));
  const byMap = new Map<string, typeof rows>();
  for (const r of rows) byMap.set(r.mapId!, [...(byMap.get(r.mapId!) ?? []), r]);
  for (const [mapId, files] of byMap) {
    const nodes = await readNodes(mapId).catch(() => null);
    const used = nodes ? new Set(nodes.flatMap((n) => (n.file ? [n.file.id] : []))) : null;
    for (const f of files) {
      if (!used || used.has(f.id)) {
        if (f.orphanSince) await db.update(storedFile).set({ orphanSince: null }).where(eq(storedFile.id, f.id));
      } else if (!f.orphanSince) {
        await db.update(storedFile).set({ orphanSince: now }).where(and(eq(storedFile.id, f.id), isNull(storedFile.orphanSince)));
      }
    }
  }
  const expired = await db
    .select({ id: storedFile.id })
    .from(storedFile)
    .where(and(eq(storedFile.kind, "attachment"), lt(storedFile.orphanSince, new Date(now.getTime() - ORPHAN_KEEP_MS))));
  for (const { id } of expired) await removeFile(db, id);
}

/** A map's nodes from the live collab state when the map is open, else from the stored document. */
export function mapNodesReader(db: DB, liveState: (mapId: string) => Uint8Array | null | undefined) {
  return async (mapId: string): Promise<NodeData[] | null> => {
    const [m] = await db.select({ ydoc: map.ydoc }).from(map).where(eq(map.id, mapId)).limit(1);
    const state = liveState(mapId) ?? m?.ydoc;
    if (!state) return null;
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, state);
      const out: NodeData[] = [];
      const walk = (t: TreeNode) => {
        out.push(t);
        t.children.forEach(walk);
      };
      walk(getTree(doc));
      return out;
    } finally {
      doc.destroy();
    }
  };
}

/** Starts the hourly sweep (first run a few minutes after start). */
export function startAttachmentSweep(db: DB, liveState: (mapId: string) => Uint8Array | null | undefined): () => void {
  const run = () =>
    void sweepOrphanAttachments(db, mapNodesReader(db, liveState)).catch((e) => console.warn("[storage] attachment sweep failed", (e as Error).message));
  const first = setTimeout(run, FIRST_SWEEP_MS);
  const every = setInterval(run, SWEEP_EVERY_MS);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
