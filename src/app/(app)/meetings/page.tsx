import { redirect } from "next/navigation";

const UUID = /^[0-9a-f-]{36}$/i;

/** Meetings live in the map list now (🎙 rows): the old address goes to /maps, keeping `?project=`. */
export default async function MeetingsPage({ searchParams }: PageProps<"/meetings">) {
  const p = (await searchParams).project;
  redirect(typeof p === "string" && UUID.test(p) ? `/maps?project=${p}` : "/maps");
}
