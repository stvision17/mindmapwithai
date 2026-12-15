import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import type { AiClient } from "@/server/ai/client";
import { AppError } from "@/server/errors";
import { requireFeature } from "@/server/authz/features";
import { addMaterial, checkMaterialUpload } from "@/server/meetings/materials";
import { exportMeeting, type ReportFormat } from "@/server/meetings/report-export";
import type { MaterialDto } from "@/server/meetings/types";
import { checkAttachmentUpload, saveAttachment } from "./attachments";
import { accessTokenFor, personalConnection } from "./connections";
import { ROOT_FOLDER } from "./connect";
import type { StoredFileDto } from "./files";
import { download, ensureFolder, GoogleHttpError, pickerConfig, upload } from "./google";

/** 「내 드라이브에서 가져오기 / 내 드라이브에 저장」 with the user's own connection (spec 2026-12-15-external-storage 4.4). */

const NOT_CONNECTED = "먼저 「내 저장소」에서 구글 드라이브를 연결해 주세요";
const NOT_FETCHED = "파일을 가져오지 못했어요";
/** Same as material and attachment uploads. */
const IMPORT_MAX_BYTES = 9_000_000;
const FILE_ID = /^[A-Za-z0-9_-]{10,200}$/;
export const MY_MINUTES_FOLDER = "내 회의록";

async function myToken(db: DB, u: SessionUser): Promise<string> {
  await requireFeature(db, u.id, "storage");
  const c = await personalConnection(db, u.id);
  if (!c) throw new AppError("CONFLICT", NOT_CONNECTED);
  return accessTokenFor(db, c.id);
}

/** What the browser's Google Picker needs: a short-lived access token of my connection and the app's public ids. */
export async function pickerToken(db: DB, u: SessionUser): Promise<{ accessToken: string; clientId: string; apiKey: string; appId: string }> {
  return { accessToken: await myToken(db, u), ...pickerConfig() };
}

/** A file I picked in my drive, read with my own token (Google refuses anyone else's file). */
export async function importFromDrive(db: DB, u: SessionUser, fileId: string): Promise<{ name: string; bytes: Uint8Array }> {
  if (!FILE_ID.test(fileId)) throw new AppError("VALIDATION", "잘못된 파일입니다");
  const token = await myToken(db, u);
  try {
    return await download(token, fileId, IMPORT_MAX_BYTES);
  } catch (e) {
    if (e instanceof GoogleHttpError) throw new AppError("VALIDATION", NOT_FETCHED);
    throw e;
  }
}

/** A picked file as a meeting material: the same checks and conversion as an upload (manage access first). */
export async function importMaterialFromDrive(
  db: DB,
  ai: { api: AiClient | null; cli: AiClient | null },
  u: SessionUser,
  meetingId: string,
  fileId: string,
): Promise<MaterialDto> {
  await checkMaterialUpload(db, u, meetingId);
  return addMaterial(db, ai, u, meetingId, await importFromDrive(db, u, fileId));
}

/** A picked file as a node attachment (map edit access first). */
export async function importAttachmentFromDrive(db: DB, u: SessionUser, mapId: string, fileId: string): Promise<StoredFileDto> {
  await checkAttachmentUpload(db, u.id, mapId);
  const f = await importFromDrive(db, u, fileId);
  return saveAttachment(db, u.id, mapId, f.name, f.bytes);
}

/** The report file uploaded to `STVISION 마인드맵/내 회의록` in my drive (view access; no project record). */
export async function saveMinutesToDrive(db: DB, u: SessionUser, meetingId: string, format: ReportFormat): Promise<{ webViewLink: string | null }> {
  const r = await exportMeeting(db, u, meetingId, format);
  const token = await myToken(db, u);
  const folder = await ensureFolder(token, [ROOT_FOLDER, MY_MINUTES_FOLDER]);
  const up = await upload(token, folder, r.filename, new Uint8Array(r.body));
  return { webViewLink: up.webViewLink };
}
