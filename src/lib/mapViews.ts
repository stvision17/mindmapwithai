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
