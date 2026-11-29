import { AppError } from "@/server/errors";

/**
 * Meetings (회의록) ship dark until the feature is finished: routes answer 404 and the audio
 * socket refuses upgrades unless MEETINGS_ENABLED=1 (STT_FAKE=1 also enables it, for e2e).
 */
export function meetingsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.MEETINGS_ENABLED === "1" || env.STT_FAKE === "1";
}

export function assertMeetingsEnabled(): void {
  if (!meetingsEnabled()) throw new AppError("NOT_FOUND", "not found");
}
