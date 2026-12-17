"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Check, Copy, Crown, Link2, LogOut, Trash2, UserMinus, UserPlus } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/card";
import { Input, Select } from "@/components/ui/input";
import { ROLE_LABEL } from "@/lib/format";

type Role = "owner" | "editor" | "viewer";
export interface Member {
  userId: string;
  username: string;
  nickname: string;
  role: Role;
}

const ROLE_ORDER: Record<Role, number> = { owner: 0, editor: 1, viewer: 2 };
const ROLE_HINT: Record<Role, string> = {
  owner: "멤버·설정까지 관리",
  editor: "맵을 만들고 고칠 수 있어요",
  viewer: "보기만 할 수 있어요",
};

async function call(url: string, method: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => null);
  const data = ((await res?.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  return { ok: !!res?.ok, data };
}

const msg = (d: Record<string, unknown>, fallback: string) => (typeof d.message === "string" ? d.message : fallback);

export function ProjectSettings({
  projectId,
  projectName,
  meId,
  myRole,
  members,
  isAdmin = false,
}: {
  projectId: string;
  projectName: string;
  meId: string;
  myRole: Role;
  members: Member[];
  /** Signup links make active accounts without approval, so only admins see them. */
  isAdmin?: boolean;
}) {
  const router = useRouter();
  const isOwner = myRole === "owner";
  const sorted = useMemo(
    () =>
      [...members].sort(
        (a, b) =>
          ROLE_ORDER[a.role] - ROLE_ORDER[b.role] ||
          Number(b.userId === meId) - Number(a.userId === meId) ||
          a.nickname.localeCompare(b.nickname, "ko"),
      ),
    [members, meId],
  );
  const [error, setError] = useState("");

  async function run(p: Promise<{ ok: boolean; data: Record<string, unknown> }>, fallback: string) {
    setError("");
    const r = await p;
    if (!r.ok) setError(msg(r.data, fallback));
    else router.refresh();
    return r.ok;
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
      <div className="space-y-6">
        <Panel title="멤버" description={`${members.length}명이 함께하고 있어요`}>
          {error && (
            <p role="alert" className="mb-3 rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
          <ul className="-mx-2 divide-y divide-border/70">
            {sorted.map((m) => (
              <li key={m.userId} data-testid={`member-row-${m.username}`} className="flex flex-wrap items-center gap-3 px-2 py-2.5">
                <Avatar name={m.nickname} seed={m.username} />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-1.5 font-medium">
                    <span className="truncate">{m.nickname}</span>
                    {m.userId === meId && <Badge tone="outline">나</Badge>}
                  </p>
                  <p className="truncate text-sm text-muted-foreground">@{m.username}</p>
                </div>
                {isOwner ? (
                  <div className="flex items-center gap-1">
                    <Select
                      aria-label="역할"
                      value={m.role}
                      onChange={(e) =>
                        run(call(`/api/projects/${projectId}/members/${m.userId}`, "PUT", { role: e.target.value }), "역할을 바꾸지 못했어요")
                      }
                      className="w-32"
                    >
                      <option value="owner">{ROLE_LABEL.owner}</option>
                      <option value="editor">{ROLE_LABEL.editor}</option>
                      <option value="viewer">{ROLE_LABEL.viewer}</option>
                    </Select>
                    {m.userId === meId ? (
                      <span aria-hidden className="size-11" />
                    ) : (
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`${m.nickname} 내보내기`}
                        title="내보내기"
                        onClick={() => run(call(`/api/projects/${projectId}/members/${m.userId}`, "DELETE"), "내보내지 못했어요")}
                      >
                        <UserMinus aria-hidden className="text-muted-foreground" />
                      </Button>
                    )}
                  </div>
                ) : (
                  <Badge tone={m.role === "owner" ? "primary" : "neutral"}>
                    {m.role === "owner" && <Crown aria-hidden className="size-3" />}
                    {ROLE_LABEL[m.role]}
                  </Badge>
                )}
              </li>
            ))}
          </ul>
        </Panel>

        {isOwner && <InviteMember projectId={projectId} onDone={() => router.refresh()} />}
      </div>

      <div className="space-y-6">
        {isOwner && isAdmin && <SignupLink projectId={projectId} />}
        {isOwner && (
          <TransferOwnership
            candidates={sorted.filter((m) => m.userId !== meId)}
            onTransfer={(toUserId) => run(call(`/api/projects/${projectId}/transfer`, "POST", { toUserId }), "소유권을 넘기지 못했어요")}
          />
        )}
        <DangerZone projectId={projectId} projectName={projectName} isOwner={isOwner} />
      </div>
    </div>
  );
}

function InviteMember({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [username, setUsername] = useState("");
  const [role, setRole] = useState<Role>("editor");
  const [hits, setHits] = useState<{ username: string; nickname: string }[]>([]);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [busy, setBusy] = useState(false);

  // Username prefix suggestions.
  useEffect(() => {
    const q = username.trim();
    if (q.length < 2) return;
    const t = setTimeout(async () => {
      const r = await call(`/api/invites/users?q=${encodeURIComponent(q)}`, "GET");
      if (r.ok) setHits((r.data.users as { username: string; nickname: string }[]) ?? []);
    }, 200);
    return () => clearTimeout(t);
  }, [username]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setDone("");
    const r = await call("/api/invites/project", "POST", { projectId, username: username.trim(), role });
    setBusy(false);
    if (!r.ok) {
      setError(msg(r.data, "초대하지 못했어요"));
      return;
    }
    setDone(`@${username.trim()} 님을 ${ROLE_LABEL[role]}(으)로 추가했어요`);
    setUsername("");
    onDone();
  }

  return (
    <Panel title="멤버 초대" description="이미 가입한 사람을 아이디로 바로 추가해요">
      <form onSubmit={submit} className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem_auto] sm:items-end">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">초대할 사용자 아이디</span>
          <Input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            list="invite-suggest"
            autoComplete="off"
            placeholder="예: minji_kim"
            required
          />
        </label>
        <datalist id="invite-suggest">
          {hits.map((h) => (
            <option key={h.username} value={h.username}>
              {h.nickname}
            </option>
          ))}
        </datalist>
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">초대 역할</span>
          <Select value={role} onChange={(e) => setRole(e.target.value as Role)}>
            <option value="editor">{ROLE_LABEL.editor}</option>
            <option value="viewer">{ROLE_LABEL.viewer}</option>
            <option value="owner">{ROLE_LABEL.owner} (공동)</option>
          </Select>
        </label>
        <Button type="submit" disabled={busy || !username.trim()}>
          <UserPlus aria-hidden />
          초대
        </Button>
      </form>
      <p className="mt-2 text-[0.8125rem] text-muted-foreground">{ROLE_HINT[role]}</p>
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {done && (
        <p role="status" className="mt-2 flex items-center gap-1.5 text-sm text-success">
          <Check aria-hidden className="size-4" />
          {done}
        </p>
      )}
    </Panel>
  );
}

function SignupLink({ projectId }: { projectId: string }) {
  const [url, setUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  async function create() {
    setError("");
    const r = await call("/api/invites/signup", "POST", { projectId, role: "editor" });
    if (!r.ok) return setError(msg(r.data, "링크를 만들지 못했어요"));
    const u = String(r.data.url ?? "");
    setUrl(u.startsWith("http") ? u : `${window.location.origin}${u}`);
    setCopied(false);
  }

  return (
    <Panel title="가입 초대 링크" description="아직 계정이 없는 사람에게 보내요. 7일 동안 한 번 쓸 수 있어요.">
      {url ? (
        <div className="space-y-2">
          <Input readOnly value={url} aria-label="초대 링크 주소" onFocus={(e) => e.currentTarget.select()} className="text-sm" />
          <Button
            variant="soft"
            className="w-full"
            onClick={async () => {
              await navigator.clipboard?.writeText(url).catch(() => {});
              setCopied(true);
            }}
          >
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
            {copied ? "복사했어요" : "링크 복사"}
          </Button>
        </div>
      ) : (
        <Button variant="outline" className="w-full" onClick={create}>
          <Link2 aria-hidden />
          링크 만들기
        </Button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </Panel>
  );
}

function TransferOwnership({ candidates, onTransfer }: { candidates: Member[]; onTransfer: (id: string) => Promise<boolean> }) {
  const [to, setTo] = useState("");
  const [confirming, setConfirming] = useState(false);
  const target = candidates.find((c) => c.userId === to);

  return (
    <Panel title="소유권 넘기기" description="넘기면 나는 편집자가 돼요">
      {candidates.length === 0 ? (
        <p className="text-sm text-muted-foreground">먼저 멤버를 초대해 주세요.</p>
      ) : (
        <div className="space-y-3">
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">새 소유자</span>
            <Select
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setConfirming(false);
              }}
            >
              <option value="">멤버 고르기</option>
              {candidates.map((c) => (
                <option key={c.userId} value={c.userId}>
                  {`${c.nickname} (@${c.username})`}
                </option>
              ))}
            </Select>
          </label>
          {confirming && target ? (
            <div className="space-y-2 rounded-lg bg-primary-soft p-3 text-sm text-primary-soft-foreground">
              <p>
                <b>{target.nickname}</b> 님에게 소유권을 넘길까요?
              </p>
              <div className="flex gap-2">
                <Button className="flex-1" onClick={() => onTransfer(to).then(() => setConfirming(false))}>
                  넘기기 확인
                </Button>
                <Button variant="outline" onClick={() => setConfirming(false)}>
                  취소
                </Button>
              </div>
            </div>
          ) : (
            <Button variant="outline" className="w-full" disabled={!to} onClick={() => setConfirming(true)}>
              <Crown aria-hidden />
              소유권 넘기기
            </Button>
          )}
        </div>
      )}
    </Panel>
  );
}

function DangerZone({ projectId, projectName, isOwner }: { projectId: string; projectName: string; isOwner: boolean }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");

  async function go() {
    setError("");
    const r = isOwner
      ? await call(`/api/projects/${projectId}`, "DELETE")
      : await call(`/api/projects/${projectId}/leave`, "POST");
    if (!r.ok) {
      setError(msg(r.data, "처리하지 못했어요"));
      setConfirming(false);
      return;
    }
    router.push("/projects");
    router.refresh();
  }

  const label = isOwner ? "프로젝트 삭제" : "프로젝트 나가기";
  return (
    <Panel title={isOwner ? "프로젝트 삭제" : "프로젝트 나가기"} description={isOwner ? "휴지통으로 옮겨져요. 소유자는 다시 되살릴 수 있어요." : "다시 들어오려면 소유자의 초대가 필요해요."}>
      {confirming ? (
        <div className="space-y-2 rounded-lg bg-destructive-soft p-3 text-sm text-destructive">
          <p>
            ‘{projectName}’ {isOwner ? "프로젝트를 삭제할까요?" : "프로젝트에서 나갈까요?"}
          </p>
          <div className="flex gap-2">
            <Button className="flex-1 bg-destructive text-white hover:bg-[color-mix(in_oklab,var(--destructive),black_12%)]" onClick={go}>
              {isOwner ? "삭제" : "나가기"}
            </Button>
            <Button variant="outline" onClick={() => setConfirming(false)}>
              취소
            </Button>
          </div>
        </div>
      ) : (
        <Button variant="destructive" className="w-full" onClick={() => setConfirming(true)}>
          {isOwner ? <Trash2 aria-hidden /> : <LogOut aria-hidden />}
          {label}
        </Button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </Panel>
  );
}
