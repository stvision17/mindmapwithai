import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, meetingReport, projectMember } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { createMeeting, getMeetingDetail } from "@/server/meetings/service";
import { exportMeeting, saveMinutes } from "@/server/meetings/report-export";
import { openRecording } from "@/server/meetings/files";
import { deleteStoredFile, listFiles, openFile, QUOTA_FULL_MESSAGE, saveFile, STORAGE_QUOTA_KEY } from "@/server/storage/files";
import { setSetting } from "@/server/services/settings";
import { createMap } from "@/server/services/maps";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";

let db: DB;
let projectId: string;
let owner: SessionUser, viewer: SessionUser;
let dir: string;
const saved = { files: process.env.FILE_DIR, meetings: process.env.MEETING_DIR, on: process.env.MEETINGS_ENABLED };

const mk = async (name: string): Promise<SessionUser> => {
  const u = await createUser(db, { username: `${name}_${Math.random().toString(36).slice(2, 7)}` });
  return { id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white" };
};
const read = async (s: ReadableStream<Uint8Array>) => Buffer.from(await new Response(s).arrayBuffer());

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "minutes-"));
  process.env.FILE_DIR = path.join(dir, "files");
  process.env.MEETING_DIR = path.join(dir, "meetings");
  process.env.MEETINGS_ENABLED = "1";
});
afterAll(async () => {
  for (const [k, v] of [["FILE_DIR", saved.files], ["MEETING_DIR", saved.meetings], ["MEETINGS_ENABLED", saved.on]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fs.rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  db = await createTestDb();
  owner = await mk("owner");
  viewer = await mk("viewer");
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  await db.insert(projectMember).values({ projectId, userId: viewer.id, role: "viewer" });
});

async function withReport() {
  const m = await createMeeting(db, owner, { projectId, title: "주간 회의", source: "live", attendees: [] });
  await db.insert(meetingReport).values({ meetingId: m.id, final: { summary: ["요약"], decisions: [], todos: [] } });
  await db.update(meeting).set({ status: "done" }).where(eq(meeting.id, m.id));
  return m.id;
}

describe("minutes saved to the project storage", () => {
  it("saves the same file the download gives, and lists it on the meeting", async () => {
    const id = await withReport();
    const f = await saveMinutes(db, owner, id, "docx");
    expect(f).toMatchObject({ kind: "minutes", name: "주간 회의 회의록.docx" });
    const listed = await listFiles(db, id, "minutes");
    expect(listed.map((x) => x.id)).toEqual([f.id]);
    expect((await getMeetingDetail(db, viewer, id)).minutes.map((x) => x.id)).toEqual([f.id]);
    const got = await read((await openFile(db, viewer, f.id)).stream);
    expect(got.length).toBe(f.size);
    // docx embeds a timestamp, so compare the shape (a zip close in size), not the bytes
    expect(got.subarray(0, 2).toString()).toBe("PK");
    expect(Math.abs(f.size - (await exportMeeting(db, owner, id, "docx")).body.length)).toBeLessThan(64);
  });

  it("view access can't save; a full storage refuses", async () => {
    const id = await withReport();
    await expect(saveMinutes(db, viewer, id, "md")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await setSetting(db, STORAGE_QUOTA_KEY, 3);
    await expect(saveMinutes(db, owner, id, "md")).rejects.toThrow(QUOTA_FULL_MESSAGE);
  });

  it("only saved minutes can be deleted from the file list, by manage access", async () => {
    const id = await withReport();
    const f = await saveMinutes(db, owner, id, "md");
    await expect(deleteStoredFile(db, viewer, f.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const mat = await saveFile(db, { projectId, kind: "material", meetingId: id, name: "a.md", bytes: new Uint8Array([1]), uploadedBy: owner.id });
    await expect(deleteStoredFile(db, owner, mat.id)).rejects.toMatchObject({ code: "VALIDATION" });
    const mapId = (await createMap(db, owner.id, { projectId, title: "맵", templateKey: "blank" })).id;
    const att = await saveFile(db, { projectId, kind: "attachment", mapId, name: "a.bin", bytes: new Uint8Array([1]), uploadedBy: owner.id });
    await expect(deleteStoredFile(db, owner, att.id)).rejects.toMatchObject({ code: "VALIDATION" });
    await deleteStoredFile(db, owner, f.id);
    expect(await listFiles(db, id, "minutes")).toEqual([]);
  });
});

describe("the recording download", () => {
  it("serves audio.wav when there is one; null otherwise", async () => {
    const id = await withReport();
    expect(await openRecording(id)).toBeNull();
    expect((await getMeetingDetail(db, viewer, id)).hasRecording).toBe(false);
    await fs.mkdir(path.join(dir, "meetings", id), { recursive: true });
    await fs.writeFile(path.join(dir, "meetings", id, "audio.wav"), Buffer.from("RIFFxxxx"));
    const r = await openRecording(id);
    expect(r?.size).toBe(8);
    expect((await read(r!.stream)).toString()).toBe("RIFFxxxx");
    expect((await getMeetingDetail(db, viewer, id)).hasRecording).toBe(true);
  });

  it("a download in flight never holds audio.wav open: a re-assembly can rename over it", async () => {
    const id = await withReport();
    const dirOf = path.join(dir, "meetings", id);
    await fs.mkdir(dirOf, { recursive: true });
    await fs.writeFile(path.join(dirOf, "audio.wav"), Buffer.alloc(200_000, 1));
    const r = await openRecording(id);
    const reader = r!.stream.getReader();
    await reader.read(); // the download has started
    await fs.writeFile(path.join(dirOf, "new.wav"), Buffer.from("RIFFnew"));
    await fs.rename(path.join(dirOf, "new.wav"), path.join(dirOf, "audio.wav"));
    while (!(await reader.read()).done);
    // the copy goes once the stream closes (asynchronously)
    await expect.poll(async () => (await fs.readdir(dirOf)).filter((f) => f.startsWith("job-")), { timeout: 3000 }).toEqual([]);
  });

  it("at most two recording downloads run at once (each holds a copy on disk)", async () => {
    const id = await withReport();
    await fs.mkdir(path.join(dir, "meetings", id), { recursive: true });
    // big enough that the stream can't be read to the end (and its copy removed) before the test goes on
    await fs.writeFile(path.join(dir, "meetings", id, "audio.wav"), Buffer.alloc(4_000_000, 1));
    const a = await openRecording(id);
    const b = await openRecording(id);
    await expect(openRecording(id)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await a!.stream.cancel();
    await expect.poll(async () => (await openRecording(id).then(async (r) => (await r!.stream.cancel(), true)).catch(() => false)), { timeout: 3000 }).toBe(true);
    await b!.stream.cancel();
  });

  it("only a finished meeting offers its recording", async () => {
    const id = await withReport();
    await db.update(meeting).set({ status: "recording" }).where(eq(meeting.id, id));
    await fs.mkdir(path.join(dir, "meetings", id), { recursive: true });
    await fs.writeFile(path.join(dir, "meetings", id, "audio.wav"), Buffer.from("RIFFxxxx"));
    expect((await getMeetingDetail(db, viewer, id)).hasRecording).toBe(false);
  });
});
