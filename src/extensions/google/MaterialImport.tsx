"use client";

import { DrivePickerButton } from "@/components/storage/DrivePickerButton";
import type { MaterialImportProps } from "../types";

const DRIVE_TYPES = [
  "text/markdown",
  "text/plain",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.presentation",
];

/** 「내 드라이브에서」 on a meeting's materials. */
export function DriveMaterialImport({ meetingId, disabled, onStart, send }: MaterialImportProps) {
  return (
    <DrivePickerButton
      mimeTypes={DRIVE_TYPES}
      disabled={disabled}
      className="h-9 pointer-coarse:h-11"
      onPick={(fileId) => {
        onStart();
        return send(
          `/api/meetings/${encodeURIComponent(meetingId)}/materials/import`,
          { method: "POST", body: JSON.stringify({ fileId }), headers: { "Content-Type": "application/json" } },
          "자료를 가져오지 못했어요",
        );
      }}
    />
  );
}
