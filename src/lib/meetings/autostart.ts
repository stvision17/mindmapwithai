/**
 * 「녹음 시작」 on the new-meeting page opens the meeting page recording at once. The intent travels as a one-shot
 * sessionStorage marker (this tab only), never in the URL: a link or a reload must not turn a microphone on.
 */
export const AUTOSTART_KEY = "meeting-autostart";

const session = (): Storage | undefined => {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
};

/** A marker older than this is ignored (the page did not open right after 「녹음 시작」: a crash, a later visit). */
export const AUTOSTART_MAX_AGE_MS = 30_000;
/** Clock skew tolerated for a marker stamped slightly "later" than now. */
const FUTURE_SLACK_MS = 1_000;

/** Set by the new-meeting form right before it opens the meeting it just created: `{ id, at }` (JSON). */
export function markAutostart(meetingId: string, storage: Storage | undefined = session(), now = Date.now()): void {
  try {
    storage?.setItem(AUTOSTART_KEY, JSON.stringify({ id: meetingId, at: now }));
  } catch {
    // storage blocked: the page then waits for the 「녹음 시작」 click
  }
}

/**
 * True once, for the meeting the marker names, when the marker is at most AUTOSTART_MAX_AGE_MS old. The marker is
 * removed whatever it holds; an unreadable one (including the old plain-id form) never starts recording.
 */
export function consumeAutostart(meetingId: string, storage: Storage | undefined = session(), now = Date.now()): boolean {
  try {
    if (!storage) return false;
    const v = storage.getItem(AUTOSTART_KEY);
    if (v === null) return false;
    storage.removeItem(AUTOSTART_KEY);
    const mark = JSON.parse(v) as { id?: unknown; at?: unknown } | null;
    if (!mark || typeof mark !== "object" || mark.id !== meetingId || typeof mark.at !== "number") return false;
    const age = now - mark.at;
    return age >= -FUTURE_SLACK_MS && age <= AUTOSTART_MAX_AGE_MS;
  } catch {
    return false;
  }
}
