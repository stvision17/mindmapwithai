export type MapView = "cards" | "list" | "calendar";

export function parseView(raw: string | string[] | undefined): MapView {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v === "list" || v === "calendar" ? v : "cards";
}

/** `base?view=…&month=…` plus any extra params; cards (the default) is left out of the URL. */
export function viewHref(base: string, p: { view?: MapView; month?: string; extra?: Record<string, string | undefined> }): string {
  const sp = new URLSearchParams();
  if (p.view && p.view !== "cards") sp.set("view", p.view);
  if (p.month) sp.set("month", p.month);
  for (const [k, v] of Object.entries(p.extra ?? {})) if (v) sp.set(k, v);
  const s = sp.toString();
  return s ? `${base}?${s}` : base;
}

/** Whether the viewer may move this map to the trash (project owner/editor or admin; not map-only invitees). */
export function canDeleteMap(m: { access: string; sharedWithMe: boolean }): boolean {
  return m.access === "admin" || (!m.sharedWithMe && (m.access === "owner" || m.access === "editor"));
}

/** Folders per project id (only passed where the viewer may move maps). */
export type FolderMap = Record<string, { id: string; name: string }[]>;

/**
 * Maps in their own order (listMaps: `recentAt` = edited or opened by me, latest first) with each meeting-only row
 * slotted in before the first map whose `recentAt` is older than the meeting's `updatedAt`. Both inputs newest first.
 */
export function mergeMeetingRows<M extends { recentAt: Date }, R extends { updatedAt: Date }>(maps: M[], rows: R[]): ({ map: M } | { meeting: R })[] {
  const out: ({ map: M } | { meeting: R })[] = [];
  let i = 0;
  for (const m of maps) {
    while (i < rows.length && rows[i].updatedAt >= m.recentAt) out.push({ meeting: rows[i++] });
    out.push({ map: m });
  }
  while (i < rows.length) out.push({ meeting: rows[i++] });
  return out;
}

/** 음성회의로 전환 for one map row: a link, the reason it can't be used, or no button. */
export type MeetingStart = { href: string } | { off: string } | null;

/** The meeting state the list pages compute for 새로 만들기 (NewItemMenu). */
export type MeetingAvailability = { enabled: boolean; offReason: string | null };

/**
 * No button on a map that has a meeting or whose project the viewer can't start meetings in (only project
 * owners/editors and admins may: the same rule as moving the map to the trash); the reason when meetings are off.
 */
export function meetingStartFor(m: { id: string; projectId: string; access: string; sharedWithMe: boolean; meeting?: unknown }, meeting?: MeetingAvailability): MeetingStart {
  if (!meeting?.enabled || m.meeting || !canDeleteMap(m)) return null;
  if (meeting.offReason) return { off: meeting.offReason };
  return { href: `/meetings/new?project=${encodeURIComponent(m.projectId)}&map=${encodeURIComponent(m.id)}` };
}
