import { execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { AppError } from "@/server/errors";
import { tooLargeMessage } from "@/lib/meetings/limits";

/** PCM16LE, 16 kHz, mono: 32 000 bytes per second. */
export const BYTES_PER_SEC = 32_000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Meeting folder names are meeting ids. */
export const isMeetingId = (s: string) => ID.test(s);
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

// ── recording file upload ─────────────────────────────────────────────────────────────────

/** Extensions accepted for an uploaded recording. */
export const UPLOAD_EXTENSIONS = ["mp3", "m4a", "wav", "webm", "ogg", "flac", "mp4", "mov"] as const;
export const UPLOAD_FORMAT_MESSAGE = "지원하지 않는 형식이에요 (mp3, m4a, wav, webm, ogg, flac, mp4, mov)";

const uploadDir = (id: string) => path.join(meetingDir(id), "upload");
const partPath = (id: string, index: number) => path.join(uploadDir(id), `${index}.part`);

/** Lower-case extension of an allowed recording name, or null. */
export function uploadExtension(name: string): string | null {
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(typeof name === "string" ? name : "")?.[1]?.toLowerCase();
  return ext && (UPLOAD_EXTENSIONS as readonly string[]).includes(ext) ? ext : null;
}

/** What identifies one file being uploaded; a part from a different file must never be spliced into it. */
export type UploadMeta = {
  ext: string; total: number; size: number; name: string; lastModified: number;
  /** User who sent the parts (per-user cap on unfinished uploads); not part of the file's identity. */
  uploader?: string;
};

export const sameUpload = (a: UploadMeta, b: UploadMeta) =>
  a.ext === b.ext && a.total === b.total && a.size === b.size && a.name === b.name && a.lastModified === b.lastModified;

export async function readUploadMeta(id: string): Promise<UploadMeta | null> {
  try {
    const m = JSON.parse(await fs.readFile(path.join(uploadDir(id), "meta.json"), "utf8")) as Partial<UploadMeta>;
    const ok =
      typeof m.ext === "string" && typeof m.name === "string" &&
      Number.isInteger(m.total) && Number.isInteger(m.size) && Number.isInteger(m.lastModified);
    return ok ? (m as UploadMeta) : null;
  } catch (e) {
    if (isNotFound(e) || e instanceof SyntaxError) return null;
    throw e;
  }
}

/** Stored parts (index, bytes), ascending. */
export async function uploadParts(id: string): Promise<{ index: number; size: number }[]> {
  let names: string[];
  try {
    names = await fs.readdir(uploadDir(id));
  } catch (e) {
    if (isNotFound(e)) return [];
    throw e;
  }
  const out: { index: number; size: number }[] = [];
  for (const n of names) {
    const m = /^(\d+)\.part$/.exec(n);
    if (!m) continue;
    try {
      out.push({ index: Number(m[1]), size: (await fs.stat(path.join(uploadDir(id), n))).size });
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Removes every uploaded part (and the assembled source). */
export async function clearUpload(id: string): Promise<void> {
  await fs.rm(uploadDir(id), { recursive: true, force: true });
}

declare global {
  var __meetingUploadLocks: Map<string, Promise<unknown>> | undefined;
}

/**
 * Runs `fn` alone for this meeting's upload folder (meta read / clear / write, part rename, sweep). Shared via
 * globalThis: the upload routes (Next bundle) and the sweeper (server.ts graph) are separate module copies.
 */
export function withUploadLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis.__meetingUploadLocks ??= new Map());
  const prev = locks.get(id) ?? Promise.resolve();
  const p = prev.then(fn, fn);
  const tail = p.catch(() => {});
  locks.set(id, tail);
  void tail.then(() => {
    if (locks.get(id) === tail) locks.delete(id);
  });
  return p;
}

/**
 * Streams one part to upload/<index>.part (via a temp file, so a part is whole or absent). The body is never
 * held in memory. `meta` is (re)written first; a different file (size, name, lastModified, total or extension) discards the old parts.
 * Stops and removes the partial file when the body exceeds `maxPartBytes` (VALIDATION) or the stored parts
 * would exceed `maxTotalBytes` (TOO_LARGE), when it ends short of / past `expectedBytes`, or when it aborts.
 * Meta handling and the final rename run under the meeting's upload lock; the temp file lives next to (not in)
 * the upload folder, so another file's part can clear the folder while this one streams. If that happened, the
 * streamed part belongs to a file that is no longer being uploaded: CONFLICT, nothing is stored.
 */
export async function storeUploadPart(
  id: string,
  index: number,
  meta: UploadMeta,
  body: ReadableStream<Uint8Array>,
  limits: { expectedBytes: number; maxPartBytes: number; maxTotalBytes: number },
): Promise<number> {
  const dir = uploadDir(id);
  const tooLarge = () => new AppError("TOO_LARGE", tooLargeMessage(limits.maxTotalBytes));
  const others = await withUploadLock(id, async () => {
    const old = await readUploadMeta(id);
    if (old && !sameUpload(old, meta)) await clearUpload(id); // another file: start fresh
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(meta));
    return (await uploadParts(id)).filter((p) => p.index !== index).reduce((a, p) => a + p.size, 0);
  });
  if (others + limits.expectedBytes > limits.maxTotalBytes) throw tooLarge();

  const tmp = path.join(meetingDir(id), `upload-${index}.${randomBytes(4).toString("hex")}.tmp`);
  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > limits.maxPartBytes) return cb(new AppError("VALIDATION", "조각이 너무 커요"));
      if (others + bytes > limits.maxTotalBytes) return cb(tooLarge());
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(body as unknown as NodeWebStream), counter, createWriteStream(tmp));
    if (bytes !== limits.expectedBytes) throw new AppError("VALIDATION", "조각이 온전하지 않아요 — 다시 보내 주세요");
    await withUploadLock(id, async () => {
      const cur = await readUploadMeta(id);
      if (!cur || !sameUpload(cur, meta)) throw new AppError("CONFLICT", "다른 파일을 올리고 있어요");
      await fs.rename(tmp, partPath(id, index));
    });
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return bytes;
}

/** Concatenates parts 0..total-1 (streamed) into upload/source.<ext>; a missing part is a VALIDATION error. */
export async function assembleUpload(id: string, total: number, ext: string): Promise<string> {
  const have = new Set((await uploadParts(id)).map((p) => p.index));
  for (let i = 0; i < total; i++) if (!have.has(i)) throw new AppError("VALIDATION", "아직 올라오지 않은 조각이 있어요");
  const out = path.join(uploadDir(id), `source.${ext}`);
  const tmp = `${out}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await pipeline(
      async function* () {
        for (let i = 0; i < total; i++) yield* createReadStream(partPath(id, i), { highWaterMark: 1024 * 1024 });
      },
      createWriteStream(tmp),
    );
    await fs.rename(tmp, out);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return out;
}

function ffmpegPath(): string {
  return process.env.FFMPEG_PATH || "ffmpeg";
}

/** ffprobe lives next to ffmpeg (same folder, `ffmpeg` → `ffprobe` in the file name). */
function ffprobePath(): string {
  const f = ffmpegPath();
  const base = path.basename(f);
  return base.toLowerCase().startsWith("ffmpeg") ? path.join(path.dirname(f), base.replace(/ffmpeg/i, "ffprobe")) : "ffprobe";
}

/**
 * The input demuxer is pinned per extension and `format_name` must match it: ffmpeg never guesses the format
 * from the content (an HLS / concat playlist named .mp3 would otherwise be followed to other files or hosts).
 */
const INPUT_FORMAT: Record<string, { demuxer: string; names: string[] }> = {
  mp3: { demuxer: "mp3", names: ["mp3"] },
  wav: { demuxer: "wav", names: ["wav"] },
  m4a: { demuxer: "mov", names: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"] },
  mp4: { demuxer: "mov", names: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"] },
  mov: { demuxer: "mov", names: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"] },
  webm: { demuxer: "matroska", names: ["matroska", "webm"] },
  ogg: { demuxer: "ogg", names: ["ogg"] },
  flac: { demuxer: "flac", names: ["flac"] },
};

/** Input options for ffprobe/ffmpeg: pinned demuxer, local files only. */
export function inputArgs(ext: string): string[] {
  const f = INPUT_FORMAT[ext];
  if (!f) throw new AppError("VALIDATION", UPLOAD_FORMAT_MESSAGE);
  return ["-protocol_whitelist", "file", "-f", f.demuxer];
}

declare global {
  var __meetingToolChildren: Set<ChildProcess> | undefined;
}
const children = () => (globalThis.__meetingToolChildren ??= new Set());

/** Kills running ffmpeg/ffprobe children (shutdown). */
export function killToolChildren(): void {
  for (const c of children()) c.kill();
}
// routes (Next bundle) and server.ts share the process: one exit hook is enough
if (!(globalThis as { __meetingToolHook?: boolean }).__meetingToolHook) {
  (globalThis as { __meetingToolHook?: boolean }).__meetingToolHook = true;
  process.once("exit", killToolChildren);
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      children().delete(child);
      if (err) return reject(Object.assign(err, { stderr: String(stderr).slice(0, 2000) }));
      resolve(String(stdout));
    });
    children().add(child);
  });
}

const SYSTEM_TROUBLE = /no space left|permission denied|input\/output error|resource temporarily|cannot allocate|device or resource busy|too many open files/i;

/**
 * True only for a clean non-zero exit whose output does not point at the machine (disk full, busy, permissions):
 * the tool read the file and rejected it. Timeouts (killed), signals, spawn errors and system trouble are not
 * the file's fault, so the uploaded parts must survive them.
 */
export function isBadInput(e: unknown): boolean {
  const x = e as { code?: unknown; killed?: boolean; signal?: string | null; stderr?: string };
  if (typeof x?.code !== "number" || x.killed || x.signal) return false;
  return !SYSTEM_TROUBLE.test(x.stderr ?? "");
}

/** The tool could not run or failed for reasons that are not the file's: 503, details only in the log. */
function toolUnavailable(what: string, e: unknown): AppError {
  console.error(`[meeting-upload] ${what} failed`, (e as { stderr?: string }).stderr || e);
  return new AppError("STT_UNAVAILABLE", "변환 도구를 사용할 수 없어요");
}

/** ffprobe with the format pinned: audio stream present (and the container is the one the extension says). */
export async function probeAudio(file: string, ext: string): Promise<{ durationMs: number; hasAudio: boolean }> {
  let out: string;
  try {
    out = await run(
      ffprobePath(),
      ["-v", "error", ...inputArgs(ext), "-print_format", "json", "-show_streams", "-show_format", file],
      120_000,
    );
  } catch (e) {
    if (e instanceof AppError) throw e;
    if (isBadInput(e)) return { durationMs: 0, hasAudio: false };
    throw toolUnavailable("ffprobe", e);
  }
  try {
    const j = JSON.parse(out) as {
      streams?: { codec_type?: string; duration?: string }[];
      format?: { duration?: string; format_name?: string };
    };
    const known = (j.format?.format_name ?? "").split(",").some((n) => INPUT_FORMAT[ext].names.includes(n));
    const hasAudio = known && (j.streams ?? []).some((s) => s.codec_type === "audio");
    // The container's own duration is only a hint (headers can lie); the length that counts is measured on the WAV.
    const sec = Number(j.format?.duration ?? (j.streams ?? []).find((s) => s.codec_type === "audio")?.duration);
    return { durationMs: hasAudio && Number.isFinite(sec) ? Math.round(sec * 1000) : 0, hasAudio };
  } catch {
    return { durationMs: 0, hasAudio: false };
  }
}

/** ffmpeg: any audio/video file → 16 kHz mono PCM16 WAV (video dropped), at most `maxSec` seconds. */
export async function convertToWav(src: string, dest: string, opts: { ext: string; maxSec: number }): Promise<void> {
  try {
    await run(
      ffmpegPath(),
      [
        "-y", "-v", "error", ...inputArgs(opts.ext), "-i", src,
        "-t", String(opts.maxSec), "-vn", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16",
        // -bitexact: no LIST/INFO chunk, so the header is exactly 44 bytes and an empty output measures 0 ms
        "-bitexact", "-f", "wav", dest,
      ],
      60 * 60_000,
    );
  } catch (e) {
    await fs.rm(dest, { force: true }).catch(() => {});
    if (e instanceof AppError) throw e;
    if (isBadInput(e)) {
      console.error("[meeting-upload] ffmpeg rejected the file", (e as { stderr?: string }).stderr);
      throw new AppError("VALIDATION", "이 파일은 변환할 수 없어요");
    }
    throw toolUnavailable("ffmpeg", e);
  }
}

/**
 * Length of a 16 kHz mono PCM16 WAV written by convertToWav: bytes after the `data` chunk header / 32 per ms.
 * The chunks before `data` are walked (ffmpeg may add LIST/INFO), so any header size measures right.
 */
export async function wavDurationMs(file: string): Promise<number> {
  const { size } = await fs.stat(file);
  const fh = await fs.open(file, "r");
  let dataAt: number;
  try {
    dataAt = await wavDataOffset(fh, size);
  } finally {
    await fh.close();
  }
  return Math.max(0, Math.floor((size - dataAt) / (BYTES_PER_SEC / 1000)));
}

/** Byte offset of the samples in a WAV (the chunks before `data` are walked); 44 (or the size) when not found. */
async function wavDataOffset(fh: fs.FileHandle, size: number): Promise<number> {
  const head = Buffer.alloc(Math.min(size, 4096));
  await fh.read(head, 0, head.length, 0);
  if (head.length >= 12 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WAVE") {
    let at = 12;
    while (at + 8 <= head.length) {
      const len = head.readUInt32LE(at + 4);
      if (head.toString("ascii", at, at + 4) === "data") return at + 8;
      at += 8 + len + (len % 2);
    }
  }
  return Math.min(size, 44);
}

/** Longest slice `readWavSlice` returns (a speaker sample in SpeakerNamer is 3 s). */
export const MAX_SLICE_MS = 10_000;

/**
 * A short WAV cut from the meeting's audio.wav (16 kHz mono PCM16): [startMs, endMs) clamped to the file and to
 * MAX_SLICE_MS. Null when there is no audio.wav or the range holds no samples.
 */
export async function readWavSlice(id: string, startMs: number, endMs: number): Promise<Buffer | null> {
  const file = path.join(meetingDir(id), "audio.wav");
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(file, "r");
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
  try {
    const { size } = await fh.stat();
    const dataAt = await wavDataOffset(fh, size);
    const perMs = BYTES_PER_SEC / 1000;
    const from = Math.max(0, Math.floor(startMs)) * perMs;
    const to = Math.min(Math.floor(endMs), Math.floor(startMs) + MAX_SLICE_MS) * perMs;
    const begin = dataAt + from;
    const end = Math.min(size, dataAt + to);
    if (end <= begin) return null;
    const pcm = Buffer.alloc((end - begin) & ~1);
    await fh.read(pcm, 0, pcm.length, begin);
    return Buffer.concat([wavHeader(pcm.length), pcm]);
  } finally {
    await fh.close();
  }
}

declare global {
  var __meetingConvertSlots: { active: number; waiting: (() => void)[] } | undefined;
}

/** Assemble / probe / convert runs that may go at once in the whole process (ffmpeg is CPU and disk heavy). */
export const MAX_CONVERTS = 2;

/** Runs `fn` once one of the MAX_CONVERTS slots is free (FIFO). Shared via globalThis across module copies. */
export async function withConvertSlot<T>(fn: () => Promise<T>): Promise<T> {
  const slots = (globalThis.__meetingConvertSlots ??= { active: 0, waiting: [] });
  if (slots.active >= MAX_CONVERTS) await new Promise<void>((r) => slots.waiting.push(r));
  else slots.active += 1;
  try {
    return await fn();
  } finally {
    const next = slots.waiting.shift();
    if (next) next(); // the slot passes straight to the next waiter
    else slots.active -= 1;
  }
}

/**
 * Restart recovery signal (I-2): audio.wav is older than the recording's chunks. True when the chunk folder
 * changed after audio.wav was written (a chunk was stored; NTFS / ext4 update a folder's mtime when an entry is
 * added), when chunks exist but audio.wav does not, or when the stored lastSeq lies past the assembled length
 * (each seq is 1 s of audio, a hole 1 s of silence, so seqs 0..lastSeq assemble to more than lastSeq s).
 */
export async function audioStale(id: string, lastSeq: number | null, durationMs: number): Promise<boolean> {
  let chunks: number;
  try {
    chunks = (await fs.stat(chunkDir(id))).mtimeMs;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
  let audio: number;
  try {
    audio = (await fs.stat(path.join(meetingDir(id), "audio.wav"))).mtimeMs;
  } catch (e) {
    if (isNotFound(e)) return (await storedSeqs(id)).length > 0;
    throw e;
  }
  return chunks > audio || (lastSeq !== null && durationMs < lastSeq * 1000);
}

/** True when the meeting has an assembled / converted audio.wav. */
export async function hasAssembledAudio(id: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(meetingDir(id), "audio.wav"))).isFile();
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

/**
 * The assembled recording for 「녹음 받기」 as a stream; null when there is none. Streams a private copy (like an STT
 * job), so a download in flight never holds audio.wav open and a re-assembly can still rename over it (Windows EPERM).
 * The copy is removed once the stream closes.
 */
export async function openRecording(id: string): Promise<{ stream: ReadableStream<Uint8Array>; size: number } | null> {
  // each download holds a full copy on disk: a few at a time, whoever asks
  if (recordingDownloads >= MAX_RECORDING_DOWNLOADS) throw new AppError("RATE_LIMITED", "녹음을 받는 사람이 많아요 — 잠시 뒤 다시 받아 주세요");
  recordingDownloads++;
  let copy: string | null = null;
  try {
    copy = await copyForJob(id);
    const { size } = await fs.stat(copy);
    const rs = createReadStream(copy);
    const held = copy;
    rs.on("close", () => {
      recordingDownloads--;
      void removeJobCopy(held);
    });
    return { stream: Readable.toWeb(rs) as ReadableStream<Uint8Array>, size };
  } catch (e) {
    recordingDownloads--;
    if (copy) await removeJobCopy(copy);
    if (isNotFound(e)) return null;
    throw e;
  }
}
const MAX_RECORDING_DOWNLOADS = 2;
let recordingDownloads = 0;

/** Removes the meeting's whole folder (deleted meeting). Retries briefly; a file still held open throws. */
export async function removeMeetingFiles(id: string): Promise<void> {
  await fs.rm(meetingDir(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

/** Bytes of the stored parts of the meeting's current upload. */
export async function uploadBytes(id: string): Promise<number> {
  return (await uploadParts(id)).reduce((a, p) => a + p.size, 0);
}

/** Newest modification time (ms) in the meeting's upload folder, or null when there is none. */
export async function uploadTouchedAt(id: string): Promise<number | null> {
  let names: string[];
  try {
    names = await fs.readdir(uploadDir(id));
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
  let newest: number | null = null;
  for (const n of names) {
    try {
      const t = (await fs.stat(path.join(uploadDir(id), n))).mtimeMs;
      newest = newest === null ? t : Math.max(newest, t);
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
  return newest;
}

const isBusy = (e: unknown) => ["EBUSY", "EPERM", "EACCES"].includes((e as NodeJS.ErrnoException)?.code ?? "");

/**
 * Copies audio.wav to its own `job-<random>.wav` for one STT job: the job never holds audio.wav open, so a
 * re-assembly can rename over audio.wav meanwhile (Windows EPERM). ENOENT when there is no audio.wav.
 */
export async function copyForJob(id: string): Promise<string> {
  const dir = meetingDir(id);
  const dest = path.join(dir, `job-${randomBytes(6).toString("hex")}.wav`);
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.copyFile(path.join(dir, "audio.wav"), dest);
      return dest;
    } catch (e) {
      await fs.rm(dest, { force: true }).catch(() => {});
      if (!isBusy(e) || attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
}

/** Best effort: the STT service may still hold the copy open; the boot sweep removes leftovers. */
export async function removeJobCopy(file: string): Promise<void> {
  await fs.rm(file, { force: true, maxRetries: 3, retryDelay: 200 }).catch((e) =>
    console.warn("[meeting-queue] job copy not removed yet", (e as Error).message),
  );
}

/**
 * Boot: removes assembled sources, conversion / part temp files and STT job copies a crash left behind
 * (parts and meta are kept).
 */
export async function sweepUploadLeftovers(): Promise<void> {
  let ids: string[];
  try {
    ids = await fs.readdir(meetingRoot());
  } catch (e) {
    if (isNotFound(e)) return;
    throw e;
  }
  for (const id of ids) {
    if (!ID.test(id)) continue;
    const dir = path.join(meetingRoot(), id);
    for (const [d, re] of [
      [path.join(dir, "upload"), /^source\.|\.tmp$/],
      // audio.<ms>.tmp is completeUpload's; audio.wav.<hex>.tmp (assembleWav) is left to assembleWav's own sweep
      [dir, /^(audio\.\d+|upload-.*)\.tmp$|^job-[0-9a-f]+\.wav$/],
    ] as const) {
      let names: string[] = [];
      try {
        names = await fs.readdir(d);
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
      for (const n of names) {
        if (!re.test(n)) continue;
        const f = path.join(d, n);
        if (n.startsWith("upload-")) {
          const st = await fs.stat(f).catch(() => null);
          if (!st || Date.now() - st.mtimeMs < UPLOAD_TMP_KEEP_MS) continue;
        }
        await fs.rm(f, { force: true }).catch(() => {});
      }
    }
  }
}

/** A part temp file younger than this may still be streaming (the server can restart under a live upload). */
export const UPLOAD_TMP_KEEP_MS = 10 * 60_000;
