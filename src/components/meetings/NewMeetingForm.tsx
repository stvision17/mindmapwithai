"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Mic, Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { markAutostart } from "@/lib/meetings/autostart";

type Project = {
  id: string;
  name: string;
  members: { userId: string; name: string }[];
  /** Maps the user could start this meeting on (음성회의로 전환); `reason` set = shown but not choosable. */
  maps: { id: string; title: string; reason: string | null }[];
};

/**
 * 새 회의: project, title, attendees (project members picked from a list, plus free-typed names), then
 * 「녹음 시작」 (opens the meeting page recording at once) or 「녹음 파일 올리기」 (opens it with the file picker).
 * `source` (from 새로 만들기) shows only that one.
 */
export function NewMeetingForm({
  projects,
  locked,
  me,
  source,
  initialMapId,
}: {
  projects: Project[];
  /** Opened from a project page: its one project, shown but not changeable. */
  locked?: boolean;
  me: { id: string; name: string };
  source?: "live" | "upload";
  /** From a map row's 음성회의로 전환: that map (of the first project) starts chosen as 기존 맵. */
  initialMapId?: string;
}) {
  const router = useRouter();
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");
  // from 음성회의로 전환: that map chosen; one that can't be used keeps 기존 맵 on with the reason (never a silent 새 맵)
  const asked = initialMapId ? projects[0]?.maps.find((x) => x.id === initialMapId) : undefined;
  const initialMap = asked && !asked.reason ? asked : undefined;
  const [title, setTitle] = useState(initialMap?.title ?? "");
  // "" = no map chosen yet (with 기존 맵) or 새 맵
  const [mapId, setMapId] = useState(initialMap?.id ?? "");
  const [existing, setExisting] = useState(!!initialMapId);
  const [mapNote, setMapNote] = useState<string | null>(
    initialMapId && !initialMap ? `${asked ? `「${asked.title}」은 고를 수 없어요: ${asked.reason}` : "이 맵으로는 회의를 시작할 수 없어요"}. 다른 맵을 고르거나 새 맵으로 시작하세요.` : null,
  );
  const [picked, setPicked] = useState<Set<string>>(() => new Set([me.id]));
  const [names, setNames] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [mapMode, setMapMode] = useState<"auto" | "manual">("auto");
  const [busy, setBusy] = useState<"live" | "upload" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const project = projects.find((p) => p.id === projectId);

  function addName() {
    const n = draft.trim().slice(0, 60);
    if (n && !names.includes(n)) setNames((x) => [...x, n]);
    setDraft("");
  }

  async function create(source: "live" | "upload") {
    if (!title.trim()) return setError("회의 제목을 입력해 주세요");
    if (existing && !mapId) return setError("회의에 쓸 맵을 골라 주세요");
    setBusy(source);
    setError(null);
    const members = project?.members.filter((x) => picked.has(x.userId)) ?? [];
    const pending = draft.trim() ? [...names, draft.trim().slice(0, 60)] : names;
    try {
      const res = await fetch("/api/meetings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId,
          title: title.trim(),
          source,
          ...(source === "live" ? { mapMode } : {}),
          ...(existing ? { mapId } : {}),
          attendees: [...members.map((x) => ({ userId: x.userId, name: x.name })), ...pending.map((name) => ({ name }))],
        }),
      });
      const body = (await res.json().catch(() => null)) as { meeting?: { id: string }; message?: string } | null;
      if (!res.ok || !body?.meeting) {
        setBusy(null);
        return setError(body?.message ?? "회의를 만들지 못했어요");
      }
      // the meeting page starts recording only with this one-shot marker (never from the URL)
      if (source === "live") markAutostart(body.meeting.id);
      router.push(`/meetings/${body.meeting.id}`);
    } catch {
      setBusy(null);
      setError("네트워크 오류로 회의를 만들지 못했어요");
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void create(source ?? "live");
      }}
      className="space-y-5 rounded-tile border border-border bg-card p-5 shadow-card"
    >
      {locked ? (
        <div>
          <span className="mb-1.5 block text-sm font-semibold">프로젝트</span>
          <p data-testid="meeting-project" className="flex min-h-11 items-center rounded-control bg-muted px-3 text-[0.9375rem]">
            {project?.name}
          </p>
        </div>
      ) : (
        <label className="block">
          <span className="mb-1.5 block text-sm font-semibold">프로젝트</span>
          <Select
            value={projectId}
            onChange={(e) => {
              setProjectId(e.target.value);
              setPicked(new Set([me.id]));
              setExisting(false);
              setMapId("");
              setMapNote(null);
            }}
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </label>
      )}
      <label className="block">
        <span className="mb-1.5 block text-sm font-semibold">회의 제목</span>
        <Input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="예: 주간 기획 회의" />
      </label>

      <fieldset>
        <legend className="mb-1.5 text-sm font-semibold">참석자</legend>
        {project && project.members.length > 0 && (
          <div role="group" aria-label="프로젝트 멤버" className="flex flex-wrap gap-1.5">
            {project.members.map((x) => {
              const on = picked.has(x.userId);
              return (
                <button
                  key={x.userId}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    setPicked((s) => {
                      const n = new Set(s);
                      if (on) n.delete(x.userId);
                      else n.add(x.userId);
                      return n;
                    })
                  }
                  className={cn(
                    "h-11 cursor-pointer rounded-full border px-3.5 text-sm font-semibold transition-colors",
                    on ? "border-primary bg-primary-soft text-primary-soft-foreground" : "border-input bg-card hover:bg-accent",
                  )}
                >
                  {x.name}
                </button>
              );
            })}
          </div>
        )}
        <div className="mt-2 flex gap-2">
          <Input
            aria-label="참석자 이름 더하기"
            value={draft}
            maxLength={60}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                addName();
              }
            }}
            placeholder="멤버가 아닌 사람 이름"
          />
          <Button type="button" variant="outline" onClick={addName}>
            더하기
          </Button>
        </div>
        {names.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {names.map((n) => (
              <li key={n} className="inline-flex h-9 items-center gap-1 rounded-full bg-muted pr-1 pl-3 text-sm">
                {n}
                <button
                  type="button"
                  aria-label={`${n} 빼기`}
                  onClick={() => setNames((x) => x.filter((y) => y !== n))}
                  className="grid size-7 cursor-pointer place-items-center rounded-full hover:bg-accent"
                >
                  <X aria-hidden className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-1.5 text-xs text-muted-foreground">참석자 수는 화자 나누기에 쓰여요. 말하지 않은 사람이 있어도 괜찮아요.</p>
      </fieldset>

      <fieldset>
        <legend className="mb-1.5 text-sm font-semibold">회의 맵</legend>
        <div className="flex flex-wrap gap-4 text-sm">
          {([[false, "새 맵"], [true, "기존 맵"]] as const).map(([v, label]) => (
            <label key={label} className="inline-flex min-h-11 cursor-pointer items-center gap-2">
              <input type="radio" name="mapTarget" checked={existing === v} onChange={() => {
                  setExisting(v);
                  setMapNote(null);
                }} className="size-4 accent-primary" />
              {label}
            </label>
          ))}
        </div>
        {mapNote && (
          <p role="status" data-testid="map-note" className="mt-1 rounded-control bg-muted px-3 py-2 text-sm">
            {mapNote}
          </p>
        )}
        {existing && (
          <Select aria-label="회의에 쓸 맵" value={mapId} onChange={(e) => {
              setMapId(e.target.value);
              setMapNote(null);
            }} className="mt-1">
            <option value="">맵을 고르세요</option>
            {(project?.maps ?? []).map((x) => (
              <option key={x.id} value={x.id} disabled={!!x.reason}>
                {x.reason ? `${x.title} — ${x.reason}` : x.title}
              </option>
            ))}
          </Select>
        )}
        <p className="mt-1 text-xs text-muted-foreground">
          {existing ? "고른 맵에 회의 내용이 더해지고 정리돼요. 바뀌기 전 맵은 버전으로 남아요." : "회의 맵을 새로 만들어요."}
        </p>
      </fieldset>

      {source !== "upload" && (
        <fieldset>
          <legend className="mb-1.5 text-sm font-semibold">맵 정리 방식</legend>
          <div className="flex flex-wrap gap-4 text-sm">
            {([["auto", "AI 자동"], ["manual", "직접 정리"]] as const).map(([v, label]) => (
              <label key={v} className="inline-flex min-h-11 cursor-pointer items-center gap-2">
                <input type="radio" name="mapMode" value={v} checked={mapMode === v} onChange={() => setMapMode(v)} className="size-4 accent-primary" />
                {label}
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">녹음 시작에만 적용돼요. 직접 정리는 AI가 맵을 고치지 않고 보고서만 만들어요.</p>
        </fieldset>
      )}

      {error && (
        <p role="alert" className="rounded-control bg-destructive-soft px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {source !== "live" && (
          // upload only: it is the form's submit button, so Enter starts the upload flow
          <Button
            type={source === "upload" ? "submit" : "button"}
            variant={source ? "default" : "outline"}
            disabled={!!busy}
            onClick={source === "upload" ? undefined : () => void create("upload")}
          >
            <Upload aria-hidden />
            녹음 파일 올리기
          </Button>
        )}
        {source !== "upload" && (
          <Button type="submit" disabled={!!busy}>
            <Mic aria-hidden />
            녹음 시작
          </Button>
        )}
      </div>
    </form>
  );
}
