import { redirect } from "next/navigation";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** 일정 lives on the home now: same choices, same meaning (the old page opened on the table). */
export default async function SchedulePage({ searchParams }: PageProps<"/schedule">) {
  const sp = await searchParams;
  const p = new URLSearchParams();
  for (const k of ["view", "project", "month", "maps"]) {
    const v = first(sp[k]);
    if (v) p.set(k, v);
  }
  if (p.get("view") !== "calendar") p.set("view", "table");
  redirect(`/?${p}`);
}
