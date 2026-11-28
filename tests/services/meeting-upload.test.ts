import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, projectMember } from "@/server/db/schema";
import { createMeeting } from "@/server/meetings/service";
import { meetingDir } from "@/server/meetings/files";
import { completeUpload, listUploadParts, putUploadPart, UPLOAD_PART_MAX_BYTES } from "@/server/meetings/upload";
import { setSetting } from "@/server/services/settings";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";

// probeAudio is the real ffprobe except where a test overrides it (a 3h10m file would take minutes to make)
const probeOverride = vi.hoisted(() => ({ fn: null as null | (() => Promise<{ durationMs: number; hasAudio: boolean }>) }));
vi.mock("@/server/meetings/files", async (orig) => {
  const actual = await orig<typeof import("@/server/meetings/files")>();
  return {
    ...actual,
    probeAudio: (p: string) => (probeOverride.fn ? probeOverride.fn() : actual.probeAudio(p)),
  };
});

function findFfmpeg(): string | null {
  const cands = [process.env.FFMPEG_PATH, "C:\\Users\\STvision\\.vscode\\ffmpeg\\bin\\ffmpeg.exe", "ffmpeg"].filter(
    (x): x is string => !!x,
  );
  for (const c of cands) {
    if (c !== "ffmpeg" && !existsSync(c)) continue;
    try {
      execFileSync(c, ["-version"], { stdio: "ignore" });
      return c;
    } catch {}
  }
  return null;
}
const FFMPEG = findFfmpeg();

let db: DB;
let owner: SessionUser;
let viewer: SessionUser;
let projectId: string;
let dir: string;
let work: string;
let finished: string[];

const mkUser = (u: { id: string; username: string | null; name: string }): SessionUser => ({
  id: u.id, username: u.username!, nickname: u.name, role: "user", mustChangePassword: false, theme: "white",
});

const newMeeting = async (source: "live" | "upload" = "upload") =>
  (await createMeeting(db, owner, { projectId, title: "회의", source, attendees: [{ name: "김" }] })).id;
const row = async (id: string) => (await db.select().from(meeting).where(eq(meeting.id, id)))[0];
const body = (b: Buffer) => new Response(new Uint8Array(b)).body;
const put = (id: string, b: Buffer, index: number, total: number, name = "a.m4a", u = owner) =>
  putUploadPart(db, u, id, { index, total, name }, body(b), b.length);

function ff(args: string[]) {
  execFileSync(FFMPEG!, ["-y", "-v", "error", ...args], { stdio: "ignore" });
}

/** Splits a file into n parts. */
async function split(file: string, n: number): Promise<Buffer[]> {
  const all = await fs.readFile(file);
  const size = Math.ceil(all.length / n);
  return Array.from({ length: n }, (_, i) => all.subarray(i * size, (i + 1) * size));
}

beforeEach(async () => {
  db = await createTestDb();
  const u = await createUser(db, { username: `owner_${Math.random().toString(36).slice(2, 7)}` });
  owner = mkUser(u);
  const v = await createUser(db, { username: `viewer_${Math.random().toString(36).slice(2, 7)}` });
  viewer = mkUser(v);
  projectId = (await createProjectFor(db, owner.id, "P")).id;
  await db.insert(projectMember).values({ projectId, userId: viewer.id, role: "viewer" });
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "meet-up-"));
  work = await fs.mkdtemp(path.join(os.tmpdir(), "meet-fx-"));
  process.env.MEETING_DIR = dir;
  if (FFMPEG) process.env.FFMPEG_PATH = FFMPEG;
  probeOverride.fn = null;
  finished = [];
  const { getRuntime } = await import("@/server/runtime");
  getRuntime().onRecordingFinished = (id) => void finished.push(id);
});

afterEach(async () => {
  probeOverride.fn = null;
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(work, { recursive: true, force: true });
});

describe("meeting upload (no ffmpeg needed)", () => {
  it("rejects wrong extension", async () => {
    const id = await newMeeting();
    await expect(put(id, Buffer.from("x"), 0, 1, "virus.exe")).rejects.toMatchObject({
      code: "VALIDATION",
      message: "지원하지 않는 형식이에요 (mp3, m4a, wav, webm, ogg, flac, mp4, mov)",
    });
    await expect(put(id, Buffer.from("x"), 0, 1, "noext")).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await listUploadParts(db, owner, id)).received).toEqual([]);
  });

  it("viewer cannot upload", async () => {
    const id = await newMeeting();
    await expect(put(id, Buffer.from("x"), 0, 1, "a.mp3", viewer)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(listUploadParts(db, viewer, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(completeUpload(db, viewer, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a live meeting takes no upload", async () => {
    const id = await newMeeting("live");
    await expect(put(id, Buffer.from("x"), 0, 1, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("resume lists received parts", async () => {
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 2, 4, "a.mp3");
    await put(id, Buffer.from("bb"), 0, 4, "a.mp3");
    expect((await listUploadParts(db, owner, id)).received).toEqual([0, 2]);
    expect((await row(id)).status).toBe("uploading");
    // a resend of the same part replaces it
    await put(id, Buffer.from("cc"), 0, 4, "a.mp3");
    expect((await listUploadParts(db, owner, id)).received).toEqual([0, 2]);
  });

  it("validates index, total and the part size", async () => {
    const id = await newMeeting();
    await expect(put(id, Buffer.from("x"), -1, 2, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(put(id, Buffer.from("x"), 2, 2, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(put(id, Buffer.from("x"), 0, 0, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    const big = Buffer.alloc(UPLOAD_PART_MAX_BYTES + 1);
    await expect(put(id, big, 0, 2, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    // a body shorter or longer than its Content-Length (proxy truncation / aborted request) is not stored
    await expect(
      putUploadPart(db, owner, id, { index: 0, total: 2, name: "a.mp3" }, body(Buffer.from("abc")), 10),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      putUploadPart(db, owner, id, { index: 0, total: 2, name: "a.mp3" }, body(Buffer.from("abc")), null),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await listUploadParts(db, owner, id)).received).toEqual([]);
    const left = await fs.readdir(path.join(meetingDir(id), "upload")).catch(() => []);
    expect(left.filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("cumulative bytes over uploadMaxBytes → TOO_LARGE and the partial file is removed", async () => {
    await setSetting(db, "meeting.uploadMaxBytes", 1024 * 1024);
    const id = await newMeeting();
    const half = Buffer.alloc(700 * 1024, 1);
    await put(id, half, 0, 3, "a.mp3");
    await expect(put(id, half, 1, 3, "a.mp3")).rejects.toMatchObject({ code: "TOO_LARGE", message: "파일이 너무 커요 (최대 1GB)" });
    expect((await listUploadParts(db, owner, id)).received).toEqual([0]);
    const left = await fs.readdir(path.join(meetingDir(id), "upload"));
    expect(left.filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("an aborted body leaves no partial file", async () => {
    const id = await newMeeting();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(10));
        c.error(new Error("client went away"));
      },
    });
    await expect(putUploadPart(db, owner, id, { index: 0, total: 1, name: "a.mp3" }, stream, 100)).rejects.toBeTruthy();
    expect((await listUploadParts(db, owner, id)).received).toEqual([]);
    const left = await fs.readdir(path.join(meetingDir(id), "upload")).catch(() => []);
    expect(left.filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("complete with missing parts → VALIDATION", async () => {
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 2, "a.mp3");
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await row(id)).status).toBe("uploading");
  });

  it("rejects over-length (3h10m) and resets the meeting", async () => {
    probeOverride.fn = async () => ({ durationMs: (3 * 60 + 10) * 60_000, hasAudio: true });
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 1, "a.mp3");
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({
      code: "VALIDATION",
      message: "3시간이 넘는 파일은 올릴 수 없어요",
    });
    const m = await row(id);
    expect(m.status).toBe("ready");
    expect((await listUploadParts(db, owner, id)).received).toEqual([]);
    expect(finished).toEqual([]);
  });

  it("no audio stream → VALIDATION", async () => {
    probeOverride.fn = async () => ({ durationMs: 5000, hasAudio: false });
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 1, "a.mp4");
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "VALIDATION", message: "음성이 없는 파일이에요" });
  });

  it("monthly minutes exceeded → MEETING_LIMIT", async () => {
    await setSetting(db, "meeting.monthlyMinutesPerUser", 5);
    probeOverride.fn = async () => ({ durationMs: 6 * 60_000, hasAudio: true });
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 1, "a.mp3");
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "MEETING_LIMIT" });
    expect((await row(id)).status).toBe("ready");
  });

  it("a second complete while one runs → CONFLICT", async () => {
    let release!: () => void;
    probeOverride.fn = () =>
      new Promise((r) => {
        release = () => r({ durationMs: 5000, hasAudio: false });
      });
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 1, "a.mp3");
    const first = completeUpload(db, owner, id);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "CONFLICT" });
    release();
    await expect(first).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("a meeting already past upload takes no more parts → CONFLICT", async () => {
    const id = await newMeeting();
    await db.update(meeting).set({ status: "queued" }).where(eq(meeting.id, id));
    await expect(put(id, Buffer.from("x"), 0, 1, "a.mp3")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe.skipIf(!FFMPEG)("meeting upload (real ffmpeg)", () => {
  beforeAll(() => {
    if (FFMPEG) process.env.FFMPEG_PATH = FFMPEG;
  });

  it("assembles parts in index order and converts m4a", async () => {
    const src = path.join(work, "s.m4a");
    ff(["-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "aac", src]);
    const parts = await split(src, 3);
    const id = await newMeeting();
    // out of order and one part sent twice
    await put(id, parts[2], 2, 3);
    await put(id, parts[0], 0, 3);
    await put(id, parts[1], 1, 3);
    await put(id, parts[1], 1, 3);
    expect((await listUploadParts(db, owner, id)).received).toEqual([0, 1, 2]);

    const r = await completeUpload(db, owner, id);
    expect(r.durationMs).toBeGreaterThan(2500);
    expect(r.durationMs).toBeLessThan(3600);

    const wav = await fs.readFile(path.join(meetingDir(id), "audio.wav"));
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(16000); // sample rate
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt16LE(34)).toBe(16); // s16
    const m = await row(id);
    expect(m.status).toBe("queued");
    expect(m.durationMs).toBe(r.durationMs);
    expect(finished).toEqual([id]);
    // parts are gone after a successful convert
    expect(await fs.readdir(meetingDir(id))).toEqual(["audio.wav"]);
  });

  it("rejects non-audio", async () => {
    const id = await newMeeting();
    await put(id, Buffer.from("this is definitely not audio data".repeat(50)), 0, 1, "fake.mp3");
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "VALIDATION", message: "음성이 없는 파일이에요" });
    expect((await row(id)).status).toBe("ready");
    expect(finished).toEqual([]);
  });

  it("rejects a video without an audio stream", async () => {
    const src = path.join(work, "v.mp4");
    ff(["-f", "lavfi", "-i", "color=c=black:s=64x64:d=1", "-an", "-c:v", "mpeg4", src]);
    const id = await newMeeting();
    await put(id, await fs.readFile(src), 0, 1, "v.mp4");
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ message: "음성이 없는 파일이에요" });
  });

  it("converts a silent (anullsrc) wav", async () => {
    const src = path.join(work, "n.wav");
    ff(["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "2", src]);
    const id = await newMeeting();
    await put(id, await fs.readFile(src), 0, 1, "n.wav");
    const r = await completeUpload(db, owner, id);
    expect(r.durationMs).toBeGreaterThan(1500);
    expect((await row(id)).status).toBe("queued");
  });
});
