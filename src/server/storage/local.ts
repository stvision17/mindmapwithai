import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

/** Our storage: files on this server's disk (spec 2026-12-15-external-storage 4.2). */

const REF = /^[A-Za-z0-9_-]{1,64}\/[a-f0-9]{32}$/;

/** The file folder (gitignored `runtime/files` unless FILE_DIR says otherwise). */
export function fileRoot(): string {
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), process.env.FILE_DIR || "runtime/files");
}

/** A new random key under the project's folder. */
export function newRef(projectId: string): string {
  const ref = `${projectId}/${randomBytes(16).toString("hex")}`;
  if (!REF.test(ref)) throw new Error("invalid project id");
  return ref;
}

/** The ref's path inside the folder; anything else (.., absolute, wrong shape) throws. */
function fileOf(ref: string): string {
  if (!REF.test(ref)) throw new Error("invalid file ref");
  return path.join(fileRoot(), ...ref.split("/"));
}

export async function localPut(ref: string, bytes: Uint8Array): Promise<void> {
  const file = fileOf(ref);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, bytes);
  await fs.rename(tmp, file);
}

/** The file's bytes as a stream; null when it isn't there. */
export async function localOpen(ref: string): Promise<ReadableStream<Uint8Array> | null> {
  const file = fileOf(ref);
  try {
    await fs.access(file);
  } catch {
    return null;
  }
  return Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>;
}

/** Removes the file; a missing one is fine. */
export async function localRemove(ref: string): Promise<void> {
  await fs.rm(fileOf(ref), { force: true });
}
