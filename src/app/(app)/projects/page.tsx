import { headers } from "next/headers";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { listMaps } from "@/server/services/maps";
import { ProjectCard, projectCards } from "@/components/projects/ProjectCard";
import { CreateProjectForm } from "@/components/projects/CreateProjectForm";
import { Card } from "@/components/ui/card";

export const dynamic = "force-dynamic";
export const metadata = { title: "프로젝트" };

export default async function ProjectsPage() {
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const [projects, maps] = await Promise.all([listProjectsForUser(db, me.id), listMaps(db, me.id, { sort: "updated" })]);
  const cards = projectCards(projects, maps);

  return (
    <div className="space-y-8">
      <header>
        <h1 className="text-[1.75rem]">프로젝트</h1>
        <p className="mt-1 text-muted-foreground">함께 쓰는 공간이에요. 프로젝트마다 멤버와 맵을 따로 관리해요.</p>
      </header>

      <Card className="p-4">
        <CreateProjectForm />
      </Card>

      <section aria-label="프로젝트 목록" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4 min-[1900px]:grid-cols-5">
        {cards.map((p) => (
          <ProjectCard key={p.id} p={p} />
        ))}
      </section>
      {cards.length === 1 && (
        <p className="text-center text-sm text-muted-foreground">팀이나 가족과 함께 쓸 프로젝트를 위에서 만들어 보세요.</p>
      )}
    </div>
  );
}
