import * as Y from "yjs";
import { AI_MARK, STAMP_KEYS, STAMPED_KEYS, type EditKind } from "@/lib/mindmap/doc";

/** Transaction origin of the stamper's own writes; the stamper ignores it (no loops). */
export const STAMP_ORIGIN = Symbol("edit-stamp");

export type EditActor = { userId: string; kind: EditKind };

/** Keys whose change makes the stamper (re)stamp a node. */
const TRIGGER_KEYS = new Set<string>([...STAMPED_KEYS, ...STAMP_KEYS, AI_MARK]);

/**
 * Writes a per-node edit stamp (`editedBy`, `editedKind`, `editedAt`) after every transaction
 * on `nodes` that `identify` attributes to an actor. A node is stamped when it was created
 * (or replaced), when one of `text`, `note`, `parentId`, `order` changed, or when a client
 * wrote or deleted a stamp key itself (a forge: it gets the writer's own stamp). Its kind is
 * the actor's, or "ai" when the node carries `aiMark` (which is then removed). Transactions
 * `identify` maps to null (document load, version restore, other server writes) and the
 * stamper's own writes are not stamped. The time is the server clock. Returns a detach.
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
      const ids = new Set<string>();
      for (const event of events) {
        const path = event.path;
        if (path.length === 0) {
          // the nodes map itself: added or replaced nodes
          for (const [key, change] of event.changes.keys) if (change.action !== "delete") ids.add(key);
          continue;
        }
        const id = path[0];
        if (typeof id !== "string") continue;
        if (path.length === 1) {
          for (const key of event.changes.keys.keys()) {
            if (TRIGGER_KEYS.has(key)) {
              ids.add(id);
              break;
            }
          }
        } else if (typeof path[1] === "string" && TRIGGER_KEYS.has(path[1])) {
          ids.add(id); // a nested type under a stamped key (e.g. a Y.Text) changed
        }
      }
      if (!ids.size) return;
      const at = now();
      doc.transact(() => {
        for (const id of ids) {
          const m = nodes.get(id);
          if (!(m instanceof Y.Map)) continue;
          // Accepted (review M2): a client that went offline after an AI apply and reconnects
          // still carries aiMark, so its merge stamps those nodes ai even if a later offline
          // edit by a person touched them in the same sync.
          const kind: EditKind = actor.kind === "ai" || m.get(AI_MARK) === true ? "ai" : "human";
          m.set("editedBy", actor.userId);
          m.set("editedKind", kind);
          m.set("editedAt", at);
          if (m.has(AI_MARK)) m.delete(AI_MARK);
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
