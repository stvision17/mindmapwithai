import * as Y from "yjs";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { AI_MARK, FLAG_KEY, STAMP_KEYS, STAMPED_KEYS, type EditKind } from "@/lib/mindmap/doc";

/** Transaction origin of the stamper's own writes; the stamper ignores it (no loops). */
export const STAMP_ORIGIN = Symbol("edit-stamp");

export type EditActor = { userId: string; kind: EditKind };

/** Keys whose change makes the stamper (re)stamp a node. */
const TRIGGER_KEYS = new Set<string>([...STAMPED_KEYS, ...STAMP_KEYS, AI_MARK]);

/** Keys whose change alone means "moved or re-grouped" (no content written). */
const MOVE_KEYS = new Set<string>(["parentId", "order"]);

/**
 * Writes a per-node edit stamp (`editedBy`, `editedKind`, `editedAt`) after every transaction
 * on `nodes` that `identify` attributes to an actor. A node is stamped when it was created
 * (or replaced), when one of `text`, `note`, `parentId`, `order` changed, or when a client
 * wrote or deleted a stamp key itself (a forge: it gets the writer's own stamp).
 *
 * Kind: the actor's, or "ai" when `aiMark` was set to true in this same transaction (a mark
 * merely left on the node is stale and ignored). Any mark on a stamped node is removed.
 * An ai actor (editMap) that only moved a node (`parentId`/`order`, node not created) leaves
 * the stamp of a human or unstamped node alone: it stays protected and keeps its author
 * (ruling R2). The meeting AI (MEETING_AI_USER_ID) moving one leaves any stamp alone, so a node
 * ai-stamped by someone else (MCP, a person's AI apply) never becomes meeting-ai's (R7: the map
 * completion moves, reorders and merges). Other ai actors (MCP `move_branch`) still restamp an
 * ai-stamped node they move, as before (Fable S9).
 *
 * Meeting map red flag (`flag`, not a trigger key, so writing it alone never restamps):
 * - when a node is stamped for a `text` change and `flag` was not written in the same
 *   transaction, the flag is deleted ("사람이 그 가지 글을 고치면 빨강이 빠진다"; an AI
 *   rewrite that re-flags in the same transaction keeps its new flag). Note, colour, layout
 *   and collapse edits keep it.
 * - a human actor deleting `flag` (the 「확인함」 button) is a stamped change: the node
 *   becomes that person's, so the periodic AI never rewrites, re-flags or deletes it again.
 *   An ai actor deleting it does not restamp.
 *
 * Transactions `identify` maps to null (document load, version restore, other server
 * writes) and the stamper's own writes are not stamped. The time is the server clock.
 * Returns a detach.
 */
export function installStamper(
  doc: Y.Doc,
  identify: (origin: unknown) => EditActor | null,
  now: () => number = Date.now,
): () => void {
  const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;

  const observer = (events: Y.YEvent<Y.AbstractType<unknown>>[], tr: Y.Transaction) => {
    if (tr.origin === STAMP_ORIGIN) return;
    try {
      const actor = identify(tr.origin);
      if (!actor) return;
      const created = new Set<string>();
      const changed = new Map<string, Set<string>>(); // node id -> trigger keys changed
      const flagWritten = new Set<string>(); // node ids whose `flag` was set or deleted
      const touch = (id: string, key: string, deleted = false) => {
        if (key === FLAG_KEY) {
          flagWritten.add(id);
          if (!(deleted && actor.kind === "human")) return; // only 확인함 restamps
        } else if (!TRIGGER_KEYS.has(key)) return;
        let keys = changed.get(id);
        if (!keys) changed.set(id, (keys = new Set()));
        keys.add(key);
      };
      for (const event of events) {
        const path = event.path;
        if (path.length === 0) {
          // the nodes map itself: added or replaced nodes
          for (const [key, change] of event.changes.keys) if (change.action !== "delete") created.add(key);
          continue;
        }
        const id = path[0];
        if (typeof id !== "string") continue;
        if (path.length === 1) {
          for (const [key, change] of event.changes.keys) touch(id, key, change.action === "delete");
        } else if (typeof path[1] === "string") {
          touch(id, path[1]); // a nested type under a key (e.g. a Y.Text) changed
        }
      }
      const ids = new Set<string>([...created, ...changed.keys()]);
      if (!ids.size) return;
      const at = now();
      doc.transact(() => {
        for (const id of ids) {
          const m = nodes.get(id);
          if (!(m instanceof Y.Map)) continue;
          const isNew = created.has(id);
          const keys = changed.get(id) ?? new Set<string>();
          if (
            actor.kind === "ai" &&
            !isNew &&
            [...keys].every((k) => MOVE_KEYS.has(k)) &&
            (m.get("editedKind") !== "ai" || actor.userId === MEETING_AI_USER_ID)
          ) {
            continue; // R2 (any server AI, human/unstamped node) / R7 (the meeting AI, any node): stamp stays
          }
          // A created node's keys were all written in this transaction, so its mark is fresh.
          // Accepted (review M2): a client that went offline after an AI apply and reconnects
          // sends the mark in the same sync, so those nodes are stamped ai even if a later
          // offline edit by a person touched them.
          const freshMark = (isNew || keys.has(AI_MARK)) && m.get(AI_MARK) === true;
          const kind: EditKind = actor.kind === "ai" || freshMark ? "ai" : "human";
          m.set("editedBy", actor.userId);
          m.set("editedKind", kind);
          m.set("editedAt", at);
          if (m.has(AI_MARK)) m.delete(AI_MARK);
          if (!isNew && keys.has("text") && !flagWritten.has(id) && m.has(FLAG_KEY)) m.delete(FLAG_KEY);
        }
      }, STAMP_ORIGIN);
    } catch (e) {
      // runs inside update handling; a failure must not break the document
      console.error("[collab] edit stamp failed", e);
    }
  };

  nodes.observeDeep(observer);
  return () => nodes.unobserveDeep(observer);
}
