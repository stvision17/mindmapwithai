import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_SLICE_MS, readWavSlice } from "@/server/meetings/files";
import { GET as audioGET } from "@/app/api/meetings/[id]/audio/route";
import { POST as warmPOST } from "@/app/api/meetings/warm/route";

let dir: string;
const saved = { dir: process.env.MEETING_DIR, fake: process.env.STT_FAKE, on: process.env.MEETINGS_ENABLED };

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "slice-"));
  process.env.MEETING_DIR = dir;
});
afterEach(async () => {
  for (const [k, v] of [["MEETING_DIR", saved.dir], ["STT_FAKE", saved.fake], ["MEETINGS_ENABLED", saved.on]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fs.rm(dir, { recursive: true, force: true });
});

/** 16 kHz mono PCM16 WAV whose sample i is (i % 30000); `extra` adds a LIST chunk before `data`, like ffmpeg. */
async function writeWav(id: string, sec: number, extra = false) {
  const n = 16_000 * sec;
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(i % 30000, i * 2);
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0);
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(16_000, 12);
  fmt.writeUInt32LE(32_000, 16);
  fmt.writeUInt16LE(2, 20);
  fmt.writeUInt16LE(16, 22);
  const list = Buffer.from("LIST\x06\x00\x00\x00INFOab", "latin1");
  const data = Buffer.alloc(8);
  data.write("data", 0);
  data.writeUInt32LE(pcm.length, 4);
  const body = Buffer.concat([Buffer.from("WAVE"), fmt, ...(extra ? [list] : []), data, pcm]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0);
  riff.writeUInt32LE(body.length, 4);
  await fs.mkdir(path.join(dir, id), { recursive: true });
  await fs.writeFile(path.join(dir, id, "audio.wav"), Buffer.concat([riff, body]));
}

describe("readWavSlice", () => {
  it("cuts [startMs, endMs) as a 44-byte-header WAV, past an ffmpeg LIST chunk", async () => {
    await writeWav("m1", 3, true);
    const wav = (await readWavSlice("m1", 1000, 1500))!;
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(40)).toBe(16_000); // 0.5 s × 32 000 B/s
    expect(wav.length).toBe(44 + 16_000);
    // first sample of the slice is sample 16 000 of the file
    expect(wav.readInt16LE(44)).toBe(16_000 % 30000);
  });

  it("clamps to the file end and to MAX_SLICE_MS; no audio or an empty range gives null", async () => {
    await writeWav("m2", 12);
    expect((await readWavSlice("m2", 11_000, 20_000))!.readUInt32LE(40)).toBe(32_000);
    expect((await readWavSlice("m2", 0, 60_000))!.readUInt32LE(40)).toBe((MAX_SLICE_MS / 1000) * 32_000);
    expect(await readWavSlice("m2", 13_000, 14_000)).toBeNull();
    expect(await readWavSlice("none", 0, 1000)).toBeNull();
  });
});

describe("audio and warm routes ship dark", () => {
  it("answer 404 while meetings are off, before looking at the session", async () => {
    delete process.env.STT_FAKE;
    delete process.env.MEETINGS_ENABLED;
    const r1 = await audioGET(new Request("http://localhost/api/meetings/m1/audio?startMs=0&endMs=3000"), { params: Promise.resolve({ id: "m1" }) });
    const r2 = await warmPOST(new Request("http://localhost/api/meetings/warm", { method: "POST" }));
    expect(r1.status).toBe(404);
    expect(r2.status).toBe(404);
  });
});
