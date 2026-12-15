import { requireAdmin } from "@/server/auth/session";
import { errorResponse, readJson } from "@/server/api";
import type { DB } from "@/server/db/client";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { AI_MONTHLY_LIMIT_KEY, getAiMonthlyLimit, setSetting } from "@/server/services/settings";
import { meetingsEnabled } from "@/server/meetings/flag";
import { isStorageQuota, projectQuota, STORAGE_QUOTA_KEY } from "@/server/storage/files";
import { meetingSettings, saveMeetingSettings, validateMeetingSettings, type MeetingSettings } from "@/server/meetings/service";

export const dynamic = "force-dynamic";

/** `meeting` (all meeting.* settings) only while meetings are enabled: the admin page shows that section from it. */
async function current(db: DB) {
  const base = { aiMonthlyLimit: await getAiMonthlyLimit(db), storageQuotaBytes: await projectQuota(db) };
  return meetingsEnabled() ? { ...base, meeting: await meetingSettings(db) } : base;
}

export async function GET(req: Request) {
  try {
    await requireAdmin(req.headers);
    return Response.json(await current(getRuntime().db));
  } catch (e) {
    return errorResponse(e);
  }
}

/**
 * Body: `{ aiMonthlyLimit?, storageQuotaBytes?, meeting?: Partial<MeetingSettings> }`. Every value is checked before anything is written,
 * so a rejected request changes nothing. Meeting keys are refused while meetings are off.
 */
export async function PUT(req: Request) {
  try {
    await requireAdmin(req.headers);
    const db = getRuntime().db;
    const b = await readJson(req);
    if (b.aiMonthlyLimit === undefined && b.meeting === undefined && b.storageQuotaBytes === undefined) throw new AppError("VALIDATION", "바꿀 설정이 없습니다");
    const n = b.aiMonthlyLimit;
    if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 1_000_000)) {
      throw new AppError("VALIDATION", "월 한도는 0 이상의 정수여야 합니다");
    }
    const q = b.storageQuotaBytes;
    if (q !== undefined && !isStorageQuota(q)) throw new AppError("VALIDATION", "프로젝트당 저장 공간은 0.1GB~100GB 사이여야 합니다");
    let meetingValues: Partial<MeetingSettings> = {};
    if (b.meeting !== undefined) {
      if (!meetingsEnabled()) throw new AppError("VALIDATION", "회의 기능이 꺼져 있습니다");
      meetingValues = validateMeetingSettings(b.meeting, await meetingSettings(db));
    }
    if (n !== undefined) await setSetting(db, AI_MONTHLY_LIMIT_KEY, n);
    if (q !== undefined) await setSetting(db, STORAGE_QUOTA_KEY, q);
    await saveMeetingSettings(db, meetingValues);
    return Response.json(await current(db));
  } catch (e) {
    return errorResponse(e);
  }
}
