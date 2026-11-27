import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { AppError } from "@/server/errors";
import { can, getMapAccess } from "@/server/authz/permissions";
import { MAX_UPLOAD_BYTES, isMapId, saveImage, sniffImage } from "@/server/uploads/images";

export const dynamic = "force-dynamic";

const tooLarge = () => Response.json({ code: "TOO_LARGE", message: "이미지는 10MB까지 올릴 수 있어요" }, { status: 413 });

/** Node image upload: multipart `mapId` + `file`; PNG, JPEG, GIF or WebP up to 10MB, editors only. */
export async function POST(req: Request) {
  try {
    const me = await requireUser(req.headers);
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX_UPLOAD_BYTES + 64 * 1024) return tooLarge();

    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      // The proxy hands route handlers at most 10MB of body, so a bigger upload arrives
      // truncated and fails to parse.
      if (declared > MAX_UPLOAD_BYTES - 64 * 1024) return tooLarge();
      throw new AppError("VALIDATION", "잘못된 요청입니다");
    }
    const mapId = form.get("mapId");
    const file = form.get("file");
    if (typeof mapId !== "string" || !isMapId(mapId)) throw new AppError("VALIDATION", "잘못된 맵입니다");
    if (!(file instanceof File)) throw new AppError("VALIDATION", "파일을 골라 주세요");

    const access = await getMapAccess(getRuntime().db, me.id, mapId);
    if (!access) throw new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");
    if (!can(access, "edit")) throw new AppError("FORBIDDEN", "권한이 없습니다");

    if (file.size > MAX_UPLOAD_BYTES) return tooLarge();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > MAX_UPLOAD_BYTES) return tooLarge();
    const kind = sniffImage(bytes);
    if (!kind) throw new AppError("VALIDATION", "PNG, JPEG, GIF, WebP 이미지만 올릴 수 있어요");

    const url = await saveImage(mapId, bytes, kind);
    return Response.json({ url }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
