"use client";

import { useRef, useState } from "react";
import { Play, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { speakerSamples, type AttendeeRef, type SegmentDto } from "@/lib/meetings/view";

/**
 * 화자 이름 붙이기 after the final pass. Each 화자n gets a list of the attendees; several 화자 may get the same
 * person (an over-split voice is merged, R3/R7). A 3-second sample from that speaker's first line plays from
 * `/api/meetings/[id]/audio`. Saving renames 화자n in the transcript, the report and the meeting map.
 */
export function SpeakerNamer<D>({
  meetingId,
  segments,
  attendees,
  speakerMap,
  canEdit,
  onDetail,
  saved = false,
  onEdit,
}: {
  meetingId: string;
  segments: SegmentDto[];
  attendees: AttendeeRef[];
  speakerMap: Record<string, string>;
  canEdit: boolean;
  onDetail: (d: D) => void;
  /** 「저장했어요」 (kept by the parent: a save changes the speaker map, which remounts this component). */
  saved?: boolean;
  onEdit?: () => void;
}) {
  const speakers = speakerSamples(segments);
  const [pick, setPick] = useState<Record<string, string>>(() => ({ ...speakerMap }));
  const [state, setState] = useState<{ busy?: boolean; error?: string }>({});
  const [playing, setPlaying] = useState<number | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  if (!speakers.length) return null;

  function play(s: { speaker: number; startMs: number; endMs: number }) {
    audio.current?.pause();
    if (playing === s.speaker) return setPlaying(null);
    const a = new Audio(`/api/meetings/${encodeURIComponent(meetingId)}/audio?startMs=${s.startMs}&endMs=${s.endMs}`);
    audio.current = a;
    setPlaying(s.speaker);
    a.onended = a.onerror = () => setPlaying((p) => (p === s.speaker ? null : p));
    void a.play().catch(() => setPlaying(null));
  }

  async function save() {
    setState({ busy: true });
    const map = Object.entries(pick)
      .filter(([, attendeeId]) => !!attendeeId)
      .map(([speaker, attendeeId]) => ({ speaker: Number(speaker), attendeeId }));
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/speakers`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ map }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) return setState({ error: (body as { message?: string } | null)?.message ?? "저장하지 못했어요" });
      setState({});
      onDetail(body as D);
    } catch {
      setState({ error: "네트워크 오류로 저장하지 못했어요" });
    }
  }

  return (
    <section aria-labelledby="speakers-title" data-testid="speaker-namer" className="rounded-tile border border-border bg-card shadow-card">
      <div className="border-b border-border px-4 py-3">
        <h2 id="speakers-title" className="text-base">
          화자 이름 붙이기
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          같은 사람이 여러 화자로 나뉘었으면 같은 이름을 고르세요. 저장하면 받아쓰기, 보고서, 회의 맵의 「화자n」이 이름으로 바뀌어요.
          맵과 보고서에서 한 번 바뀐 이름은 나중에 다른 사람으로 바꿔도 되돌아가지 않으니 확인하고 저장하세요.
        </p>
      </div>
      {!attendees.length ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">참석자가 없어서 이름을 붙일 수 없어요. 회의 정보에서 참석자를 더해 주세요.</p>
      ) : (
        <div className="space-y-2 px-4 py-3">
          {speakers.map((s) => (
            <div key={s.speaker} className="flex flex-wrap items-center gap-2">
              <span className="w-14 shrink-0 font-semibold">화자{s.speaker + 1}</span>
              <button
                type="button"
                aria-label={`화자${s.speaker + 1} 들어보기`}
                onClick={() => play(s)}
                className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-control border border-input bg-card hover:bg-accent"
              >
                {playing === s.speaker ? <Square aria-hidden className="size-4" /> : <Play aria-hidden className="size-4" />}
              </button>
              <Select
                aria-label={`화자${s.speaker + 1} 이름`}
                disabled={!canEdit}
                value={pick[String(s.speaker)] ?? ""}
                onChange={(e) => {
                  const v = e.target.value;
                  setPick((p) => ({ ...p, [String(s.speaker)]: v }));
                  setState({});
                  onEdit?.();
                }}
                className="min-w-0 flex-1 basis-40"
              >
                <option value="">이름 없음 (화자{s.speaker + 1})</option>
                {attendees.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </div>
          ))}
          {state.error && (
            <p role="alert" className="rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
              {state.error}
            </p>
          )}
          {canEdit && (
            <div className="flex items-center justify-end gap-3 pt-1">
              {saved && (
                <span role="status" className="text-sm text-muted-foreground">
                  저장했어요
                </span>
              )}
              <Button onClick={save} disabled={state.busy}>
                이름 저장
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
