import { sttHealthy } from "@/server/meetings/stt-health";

export const dynamic = "force-dynamic";

/** `ok`: this server answers. `stt`: the STT service answers (always false while meetings are off). */
export async function GET() {
  return Response.json({ ok: true, stt: await sttHealthy() });
}
