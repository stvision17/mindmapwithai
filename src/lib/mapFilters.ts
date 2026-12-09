export interface Filterable {
  tags: string[];
  isFavorite: boolean;
  folderId: string | null;
}

export interface MapFilters {
  tag?: string;
  fav?: boolean;
  /** folder id, or "none" for maps outside any folder */
  folder?: string;
}

export function filterMaps<T extends Filterable>(maps: T[], f: MapFilters): T[] {
  const tag = f.tag?.toLowerCase();
  return maps.filter(
    (m) =>
      (!tag || m.tags.some((t) => t.toLowerCase() === tag)) &&
      (!f.fav || m.isFavorite) &&
      (!f.folder || (f.folder === "none" ? m.folderId === null : m.folderId === f.folder)),
  );
}

/** Meeting-only rows have no tags, favorite or folder: any of those filters hides them; a search matches their title. */
export function filterMeetingRows<T extends { title: string }>(rows: T[], f: MapFilters, query = ""): T[] {
  if (f.tag || f.fav || f.folder) return [];
  const q = query.trim().toLowerCase();
  return q ? rows.filter((r) => r.title.toLowerCase().includes(q)) : rows;
}

/** Distinct tags (case-insensitive), most used first. */
export function tagsOf(maps: { tags: string[] }[]): string[] {
  const n = new Map<string, { label: string; count: number }>();
  for (const m of maps)
    for (const t of m.tags) {
      const k = t.toLowerCase();
      const e = n.get(k);
      if (e) e.count++;
      else n.set(k, { label: t, count: 1 });
    }
  return [...n.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "ko")).map((e) => e.label);
}

export function parseFilters(sp: Record<string, string | string[] | undefined>): MapFilters {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
  return { tag: one(sp.tag), fav: one(sp.fav) === "1", folder: one(sp.folder) };
}
