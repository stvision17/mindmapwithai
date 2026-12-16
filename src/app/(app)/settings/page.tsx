import Link from "next/link";
import { headers } from "next/headers";
import { KeyRound } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { getProfile } from "@/server/services/accounts";
import { listTokens } from "@/server/services/apiTokens";
import { feedStatus } from "@/server/services/calendarFeed";
import { Panel } from "@/components/ui/card";
import { buttonVariants } from "@/components/ui/button";
import { ThemeCards } from "@/components/shell/ThemeSwitch";
import { ProfileForm } from "./ProfileForm";
import { TokensSection } from "./TokensSection";
import { CalendarFeedSection } from "./CalendarFeedSection";
import { MailSection } from "./MailSection";
import { mailEnabled } from "@/server/mail/config";
import { getMailPrefs } from "@/server/mail/recipients";
import { isValidContactEmail } from "@/lib/email";
import { StorageSection } from "./StorageSection";
import { storageErrorText } from "@/lib/storageErrors";
import { googleConfigured } from "@/server/storage/google";
import { personalConnection } from "@/server/storage/connections";
import { featureOffMessage } from "@/lib/features";
import { getFeatures } from "@/server/authz/features";

export const dynamic = "force-dynamic";
export const metadata = { title: "내 설정" };

export default async function MySettingsPage({ searchParams }: { searchParams: Promise<{ storage_error?: string }> }) {
  const me = await requireUser(await headers());
  const db = getRuntime().db;
  const profile = await getProfile(db, me.id);
  const tokens = (await listTokens(db, me.id)).map((t) => ({
    ...t,
    createdAt: t.createdAt.toISOString(),
    lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
  }));
  const fs = await feedStatus(db, me.id);
  const mailOn = mailEnabled();
  // no mail_pref query while mail is off (the section only shows the off notice)
  const mailPrefs = mailOn ? await getMailPrefs(db, me.id) : { invite: true, digest: true, meeting_report: true, signup: true };
  const google = googleConfigured();
  const conn = google ? await personalConnection(db, me.id) : null;
  const storageError = storageErrorText((await searchParams).storage_error);
  const feed = fs ? { createdAt: fs.createdAt.toISOString(), lastUsedAt: fs.lastUsedAt?.toISOString() ?? null } : null;
  return (
    <div className="max-w-6xl space-y-6">
      <header>
        <h1 className="text-[1.75rem]">내 설정</h1>
        <p className="mt-1 text-muted-foreground">이름과 연락처, 화면 테마를 바꿀 수 있어요.</p>
      </header>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <div className="space-y-6">
          <Panel title="내 정보">
            <ProfileForm profile={profile} />
          </Panel>
          <Panel title="화면 테마" description="나에게만 적용돼요. 상단 바에서도 바로 바꿀 수 있어요.">
            <ThemeCards current={profile.theme} />
          </Panel>
          <Panel title="Claude CLI 연결">
            <TokensSection tokens={tokens} />
          </Panel>
          {google && (
            <Panel title="내 저장소">
              <StorageSection
                connection={conn ? { id: conn.id, email: conn.accountEmail, status: conn.status === "broken" ? "broken" : "ok" } : null}
                offReason={featureOffMessage(await getFeatures(db, me.id), "storage")}
                error={storageError}
              />
            </Panel>
          )}
          <Panel title="달력 구독">
            <CalendarFeedSection feed={feed} />
          </Panel>
          <Panel title="메일 알림">
            <MailSection
              enabled={mailOn}
              isAdmin={me.role === "admin"}
              hasAddress={isValidContactEmail(profile.contactEmail)}
              prefs={mailPrefs}
            />
          </Panel>
        </div>
        <Panel title="계정">
          <dl className="space-y-3 text-sm">
            <div>
              <dt className="text-muted-foreground">아이디</dt>
              <dd className="mt-0.5 font-semibold">@{profile.username}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">권한</dt>
              <dd className="mt-0.5 font-semibold">{me.role === "admin" ? "관리자" : "일반 사용자"}</dd>
            </div>
          </dl>
          <Link href="/change-password" className={buttonVariants({ variant: "outline", className: "mt-5 w-full" })}>
            <KeyRound aria-hidden />
            비밀번호 바꾸기
          </Link>
        </Panel>
      </div>
    </div>
  );
}
