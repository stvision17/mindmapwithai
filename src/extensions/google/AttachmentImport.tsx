"use client";

import { DrivePickerButton } from "@/components/storage/DrivePickerButton";
import type { NodeFile } from "@/lib/mindmap/doc";
import type { AttachmentImportProps } from "../types";

/** 「내 드라이브에서」 on a node's 파일 첨부. */
export function DriveAttachmentImport({ mapId, disabled, setBusy, setErr, onSave }: AttachmentImportProps) {
  return (
    <DrivePickerButton
      disabled={disabled}
      onPick={async (fileId) => {
        setErr(null);
        setBusy(true);
        try {
          const res = await fetch(`/api/maps/${encodeURIComponent(mapId)}/files/import`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ fileId }),
          });
          const body = (await res.json().catch(() => ({}))) as { file?: NodeFile; message?: string };
          if (!res.ok || !body.file) setErr(body.message ?? "파일을 가져오지 못했어요");
          else onSave(body.file);
        } catch {
          setErr("네트워크 오류로 가져오지 못했어요");
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}
