import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meetingSegment } from "@/server/db/schema";
import { generateFinalReport, type MeetingAiDeps } from "@/server/meetings/ai";
import { applyReview } from "@/server/meetings/review";
import { createKeyedQueue } from "@/server/mcp/handler";
import { createTestDb } from "../helpers/testDb";
import { finals, meetingFixture, newMeeting, reportOf, scripted, setFinals } from "../helpers/meetings";

const hoisted = vi.hoisted(() => ({ user: null as unknown, db: null as unknown }));
vi.mock("@/server/auth/session", () => ({ requireUser: async () => hoisted.user }));
vi.mock("@/server/runtime", () => ({ getRuntime: () => ({ db: hoisted.db }) }));

import { POST as reviewPOST } from "@/app/api/meetings/[id]/review/[itemId]/route";

let db: DB;
let owner: SessionUser;
let viewer: SessionUser;
let projectId: string;

const deps = (api: ReturnType<typeof scripted>["client"] | null): MeetingAiDeps => ({
  db, api, cli: null, collab: null, mapWrites: createKeyedQueue(),
});
const EMPTY_DELTA = { add: [], rewrite: [], remove: [], flags: [] };
const REPORT = { summary: ["요약"], decisions: [], todos: [] };

beforeEach(async () => {
  process.env.MEETINGS_ENABLED = "1";
  db = await createTestDb();
  ({ owner, viewer, projectId } = await meetingFixture(db));
  hoisted.db = db;
  hoisted.user = owner;
});

/** A done meeting with a two-segment transcript and a review of one 🔵 (seq 0) and one 🔴 (seq 1). */
async function seeded() {
  const id = await newMeeting(db, owner, projectId, { status: "done" });
  await setFinals(db, id, [[0, 5_000, "예산은 삼백만 원입니다", 0], [5_000, 9_000, "다음 회의는 월요일", 1]]);
  const answer = {
    report: REPORT,
    review: [
      { kind: "fix", line: 1, original: "삼백만 원", suggestion: "300만 원", reason: "숫자 표기" },
      { kind: "flag", line: 2, original: "월요일", reason: "날짜 확인" },
    ],
    delta: EMPTY_DELTA,
  };
  await generateFinalReport(deps(scripted(() => answer).client), id);
  const [fix, flag] = (await reportOf(db, id)).review;
  return { id, fix, flag, answer };
}
const review = async (id: string) => (await reportOf(db, id)).review;
const texts = async (id: string) => (await finals(db, id)).map((g) => g.text);

describe("review: 직접 수정", () => {
  it("edit on an open fix applies the typed words and marks edited", async () => {
    const { id, fix } = await seeded();
    await applyReview(db, owner, id, fix.id, "edit", "삼백만원 정도");
    expect((await texts(id))[0]).toBe("예산은 삼백만원 정도입니다");
    expect((await review(id))[0]).toMatchObject({ state: "accepted", suggestion: "삼백만원 정도", edited: true });
  });

  it("edit on an accepted fix replaces the earlier suggestion", async () => {
    const { id, fix } = await seeded();
    await applyReview(db, owner, id, fix.id, "accept");
    expect((await texts(id))[0]).toBe("예산은 300만 원입니다");
    await applyReview(db, owner, id, fix.id, "edit", "300만원");
    expect((await texts(id))[0]).toBe("예산은 300만원입니다");
  });

  it("edit on a flag replaces its original; revert restores it", async () => {
    const { id, flag } = await seeded();
    await applyReview(db, owner, id, flag.id, "edit", "화요일");
    expect((await texts(id))[1]).toBe("다음 회의는 화요일");
    expect((await review(id))[1]).toMatchObject({ state: "accepted", edited: true, suggestion: "화요일" });
    await applyReview(db, owner, id, flag.id, "revert");
    expect((await texts(id))[1]).toBe("다음 회의는 월요일");
    expect((await review(id))[1].state).toBe("reverted");
  });

  it("accept on a flag only changes state (확인함)", async () => {
    const { id, flag } = await seeded();
    await applyReview(db, owner, id, flag.id, "accept");
    expect((await texts(id))[1]).toBe("다음 회의는 월요일");
    expect((await review(id))[1].state).toBe("accepted");
    expect((await review(id))[1].edited).toBeUndefined();
  });

  it("edit text is validated", async () => {
    const { id, fix } = await seeded();
    for (const bad of ["", "   ", "가".repeat(2001), "삼백만 원"]) {
      await expect(applyReview(db, owner, id, fix.id, "edit", bad)).rejects.toMatchObject({ code: "VALIDATION" });
    }
    await expect(applyReview(db, owner, id, fix.id, "edit", undefined)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(applyReview(db, viewer, id, fix.id, "edit", "고침")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await texts(id))[0]).toBe("예산은 삼백만 원입니다");
  });

  it("edit is a CONFLICT when the segment no longer holds the words", async () => {
    const { id, flag } = await seeded();
    const [, seg] = await finals(db, id);
    await db.update(meetingSegment).set({ text: "다음 회의는 미정" }).where(eq(meetingSegment.id, seg.id));
    await expect(applyReview(db, owner, id, flag.id, "edit", "화요일")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("$ patterns in edited text are literal", async () => {
    const { id, fix } = await seeded();
    await applyReview(db, owner, id, fix.id, "edit", "$&$$");
    expect((await texts(id))[0]).toBe("예산은 $&$$입니다");
  });

  it("re-STT carries an edited flag and an edited fix", async () => {
    const { id, fix, flag, answer } = await seeded();
    await applyReview(db, owner, id, fix.id, "edit", "삼백만원 정도");
    await applyReview(db, owner, id, flag.id, "edit", "화요일");
    // a re-STT: raw texts again (new segment ids); the second text differs so the hash differs
    await setFinals(db, id, [[0, 5_000, "예산은 삼백만 원입니다", 0], [5_000, 9_000, "다음 회의는 월요일이래요", 1]]);
    const ai = scripted(() => answer);
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls.length).toBeGreaterThan(0);
    expect(await texts(id)).toEqual(["예산은 삼백만원 정도입니다", "다음 회의는 화요일이래요"]);
    const segs = await finals(db, id);
    expect((await review(id)).map((r) => [r.state, r.edited, r.segmentId])).toEqual([
      ["accepted", true, segs[0].id],
      ["accepted", true, segs[1].id],
    ]);
  });

  it("same transcript (hash) keeps edited items", async () => {
    const { id, fix, flag, answer } = await seeded();
    await applyReview(db, owner, id, fix.id, "edit", "삼백만원 정도");
    await applyReview(db, owner, id, flag.id, "edit", "화요일");
    await setFinals(db, id, [[0, 5_000, "예산은 삼백만 원입니다", 0], [5_000, 9_000, "다음 회의는 월요일", 1]]);
    const ai = scripted(() => answer);
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(0);
    expect(await texts(id)).toEqual(["예산은 삼백만원 정도입니다", "다음 회의는 화요일"]);
    expect((await review(id)).every((r) => r.edited)).toBe(true);
  });

  it("a suggestion containing its original is applied once on a re-run that fails", async () => {
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    await setFinals(db, id, [[0, 5_000, "대시 화면을 봅니다", 0]]);
    const ai = scripted(() => ({
      report: REPORT,
      review: [{ kind: "fix", line: 1, original: "대시", suggestion: "대시보드", reason: "용어" }],
      delta: EMPTY_DELTA,
    }));
    await generateFinalReport(deps(ai.client), id);
    const [item] = await review(id);
    await applyReview(db, owner, id, item.id, "accept");
    expect(await texts(id)).toEqual(["대시보드 화면을 봅니다"]);
    // re-STT: raw text again (changed so the hash differs), and the AI call throws
    await setFinals(db, id, [[0, 5_000, "대시 화면을 봅니다!", 0]]);
    const boom = scripted(() => {
      throw new Error("boom");
    });
    await expect(generateFinalReport(deps(boom.client), id)).rejects.toThrow();
    expect(await texts(id)).toEqual(["대시보드 화면을 봅니다!"]);
  });

  it("carry does not apply a suggestion again when the new text already holds it", async () => {
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    await setFinals(db, id, [[0, 5_000, "대시 화면을 봅니다", 0]]);
    const ai = scripted(() => ({
      report: REPORT,
      review: [{ kind: "fix", line: 1, original: "대시", suggestion: "대시보드", reason: "용어" }],
      delta: EMPTY_DELTA,
    }));
    await generateFinalReport(deps(ai.client), id);
    const [item] = await review(id);
    await applyReview(db, owner, id, item.id, "accept");
    // the re-STT already wrote the suggestion
    await setFinals(db, id, [[0, 5_000, "대시보드 화면을 봅니다!", 0]]);
    await expect(generateFinalReport(deps(scripted(() => { throw new Error("boom"); }).client), id)).rejects.toThrow();
    expect(await texts(id)).toEqual(["대시보드 화면을 봅니다!"]);
    expect((await review(id))[0].state).toBe("accepted");
  });

  it("overlapping review actions on different items both land", async () => {
    const { id, fix, flag } = await seeded();
    await Promise.all([applyReview(db, owner, id, fix.id, "accept"), applyReview(db, owner, id, flag.id, "accept")]);
    expect((await review(id)).map((r) => r.state)).toEqual(["accepted", "accepted"]);
  });

  it("route accepts {action:'edit', text}", async () => {
    const { id, fix } = await seeded();
    const post = (body: unknown) =>
      reviewPOST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) }), {
        params: Promise.resolve({ id, itemId: fix.id }),
      });
    expect((await post({ action: "edit" })).status).toBe(400);
    const ok = await post({ action: "edit", text: "삼백만원" });
    expect(ok.status).toBe(200);
    const detail = await ok.json();
    expect(detail.report.review[0]).toMatchObject({ state: "accepted", suggestion: "삼백만원", edited: true });
  });
});
