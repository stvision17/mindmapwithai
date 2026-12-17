import { useState } from "react";
import { Download, Trash2 } from "lucide-react";
import type { MeetingReport } from "@/server/meetings/types";
import type { StoredFileDto } from "@/server/storage/files";
import { brand } from "@/brand";

/** The AI report: the final one once written, else the latest interim one (every few minutes while recording). */
const FORMATS = [
  ["docx", "Word"],
  ["pptx", "PPT"],
  ["md", "Markdown"],
  ["hwpx", "한글"],
] as const;

export function ReportPanel({
  meetingId,
  interim,
  final,
  minutes = [],
  canSave = false,
  hasRecording = false,
  onMinutes,
  driveEnabled = false,
}: {
  meetingId: string;
  interim: MeetingReport | null;
  final: MeetingReport | null;
  /** Minutes saved to the project storage (newest first). */
  minutes?: StoredFileDto[];
  canSave?: boolean;
  hasRecording?: boolean;
  onMinutes?: (list: StoredFileDto[]) => void;
  driveEnabled?: boolean;
}) {
  const r = final ?? interim;
  const [saveFormat, setSaveFormat] = useState<(typeof FORMATS)[number][0]>("docx");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [driveLink, setDriveLink] = useState<string | null>(null);
  const errorOf = async (res: Response) => ((await res.json().catch(() => ({}))) as { message?: string }).message ?? "저장하지 못했어요";

  async function save() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/export/save`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: saveFormat }),
      });
      if (!res.ok) return setError(await errorOf(res));
      const { file } = (await res.json()) as { file: StoredFileDto };
      onMinutes?.([file, ...minutes]);
    } finally {
      setBusy(false);
    }
  }

  async function saveToDrive() {
    setBusy(true);
    setError("");
    setDriveLink(null);
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/export/drive`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: saveFormat }),
      });
      if (!res.ok) return setError(await errorOf(res));
      setDriveLink(((await res.json()) as { webViewLink: string | null }).webViewLink ?? "");
    } finally {
      setBusy(false);
    }
  }

  async function remove(f: StoredFileDto) {
    if (!window.confirm(`「${f.name}」을 지울까요?`)) return;
    const res = await fetch(`/api/files/${f.id}`, { method: "DELETE" });
    if (!res.ok) return setError(await errorOf(res));
    onMinutes?.(minutes.filter((x) => x.id !== f.id));
  }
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
      {(final || hasRecording || minutes.length > 0) && (
        <div data-testid="minutes-files" className="space-y-2 border-b border-border px-4 py-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            {final && (canSave || driveEnabled) && (
              <>
                <select
                  aria-label="저장할 형식"
                  value={saveFormat}
                  onChange={(e) => setSaveFormat(e.target.value as typeof saveFormat)}
                  className="h-11 rounded-control border border-input bg-card px-2"
                >
                  {FORMATS.map(([f, label]) => (
                    <option key={f} value={f}>
                      {label}
                    </option>
                  ))}
                </select>
                {canSave && (
                  <button type="button" disabled={busy} onClick={save} className="inline-flex h-11 cursor-pointer items-center rounded-control border border-border px-3 hover:bg-muted disabled:opacity-50">
                    프로젝트에 저장
                  </button>
                )}
                {driveEnabled && (
                  <button type="button" disabled={busy} onClick={saveToDrive} className="inline-flex h-11 cursor-pointer items-center rounded-control border border-border px-3 hover:bg-muted disabled:opacity-50">
                    내 드라이브에 저장
                  </button>
                )}
              </>
            )}
            {hasRecording && (
              <a href={`/api/meetings/${encodeURIComponent(meetingId)}/recording`} download className="inline-flex h-11 items-center gap-1.5 rounded-control border border-border px-3 hover:bg-muted">
                <Download aria-hidden className="size-4" />
                녹음 받기
              </a>
            )}
          </div>
          {driveLink !== null && (
            <p role="status" className="text-muted-foreground">
              내 드라이브의 「{brand.driveFolder} / 내 회의록」에 저장했어요
              {driveLink && (
                <>
                  {" · "}
                  <a href={driveLink} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-4 hover:underline">
                    드라이브에서 열기
                  </a>
                </>
              )}
            </p>
          )}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {minutes.length > 0 && (
            <ul aria-label="저장된 회의록" className="divide-y divide-border">
              {minutes.map((f) => (
                <li key={f.id} data-testid="saved-minutes" className="flex items-center gap-2 py-1.5">
                  <span className="min-w-0 flex-1 truncate">{f.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{new Date(f.createdAt).toLocaleString("ko-KR")}</span>
                  <a href={`/api/files/${f.id}`} download aria-label={`${f.name} 받기`} className="inline-flex size-9 items-center justify-center rounded-control hover:bg-muted">
                    <Download aria-hidden className="size-4" />
                  </a>
                  {canSave && (
                    <button type="button" aria-label={`${f.name} 지우기`} onClick={() => remove(f)} className="inline-flex size-9 cursor-pointer items-center justify-center rounded-control hover:bg-muted">
                      <Trash2 aria-hidden className="size-4" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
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
