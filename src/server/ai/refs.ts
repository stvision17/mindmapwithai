import { AppError } from "@/server/errors";
import type { TreeNode } from "@/lib/mindmap/doc";

/**
 * Short per-request references for the nodes of one branch, so the model can point at
 * existing items without ever seeing real node ids. The branch itself has no ref; its
 * descendants get `n1`, `n2`, … in pre-order. The mapping lives on the server only.
 */
export interface BranchRefs {
  /** Indented outline for the prompt: `- <branch>` then `  - [n1] <text>` lines. */
  outline: string;
  /** Number of descendants (= number of refs). */
  size: number;
  /** Every ref in pre-order. */
  refs: string[];
  /** ref → the node it stands for (`text` as the model saw it: one line). */
  get(ref: string): { id: string; text: string } | undefined;
}

const oneLine = (text: string) => text.replace(/\s*[\r\n]+\s*/g, " ");

export function branchRefs(branch: TreeNode): BranchRefs {
  const byRef = new Map<string, { id: string; text: string }>();
  const refs: string[] = [];
  const lines = [`- ${oneLine(branch.text)}`];
  const walk = (n: TreeNode, depth: number) => {
    for (const c of n.children) {
      const ref = `n${refs.length + 1}`;
      const text = oneLine(c.text);
      refs.push(ref);
      byRef.set(ref, { id: c.id, text });
      lines.push(`${"  ".repeat(depth)}- [${ref}] ${text}`.trimEnd());
      walk(c, depth + 1);
    }
  };
  walk(branch, 1);
  return { outline: lines.join("\n"), size: refs.length, refs, get: (ref) => byRef.get(ref) };
}

/** Reads a model-given ref: missing, null and blank all mean "no ref" (a new item). */
export function refOf(raw: string | null | undefined): string | null {
  const r = (raw ?? "").trim();
  return r ? r : null;
}

/**
 * Removes the item's own `[nK]` tag when the model echoed it at the start of the text
 * (unless the original label itself starts with it), so protocol text never reaches the map.
 */
export function stripRefEcho(text: string, ref: string, original: string): string {
  const tag = `[${ref}]`;
  if (!text.startsWith(tag) || original.startsWith(tag)) return text;
  return text.slice(tag.length).trim();
}

/**
 * Checks that `used` names every ref of the branch exactly once: an unknown ref, a ref
 * used twice or a ref left out is rejected (nothing may be invented, duplicated or lost).
 */
export function assertRefsCoverExactly(b: BranchRefs, used: string[], what = "AI 결과"): void {
  const seen = new Set<string>();
  for (const r of used) {
    if (!b.get(r)) throw new AppError("VALIDATION", `${what}에 알 수 없는 항목이 있습니다. 다시 시도해 주세요`);
    if (seen.has(r)) throw new AppError("VALIDATION", `${what}에 같은 항목이 두 번 나왔습니다. 다시 시도해 주세요`);
    seen.add(r);
  }
  if (seen.size !== b.size) throw new AppError("VALIDATION", `${what}에서 원래 항목이 빠졌습니다. 다시 시도해 주세요`);
}
