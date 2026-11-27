import Link from "next/link";
import { headers } from "next/headers";
import { requireAdmin } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { listAllProjects, listMembers } from "@/server/services/projects";
import { ReassignOwner } from "./ReassignOwner";

export const dynamic = "force-dynamic";

export default async function AdminProjectsPage() {
  await requireAdmin(await headers());
  const db = getRuntime().db;
  const rows = await listAllProjects(db);
  const membersBy = new Map(await Promise.all(rows.map(async (p) => [p.id, await listMembers(db, p.id)] as const)));
  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">프로젝트</h1>
      <table className="w-full text-left text-sm">
        <thead>
          <tr><th>이름</th><th>유형</th><th>생성자</th><th>생성일</th><th>상태</th><th>소유자 재지정</th><th></th></tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.id} data-testid={`project-row-${p.name}`} className="border-t">
              <td>{p.name}</td>
              <td>{p.isPersonal ? "개인" : "공유"}</td>
              <td>{p.ownerName}</td>
              <td>{p.createdAt.toLocaleDateString("ko-KR")}</td>
              <td>{p.deletedAt ? "삭제됨" : "정상"}</td>
              <td>{p.isPersonal ? null : <ReassignOwner projectId={p.id} members={membersBy.get(p.id) ?? []} />}</td>
              <td><Link href={`/projects/${p.id}`}>열기</Link></td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr><td colSpan={7} className="py-2 text-neutral-500">프로젝트가 없습니다</td></tr>
          )}
        </tbody>
      </table>
    </section>
  );
}
