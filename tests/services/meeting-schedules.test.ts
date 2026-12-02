import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { map, meeting, scheduleItem } from "@/server/db/schema";
import { generateFinalReport, type MeetingAiDeps } from "@/server/meetings/ai";
import { ensureMeetingMap } from "@/server/meetings/map";
import { approveSchedule, cancelSchedule, skipSchedule } from "@/server/meetings/schedule-review";
import { getMeetingDetail } from "@/server/meetings/service";
import { createKeyedQueue } from "@/server/mcp/handler";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";
import { meetingFixture, meetingSession, newMeeting, reportOf, scripted, setFinals } from "../helpers/meetings";

let db: DB;
let owner: SessionUser;
let editor: SessionUser;
let viewer: SessionUser;
let projectId: string;

const deps = (api: ReturnType<typeof scripted>["client"] | null): MeetingAiDeps => ({
  db, api, cli: null, collab: null, mapWrites: createKeyedQueue(),
});
const EMPTY_DELTA = { add: [], rewrite: [], remove: [], flags: [] };
const REPORT = { summary: ["요약"], decisions: [], todos: [] };
const answerWith = (schedules: unknown[]) => () => ({ report: REPORT, review: [], delta: EMPTY_DELTA, schedules });
const SCHEDULE = { title: "출시 회의", startDate: "2026-12-08", line: 1, timeText: "오후 3시" };
const APPROVE = { title: "주간회의 · 출시 회의", startDate: "2026-12-08", endDate: "2026-12-08" };

beforeEach(async () => {
  db = await createTestDb();
  ({ owner, editor, viewer, projectId } = await meetingFixture(db));
});

/** A done meeting (started 2026-12-02 10:00 KST) with a two-line transcript and its final pass run. */
async function seeded(schedules: unknown[] = [SCHEDULE], o: { withMap?: boolean } = {}) {
  const id = await newMeeting(db, owner, projectId, { status: "done" });
  await db.update(meeting).set({ startedAt: new Date("2026-12-02T01:00:00Z") }).where(eq(meeting.id, id));
  if (o.withMap) await ensureMeetingMap(db, id);
  await setFinals(db, id, [[0, 5_000, "다음 주 화요일 오후 3시에 출시 회의 합시다", 0], [5_000, 9_000, "김철수 씨가 정리해 주세요", 1]]);
  const ai = scripted(answerWith(schedules));
  await generateFinalReport(deps(ai.client), id);
  return { id, ai };
}
const schedulesOf = async (id: string) => (await reportOf(db, id)).schedules;
const items = () => db.select().from(scheduleItem);

describe("schedule candidates from the final pass", () => {
  it("final pass stores schedule candidates with the meeting date in the prompt", async () => {
    const { id, ai } = await seeded();
    expect(ai.calls[0].prompt).toContain("Meeting date: 2026-12-02 (수, Asia/Seoul)");
    const [c] = await schedulesOf(id);
    expect(c).toMatchObject({
      title: "출시 회의", startDate: "2026-12-08", endDate: "2026-12-08", timeText: "오후 3시", state: "open", atMs: 0,
      quote: "다음 주 화요일 오후 3시에 출시 회의 합시다",
    });
  });

  it("a final answer without schedules still parses and stores none", async () => {
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    await setFinals(db, id, [[0, 5_000, "안녕하세요", 0]]);
    await generateFinalReport(deps(scripted(() => ({ report: REPORT, review: [], delta: EMPTY_DELTA })).client), id);
    expect(await schedulesOf(id)).toEqual([]);
  });

  it("multi-part final collects schedules from each part", async () => {
    const id = await newMeeting(db, owner, projectId, { status: "done" });
    await db.update(meeting).set({ startedAt: new Date("2026-12-02T01:00:00Z") }).where(eq(meeting.id, id));
    const segs: [number, number, string, number | null][] = [];
    for (let i = 0; i < 100; i++) segs.push([i * 30_000, i * 30_000 + 29_000, `${i}번째 발언 `.padEnd(600, "가"), 0]);
    await setFinals(db, id, segs);
    const ai = scripted((req, n) => {
      if (req.prompt.includes("<part_reports>")) return { report: REPORT };
      return { report: REPORT, review: [], delta: EMPTY_DELTA, schedules: [{ title: `부분 ${n} 일정`, startDate: "2026-12-10", line: 2 }] };
    });
    await generateFinalReport(deps(ai.client), id);
    expect(ai.calls).toHaveLength(4);
    const list = await schedulesOf(id);
    expect(list.map((c) => c.title)).toEqual(["부분 1 일정", "부분 2 일정", "부분 3 일정"]);
    // each quote and time comes from that part's own line 2
    expect(list.map((c) => c.atMs)).toEqual([30_000, 20 * 60_000 + 30_000, 40 * 60_000 + 30_000]);
    expect(list[1].quote.startsWith("41번째 발언")).toBe(true);
  });

  it("re-run keeps approved and skipped candidates and adds no duplicates", async () => {
    const two = [SCHEDULE, { title: "회고", startDate: "2026-12-15", line: 2 }];
    const { id } = await seeded(two);
    const [a, b] = await schedulesOf(id);
    await approveSchedule(db, owner, id, a.id, APPROVE);
    await skipSchedule(db, owner, id, b.id);
    // a different transcript → a real re-run
    await setFinals(db, id, [[0, 5_000, "다른 내용입니다", 0], [5_000, 9_000, "또 다른 내용", 1]]);
    await generateFinalReport(deps(scripted(answerWith([...two, { title: "새 일정", startDate: "2026-12-20", line: 1 }])).client), id);
    const list = await schedulesOf(id);
    expect(list.map((c) => `${c.state}:${c.title}`)).toEqual(["approved:출시 회의", "skipped:회고", "open:새 일정"]);
    expect(list[0].scheduleItemId).toBeTruthy();
    expect(await items()).toHaveLength(1);
  });
});

describe("approve / skip / cancel", () => {
  it("approve creates one schedule_item with the pinned fields", async () => {
    const { id } = await seeded([{ ...SCHEDULE, assignee: "김철수" }], { withMap: true });
    const [c] = await schedulesOf(id);
    await approveSchedule(db, owner, id, c.id, APPROVE);
    const [row] = await items();
    const [m] = await db.select().from(meeting).where(eq(meeting.id, id));
    expect(row).toMatchObject({
      projectId, title: "주간회의 · 출시 회의", startDate: "2026-12-08", endDate: "2026-12-08", assignee: "김철수",
      status: "planned", mapId: m.mapId, createdBy: owner.id,
      memo: '회의 "주간회의" (00:00) — 다음 주 화요일 오후 3시에 출시 회의 합시다 · 오후 3시',
    });
    expect(m.mapId).toBeTruthy();
    expect((await schedulesOf(id))[0]).toMatchObject({ state: "approved", scheduleItemId: row.id });
  });

  it("an editor of the project may approve; the typed title and dates win", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    await approveSchedule(db, editor, id, c.id, { title: "  고친   제목 ", startDate: "2026-12-09", endDate: "2026-12-11" });
    expect((await items())[0]).toMatchObject({ title: "고친 제목", startDate: "2026-12-09", endDate: "2026-12-11", createdBy: editor.id });
  });

  it("a bad title or date is a VALIDATION error and leaves the candidate open", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    await expect(approveSchedule(db, owner, id, c.id, { ...APPROVE, startDate: "2026-13-01" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(approveSchedule(db, owner, id, c.id, { ...APPROVE, endDate: "2026-12-01" })).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await schedulesOf(id))[0].state).toBe("open");
    expect(await items()).toHaveLength(0);
  });

  it("two concurrent approvals create exactly one item", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    const r = await Promise.allSettled([approveSchedule(db, owner, id, c.id, APPROVE), approveSchedule(db, owner, id, c.id, APPROVE)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const lost = r.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: "CONFLICT" });
    expect(await items()).toHaveLength(1);
  });

  it("unapproved candidates never reach schedule_item", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    expect(await items()).toHaveLength(0);
    await skipSchedule(db, owner, id, c.id);
    expect((await schedulesOf(id))[0].state).toBe("skipped");
    expect(await items()).toHaveLength(0);
  });

  it("a skipped candidate may still be approved (R-c)", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    await skipSchedule(db, owner, id, c.id);
    await approveSchedule(db, owner, id, c.id, APPROVE);
    expect((await schedulesOf(id))[0].state).toBe("approved");
    expect(await items()).toHaveLength(1);
  });

  it("cancel keeps the schedule_item", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    await approveSchedule(db, owner, id, c.id, APPROVE);
    await cancelSchedule(db, owner, id, c.id);
    const [after] = await schedulesOf(id);
    expect(after.state).toBe("skipped");
    expect(after.scheduleItemId).toBeUndefined();
    expect(await items()).toHaveLength(1);
    // cancelling something that is not approved, or skipping an approved one, is a conflict
    await expect(cancelSchedule(db, owner, id, c.id)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("an unknown candidate is NOT_FOUND", async () => {
    const { id } = await seeded();
    await expect(approveSchedule(db, owner, id, "nope", APPROVE)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("R6: admin who is not a project member may not approve", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    const admin = meetingSession(await createUser(db, { username: "adm_x", role: "admin" }));
    admin.role = "admin";
    expect((await getMeetingDetail(db, admin, id)).canAddSchedule).toBe(false);
    expect((await getMeetingDetail(db, owner, id)).canAddSchedule).toBe(true);
    await expect(approveSchedule(db, admin, id, c.id, APPROVE)).rejects.toMatchObject({
      code: "FORBIDDEN", message: "이 프로젝트에 일정을 추가할 권한이 없어요",
    });
    await expect(approveSchedule(db, viewer, id, c.id, APPROVE)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await getMeetingDetail(db, viewer, id)).canAddSchedule).toBe(false);
    expect(await items()).toHaveLength(0);
  });

  it("deleted meeting map: approve still works without mapId", async () => {
    const { id } = await seeded([SCHEDULE], { withMap: true });
    const [m] = await db.select().from(meeting).where(eq(meeting.id, id));
    await db.update(map).set({ deletedAt: new Date() }).where(eq(map.id, m.mapId!));
    const [c] = await schedulesOf(id);
    await approveSchedule(db, owner, id, c.id, APPROVE);
    expect((await items())[0].mapId).toBeNull();
  });

  it("getMeetingDetail carries the candidates", async () => {
    const { id } = await seeded();
    const d = await getMeetingDetail(db, owner, id);
    expect(d.report?.schedules).toHaveLength(1);
  });

  it("a meeting map moved to another project is not linked (approve still works)", async () => {
    const { id } = await seeded([SCHEDULE], { withMap: true });
    const [m] = await db.select().from(meeting).where(eq(meeting.id, id));
    const other = (await createProjectFor(db, owner.id, "다른 프로젝트")).id;
    await db.update(map).set({ projectId: other }).where(eq(map.id, m.mapId!));
    const [c] = await schedulesOf(id);
    await approveSchedule(db, owner, id, c.id, APPROVE);
    expect((await items())[0].mapId).toBeNull();
    expect((await schedulesOf(id))[0].state).toBe("approved");
  });

  it("승인 → 승인 취소 → 승인 reuses the first schedule_item", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    await approveSchedule(db, owner, id, c.id, APPROVE);
    const [first] = await items();
    await cancelSchedule(db, owner, id, c.id);
    await approveSchedule(db, owner, id, c.id, { title: "고친 제목", startDate: "2026-12-09", endDate: "2026-12-10" });
    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, title: "고친 제목", startDate: "2026-12-09", endDate: "2026-12-10" });
    const [after] = await schedulesOf(id);
    expect(after).toMatchObject({ state: "approved", scheduleItemId: first.id });
    expect(after.previousItemId).toBeUndefined();
  });

  it("a re-approval creates a new item when the first one was deleted meanwhile", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    await approveSchedule(db, owner, id, c.id, APPROVE);
    await cancelSchedule(db, owner, id, c.id);
    await db.delete(scheduleItem);
    await approveSchedule(db, owner, id, c.id, APPROVE);
    expect(await items()).toHaveLength(1);
  });

  it("the approved candidate keeps what was saved, the AI's own values stay for de-duplication", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    await approveSchedule(db, owner, id, c.id, { title: "내 제목", startDate: "2026-12-09", endDate: "2026-12-11" });
    const [a] = await schedulesOf(id);
    expect(a.approved).toEqual({ title: "내 제목", startDate: "2026-12-09", endDate: "2026-12-11" });
    expect(a).toMatchObject({ title: "출시 회의", startDate: "2026-12-08" });
  });

  it("an approval made while the final pass runs survives the pass", async () => {
    const { id } = await seeded();
    const [c] = await schedulesOf(id);
    await setFinals(db, id, [[0, 5_000, "다른 내용입니다", 0], [5_000, 9_000, "또 다른 내용", 1]]);
    const client = {
      async generate<T>(req: { schema: { parse: (x: unknown) => T }; onUsage?: (u: unknown) => void }): Promise<T> {
        req.onUsage?.({ model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
        await approveSchedule(db, owner, id, c.id, APPROVE);
        return req.schema.parse({ report: REPORT, review: [], delta: EMPTY_DELTA, schedules: [SCHEDULE] });
      },
    };
    await generateFinalReport(deps(client as never), id);
    expect((await schedulesOf(id)).map((x) => x.state)).toEqual(["approved"]);
    expect(await items()).toHaveLength(1);
  });
});
