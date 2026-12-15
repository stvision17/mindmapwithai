"use client";

import { useRef, useState } from "react";
import { Download, FileText, Trash2, Upload } from "lucide-react";
import type { MaterialDto } from "@/server/meetings/types";
import { DrivePickerButton } from "@/components/storage/DrivePickerButton";

/** What 「내 드라이브에서」 offers: the upload formats and Google documents/slides (exported to docx/pptx). */
const DRIVE_TYPES = [
  "text/markdown",
  "text/plain",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.presentation",
];

/** Same as the server's MATERIAL_MAX_BYTES (checked again there). */
const MAX_BYTES = 9_000_000;
const ACCEPT = ".md,.txt,.docx,.pptx";

/**
 * 「자료」: files uploaded to the meeting (.md / .txt / .docx / .pptx), kept as converted text. The list shows the name,
 * the character count and the key terms the AI found. Manage access uploads and deletes. Everything is shown as plain
 * text, never as HTML.
 */
export function MaterialsPanel({
  meetingId,
  materials,
  canEdit,
  onChange,
  driveEnabled = false,
}: {
  meetingId: string;
  materials: MaterialDto[];
  canEdit: boolean;
  onChange: (materials: MaterialDto[]) => void;
  /** Google Drive is set up on this server: 「내 드라이브에서」 is offered. */
  driveEnabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!canEdit && !materials.length) return null;

  async function send(url: string, init: RequestInit, fallback: string) {
    setError(null);
    try {
      const res = await fetch(url, init);
      const body = (await res.json().catch(() => null)) as { materials?: MaterialDto[]; message?: string } | null;
      if (!res.ok || !body?.materials) setError(body?.message ?? fallback);
      else onChange(body.materials);
    } catch {
      setError(`네트워크 오류로 ${fallback}`);
    } finally {
      setBusy(null);
    }
  }

  function upload(f: File) {
    if (f.size > MAX_BYTES) {
      setError("파일이 너무 커요 (최대 9MB)");
      return;
    }
    setBusy("upload");
    void send(
      `/api/meetings/${encodeURIComponent(meetingId)}/materials?name=${encodeURIComponent(f.name)}`,
      { method: "PUT", body: f, headers: { "Content-Type": "application/octet-stream" } },
      "자료를 올리지 못했어요",
    );
  }

  function remove(m: MaterialDto) {
    if (!window.confirm(`「${m.name}」 자료를 지울까요?`)) return;
    setBusy(m.id);
    void send(
      `/api/meetings/${encodeURIComponent(meetingId)}/materials/${encodeURIComponent(m.id)}`,
      { method: "DELETE" },
      "자료를 지우지 못했어요",
    );
  }

  return (
    <section aria-labelledby="materials-title" data-testid="materials-panel" className="rounded-tile border border-border bg-card shadow-card">
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-1.5">
        <h2 id="materials-title" className="text-base">
          자료 {materials.length > 0 && <span className="text-sm font-normal text-muted-foreground">{materials.length}개</span>}
        </h2>
        {canEdit && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">.md 권장</span>
            <button
              type="button"
              disabled={busy === "upload"}
              onClick={() => input.current?.click()}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-control border border-input px-3 text-sm font-semibold hover:bg-accent disabled:opacity-50 pointer-coarse:h-11"
            >
              <Upload aria-hidden className="size-4" />
              {busy === "upload" ? "올리는 중…" : "자료 올리기"}
            </button>
            {driveEnabled && (
              <DrivePickerButton
                mimeTypes={DRIVE_TYPES}
                disabled={busy === "upload"}
                className="h-9 pointer-coarse:h-11"
                onPick={(fileId) => {
                  setBusy("upload");
                  return send(
                    `/api/meetings/${encodeURIComponent(meetingId)}/materials/import`,
                    { method: "POST", body: JSON.stringify({ fileId }), headers: { "Content-Type": "application/json" } },
                    "자료를 가져오지 못했어요",
                  );
                }}
              />
            )}
            <input
              ref={input}
              type="file"
              accept={ACCEPT}
              aria-label="자료 파일"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) upload(f);
              }}
            />
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="mx-4 mt-3 rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {materials.length > 0 ? (
        <ul className="divide-y divide-border">
          {materials.map((m) => (
            <li key={m.id} data-testid="material-item" className="flex items-start gap-3 px-4 py-3">
              <FileText aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[0.9375rem] font-medium">{m.name}</p>
                <p className="text-sm text-muted-foreground">{m.chars.toLocaleString("ko-KR")}자</p>
                {m.terms.length > 0 && (
                  <ul aria-label="핵심 용어" className="mt-1.5 flex flex-wrap gap-1">
                    {m.terms.map((t) => (
                      <li key={t} className="rounded-full bg-muted px-2 py-0.5 text-xs">
                        {t}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {m.fileId && (
                <a
                  href={`/api/files/${m.fileId}`}
                  download
                  aria-label={`${m.name} 원본 받기`}
                  title="원본 받기"
                  className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground pointer-coarse:size-11"
                >
                  <Download aria-hidden className="size-4" />
                </a>
              )}
              {canEdit && (
                <button
                  type="button"
                  aria-label={`${m.name} 지우기`}
                  disabled={busy === m.id}
                  onClick={() => remove(m)}
                  className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50 pointer-coarse:size-11"
                >
                  <Trash2 aria-hidden className="size-4" />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-3 text-sm text-muted-foreground">올린 자료가 없어요.</p>
      )}
    </section>
  );
}
