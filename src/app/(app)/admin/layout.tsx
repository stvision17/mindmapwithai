import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/server/auth/session";
import { AdminTabs } from "./AdminTabs";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const me = await getSessionUser(await headers());
  if (me?.role !== "admin") redirect("/");
  return (
    <div className="space-y-6">
      <div>
        <p className="text-sm font-semibold tracking-wide text-muted-foreground">관리자</p>
        <div className="mt-3">
          <AdminTabs />
        </div>
      </div>
      {children}
    </div>
  );
}
