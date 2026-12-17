import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { AppError } from "@/server/errors";

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Node images per map: they are not part of the project storage quota, so this keeps the one disk from filling. */
export const MAX_MAP_IMAGE_BYTES = 200 * 1024 * 1024;
/** Uploads stop while the disk holding them has less free space than this (maps can be many, so the per-map cap alone is not enough). */
export const MIN_FREE_DISK_BYTES = 5 * 1024 * 1024 * 1024;
export type ImageKind = { ext: "png" | "jpg" | "gif" | "webp"; mime: string };

const MAP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[a-f0-9]{32}\.(png|jpg|gif|webp)$/;
const MIME: Record<ImageKind["ext"], string> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export const isMapId = (s: string) => MAP_ID.test(s);
export const isUploadName = (s: string) => NAME.test(s);
export const mimeOf = (name: string) => MIME[name.slice(name.lastIndexOf(".") + 1) as ImageKind["ext"]];

/** The upload folder (gitignored `runtime/uploads` unless UPLOAD_DIR says otherwise). */
export function uploadRoot(): string {
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), process.env.UPLOAD_DIR || "runtime/uploads");
}

/** Image type from the file's first bytes; the client's name and mime type are never trusted. */
export function sniffImage(b: Uint8Array): ImageKind | null {
  const at = (i: number, ...bytes: number[]) => bytes.every((x, j) => b[i + j] === x);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { ext: "png", mime: MIME.png };
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return { ext: "jpg", mime: MIME.jpg };
  if (b.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61)))
    return { ext: "gif", mime: MIME.gif };
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return { ext: "webp", mime: MIME.webp };
  return null;
}

/** Writes the bytes under a random name; returns the public URL path. Refuses past the map's image space. */
export async function saveImage(
  mapId: string,
  bytes: Uint8Array,
  kind: ImageKind,
  capBytes = MAX_MAP_IMAGE_BYTES,
  minFreeBytes = MIN_FREE_DISK_BYTES,
): Promise<string> {
  if (!isMapId(mapId)) throw new Error("invalid map id");
  const name = `${randomBytes(16).toString("hex")}.${kind.ext}`;
  const dir = path.join(uploadRoot(), mapId);
  await fs.mkdir(dir, { recursive: true });
  const disk = await fs.statfs(dir);
  if (disk.bavail * disk.bsize - bytes.length < minFreeBytes) {
    throw new AppError("TOO_LARGE", "서버 저장 공간이 부족해요 — 관리자에게 문의해 주세요");
  }
  // shortcut: two uploads racing can both pass this check, so a map can exceed the cap by one image; fine for a disk guard
  let used = 0;
  for (const f of await fs.readdir(dir)) used += (await fs.stat(path.join(dir, f))).size;
  if (used + bytes.length > capBytes) {
    throw new AppError("TOO_LARGE", `이 맵의 이미지 공간(${Math.round(capBytes / 1024 / 1024)}MB)이 가득 찼어요 — 관리자에게 문의해 주세요`);
  }
  await fs.writeFile(path.join(dir, name), bytes, { flag: "wx" });
  return `/api/uploads/${mapId}/${name}`;
}

export function uploadPath(mapId: string, name: string): string | null {
  if (!isMapId(mapId) || !isUploadName(name)) return null;
  return path.join(uploadRoot(), mapId, name);
}
