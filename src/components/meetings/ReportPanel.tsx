import type { MeetingReport } from "@/server/meetings/types";

/** The AI report: the final one once written, else the latest interim one (every few minutes while recording). */
const FORMATS = [
  ["docx", "Word"],
  ["pptx", "PPT"],
  ["md", "Markdown"],
  ["hwpx", "한글"],
] as const;

export function ReportPanel({ meetingId, interim, final }: { meetingId: string; interim: MeetingReport | null; final: MeetingReport | null }) {
  const r = final ?? interim;
  return (
    <section aria-labelledby="report-title" data-testid="report-panel" className="rounded-tile border border-border bg-card shadow-card">
      <div className="flex h-12 items-center gap-2 border-b border-border px-4">
        <h2 id="report-title" className="text-base">
          {final ? "회의 보고서" : "중간 보고서"}
        </h2>
        {!final && interim && <span className="text-xs text-muted-foreground">녹음하는 동안 몇 분마다 새로 써요</span>}
        {final && (
          <nav aria-label="보고서 내려받기" data-testid="report-export" className="ml-auto flex flex-wrap items-center gap-1">
            <span className="mr-1 text-xs text-muted-foreground">내려받기</span>
            {FORMATS.map(([f, label]) => (
              <a
                key={f}
                href={`/api/meetings/${encodeURIComponent(meetingId)}/export?format=${f}`}
                download
                data-testid={`export-${f}`}
                className="inline-flex h-11 items-center rounded-control border border-border px-3 text-sm hover:bg-muted"
              >
                {label}
              </a>
            ))}
          </nav>
        )}
      </div>
      {!r ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">녹음이 쌓이면 AI가 보고서를 써요</p>
      ) : (
        <div className="space-y-4 px-4 py-4 text-[0.9375rem] leading-relaxed">
          <Part title="요약" items={r.summary} />
          <Part title="결정한 것" items={r.decisions} />
          {r.todos.length > 0 && (
            <div>
              <h3 className="mb-1 text-sm font-semibold text-muted-foreground">할 일</h3>
              <ul className="space-y-1">
                {r.todos.map((t, i) => (
                  <li key={i} className="flex flex-wrap gap-x-2">
                    <span>☐ {t.task}</span>
                    {(t.owner || t.due) && (
                      <span className="text-sm text-muted-foreground">{[t.owner, t.due].filter(Boolean).join(" · ")}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function Part({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <h3 className="mb-1 text-sm font-semibold text-muted-foreground">{title}</h3>
      <ul className="list-disc space-y-1 pl-5">
        {items.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ul>
    </div>
  );
}
