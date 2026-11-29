import type { TreeNode } from "./doc";
import { isLongText } from "./editRules";

/** What the editor knows about a node: the node (with children) and its parent's id. */
export type NodeLookup = (id: string) => { node: TreeNode; parentId: string | null } | undefined;

/**
 * W on a short leaf of a meeting map (Task 7c): the server organizes the leaf's parent with the transcript and
 * answers with `targetId`. Mirrors the server's rules (src/server/meetings/context.ts) so the client never sends a
 * call the server would refuse: the leaf has no children and short text, the parent is neither the root (ruling 6) nor
 * long text (ruling 7), and some node in the parent's branch came from the meeting (`meetingSpan`).
 */
export function meetingLeafOrganizable(lookup: NodeLookup, id: string): boolean {
  const me = lookup(id);
  if (!me || me.node.children.length > 0 || isLongText(me.node.text) || me.parentId === null) return false;
  const parent = lookup(me.parentId);
  if (!parent || parent.parentId === null || isLongText(parent.node.text)) return false;
  return hasSpan(parent.node);
}

const hasSpan = (n: TreeNode): boolean => !!n.meetingSpan || n.children.some(hasSpan);

/** 정리하기 can run on a node: it has children, long text (split), or it is a meeting-map leaf (its parent is organized). */
export function canOrganizeNode(lookup: NodeLookup, id: string): boolean {
  const me = lookup(id);
  if (!me) return false;
  return me.node.children.length > 0 || isLongText(me.node.text) || meetingLeafOrganizable(lookup, id);
}

/**
 * The nodes a multi-select W calls, in order: long text first (so the batch cap never drops one), then nodes with
 * children, then meeting leaves. A meeting leaf whose parent is already called (selected itself, or through another
 * leaf) is skipped, since the server would organize that same parent twice.
 */
export function organizeBatchOrder(lookup: NodeLookup, ids: Iterable<string>): { picked: TreeNode[]; skipped: number } {
  const all = [...ids].flatMap((id) => {
    const n = lookup(id)?.node;
    return n ? [n] : [];
  });
  const long = all.filter((n) => isLongText(n.text));
  const parents = all.filter((n) => !isLongText(n.text) && n.children.length > 0);
  const taken = new Set([...long, ...parents].map((n) => n.id));
  const leaves: TreeNode[] = [];
  for (const n of all) {
    if (taken.has(n.id) || !meetingLeafOrganizable(lookup, n.id)) continue;
    const parentId = lookup(n.id)!.parentId!;
    if (taken.has(parentId)) continue;
    taken.add(parentId);
    leaves.push(n);
  }
  const picked = [...long, ...parents, ...leaves];
  return { picked, skipped: all.length - picked.length };
}

/** Batch parts resolved to the node each applies to (`targetId ?? nodeId`); a second part for the same node is dropped. */
export function resolveBatchParts<A>(parts: { nodeId: string; targetId?: string; apply: A }[]): { nodeId: string; apply: A }[] {
  const seen = new Set<string>();
  const out: { nodeId: string; apply: A }[] = [];
  for (const p of parts) {
    const nodeId = p.targetId ?? p.nodeId;
    if (seen.has(nodeId)) continue;
    seen.add(nodeId);
    out.push({ nodeId, apply: p.apply });
  }
  return out;
}
