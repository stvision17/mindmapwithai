import { describe, expect, it } from "vitest";
import type { TreeNode } from "@/lib/mindmap/doc";
import {
  canOrganizeNode,
  meetingLeafOrganizable,
  organizeBatchOrder,
  resolveBatchParts,
  type NodeLookup,
} from "@/lib/mindmap/organizeTarget";

type Spec = { id: string; text?: string; span?: boolean; children?: Spec[] };

function node(s: Spec, parentId: string | null): TreeNode {
  return {
    id: s.id, parentId, text: s.text ?? s.id, order: 0, collapsed: false, color: null, emoji: null, icon: null, note: "",
    link: null, path: null, file: null, imageUrl: null, checked: null, editedBy: null, editedKind: null, editedAt: null, layout: null, flag: null,
    meetingSpan: s.span ? { startMs: 0, endMs: 1000 } : null,
    children: (s.children ?? []).map((c) => node(c, s.id)),
  };
}

function lookupOf(root: Spec): NodeLookup {
  const index = new Map<string, { node: TreeNode; parentId: string | null }>();
  const walk = (n: TreeNode) => {
    index.set(n.id, { node: n, parentId: n.parentId });
    n.children.forEach(walk);
  };
  walk(node(root, null));
  return (id) => index.get(id);
}

const LONG = "가".repeat(200);

const meeting = lookupOf({
  id: "root",
  children: [
    { id: "topic", span: true, children: [{ id: "leaf", span: true }, { id: "leaf2", span: true }, { id: "plain" }] },
    { id: "top-leaf", span: true },
    { id: "long", text: LONG, children: [{ id: "under-long", span: true }] },
    { id: "other", children: [{ id: "unspanned" }, { id: "x" }] },
  ],
});

describe("meeting-map W on a short leaf", () => {
  it("a short leaf with a meeting span under a normal topic can be organized (its parent is)", () => {
    expect(meetingLeafOrganizable(meeting, "leaf")).toBe(true);
    expect(canOrganizeNode(meeting, "leaf")).toBe(true);
  });

  it("a leaf without its own span counts when its parent's branch came from the meeting", () => {
    expect(meetingLeafOrganizable(meeting, "plain")).toBe(true);
    // a person's child under an AI topic: only the topic has a span
    const l = lookupOf({ id: "root", children: [{ id: "topic", span: true, children: [{ id: "mine" }] }] });
    expect(meetingLeafOrganizable(l, "mine")).toBe(true);
  });

  it("a leaf directly under the root (ruling 6) or under long text (ruling 7) cannot", () => {
    expect(meetingLeafOrganizable(meeting, "top-leaf")).toBe(false);
    expect(meetingLeafOrganizable(meeting, "under-long")).toBe(false);
    expect(canOrganizeNode(meeting, "top-leaf")).toBe(false);
  });

  it("a plain-map leaf (no span on it or its siblings) cannot", () => {
    expect(meetingLeafOrganizable(meeting, "unspanned")).toBe(false);
    expect(canOrganizeNode(meeting, "unspanned")).toBe(false);
  });

  it("nodes with children or long text still can, as before", () => {
    expect(canOrganizeNode(meeting, "topic")).toBe(true);
    expect(canOrganizeNode(meeting, "long")).toBe(true);
    expect(meetingLeafOrganizable(meeting, "topic")).toBe(false);
  });
});

describe("multi-select W order", () => {
  it("long first, then parents, then meeting leaves; leaves of a parent already called are skipped", () => {
    const { picked, skipped } = organizeBatchOrder(meeting, ["leaf", "leaf2", "topic", "long", "unspanned", "top-leaf"]);
    expect(picked.map((n) => n.id)).toEqual(["long", "topic"]);
    expect(skipped).toBe(4);
  });

  it("two leaves of one parent call that parent once", () => {
    const { picked, skipped } = organizeBatchOrder(meeting, ["leaf", "leaf2"]);
    expect(picked.map((n) => n.id)).toEqual(["leaf"]);
    expect(skipped).toBe(1);
  });
});

describe("batch parts resolve to targetId ?? nodeId", () => {
  it("applies to the target and drops a second part for the same target", () => {
    expect(
      resolveBatchParts([
        { nodeId: "leaf", targetId: "topic", apply: 1 },
        { nodeId: "topic", apply: 2 },
        { nodeId: "other", apply: 3 },
      ]),
    ).toEqual([
      { nodeId: "topic", apply: 1 },
      { nodeId: "other", apply: 3 },
    ]);
  });
});
