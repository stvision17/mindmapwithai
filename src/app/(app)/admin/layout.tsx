import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/server/auth/session";
import { AdminTabs } from "./AdminTabs";
import { getRuntime } from "@/server/runtime";
import { mailEnabled } from "@/server/mail/config";
import { outboxCounts } from "@/server/mail/outbox";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const me = await getSessionUser(await headers());
  if (me?.role !== "admin") redirect("/");
  const mail = mailEnabled() ? await outboxCounts(getRuntime().db) : null;
  return (
    <div className="space-y-6">
      <div>
        <p className="text-sm font-semibold tracking-wide text-muted-foreground">관리자</p>
        <div className="mt-3">
          <AdminTabs />
        </div>
        <p className="mt-2 text-xs text-muted-foreground" data-testid="admin-mail-status">
          {mail ? `메일 켜짐 · 보낼 메일 ${mail.pending} · 보냄 ${mail.sent} · 포기 ${mail.dead} (최근 30일)` : "메일 꺼짐"}
        </p>
      </div>
      {children}
    </div>
  );
}
