export type AppErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "ACCOUNT_PENDING"
  | "ACCOUNT_BANNED"
  | "PASSWORD_CHANGE_REQUIRED"
  | "USERNAME_TAKEN"
  | "INVITE_INVALID"
  | "PERSONAL_PROJECT"
  | "LAST_OWNER"
  | "ROOT_NODE"
  | "CYCLE"
  | "AI_LIMIT"
  | "AI_EXHAUSTED"
  | "AI_UNAVAILABLE"
  | "AI_FAILED"
  | "FEATURE_OFF"
  | "RATE_LIMITED"
  | "SIGNUP_CLOSED"
  | "CONFLICT"
  | "MEETING_LIMIT"
  | "LIMIT"
  | "STT_UNAVAILABLE"
  | "TOO_LARGE"
  | "MAIL_FAILED"
  | "VALIDATION";

export class AppError extends Error {
  code: AppErrorCode;
  constructor(code: AppErrorCode, message?: string) {
    super(message ?? code);
    this.name = "AppError";
    this.code = code;
  }
}
