import { redirect } from "next/navigation";

const UUID = /^[0-9a-f-]{36}$/i;

/** Meetings live in the map lists now (🎙 rows): /meetings goes to /maps, /meetings?project=X to that project's page. */
export default async function MeetingsPage({ searchParams }: PageProps<"/meetings">) {
  const p = (await searchParams).project;
  redirect(typeof p === "string" && UUID.test(p) ? `/projects/${p}` : "/maps");
}
