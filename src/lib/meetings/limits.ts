/**
 * Upload limit texts, built from the admin settings (meeting.uploadMaxMinutes / meeting.uploadMaxBytes) so the
 * messages never disagree with the limits actually applied. Shared by the server (errors) and the upload panel.
 */

/** 180 → "3시간", 90 → "1시간 30분", 45 → "45분". */
export function formatMinutes(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (!h) return `${rest}분`;
  return rest ? `${h}시간 ${rest}분` : `${h}시간`;
}

const trim = (n: number) => String(Math.round(n * 10) / 10);

/** 1 GiB → "1GB", 1.5 GiB → "1.5GB", 500 MiB → "500MB" (binary units, written the way people read them). */
export function formatBytes(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${trim(gb)}GB`;
  return `${trim(bytes / 1024 ** 2)}MB`;
}

export const tooLongMessage = (maxMinutes: number) => `${formatMinutes(maxMinutes)}이 넘는 파일은 올릴 수 없어요`;
export const tooLargeMessage = (maxBytes: number) => `파일이 너무 커요 (최대 ${formatBytes(maxBytes)})`;
/** The upload panel's hint: "3시간, 1GB까지". */
export const uploadLimitHint = (maxMinutes: number, maxBytes: number) => `${formatMinutes(maxMinutes)}, ${formatBytes(maxBytes)}까지`;

export type UploadLimits = { maxMinutes: number; maxBytes: number };
