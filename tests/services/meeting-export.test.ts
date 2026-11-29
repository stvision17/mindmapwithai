import { afterEach, beforeEach, describe, expect, it } from "vitest";
import JSZip from "jszip";
import { XMLValidator } from "fast-xml-parser";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meetingAttendee, meetingReport, meetingSegment, projectMember } from "@/server/db/schema";
import { createMeeting, getMeetingDetail, setSpeakerNames } from "@/server/meetings/service";
import { contentDisposition } from "@/server/export/filename";
import { exportMeeting, reportToTree } from "@/server/meetings/report-export";
import type { MeetingReport } from "@/server/meetings/types";
import { GET as exportGET } from "@/app/api/meetings/[id]/export/route";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";

let db: DB;
let projectId: string;
let owner: SessionUser, viewer: SessionUser, stranger: SessionUser;
const saved = { fake: process.env.STT_FAKE, on: process.env.MEETINGS_ENABLED };

const mk = async (name: string): Promise<SessionUser> => {
  const u = await createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });
  return { id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white" };
};

const REPORT: MeetingReport = {
  summary: ["예산 <논의> & \"확정\""],
  decisions: ["출시일은 12월 1일 ]]> <![CDATA["],
  todos: [{ task: "견적서 보내기", owner: "김철수", due: "12/3" }, { task: "회의록 공유" }],
};

async function seed(final: MeetingReport | null) {
  const m = await createMeeting(db, owner, { projectId, title: "주간 회의 <&> \"1\"", source: "live", attendees: [{ name: "김철수" }, { name: "이영희" }] });
  const att = await db.select().from(meetingAttendee).where(eq(meetingAttendee.meetingId, m.id));
  await setSpeakerNames(db, owner, m.id, [
    { speaker: 0, attendeeId: att.find((a) => a.name === "김철수")!.id },
    { speaker: 1, attendeeId: att.find((a) => a.name === "이영희")!.id },
  ]);
  await db.insert(meetingSegment).values([
    { meetingId: m.id, kind: "final", seq: 0, startMs: 0, endMs: 4000, text: "안녕하세요 <b>", speaker: 0 },
    { meetingId: m.id, kind: "final", seq: 1, startMs: 4000, endMs: 8000, text: "이어서 말씀드리면", speaker: 0 },
    { meetingId: m.id, kind: "final", seq: 2, startMs: 65_000, endMs: 70_000, text: "네 알겠습니다 & 감사", speaker: 1 },
  ]);
  if (final) await db.insert(meetingReport).values({ meetingId: m.id, final });
  return m;
}

beforeEach(async () => {
  process.env.STT_FAKE = "1";
  db = await createTestDb();
  owner = await mk("owner");
  viewer = await mk("viewer");
  stranger = await mk("stranger");
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  await db.insert(projectMember).values({ projectId, userId: viewer.id, role: "viewer" });
});

afterEach(() => {
  for (const [k, v] of [["STT_FAKE", saved.fake], ["MEETINGS_ENABLED", saved.on]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("meeting report export", () => {
  it("tree has the five sections in order", async () => {
    const m = await seed(REPORT);
    const d = await getMeetingDetail(db, owner, m.id);
    const tree = reportToTree(d.meeting, d.attendees, REPORT, d.segments);
    expect(tree.text).toBe("주간 회의 <&> \"1\"");
    expect(tree.children.map((c) => c.text)).toEqual(["회의 정보", "요약", "결정 사항", "할 일", "회의록"]);
    const info = tree.children[0].children.map((c) => c.text);
    expect(info[0]).toMatch(/^날짜/);
    expect(info[1]).toMatch(/^길이/);
    expect(info[2]).toBe("참석자: 김철수, 이영희");
    expect(tree.children[3].children.map((c) => c.text)).toEqual(["견적서 보내기 — 김철수, 12/3", "회의록 공유"]);
    // same-speaker segments join into one turn; names come from the speaker map, never 화자n
    expect(tree.children[4].children.map((c) => c.text)).toEqual([
      "[00:00] 김철수: 안녕하세요 <b> 이어서 말씀드리면",
      "[01:05] 이영희: 네 알겠습니다 & 감사",
    ]);
  });

  it("docx and pptx buffers start with PK and contain the title; every XML part is well-formed", async () => {
    const m = await seed(REPORT);
    for (const f of ["docx", "pptx", "hwpx"] as const) {
      const r = await exportMeeting(db, owner, m.id, f);
      expect(r.body.subarray(0, 2).toString()).toBe("PK");
      const zip = await JSZip.loadAsync(r.body);
      let all = "";
      for (const [name, file] of Object.entries(zip.files)) {
        if (file.dir || !/\.(xml|hpf|rels)$/.test(name)) continue;
        const xml = await file.async("string");
        expect(XMLValidator.validate(xml), `${f} ${name}`).toBe(true);
        all += xml;
      }
      expect(all).toContain("주간 회의 &lt;&amp;&gt;");
      expect(all).not.toContain("<b>");
    }
    const md = await exportMeeting(db, owner, m.id, "md");
    expect(md.body.toString("utf8")).toContain("김철수");
    expect(md.filename.endsWith(".md")).toBe(true);
  });

  it("export before report gives CONFLICT", async () => {
    const m = await seed(null);
    await expect(exportMeeting(db, owner, m.id, "docx")).rejects.toMatchObject({ code: "CONFLICT", message: "아직 보고서가 없어요" });
  });

  it("a viewer may export; a non-member gets NOT_FOUND", async () => {
    const m = await seed(REPORT);
    await expect(exportMeeting(db, viewer, m.id, "md")).resolves.toBeTruthy();
    await expect(exportMeeting(db, stranger, m.id, "md")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("export is 404 when meetings are disabled; a bad format is a validation error", async () => {
    delete process.env.STT_FAKE;
    delete process.env.MEETINGS_ENABLED;
    const r = await exportGET(new Request("http://localhost/api/meetings/x/export?format=docx"), { params: Promise.resolve({ id: "x" }) });
    expect(r.status).toBe(404);
    const m = await seed(REPORT);
    await expect(exportMeeting(db, owner, m.id, "pdf" as never)).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("a speakerless segment is never folded into a named speaker's turn", async () => {
    const m = await seed(REPORT);
    await db.insert(meetingSegment).values(
      Array.from({ length: 2500 }, (_, i) => ({ meetingId: m.id, kind: "final" as const, seq: 10 + i, startMs: 100_000 + i * 1000, endMs: 100_500 + i * 1000, text: `발언 ${i}`, speaker: i % 3 === 2 ? null : i % 2 })),
    );
    const d = await getMeetingDetail(db, owner, m.id);
    const lines = reportToTree(d.meeting, d.attendees, REPORT, d.segments).children[4].children.map((c) => c.text);
    const t = lines.find((l) => l.includes("발언 2")) ?? "";
    // wherever a speakerless text sits, a "화자 미상:" label precedes it
    expect(t).toContain("화자 미상: 발언 2");
  });

  it("long titles keep the file extension in the download name", async () => {
    const long = "가".repeat(120);
    const m = await createMeeting(db, owner, { projectId, title: long, source: "live", attendees: [] });
    await db.insert(meetingReport).values({ meetingId: m.id, final: REPORT });
    for (const f of ["docx", "md"] as const) {
      const r = await exportMeeting(db, owner, m.id, f);
      const cd = contentDisposition(r.filename);
      expect(decodeURIComponent(cd.split("filename*=UTF-8''")[1])).toMatch(f === "md" ? /\.md$/ : /\.docx$/);
    }
    expect(contentDisposition(`${"나".repeat(200)}.hwpx`)).toContain(".hwpx");
    expect(decodeURIComponent(contentDisposition(`${"😀".repeat(200)}.docx`).split("filename*=UTF-8''")[1])).toMatch(/\.docx$/);
  });

  it("a very long transcript stays under the exporter node limit", async () => {
    const m = await seed(REPORT);
    await db.insert(meetingSegment).values(
      Array.from({ length: 3000 }, (_, i) => ({ meetingId: m.id, kind: "final" as const, seq: 10 + i, startMs: 100_000 + i * 1000, endMs: 100_500 + i * 1000, text: `발언 ${i}`, speaker: i % 2 })),
    );
    const d = await getMeetingDetail(db, owner, m.id);
    const count = (t: { children: unknown[] }): number => 1 + t.children.reduce<number>((n, c) => n + count(c as { children: unknown[] }), 0);
    const tree = reportToTree(d.meeting, d.attendees, REPORT, d.segments);
    expect(count(tree)).toBeLessThanOrEqual(2000);
    const minutes = tree.children[4].children.map((c) => c.text).join(" | ");
    for (const g of d.segments) expect(minutes).toContain(g.text);
    await expect(exportMeeting(db, owner, m.id, "md")).resolves.toBeTruthy();
  });
});
