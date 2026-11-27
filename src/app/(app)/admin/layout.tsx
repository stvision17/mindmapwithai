import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/server/auth/session";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const me = await getSessionUser(await headers());
  if (me?.role !== "admin") redirect("/");
  return (
    <div className="mx-auto w-full max-w-4xl space-y-6 p-6">
      <nav className="flex gap-4 border-b pb-3 text-sm">
        <Link href="/admin/users">사용자</Link>
        <Link href="/admin/projects">프로젝트</Link>
        <Link href="/admin/settings">설정</Link>
        <Link href="/" className="ml-auto">홈</Link>
      </nav>
      {children}
    </div>
  );
}
