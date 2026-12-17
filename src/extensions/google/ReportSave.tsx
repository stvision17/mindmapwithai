"use client";

import { brand } from "@/brand";
import type { ReportSaveProps } from "../types";

/** 「내 드라이브에 저장」 for a final report, with its saved notice on its own line. */
export function DriveReportSave({ meetingId, format, busy, setBusy, setError, setNotice }: ReportSaveProps) {

  async function save() {
    setBusy(true);
    setError("");
    setNotice(null);
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/export/drive`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format }),
      });
      if (!res.ok) return setError(((await res.json().catch(() => ({}))) as { message?: string }).message ?? "저장하지 못했어요");
      const link = ((await res.json()) as { webViewLink: string | null }).webViewLink;
      setNotice(
        <>
          내 드라이브의 「{brand.driveFolder} / 내 회의록」에 저장했어요
          {link && (
            <>
              {" · "}
              <a href={link} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-4 hover:underline">
                드라이브에서 열기
              </a>
            </>
          )}
        </>,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <button type="button" disabled={busy} onClick={save} className="inline-flex h-11 cursor-pointer items-center rounded-control border border-border px-3 hover:bg-muted disabled:opacity-50">
      내 드라이브에 저장
    </button>
  );
}
