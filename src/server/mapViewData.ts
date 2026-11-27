import type { DB } from "@/server/db/client";
import { monthGrid, parseMonth, type ActivityItem } from "@/lib/calendar";
import { parseView, type MapView } from "@/lib/mapViews";
import { listMapActivity } from "@/server/services/maps";

type Params = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** View + month from the URL, and (calendar view only) the activity for the visible weeks. */
export async function loadViewData(
  db: DB,
  userId: string,
  sp: Params,
  onlyMapIds: ReadonlySet<string>,
): Promise<{ view: MapView; month: string; activity: ActivityItem[] }> {
  const view = parseView(sp.view);
  const month = parseMonth(first(sp.month));
  if (view !== "calendar") return { view, month, activity: [] };
  const { from, to } = monthGrid(month);
  const all = await listMapActivity(db, userId, { from, to });
  return { view, month, activity: all.filter((a) => onlyMapIds.has(a.mapId)) };
}
