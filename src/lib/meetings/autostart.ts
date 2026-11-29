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

/** Set by the new-meeting form right before it opens the meeting it just created. */
export function markAutostart(meetingId: string, storage: Storage | undefined = session()): void {
  try {
    storage?.setItem(AUTOSTART_KEY, meetingId);
  } catch {
    // storage blocked: the page then waits for the 「녹음 시작」 click
  }
}

/** True once, for the meeting the marker names; the marker is removed whatever it holds. */
export function consumeAutostart(meetingId: string, storage: Storage | undefined = session()): boolean {
  try {
    if (!storage) return false;
    const v = storage.getItem(AUTOSTART_KEY);
    if (v !== null) storage.removeItem(AUTOSTART_KEY);
    return v === meetingId;
  } catch {
    return false;
  }
}
