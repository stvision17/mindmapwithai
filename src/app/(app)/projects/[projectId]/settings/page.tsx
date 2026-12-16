import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Lock } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { getActiveProject, getProjectRole, listMembers } from "@/server/services/projects";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ProjectSettings } from "@/components/projects/ProjectSettings";
import { ROLE_LABEL } from "@/lib/format";
import { StorageCard } from "@/components/projects/StorageCard";
import { storageErrorText } from "@/lib/storageErrors";
import { projectStorage } from "@/server/storage/project";
import { googleConfigured } from "@/server/storage/google";
import { getFeatures } from "@/server/authz/features";
import { featureOffMessage } from "@/lib/features";

export const dynamic = "force-dynamic";
export const metadata = { title: "프로젝트 설정" };

export default async function ProjectSettingsPage({ params, searchParams }: PageProps<"/projects/[projectId]/settings">) {
  const me = await requireUser(await headers());
  const { projectId } = await params;
  const db = getRuntime().db;
  // Members only: listMembers itself does no authorisation.
  const [p, role] = await Promise.all([getActiveProject(db, projectId), getProjectRole(db, me.id, projectId)]);
  if (!p || !role) notFound();
  const storageError = (await searchParams).storage_error;
  const storageCard = (
    <StorageCard
      projectId={p.id}
      storage={await projectStorage(db, me, p.id)}
      googleEnabled={googleConfigured()}
      connectOff={featureOffMessage(await getFeatures(db, me.id), "storage")}
      error={storageErrorText(storageError)}
    />
  );

  return (
    <div className="max-w-4xl space-y-6">
      <header>
        <p className="text-sm font-medium text-muted-foreground">
          <Link href={`/projects/${p.id}`} className="inline-flex min-h-11 items-center hover:underline">
            프로젝트
          </Link>{" "}
          / 설정
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-[1.75rem]">{p.name}</h1>
          <Badge tone="primary">{p.isPersonal ? "개인" : ROLE_LABEL[role]}</Badge>
        </div>
      </header>

      {storageCard}
      {p.isPersonal ? (
        <Card className="flex items-start gap-3 p-5">
          <Lock aria-hidden className="mt-0.5 size-5 text-muted-foreground" />
          <div>
            <p className="font-semibold">나만 보는 개인 프로젝트예요</p>
            <p className="mt-0.5 text-sm text-muted-foreground">
              다른 사람과 함께 쓰려면 새 프로젝트를 만들어 초대해 보세요. 맵 하나만 보여 주고 싶다면 맵 공유를 쓰면 돼요.
            </p>
          </div>
        </Card>
      ) : (
        <ProjectSettings
          projectId={p.id}
          projectName={p.name}
          meId={me.id}
          myRole={role}
          members={(await listMembers(db, p.id)).map((m) => ({
            userId: m.userId,
            username: m.username ?? "",
            nickname: m.nickname,
            role: m.role,
          }))}
        />
      )}
    </div>
  );
}
