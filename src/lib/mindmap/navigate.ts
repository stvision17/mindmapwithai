import type { TreeNode } from "./doc";
import type { Rect, Side } from "./layouts/types";

export type NavCommand = "navUp" | "navDown" | "navLeft" | "navRight";
export type NavIndex = ReadonlyMap<string, { node: TreeNode; parentId: string | null; depth: number }>;
/** `expand`: the target sits under the collapsed current node, which must be opened first. */
export type NavResult = { id: string; expand?: true } | null;

/**
 * Arrow keys in select mode. ↑↓ move within the same level (across branches: the right/down side of
 * the map first, then the left side, in tree order; no wrap). ←→ change level: the arrow toward the
 * side a node's children grow on goes to its first child, the other goes to its parent; children
 * growing up or down count as →. At the root, → takes the first child not on the left, ← the first
 * on the left.
 */
export function navTarget(
  cmd: NavCommand,
  cur: string,
  rootId: string,
  index: NavIndex,
  grow: Readonly<Record<string, Side>>,
  positions: Readonly<Record<string, Rect>>,
): NavResult {
  const info = index.get(cur);
  if (!info) return null;
  const side = (id: string) => grow[id] ?? "right";
  const cx = (id: string) => positions[id].x + positions[id].w / 2;
  // A top branch is on the left where it is drawn there: a nested 조직도/흐름 box keeps grow=bottom.
  const sideways = side(rootId) === "left" || side(rootId) === "right";
  const onLeft = (id: string) => !!positions[id] && !!positions[rootId] && (sideways ? cx(id) < cx(rootId) : side(id) === "left");

  if (cmd === "navLeft" || cmd === "navRight") {
    if (cur === rootId) {
      const c = info.node.children.find((k) => positions[k.id] && onLeft(k.id) === (cmd === "navLeft"));
      return c ? { id: c.id } : null;
    }
    const deeper = (side(cur) === "left" ? "navLeft" : "navRight") === cmd;
    if (!deeper) return info.parentId ? { id: info.parentId } : null;
    const first = info.node.children[0];
    if (!first) return null;
    return info.node.collapsed ? { id: first.id, expand: true } : positions[first.id] ? { id: first.id } : null;
  }

  if (info.depth === 0) return null;
  // Same-level visible nodes in tree order, each tagged with its top branch's side (left side last).
  const level: { id: string; left: boolean }[] = [];
  const walk = (n: TreeNode, depth: number, left: boolean) => {
    if (!positions[n.id]) return;
    if (depth === info.depth) return void level.push({ id: n.id, left });
    if (n.collapsed) return;
    for (const c of n.children) walk(c, depth + 1, depth === 0 ? onLeft(c.id) : left);
  };
  const root = index.get(rootId);
  if (!root) return null;
  walk(root.node, 0, false);
  const order = [...level.filter((l) => !l.left), ...level.filter((l) => l.left)];
  const i = order.findIndex((l) => l.id === cur);
  const next = order[i + (cmd === "navDown" ? 1 : -1)];
  return i >= 0 && next ? { id: next.id } : null;
}
