import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { AppShell } from "@/components/shell/AppShell";
import { meetingsEnabled } from "@/server/meetings/flag";
import { getFeatures } from "@/server/authz/features";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const me = await getSessionUser(await headers());
  if (!me) redirect("/login");
  const db = getRuntime().db;
  const projects = await listProjectsForUser(db, me.id);
  const { isMaster, ...features } = await getFeatures(db, me.id);
  return (
    <AppShell
      user={{ username: me.username, nickname: me.nickname, role: me.role, theme: me.theme, features, isMaster }}
      projects={projects.map((p) => ({ id: p.id, name: p.name, isPersonal: p.isPersonal }))}
      meetingsEnabled={meetingsEnabled()}
    >
      {children}
    </AppShell>
  );
}
