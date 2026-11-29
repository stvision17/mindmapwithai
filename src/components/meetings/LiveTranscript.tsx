"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { mmss, speakerName, type AttendeeRef, type Transcript } from "@/lib/meetings/view";

/**
 * The transcript: final lines (with speaker names after the final pass) and a grey partial line while recording.
 * It follows new lines unless the reader scrolled up; 「최신으로」 jumps back down.
 */
export function LiveTranscript({
  transcript,
  speakerMap,
  attendees,
  live,
}: {
  transcript: Transcript;
  speakerMap: Record<string, string>;
  attendees: AttendeeRef[];
  /** Recording now: an empty transcript says it is listening. */
  live: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  const { segments, partial } = transcript;
  const isFinal = segments.some((g) => g.kind === "final");

  useEffect(() => {
    const el = box.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [segments, partial, follow]);

  return (
    <section aria-labelledby="transcript-title" className="relative flex min-h-0 flex-col rounded-tile border border-border bg-card shadow-card">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
        <h2 id="transcript-title" className="text-base">
          {isFinal ? "받아쓰기 (정리본)" : "받아쓰기"}
        </h2>
        <span className="text-xs text-muted-foreground">{segments.length ? `${segments.length}줄` : ""}</span>
      </div>
      <div
        ref={box}
        data-testid="transcript"
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
        }}
        className="max-h-[26rem] min-h-40 overflow-y-auto px-4 py-3"
      >
        {!segments.length && !partial ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {live ? "말하면 여기에 받아쓰기가 나와요" : "아직 받아쓰기가 없어요"}
          </p>
        ) : (
          <ol className="space-y-1.5">
            {segments.map((g) => {
              const who = isFinal ? speakerName(g.speaker, speakerMap, attendees) : null;
              return (
                <li key={g.id} data-testid="transcript-line" className="flex gap-3 text-[0.9375rem] leading-relaxed">
                  <span className="w-12 shrink-0 pt-0.5 text-xs text-muted-foreground tabular-nums">{mmss(g.startMs)}</span>
                  <p className="min-w-0 flex-1">
                    {who && (
                      <span data-testid="speaker-label" className="mr-1.5 font-semibold text-primary">
                        {who}
                      </span>
                    )}
                    {g.text}
                  </p>
                </li>
              );
            })}
            {partial && (
              <li data-testid="transcript-partial" className="flex gap-3 text-[0.9375rem] leading-relaxed text-muted-foreground">
                <span className="w-12 shrink-0 pt-0.5 text-xs tabular-nums">{mmss(partial.startMs)}</span>
                <p className="min-w-0 flex-1 italic">{partial.text}</p>
              </li>
            )}
          </ol>
        )}
      </div>
      {!follow && (
        <button
          type="button"
          onClick={() => setFollow(true)}
          className="absolute right-4 bottom-3 inline-flex h-9 cursor-pointer items-center gap-1 rounded-full border border-border bg-popover px-3 text-xs font-semibold shadow-raised hover:bg-accent"
        >
          <ArrowDown aria-hidden className="size-3.5" />
          최신으로
        </button>
      )}
    </section>
  );
}
