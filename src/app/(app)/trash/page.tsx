import { headers } from "next/headers";
import { Trash2 } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listProjectsForUser } from "@/server/services/projects";
import { listTrash } from "@/server/services/maps";
import { EmptyState } from "@/components/ui/empty";
import { TrashList } from "@/components/maps/TrashList";
import { relativeTime } from "@/lib/format";
import { meetingsEnabled } from "@/server/meetings/flag";

export const dynamic = "force-dynamic";
export const metadata = { title: "휴지통" };

export default async function TrashPage() {
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const [trashed, projects] = await Promise.all([listTrash(db, me.id), listProjectsForUser(db, me.id)]);
  const meetingsOn = meetingsEnabled();
  const owned = new Set(projects.filter((p) => p.myRole === "owner").map((p) => p.id));
  const items = trashed.map((m) => ({
    id: m.id,
    title: m.title,
    projectId: m.projectId,
    projectName: m.projectName,
    deletedLabel: m.deletedAt ? relativeTime(m.deletedAt) : "",
    canPurge: me.role === "admin" || owned.has(m.projectId),
    hasMeeting: meetingsOn && m.hasMeeting,
  }));

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-[1.75rem]">휴지통</h1>
        <p className="mt-1 text-muted-foreground">삭제한 맵은 여기서 다시 살릴 수 있어요. 영구 삭제는 프로젝트 소유자만 할 수 있어요.</p>
      </header>
      {items.length ? (
        <TrashList items={items} />
      ) : (
        <EmptyState Icon={Trash2} title="휴지통이 비어 있어요" className="rounded-xl border border-dashed border-border bg-card py-12">
          삭제한 맵이 있으면 여기에 모여요.
        </EmptyState>
      )}
    </div>
  );
}
