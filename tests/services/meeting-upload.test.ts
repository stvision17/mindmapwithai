import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { map, meeting, projectMember } from "@/server/db/schema";
import { createMap, restoreMap, softDeleteMap } from "@/server/services/maps";
import { createMeeting } from "@/server/meetings/service";
import { isBadInput, meetingDir, sweepUploadLeftovers } from "@/server/meetings/files";
import {
  completeUpload, listUploadParts, MAX_CONVERTS, putUploadPart, sweepAbandonedUploads, UPLOAD_ABANDON_MS,
  UPLOAD_PART_MAX_BYTES, USER_UPLOADING_MESSAGE,
} from "@/server/meetings/upload";
import { deleteMeeting } from "@/server/meetings/service";
import { setSetting } from "@/server/services/settings";
import { createTestDb } from "../helpers/testDb";
import { createProjectFor, createUser } from "../helpers/fixtures";

// probeAudio is the real ffprobe except where a test overrides it
const probeOverride = vi.hoisted(() => ({ fn: null as null | (() => Promise<{ durationMs: number; hasAudio: boolean }>) }));
vi.mock("@/server/meetings/files", async (orig) => {
  const actual = await orig<typeof import("@/server/meetings/files")>();
  return {
    ...actual,
    probeAudio: (p: string, ext: string) => (probeOverride.fn ? probeOverride.fn() : actual.probeAudio(p, ext)),
  };
});

/** FFMPEG_PATH when it runs, else `ffmpeg` on PATH; null (tests skipped, and said so) when neither does. */
function findFfmpeg(): string | null {
  const cands = [process.env.FFMPEG_PATH, "ffmpeg"].filter((x): x is string => !!x);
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
if (!FFMPEG) console.warn("[meeting-upload.test] no runnable ffmpeg (FFMPEG_PATH or PATH): the real-ffmpeg tests are SKIPPED");
const ORIGINAL_FFMPEG_PATH = process.env.FFMPEG_PATH;

const MTIME = 1_700_000_000_000;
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
/** `size` is the whole file's size (parts of one file all carry it); the default fits tests that never complete. */
const q = (total: number, name: string, size = 1000) => ({ total, name, size, lastModified: MTIME });
const put = (id: string, b: Buffer, index: number, total: number, name = "a.m4a", u = owner, size = 1000) =>
  putUploadPart(db, u, id, { ...q(total, name, size), index }, body(b), b.length);
const received = async (id: string, total: number, name: string, size = 1000) =>
  (await listUploadParts(db, owner, id, q(total, name, size))).received;
/** Uploads a whole file as one part and completes it. */
const uploadWhole = async (id: string, file: string, name: string) => {
  const b = await fs.readFile(file);
  await put(id, b, 0, 1, name, owner, b.length);
  return completeUpload(db, owner, id);
};

function ff(args: string[]) {
  execFileSync(FFMPEG!, ["-y", "-v", "error", ...args], { stdio: "ignore" });
}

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
  if (ORIGINAL_FFMPEG_PATH === undefined) delete process.env.FFMPEG_PATH;
  else process.env.FFMPEG_PATH = ORIGINAL_FFMPEG_PATH;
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
  });

  it("viewer cannot upload", async () => {
    const id = await newMeeting();
    await expect(put(id, Buffer.from("x"), 0, 1, "a.mp3", viewer)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(listUploadParts(db, viewer, id, q(1, "a.mp3"))).rejects.toMatchObject({ code: "FORBIDDEN" });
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
    expect(await received(id, 4, "a.mp3")).toEqual([0, 2]);
    expect((await row(id)).status).toBe("uploading");
    await put(id, Buffer.from("cc"), 0, 4, "a.mp3"); // a resent part replaces the old one
    expect(await received(id, 4, "a.mp3")).toEqual([0, 2]);
  });

  it("parts of another file are never spliced in: other size, name or lastModified restarts", async () => {
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 4, "a.mp3");
    await put(id, Buffer.from("aa"), 1, 4, "a.mp3");
    // the resume check for a different file (same name, other size) sees nothing and deletes nothing
    expect(await received(id, 4, "a.mp3", 2000)).toEqual([]);
    expect(await received(id, 4, "a.mp3")).toEqual([0, 1]);
    expect((await listUploadParts(db, owner, id, { ...q(4, "a.mp3"), lastModified: MTIME + 1 })).received).toEqual([]);
    // a part of that other file discards the old parts
    await put(id, Buffer.from("zz"), 3, 4, "a.mp3", owner, 2000);
    expect(await received(id, 4, "a.mp3", 2000)).toEqual([3]);
    expect(await received(id, 4, "a.mp3")).toEqual([]);
    // same size, other lastModified: also another file
    const other = { ...q(4, "a.mp3", 2000), lastModified: MTIME + 5 };
    await putUploadPart(db, owner, id, { ...other, index: 0 }, body(Buffer.from("yy")), 2);
    expect((await listUploadParts(db, owner, id, other)).received).toEqual([0]);
    expect(await received(id, 4, "a.mp3", 2000)).toEqual([]);
  });

  it("validates index, total, size and the part size", async () => {
    const id = await newMeeting();
    await expect(put(id, Buffer.from("x"), -1, 2, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(put(id, Buffer.from("x"), Number.NaN, 2, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(put(id, Buffer.from("x"), 2, 2, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(put(id, Buffer.from("x"), 0, 0, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    // 1 GiB / 5 MiB = 205 parts (+1 spare)
    await expect(put(id, Buffer.from("x"), 0, 207, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(put(id, Buffer.from("x"), 0, 2, "a.mp3", owner, Number.NaN)).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(put(id, Buffer.from("x"), 0, 2, "a.mp3", owner, 2 * 1024 ** 3)).rejects.toMatchObject({ code: "TOO_LARGE" });
    await expect(put(id, Buffer.alloc(UPLOAD_PART_MAX_BYTES + 1), 0, 2, "a.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    // a body shorter or longer than its Content-Length (proxy truncation / aborted request) is not stored
    await expect(
      putUploadPart(db, owner, id, { ...q(2, "a.mp3"), index: 0 }, body(Buffer.from("abc")), 10),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      putUploadPart(db, owner, id, { ...q(2, "a.mp3"), index: 0 }, body(Buffer.from("abc")), null),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect(await received(id, 2, "a.mp3")).toEqual([]);
    const left = await fs.readdir(path.join(meetingDir(id), "upload")).catch(() => []);
    expect(left.filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("cumulative bytes over uploadMaxBytes → TOO_LARGE and the partial file is removed", async () => {
    await setSetting(db, "meeting.uploadMaxBytes", 1024 * 1024);
    const id = await newMeeting();
    const half = Buffer.alloc(700 * 1024, 1);
    await put(id, half, 0, 2, "a.mp3", owner, 1024 * 1024);
    await expect(put(id, half, 1, 2, "a.mp3", owner, 1024 * 1024)).rejects.toMatchObject({
      code: "TOO_LARGE", message: "파일이 너무 커요 (최대 1MB)",
    });
    expect(await received(id, 2, "a.mp3", 1024 * 1024)).toEqual([0]);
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
    await expect(putUploadPart(db, owner, id, { ...q(1, "a.mp3"), index: 0 }, stream, 100)).rejects.toBeTruthy();
    expect(await received(id, 1, "a.mp3")).toEqual([]);
    const left = await fs.readdir(path.join(meetingDir(id), "upload")).catch(() => []);
    expect(left.filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("complete with missing parts → VALIDATION, parts kept", async () => {
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 2, "a.mp3", owner, 4);
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await row(id)).status).toBe("uploading");
    expect(await received(id, 2, "a.mp3", 4)).toEqual([0]);
  });

  it("no audio stream → VALIDATION and the meeting is reset", async () => {
    probeOverride.fn = async () => ({ durationMs: 5000, hasAudio: false });
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 1, "a.mp4", owner, 2);
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "VALIDATION", message: "음성이 없는 파일이에요" });
    expect((await row(id)).status).toBe("ready");
    expect(await received(id, 1, "a.mp4", 2)).toEqual([]);
  });

  it("a second complete while one runs → CONFLICT, and a part sent meanwhile → CONFLICT", async () => {
    let release!: () => void;
    probeOverride.fn = () =>
      new Promise((r) => {
        release = () => r({ durationMs: 5000, hasAudio: false });
      });
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 1, "a.mp3", owner, 2);
    const first = completeUpload(db, owner, id);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(put(id, Buffer.from("aa"), 0, 1, "a.mp3", owner, 2)).rejects.toMatchObject({ code: "CONFLICT" });
    release();
    await expect(first).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("a meeting already past upload takes no more parts → CONFLICT", async () => {
    const id = await newMeeting();
    await db.update(meeting).set({ status: "queued" }).where(eq(meeting.id, id));
    await expect(put(id, Buffer.from("x"), 0, 1, "a.mp3")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("a missing conversion tool is a 503 that keeps the parts (not a bad file)", async () => {
    process.env.FFMPEG_PATH = path.join(work, "nope", "ffmpeg.exe");
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 1, "a.mp3", owner, 2);
    const err = await completeUpload(db, owner, id).catch((e) => e);
    expect(err).toMatchObject({ code: "STT_UNAVAILABLE", message: "변환 도구를 사용할 수 없어요" });
    expect((await row(id)).status).toBe("uploading");
    expect(await received(id, 1, "a.mp3", 2)).toEqual([0]);
  });

  it("only a clean non-zero exit counts as a bad file", () => {
    expect(isBadInput({ code: 1, stderr: "Invalid data found when processing input" })).toBe(true);
    expect(isBadInput({ code: 1, killed: true, signal: "SIGTERM", stderr: "" })).toBe(false); // timeout
    expect(isBadInput({ code: null, killed: true, signal: "SIGTERM" })).toBe(false);
    expect(isBadInput({ code: "ENOENT" })).toBe(false); // spawn error
    expect(isBadInput({ code: "EBUSY" })).toBe(false);
    expect(isBadInput({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })).toBe(false);
    expect(isBadInput({ code: 1, stderr: "av_interleaved_write_frame(): No space left on device" })).toBe(false); // ENOSPC
    expect(isBadInput({ code: 1, stderr: "Error opening output: Permission denied" })).toBe(false);
  });

  it("a part of another file arriving while one streams never splices: the slower one is refused", async () => {
    const id = await newMeeting();
    let feed!: (b: Uint8Array | null) => void;
    const slow = new ReadableStream<Uint8Array>({
      start(c) {
        feed = (b) => (b ? c.enqueue(b) : c.close());
      },
    });
    const a = putUploadPart(db, owner, id, { ...q(1, "a.mp3", 4), index: 0 }, slow, 4);
    await vi.waitFor(() => expect(feed).toBeTypeOf("function"));
    feed(new Uint8Array([1, 1]));
    await new Promise((r) => setTimeout(r, 30));
    // meanwhile the same meeting gets part 0 of another file
    await put(id, Buffer.from([2, 2, 2, 2]), 0, 1, "b.mp3", owner, 4);
    feed(new Uint8Array([1, 1]));
    feed(null);
    await expect(a).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await received(id, 1, "b.mp3", 4)).toEqual([0]);
    expect(await received(id, 1, "a.mp3", 4)).toEqual([]);
    expect([...(await fs.readFile(path.join(meetingDir(id), "upload", "0.part")))]).toEqual([2, 2, 2, 2]);
    const left = await fs.readdir(meetingDir(id));
    expect(left.filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("one user's unfinished uploads together are capped (twice uploadMaxBytes)", async () => {
    await setSetting(db, "meeting.uploadMaxBytes", 1024 * 1024);
    const big = Buffer.alloc(1000 * 1024, 1);
    const a = await newMeeting();
    const b = await newMeeting();
    const c = await newMeeting();
    await put(a, big, 0, 1, "a.mp3", owner, big.length);
    await put(b, big, 0, 1, "b.mp3", owner, big.length);
    await expect(put(c, big, 0, 1, "c.mp3", owner, big.length)).rejects.toMatchObject({
      code: "TOO_LARGE", message: USER_UPLOADING_MESSAGE,
    });
    expect(await received(c, 1, "c.mp3", big.length)).toEqual([]);
    // finishing or deleting one frees room
    await deleteMeeting(db, owner, b);
    await put(c, big, 0, 1, "c.mp3", owner, big.length);
  });

  it("abandoned upload parts are swept after a day; fresh ones are kept", async () => {
    const old = await newMeeting();
    const fresh = await newMeeting();
    await put(old, Buffer.from("aa"), 0, 2, "a.mp3", owner, 4);
    await put(fresh, Buffer.from("aa"), 0, 2, "a.mp3", owner, 4);
    const t = new Date(Date.now() - UPLOAD_ABANDON_MS - 60_000);
    for (const n of await fs.readdir(path.join(meetingDir(old), "upload"))) {
      await fs.utimes(path.join(meetingDir(old), "upload", n), t, t);
    }
    await sweepAbandonedUploads(db);
    expect(await received(old, 2, "a.mp3", 4)).toEqual([]);
    expect((await row(old)).status).toBe("ready");
    expect(await received(fresh, 2, "a.mp3", 4)).toEqual([0]);
    expect((await row(fresh)).status).toBe("uploading");
  });

  it("the sweep keeps the files of a meeting hidden with its map until the map is purged", async () => {
    const id = await newMeeting();
    const m = await createMap(db, owner.id, { projectId, title: "회의 맵", templateKey: "blank" });
    await db.update(meeting).set({ mapId: m.id }).where(eq(meeting.id, id));
    await put(id, Buffer.from("aa"), 0, 2, "a.mp3", owner, 4);
    await softDeleteMap(db, owner.id, m.id);
    await sweepAbandonedUploads(db);
    expect(await fs.stat(meetingDir(id)).catch(() => null)).not.toBeNull();
    // restored, then a double delete (the second is a no-op): the stamps still match, the files stay
    await restoreMap(db, owner.id, m.id);
    await sweepAbandonedUploads(db);
    expect(await fs.stat(meetingDir(id)).catch(() => null)).not.toBeNull();
    await Promise.all([softDeleteMap(db, owner.id, m.id), softDeleteMap(db, owner.id, m.id).catch(() => null)]);
    await sweepAbandonedUploads(db);
    expect(await fs.stat(meetingDir(id)).catch(() => null)).not.toBeNull();
    // purged (mapId nulled): a folder left behind is the sweep's again
    await db.delete(map).where(eq(map.id, m.id));
    await sweepAbandonedUploads(db);
    expect(await fs.stat(meetingDir(id)).catch(() => null)).toBeNull();
  });

  it("deleting a meeting removes its files", async () => {
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 2, "a.mp3", owner, 4);
    await deleteMeeting(db, owner, id);
    expect(await fs.stat(meetingDir(id)).catch(() => null)).toBeNull();
  });

  it(`at most ${2} conversions run at once across meetings`, async () => {
    expect(MAX_CONVERTS).toBe(2);
    let active = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    probeOverride.fn = () =>
      new Promise((r) => {
        active += 1;
        peak = Math.max(peak, active);
        releases.push(() => {
          active -= 1;
          r({ durationMs: 5000, hasAudio: false });
        });
      });
    const ids = [await newMeeting(), await newMeeting(), await newMeeting()];
    for (const id of ids) await put(id, Buffer.from("aa"), 0, 1, "a.mp3", owner, 2);
    const runs = ids.map((id) => completeUpload(db, owner, id).catch((e) => e));
    await vi.waitFor(() => expect(releases.length).toBe(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(releases.length).toBe(2);
    while (releases.length) releases.shift()!();
    await vi.waitFor(() => expect(releases.length).toBe(1));
    releases.shift()!();
    for (const e of await Promise.all(runs)) expect(e).toMatchObject({ code: "VALIDATION" });
    expect(peak).toBe(2);
  });

  it("startup cleanup keeps a part temp file younger than 10 minutes (it may still be streaming)", async () => {
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 2, "a.mp3", owner, 4);
    const young = path.join(meetingDir(id), "upload-1.abcd.tmp");
    const old = path.join(meetingDir(id), "upload-1.ef01.tmp");
    await fs.writeFile(young, "x");
    await fs.writeFile(old, "x");
    const t = new Date(Date.now() - 11 * 60_000);
    await fs.utimes(old, t, t);
    await fs.mkdir(path.join(dir, "not a meeting id"), { recursive: true });
    await sweepUploadLeftovers();
    await sweepAbandonedUploads(db); // a foreign folder name is ignored
    expect((await fs.readdir(meetingDir(id))).sort()).toEqual(["upload", "upload-1.abcd.tmp"]);
  });

  it("startup cleanup removes assembled sources and temp files but keeps parts", async () => {
    const id = await newMeeting();
    await put(id, Buffer.from("aa"), 0, 2, "a.mp3", owner, 4);
    const up = path.join(meetingDir(id), "upload");
    await fs.writeFile(path.join(up, "source.mp3"), "x");
    await fs.writeFile(path.join(up, "source.mp3.ab12.tmp"), "x");
    await fs.writeFile(path.join(meetingDir(id), "audio.123.tmp"), "x");
    await sweepUploadLeftovers();
    expect((await fs.readdir(up)).sort()).toEqual(["0.part", "meta.json"]);
    expect(await fs.readdir(meetingDir(id))).toEqual(["upload"]);
  });
});

describe.skipIf(!FFMPEG)("meeting upload (real ffmpeg)", () => {
  it("assembles parts in index order and converts m4a", async () => {
    const src = path.join(work, "s.m4a");
    ff(["-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "aac", src]);
    const parts = await split(src, 3);
    const size = (await fs.stat(src)).size;
    const id = await newMeeting();
    // out of order and one part sent twice
    await put(id, parts[2], 2, 3, "a.m4a", owner, size);
    await put(id, parts[0], 0, 3, "a.m4a", owner, size);
    await put(id, parts[1], 1, 3, "a.m4a", owner, size);
    await put(id, parts[1], 1, 3, "a.m4a", owner, size);
    expect(await received(id, 3, "a.m4a", size)).toEqual([0, 1, 2]);

    const r = await completeUpload(db, owner, id);
    expect(r.durationMs).toBeGreaterThan(2500);
    expect(r.durationMs).toBeLessThan(3600);

    const wav = await fs.readFile(path.join(meetingDir(id), "audio.wav"));
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt16LE(34)).toBe(16);
    const m = await row(id);
    expect(m.status).toBe("queued");
    expect(m.durationMs).toBe(r.durationMs);
    expect(finished).toEqual([id]);
    expect(await fs.readdir(meetingDir(id))).toEqual(["audio.wav"]);
  });

  it("rejects non-audio", async () => {
    const id = await newMeeting();
    const junk = Buffer.from("this is definitely not audio data".repeat(50));
    await put(id, junk, 0, 1, "fake.mp3", owner, junk.length);
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "VALIDATION", message: "음성이 없는 파일이에요" });
    expect((await row(id)).status).toBe("ready");
    expect(finished).toEqual([]);
  });

  it("an HLS playlist renamed .mp3 is rejected and nothing it points at is read", async () => {
    // another meeting's audio, which the playlist tries to pull in
    const other = path.join(work, "other.wav");
    ff(["-f", "lavfi", "-i", "sine=frequency=300:duration=2", "-ar", "16000", "-ac", "1", other]);
    const url = other.replace(/\\/g, "/");
    const playlist = Buffer.from(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nfile:///${url}\n#EXT-X-ENDLIST\n`);
    const id = await newMeeting();
    await put(id, playlist, 0, 1, "evil.mp3", owner, playlist.length);
    await expect(completeUpload(db, owner, id)).rejects.toMatchObject({ code: "VALIDATION", message: "음성이 없는 파일이에요" });
    expect(existsSync(path.join(meetingDir(id), "audio.wav"))).toBe(false);
    expect(finished).toEqual([]);
    expect((await row(id)).status).toBe("ready");
  });

  it("a wav named .mp3 is rejected too (the container must match the extension)", async () => {
    const w = path.join(work, "w.wav");
    ff(["-f", "lavfi", "-i", "sine=frequency=300:duration=2", w]);
    const id = await newMeeting();
    await expect(uploadWhole(id, w, "w.mp3")).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await row(id)).status).toBe("ready");
  });

  it("rejects a video without an audio stream", async () => {
    const src = path.join(work, "v.mp4");
    ff(["-f", "lavfi", "-i", "color=c=black:s=64x64:d=1", "-an", "-c:v", "mpeg4", src]);
    const id = await newMeeting();
    await expect(uploadWhole(id, src, "v.mp4")).rejects.toMatchObject({ message: "음성이 없는 파일이에요" });
  });

  it("a file with an audio stream but no samples → 음성이 없는 파일이에요 (WAV header is exactly 44 bytes)", async () => {
    const src = path.join(work, "empty.wav");
    ff(["-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "0", "-bitexact", src]);
    const id = await newMeeting();
    await expect(uploadWhole(id, src, "empty.wav")).rejects.toMatchObject({ message: "음성이 없는 파일이에요" });
    expect((await row(id)).status).toBe("ready");
  });

  it("converts a silent (anullsrc) wav", async () => {
    const src = path.join(work, "n.wav");
    ff(["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "2", src]);
    const id = await newMeeting();
    const r = await uploadWhole(id, src, "n.wav");
    expect(r.durationMs).toBeGreaterThan(1500);
    expect((await row(id)).status).toBe("queued");
  });

  it("the length is measured on the converted audio, not read from the header", async () => {
    // the probe (container header) claims 1 s; the file holds 4 s
    probeOverride.fn = async () => ({ durationMs: 1000, hasAudio: true });
    const src = path.join(work, "f.wav");
    ff(["-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "4", src]);
    const id = await newMeeting();
    const r = await uploadWhole(id, src, "f.wav");
    expect(r.durationMs).toBeGreaterThan(3900);
    expect(r.durationMs).toBeLessThan(4100);
    expect((await row(id)).durationMs).toBe(r.durationMs);
  });

  it("over uploadMaxMinutes (measured) → VALIDATION; the file and parts are removed", async () => {
    await setSetting(db, "meeting.uploadMaxMinutes", 1);
    const src = path.join(work, "long.wav");
    ff(["-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "75", src]);
    const id = await newMeeting();
    await expect(uploadWhole(id, src, "long.wav")).rejects.toMatchObject({
      code: "VALIDATION", message: "1분이 넘는 파일은 올릴 수 없어요",
    });
    expect((await row(id)).status).toBe("ready");
    expect(finished).toEqual([]);
    expect(await fs.readdir(meetingDir(id))).toEqual([]);
  });

  it("monthly minutes exceeded → MEETING_LIMIT", async () => {
    await setSetting(db, "meeting.monthlyMinutesPerUser", 1);
    const src = path.join(work, "m.wav");
    ff(["-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "75", src]);
    const id = await newMeeting();
    await expect(uploadWhole(id, src, "m.wav")).rejects.toMatchObject({ code: "MEETING_LIMIT" });
    expect((await row(id)).status).toBe("ready");
  });
});
