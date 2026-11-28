import { execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { AppError } from "@/server/errors";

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
export type UploadMeta = { ext: string; total: number; size: number; name: string; lastModified: number };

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

/**
 * Streams one part to upload/<index>.part (via a temp file, so a part is whole or absent). The body is never
 * held in memory. `meta` is (re)written first; a different file (size, name, lastModified, total or extension) discards the old parts.
 * Stops and removes the partial file when the body exceeds `maxPartBytes` (VALIDATION) or the stored parts
 * would exceed `maxTotalBytes` (TOO_LARGE), when it ends short of / past `expectedBytes`, or when it aborts.
 */
export async function storeUploadPart(
  id: string,
  index: number,
  meta: UploadMeta,
  body: ReadableStream<Uint8Array>,
  limits: { expectedBytes: number; maxPartBytes: number; maxTotalBytes: number },
): Promise<number> {
  const dir = uploadDir(id);
  const old = await readUploadMeta(id);
  if (old && !sameUpload(old, meta)) await clearUpload(id); // another file: start fresh
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(meta));
  const others = (await uploadParts(id)).filter((p) => p.index !== index).reduce((a, p) => a + p.size, 0);
  const tooLarge = () => new AppError("TOO_LARGE", "파일이 너무 커요 (최대 1GB)");
  if (others + limits.expectedBytes > limits.maxTotalBytes) throw tooLarge();

  const tmp = `${partPath(id, index)}.${randomBytes(4).toString("hex")}.tmp`;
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
    await fs.rename(tmp, partPath(id, index));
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
        "-t", String(opts.maxSec), "-vn", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", "-f", "wav", dest,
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

/** Length of a 16 kHz mono PCM16 WAV written by convertToWav: (file size − 44-byte header) / 32 bytes per ms. */
export async function wavDurationMs(file: string): Promise<number> {
  const { size } = await fs.stat(file);
  return Math.max(0, Math.floor((size - 44) / (BYTES_PER_SEC / 1000)));
}

/** Boot: removes assembled sources and conversion temp files a crash left behind (parts and meta are kept). */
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
      [dir, /^audio\..*\.tmp$/],
    ] as const) {
      let names: string[] = [];
      try {
        names = await fs.readdir(d);
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
      for (const n of names) if (re.test(n)) await fs.rm(path.join(d, n), { force: true }).catch(() => {});
    }
  }
}
