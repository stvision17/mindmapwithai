import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { AppError } from "@/server/errors";
import { getRuntime } from "@/server/runtime";
import { getMeetingAccess } from "@/server/meetings/service";
import { readWavSlice } from "@/server/meetings/files";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const msParam = (v: string | null) => (v !== null && /^\d{1,9}$/.test(v) ? Number(v) : NaN);

/**
 * `GET ?startMs=&endMs=`: a WAV slice (at most 10 s) of the meeting's audio, e.g. the 3-second speaker sample in
 * SpeakerNamer. View access is enough.
 */
export async function GET(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const q = new URL(req.url).searchParams;
    const startMs = msParam(q.get("startMs"));
    const endMs = msParam(q.get("endMs"));
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) throw new AppError("VALIDATION", "잘못된 요청입니다");
    await getMeetingAccess(getRuntime().db, me, id);
    const wav = await readWavSlice(id, startMs, endMs);
    if (!wav) throw new AppError("NOT_FOUND", "녹음 파일을 찾을 수 없어요");
    return new Response(new Uint8Array(wav), {
      headers: { "Content-Type": "audio/wav", "Content-Length": String(wav.length), "Cache-Control": "private, no-store" },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
