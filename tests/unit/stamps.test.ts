import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addChild, FLAG_KEY, initDoc, moveNode, updateNode } from "@/lib/mindmap/doc";
import { installStamper, type EditActor } from "@/server/collab/stamps";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";

/** Origins standing in for connections: each maps to an actor through `identify`. */
const HUMAN = { who: "alice" };
const BOB = { who: "bob" };
const MEETING_AI = { who: "meeting-ai" };
const ACTORS = new Map<unknown, EditActor>([
  [HUMAN, { userId: "alice", kind: "human" }],
  [BOB, { userId: "bob", kind: "human" }],
  [MEETING_AI, { userId: MEETING_AI_USER_ID, kind: "ai" }],
]);

function setup() {
  const doc = new Y.Doc();
  const rootId = initDoc(doc, "root");
  let t = 1000;
  installStamper(doc, (o) => ACTORS.get(o) ?? null, () => ++t);
  const nodes = doc.getMap("nodes") as Y.Map<Y.Map<unknown>>;
  // a meeting-ai node carrying a flag, written in one ai transaction
  let id = "";
  doc.transact(() => {
    id = addChild(doc, rootId, "오토 다섯 번");
    nodes.get(id)!.set(FLAG_KEY, { reason: "숫자 확인" });
  }, MEETING_AI);
  const m = nodes.get(id)!;
  return { doc, rootId, id, m, nodes };
}

describe("stamper: flag clear (decision c) and 확인함", () => {
  it("human text edit clears flag", () => {
    const { doc, id, m } = setup();
    expect(m.get(FLAG_KEY)).toEqual({ reason: "숫자 확인" });
    doc.transact(() => updateNode(doc, id, { text: "오토 네 번" }), HUMAN);
    expect(m.has(FLAG_KEY)).toBe(false);
    expect(m.get("editedKind")).toBe("human");
    expect(m.get("editedBy")).toBe("alice");
  });

  it("a human PC path on a meeting-ai node makes it the person's (the meeting AI no longer removes it), flag kept", () => {
    const { doc, id, m } = setup();
    doc.transact(() => updateNode(doc, id, { path: "\\\\NAS\\견적" }), HUMAN);
    expect(m.get("editedKind")).toBe("human");
    expect(m.get("editedBy")).toBe("alice");
    expect(m.get(FLAG_KEY)).toEqual({ reason: "숫자 확인" });
  });

  it("human note-only or layout edit keeps flag", () => {
    const { doc, id, m } = setup();
    doc.transact(() => updateNode(doc, id, { note: "메모" }), HUMAN);
    expect(m.get(FLAG_KEY)).toEqual({ reason: "숫자 확인" });
    doc.transact(() => updateNode(doc, id, { layout: "org", color: "#f00", collapsed: true }), HUMAN);
    expect(m.get(FLAG_KEY)).toEqual({ reason: "숫자 확인" });
  });

  it("ai rewrite that writes flag in the same transaction keeps it", () => {
    const { doc, id, m } = setup();
    doc.transact(() => {
      updateNode(doc, id, { text: "오토 여섯 번" });
      m.set(FLAG_KEY, { reason: "다시 확인" });
    }, MEETING_AI);
    expect(m.get(FLAG_KEY)).toEqual({ reason: "다시 확인" });
    expect(m.get("text")).toBe("오토 여섯 번");
  });

  it("ai text rewrite without flag clears it", () => {
    const { doc, id, m } = setup();
    doc.transact(() => updateNode(doc, id, { text: "오토 여섯 번" }), MEETING_AI);
    expect(m.has(FLAG_KEY)).toBe(false);
    expect(m.get("editedKind")).toBe("ai");
  });

  it("writing flag alone does not restamp", () => {
    const { doc, m } = setup();
    const before = { by: m.get("editedBy"), kind: m.get("editedKind"), at: m.get("editedAt") };
    doc.transact(() => m.set(FLAG_KEY, { reason: "새 이유" }), MEETING_AI);
    doc.transact(() => m.delete(FLAG_KEY), MEETING_AI);
    doc.transact(() => m.set(FLAG_KEY, { reason: "또" }), MEETING_AI);
    expect({ by: m.get("editedBy"), kind: m.get("editedKind"), at: m.get("editedAt") }).toEqual(before);
    expect(m.get(FLAG_KEY)).toEqual({ reason: "또" });
  });

  it("an ai-actor deletion of flag does not make the node human", () => {
    const { doc, m } = setup();
    const at = m.get("editedAt");
    doc.transact(() => m.delete(FLAG_KEY), MEETING_AI);
    expect(m.get("editedKind")).toBe("ai");
    expect(m.get("editedBy")).toBe(MEETING_AI_USER_ID);
    expect(m.get("editedAt")).toBe(at);
  });

  it("a human client deleting flag (확인함) stamps the node human by that user", () => {
    const { doc, m } = setup();
    const at = m.get("editedAt") as number;
    doc.transact(() => m.delete(FLAG_KEY), BOB);
    expect(m.has(FLAG_KEY)).toBe(false);
    expect(m.get("editedKind")).toBe("human");
    expect(m.get("editedBy")).toBe("bob");
    expect(m.get("editedAt") as number).toBeGreaterThan(at);
  });

  it("a human client writing flag does not restamp", () => {
    const { doc, m } = setup();
    doc.transact(() => m.set(FLAG_KEY, { reason: "x" }), HUMAN);
    expect(m.get("editedKind")).toBe("ai");
    expect(m.get("editedBy")).toBe(MEETING_AI_USER_ID);
  });

  it("a stamped text change still clears the flag after a 확인함-less human edit of another node", () => {
    const { doc, rootId, id, m } = setup();
    doc.transact(() => updateNode(doc, rootId, { text: "회의: 새 제목" }), HUMAN);
    expect(m.get(FLAG_KEY)).toEqual({ reason: "숫자 확인" });
    doc.transact(() => updateNode(doc, id, { text: "고침" }), HUMAN);
    expect(m.has(FLAG_KEY)).toBe(false);
  });
});

describe("stamper: ai moves (R7)", () => {
  it("an ai actor that only moves an ai-stamped node by someone else keeps that stamp", () => {
    const { doc, rootId, nodes } = setup();
    const OWNER = { who: "owner-ai" };
    ACTORS.set(OWNER, { userId: "owner", kind: "ai" });
    let id = "";
    let target = "";
    doc.transact(() => {
      id = addChild(doc, rootId, "MCP 가지");
      target = addChild(doc, rootId, "분류");
    }, OWNER);
    const m = nodes.get(id)!;
    expect(m.get("editedBy")).toBe("owner");
    const at = m.get("editedAt");
    doc.transact(() => moveNode(doc, id, target, 0), MEETING_AI);
    expect(m.get("parentId")).toBe(target);
    expect(m.get("editedBy")).toBe("owner");
    expect(m.get("editedKind")).toBe("ai");
    expect(m.get("editedAt")).toBe(at);
  });

  it("another ai actor (MCP move_branch) still restamps an ai node it moves; a human node keeps its stamp (S9, R2)", () => {
    const { doc, rootId, id, m, nodes } = setup();
    const MCP = { who: "mcp" };
    const HUMAN = { who: "human" };
    ACTORS.set(MCP, { userId: "mcp-user", kind: "ai" });
    ACTORS.set(HUMAN, { userId: "person", kind: "human" });
    let target = "";
    let human = "";
    doc.transact(() => {
      target = addChild(doc, rootId, "분류");
      human = addChild(doc, rootId, "사람 가지");
    }, HUMAN);
    const at = m.get("editedAt") as number;
    doc.transact(() => moveNode(doc, id, target, 0), MCP);
    expect(m.get("editedBy")).toBe("mcp-user");
    expect(m.get("editedAt") as number).toBeGreaterThan(at);
    const h = nodes.get(human)!;
    const hAt = h.get("editedAt");
    doc.transact(() => moveNode(doc, human, target, 0), MCP);
    expect(h.get("editedBy")).toBe("person");
    expect(h.get("editedAt")).toBe(hAt);
  });
});
