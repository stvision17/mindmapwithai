import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/** PCM16LE, 16 kHz, mono: 32 000 bytes per second. */
export const BYTES_PER_SEC = 32_000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SEQ = 10_000_000;

/** Root folder for meeting audio (gitignored `runtime/meetings` unless MEETING_DIR says otherwise). Read per call. */
export function meetingRoot(): string {
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), process.env.MEETING_DIR || "runtime/meetings");
}

export function meetingDir(id: string): string {
  if (!ID.test(id)) throw new Error("invalid meeting id");
  return path.join(meetingRoot(), id);
}

const chunkDir = (id: string) => path.join(meetingDir(id), "chunks");
const validSeq = (seq: number) => Number.isInteger(seq) && seq >= 0 && seq <= MAX_SEQ;
const isNotFound = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

/** Removes `*.tmp` leftovers (a crash between write and rename) from the meeting folder and its chunks. */
async function sweepTmp(dir: string): Promise<void> {
  for (const d of [dir, path.join(dir, "chunks")]) {
    let names: string[];
    try {
      names = await fs.readdir(d);
    } catch (e) {
      if (isNotFound(e)) continue;
      throw e;
    }
    for (const n of names) if (n.endsWith(".tmp")) await fs.rm(path.join(d, n), { force: true }).catch(() => {});
  }
}

/**
 * Writes chunks/<seq>.pcm. When that seq is already stored nothing is written: "same" if the stored bytes
 * are identical (a resend), "conflict" if they differ (another device reused the seq — never ack it).
 */
export type StoreResult = "stored" | "same" | "conflict";

export async function storeChunk(id: string, seq: number, pcm: Buffer): Promise<StoreResult> {
  if (!validSeq(seq)) throw new Error("invalid seq");
  const dir = chunkDir(id);
  const target = path.join(dir, `${seq}.pcm`);
  try {
    const have = await fs.readFile(target);
    return have.equals(pcm) ? "same" : "conflict";
  } catch (e) {
    if (!isNotFound(e)) throw e; // e.g. EBUSY / EPERM: not acked, the client resends
  }
  await fs.mkdir(dir, { recursive: true });
  // write-then-rename so a crash never leaves a half chunk under the final name
  const tmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, pcm);
  try {
    await fs.rename(tmp, target);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
  return "stored";
}

/** Sequence numbers of the stored chunks, ascending. */
export async function storedSeqs(id: string): Promise<number[]> {
  let names: string[];
  try {
    names = await fs.readdir(chunkDir(id));
  } catch (e) {
    if (isNotFound(e)) return [];
    throw e;
  }
  return names
    .map((n) => /^(\d+)\.pcm$/.exec(n)?.[1])
    .filter((x): x is string => !!x)
    .map(Number)
    .sort((a, b) => a - b);
}

function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16); // fmt chunk size
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(16_000, 24);
  h.writeUInt32LE(BYTES_PER_SEC, 28);
  h.writeUInt16LE(2, 32); // block align
  h.writeUInt16LE(16, 34); // bits per sample
  h.write("data", 36, "ascii");
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/**
 * Concatenates chunks/0..lastSeq.pcm into audio.wav (16 kHz mono PCM16); a missing seq becomes 1 s of
 * silence and is listed in `missing`. Written to a temp file first, then renamed over audio.wav.
 */
export async function assembleWav(
  id: string,
  lastSeq: number,
): Promise<{ path: string; durationMs: number; missing: number[] }> {
  const dir = meetingDir(id);
  await fs.mkdir(dir, { recursive: true });
  await sweepTmp(dir);
  const out = path.join(dir, "audio.wav");
  const tmp = `${out}.${randomBytes(4).toString("hex")}.tmp`;
  const missing: number[] = [];
  const silence = Buffer.alloc(BYTES_PER_SEC);
  let bytes = 0;
  const fh = await fs.open(tmp, "w");
  try {
    await fh.write(wavHeader(0), 0, 44, 0);
    for (let seq = 0; seq <= lastSeq; seq++) {
      let b: Buffer;
      try {
        b = await fs.readFile(path.join(dir, "chunks", `${seq}.pcm`));
        if (b.length % 2) b = Buffer.concat([b, Buffer.alloc(1)]);
      } catch (e) {
        // only a chunk that does not exist is a gap; EBUSY/EPERM/… fail the assembly so it is retried
        if (!isNotFound(e)) throw e;
        missing.push(seq);
        b = silence;
      }
      await fh.write(b, 0, b.length, 44 + bytes);
      bytes += b.length;
    }
    await fh.write(wavHeader(bytes), 0, 44, 0);
    await fh.close();
    await fs.rename(tmp, out);
  } catch (e) {
    await fh.close().catch(() => {});
    await fs.rm(tmp, { force: true });
    throw e;
  }
  return { path: out, durationMs: Math.round(bytes / (BYTES_PER_SEC / 1000)), missing };
}
