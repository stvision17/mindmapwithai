import { describe, expect, it } from "vitest";
import { STT_DOWN_MESSAGE } from "@/server/meetings/service";
import {
  STT_DOWN_TEXT,
  applyTranscriptEvent,
  canRequestTranscription,
  isRetranscribing,
  mapPaneMessage,
  mergeStatus,
  mmss,
  mustGuardLeave,
  needsRecovery,
  pendingBanner,
  speakerName,
  speakerSamples,
  statusLabel,
  uploadLanded,
  type LiveStatus,
  type SegmentDto,
  type StatusEvent,
} from "@/lib/meetings/view";

const ev = (e: Omit<StatusEvent, "type">): StatusEvent => ({ type: "status", ...e });
const rec: LiveStatus = { status: "recording", progress: 0, sttLive: true, mapId: "map1", deviceConnected: true, remainingSec: 3000 };

describe("mergeStatus", () => {
  it("a map-creation event (no device, no remaining time) keeps what the recording showed", () => {
    const next = mergeStatus({ ...rec, error: "e", mapId: null }, ev({ status: "recording", progress: 0, sttLive: true, mapId: "m2" }));
    expect(next).toEqual({ ...rec, error: "e", mapId: "m2" });
  });

  it("the AI-spent note is shown and kept until the status changes; it keeps the error", () => {
    const a = mergeStatus({ ...rec, error: "x" }, ev({ status: "recording", progress: 0, sttLive: true, mapId: "map1", note: "AI 사용량이 모두 소진되었습니다" }));
    expect(a.note).toBe("AI 사용량이 모두 소진되었습니다");
    expect(a.error).toBe("x");
    const b = mergeStatus(a, ev({ status: "recording", progress: 0, sttLive: true, mapId: "map1", deviceConnected: true, remainingSec: 2990 }));
    expect(b.note).toBe("AI 사용량이 모두 소진되었습니다");
    expect(b.remainingSec).toBe(2990);
    const c = mergeStatus(b, ev({ status: "queued", progress: 0, sttLive: true, mapId: "map1" }));
    expect(c.note).toBeUndefined();
  });

  it("leaving recording drops device and remaining time; an event without error clears it; mapId never goes back to null", () => {
    const q = mergeStatus({ ...rec, error: "old" }, ev({ status: "queued", progress: 0, sttLive: true, mapId: null as unknown as string }));
    expect(q).toEqual({ status: "queued", progress: 0, sttLive: true, mapId: "map1" });
    const down = mergeStatus(q, ev({ status: "queued", progress: 0, sttLive: true, mapId: "map1", error: STT_DOWN_TEXT }));
    expect(down.error).toBe(STT_DOWN_TEXT);
    expect(mergeStatus(down, ev({ status: "queued", progress: 0, sttLive: true, mapId: "map1" })).error).toBeUndefined();
  });

  it("an audio-socket event updates device and remaining time", () => {
    const n = mergeStatus(rec, ev({ status: "recording", progress: 0, sttLive: false, mapId: "map1", deviceConnected: false, remainingSec: 10 }));
    expect(n).toMatchObject({ deviceConnected: false, remainingSec: 10, sttLive: false });
  });
});

describe("status copy", () => {
  it("uses the Global Constraints queue copy", () => {
    expect(STT_DOWN_TEXT).toBe(STT_DOWN_MESSAGE);
    expect(statusLabel({ status: "queued", progress: 0 })).toBe("대기 중");
    expect(statusLabel({ status: "queued", progress: 0, error: STT_DOWN_MESSAGE })).toBe("대기 중 — 음성 인식 PC가 꺼져 있어요");
    expect(statusLabel({ status: "transcribing", progress: 42.4 })).toBe("받아쓰는 중 42%");
    // list badges have no live progress: no invented 0%
    expect(statusLabel({ status: "transcribing" })).toBe("받아쓰는 중");
    expect(statusLabel({ status: "diarizing", progress: 0 })).toBe("화자 나누는 중");
    expect(statusLabel({ status: "reporting", progress: 0 })).toBe("보고서 작성 중");
    expect(statusLabel({ status: "done", progress: 100 })).toBe("완료");
    expect(statusLabel({ status: "failed", progress: 0 })).toBe("실패");
  });

  it("re-transcribing: a meeting with a final transcript back in the queue", () => {
    expect(isRetranscribing("transcribing", true)).toBe(true);
    expect(isRetranscribing("transcribing", false)).toBe(false);
    expect(isRetranscribing("done", true)).toBe(false);
  });

  it("받아쓰기 요청: STT up and done/failed, or queued with STT down", () => {
    expect(canRequestTranscription("done", true)).toBe(true);
    expect(canRequestTranscription("failed", true)).toBe(true);
    expect(canRequestTranscription("done", false)).toBe(false);
    expect(canRequestTranscription("done", null)).toBe(false);
    expect(canRequestTranscription("queued", false)).toBe(true);
    expect(canRequestTranscription("queued", true, STT_DOWN_TEXT)).toBe(true);
    expect(canRequestTranscription("queued", true)).toBe(false);
    expect(canRequestTranscription("recording", true)).toBe(false);
  });
});

const seg = (kind: "live" | "final", seq: number, text: string, speaker: number | null = null): SegmentDto => ({
  id: `${kind}${seq}`, kind, seq, startMs: seq * 1000, endMs: seq * 1000 + 1000, text, speaker,
});

describe("transcript", () => {
  it("live finals replace by seq and clear the partial; partials show in grey", () => {
    let t = { segments: [seg("live", 0, "a")], partial: null as { text: string; startMs: number } | null };
    t = applyTranscriptEvent(t, { type: "partial", text: "b…", startMs: 1000 });
    expect(t.partial).toEqual({ text: "b…", startMs: 1000 });
    t = applyTranscriptEvent(t, { type: "final", segments: [seg("live", 1, "b"), seg("live", 0, "a2")] });
    expect(t.segments.map((g) => g.text)).toEqual(["a2", "b"]);
    expect(t.partial).toBeNull();
  });

  it("a final-pass transcript ignores live events", () => {
    const t = { segments: [seg("final", 0, "x", 0)], partial: null };
    expect(applyTranscriptEvent(t, { type: "final", segments: [seg("live", 5, "late")] })).toBe(t);
    expect(applyTranscriptEvent(t, { type: "partial", text: "p", startMs: 0 })).toBe(t);
  });

  it("speaker names: mapped attendee, else 화자n; many speakers may share one name", () => {
    const att = [{ id: "a1", name: "김철수" }];
    const map = { "0": "a1", "2": "a1" };
    expect(speakerName(0, map, att)).toBe("김철수");
    expect(speakerName(2, map, att)).toBe("김철수");
    expect(speakerName(1, map, att)).toBe("화자2");
    expect(speakerName(null, map, att)).toBeNull();
  });

  it("speaker samples: 3 s from each speaker's first final line", () => {
    const s = speakerSamples([seg("final", 2, "c", 1), seg("final", 0, "a", 0), seg("final", 1, "b", 1), seg("live", 9, "l", null)]);
    expect(s).toEqual([
      { speaker: 0, startMs: 0, endMs: 3000 },
      { speaker: 1, startMs: 1000, endMs: 4000 },
    ]);
  });

  it("mmss", () => {
    expect(mmss(65_000)).toBe("01:05");
    expect(mmss(3_725_000)).toBe("1:02:05");
  });
});

describe("recorder UI rules", () => {
  it("guards leaving while capturing, sending or with chunks left", () => {
    expect(mustGuardLeave({ state: "recording", pendingChunks: 0, error: null })).toBe(true);
    expect(mustGuardLeave({ state: "finishing", pendingChunks: 0, error: null })).toBe(true);
    expect(mustGuardLeave({ state: "idle", pendingChunks: 3, error: null })).toBe(true);
    expect(mustGuardLeave({ state: "stopped", pendingChunks: 0, error: null })).toBe(false);
  });

  it("offers recovery when the recorder stopped with an error and the meeting still records", () => {
    const stopped = { state: "stopped" as const, pendingChunks: 0, error: "마이크를 사용할 수 없어요" };
    expect(needsRecovery("recording", stopped)).toBe(true);
    expect(needsRecovery("queued", stopped)).toBe(false);
    expect(needsRecovery("recording", { ...stopped, error: null })).toBe(false);
  });

  it("pending banner hides a meeting another device is recording", () => {
    const items = pendingBanner(
      ["m1", "m2", "gone"],
      [
        { id: "m1", title: "주간 회의", status: "recording", deviceConnected: true },
        { id: "m2", title: "기획", status: "recording", deviceConnected: false },
      ],
    );
    expect(items).toEqual([
      { id: "m2", title: "기획" },
      { id: "gone", title: null },
    ]);
  });

  it("an upload whose complete answer was lost counts once the meeting moved on", () => {
    expect(uploadLanded("queued")).toBe(true);
    expect(uploadLanded("done")).toBe(true);
    expect(uploadLanded("uploading")).toBe(false);
    expect(uploadLanded("ready")).toBe(false);
  });
});

describe("map pane without a map", () => {
  it("says when the map will come, and that it failed once it should be there", () => {
    expect(mapPaneMessage("live", "ready")).toBe("녹음을 시작하면 회의 맵이 만들어져요");
    expect(mapPaneMessage("live", "queued")).toBe("회의 맵을 만들지 못했어요");
    expect(mapPaneMessage("upload", "transcribing")).toBe("받아쓰기가 끝나면 회의 맵이 만들어져요");
    expect(mapPaneMessage("upload", "done")).toBe("회의 맵을 만들지 못했어요");
  });
});
