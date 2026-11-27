import { headers } from "next/headers";
import { getSessionUser } from "@/server/auth/session";
import { LogoutButton } from "./logout-button";

export const dynamic = "force-dynamic";

// Placeholder home; the project/map dashboard replaces this in later tasks.
export default async function Home() {
  const me = await getSessionUser(await headers());
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
      <h1 className="text-xl font-semibold">StvisionMindmap</h1>
      {me && <p data-testid="whoami">{me.nickname} ({me.username})</p>}
      <LogoutButton />
    </main>
  );
}
