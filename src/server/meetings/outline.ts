import * as Y from "yjs";
import { getTree, type TreeNode } from "@/lib/mindmap/doc";
import { isAiOwned } from "./map-delta";

// Pure (no editMap reach): the web routes use it for the 음성회의로 전환 size check too.
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * The map as the AI sees it: `[<id>] (ai|사람) text`, indented two spaces per depth. `ai` only for AI-owned nodes
 * (isAiOwned); every other node, the root included, is `(사람)` (protected).
 */
export function meetingOutline(doc: Y.Doc): string {
  const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
  let tree: TreeNode;
  try {
    tree = getTree(doc);
  } catch {
    return "";
  }
  const out: string[] = [];
  const walk = (n: TreeNode, depth: number) => {
    const m = nodes.get(n.id);
    out.push(`${"  ".repeat(depth)}[${n.id}] (${m && isAiOwned(m) ? "ai" : "사람"}) ${oneLine(n.text)}`);
    for (const c of n.children) walk(c, depth + 1);
  };
  walk(tree, 0);
  return out.join("\n");
}
