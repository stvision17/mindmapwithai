import type { TreeNode } from "@/lib/mindmap/doc";
import { treeToOutline } from "@/lib/mindmap/outline";
import { clean, oneLine } from "./common";

/** `# <title>` + blank line + the outline (same shape the AI document and import use). */
export function mapToMarkdown(title: string, tree: TreeNode): string {
  return clean(`# ${oneLine(title)}\n\n${treeToOutline(tree)}\n`);
}
