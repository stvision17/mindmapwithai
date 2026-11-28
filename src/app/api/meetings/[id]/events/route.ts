import { assertMeetingsEnabled } from "@/server/meetings/flag";
import { requireUser } from "@/server/auth/session";
import { errorResponse } from "@/server/api";
import { getRuntime } from "@/server/runtime";
import { getMeetingAccess } from "@/server/meetings/service";
import { subscribe, type MeetingEvent } from "@/server/meetings/events";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const HEARTBEAT_MS = 20_000;

/** Server-sent events for one meeting: a `status` event on connect, then live events; comment heartbeat every 20 s. */
export async function GET(req: Request, { params }: Ctx) {
  try {
    assertMeetingsEnabled();
    const me = await requireUser(req.headers);
    const { id } = await params;
    const rt = getRuntime();
    const { meeting: m } = await getMeetingAccess(rt.db, me, id);
    const first: MeetingEvent = rt.meetingAudio?.statusEvent(m) ?? {
      type: "status",
      status: m.status,
      progress: m.progress,
      sttLive: m.sttLiveAvailable,
      mapId: m.mapId,
    };
    const enc = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (s: string) => {
          try {
            controller.enqueue(enc.encode(s));
          } catch {
            cleanup();
          }
        };
        write(`data: ${JSON.stringify(first)}\n\n`);
        const off = subscribe(id, (e) => write(`data: ${JSON.stringify(e)}\n\n`));
        const hb = setInterval(() => write(": hb\n\n"), HEARTBEAT_MS);
        let done = false;
        cleanup = () => {
          if (done) return;
          done = true;
          off();
          clearInterval(hb);
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        req.signal.addEventListener("abort", () => cleanup());
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
