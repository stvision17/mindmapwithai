import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { listUploadParts, putUploadPart } from "@/server/meetings/upload";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** A missing or empty parameter is NaN (a 400 downstream), never 0. */
const intParam = (v: string | null) => (v !== null && /^\d{1,16}$/.test(v) ? Number(v) : NaN);

/** The file's identity: parts and resume requests carry it so parts of two different files never mix. */
const fileQuery = (q: URLSearchParams) => ({
  total: intParam(q.get("total")),
  name: q.get("name") ?? "",
  size: intParam(q.get("size")),
  lastModified: intParam(q.get("lastModified")),
});

/** Parts already stored for this file (`?total&name&size&lastModified`), so an interrupted upload resumes: `{ received: number[] }`. */
export async function GET(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    return Response.json(await listUploadParts(getRuntime().db, me, id, fileQuery(new URL(req.url).searchParams)), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}

/**
 * `PUT ?index&total&name&size&lastModified` with the raw bytes of one part (at most 5 MB + 64 KB). The body is streamed to
 * disk. Parts stay under Next's proxy buffer (10 MB, `proxyClientMaxBodySize`), which truncates larger bodies
 * silently — so the upload is chunked, and the declared Content-Length must match what arrives.
 */
export async function PUT(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const q = new URL(req.url).searchParams;
    const len = req.headers.get("content-length");
    await putUploadPart(
      getRuntime().db,
      me,
      id,
      { ...fileQuery(q), index: intParam(q.get("index")) },
      req.body,
      len !== null && /^\d+$/.test(len) ? Number(len) : null,
    );
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
