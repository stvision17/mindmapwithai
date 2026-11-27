import Link from "next/link";
import { headers } from "next/headers";
import { requireAdmin } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listAllProjects, listMembers } from "@/server/services/projects";
import { ReassignOwner } from "./ReassignOwner";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

export const dynamic = "force-dynamic";

export default async function AdminProjectsPage() {
  await requireAdmin(await headers());
  const db = getRuntime().db;
  const rows = await listAllProjects(db);
  const membersBy = new Map(await Promise.all(rows.map(async (p) => [p.id, await listMembers(db, p.id)] as const)));
  const th = "px-4 py-3 font-semibold";
  const td = "px-4 py-2";
  return (
    <section className="space-y-5">
      <div>
        <h1 className="text-[1.75rem]">프로젝트</h1>
        <p className="mt-1 text-muted-foreground">모든 사용자의 프로젝트예요. 소유자가 없을 때 다시 지정할 수 있어요.</p>
      </div>
      <Card className="overflow-x-auto">
        <table className="w-full min-w-[48rem] text-left text-sm">
          <thead className="border-b border-border bg-muted/60 text-[0.8125rem] text-muted-foreground">
            <tr>
              <th className={th}>이름</th>
              <th className={th}>유형</th>
              <th className={th}>생성자</th>
              <th className={th}>생성일</th>
              <th className={th}>상태</th>
              <th className={th}>소유자 재지정</th>
              <th className={th}><span className="sr-only">열기</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((p) => (
              <tr key={p.id} data-testid={`project-row-${p.name}`}>
                <td className={`${td} font-medium`}>{p.name}</td>
                <td className={td}>
                  <Badge tone={p.isPersonal ? "neutral" : "primary"}>{p.isPersonal ? "개인" : "공유"}</Badge>
                </td>
                <td className={td}>{p.ownerName}</td>
                <td className={`${td} tabular-nums text-muted-foreground`}>{p.createdAt.toLocaleDateString("ko-KR")}</td>
                <td className={td}>{p.deletedAt ? <Badge tone="outline">삭제됨</Badge> : "정상"}</td>
                <td className={`${td} py-1.5`}>{p.isPersonal ? null : <ReassignOwner projectId={p.id} members={membersBy.get(p.id) ?? []} />}</td>
                <td className={td}>
                  <Link href={`/projects/${p.id}`} className="inline-flex min-h-11 items-center font-semibold text-primary hover:underline">
                    열기
                  </Link>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">
                  프로젝트가 없어요
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
