import { FEATURE_OFF_MESSAGES } from "@/lib/features";

/**
 * The 저장소 sections show only these messages: the connect flow sends a code in `?storage_error=`, never text
 * (free text there would let a crafted link put any words on a trusted page).
 */
const MESSAGES = {
  denied: "구글 드라이브 연결을 취소했어요",
  restart: "연결을 다시 시작해 주세요",
  scope: "구글 드라이브 접근을 허용해 주세요",
  featureoff: FEATURE_OFF_MESSAGES.storage,
  forbidden: "저장소를 바꿀 권한이 없어요",
  failed: "구글 드라이브를 연결하지 못했어요",
} as const;
export type StorageErrorCode = keyof typeof MESSAGES;

export function storageErrorText(code: unknown): string | null {
  return typeof code === "string" && Object.hasOwn(MESSAGES, code) ? MESSAGES[code as StorageErrorCode] : null;
}

/** The code for a message the connect flow raised (anything unknown is `failed`). */
export function storageErrorCode(message: string): StorageErrorCode {
  return (Object.keys(MESSAGES) as StorageErrorCode[]).find((k) => MESSAGES[k] === message) ?? "failed";
}
