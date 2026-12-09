"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { ArrowUpDown, ExternalLink, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input, Select, fieldClass } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/empty";
import { CalendarDays } from "lucide-react";
import {
  parseSort,
  sortItems,
  STATUS_LABEL,
  STATUS_ORDER,
  type ScheduleSort,
  type ScheduleStatus,
} from "@/lib/schedule";

export interface TableItem {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  startDate: string;
  endDate: string;
  assignee: string | null;
  status: ScheduleStatus;
  mapId: string | null;
  mapTitle: string | null;
  memo: string | null;
}
export interface TableProject {
  id: string;
  name: string;
  canEdit: boolean;
  maps: { id: string; title: string }[];
}

const SORTS: { key: ScheduleSort; label: string }[] = [
  { key: "start", label: "시작일순" },
  { key: "end", label: "종료일순" },
  { key: "title", label: "제목순" },
  { key: "status", label: "상태순" },
];

const todayKst = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
const cell = cn(fieldClass, "h-10 min-w-0 px-2.5 text-sm pointer-coarse:h-11");

async function call(url: string, method: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { ok: res.ok, data: await res.json().catch(() => ({})) };
  } catch {
    return { ok: false, data: { message: "네트워크 오류입니다" } };
  }
}

function Row({ item, project, onError, onChanged }: { item: TableItem; project: TableProject | undefined; onError: (m: string) => void; onChanged: () => void }) {
  const editable = !!project?.canEdit;
  const [v, setV] = useState(item);
  const [busy, setBusy] = useState(false);
  const [rev, setRev] = useState(0); // remounts the inputs to drop rejected edits

  async function save(patch: Partial<Record<keyof TableItem, string | null>>) {
    const key = Object.keys(patch)[0] as keyof TableItem;
    if ((patch[key] ?? null) === (v[key] ?? null) || (patch[key] === "" && v[key] === null)) return;
    setBusy(true);
    onError("");
    const r = await call(`/api/schedule/${item.id}`, "PATCH", patch);
    setBusy(false);
    if (!r.ok) {
      onError((r.data.message as string) ?? "저장하지 못했어요");
      setRev((n) => n + 1);
      onChanged();
      return;
    }
    const next = r.data.item as TableItem;
    setV({ ...v, ...next });
    onChanged();
  }

  async function remove() {
    if (!window.confirm(`‘${v.title}’ 일정을 지울까요?`)) return;
    const r = await call(`/api/schedule/${item.id}`, "DELETE");
    if (!r.ok) return onError((r.data.message as string) ?? "지우지 못했어요");
    onChanged();
  }

  const blur = (k: "title" | "assignee" | "memo" | "startDate" | "endDate") => (e: React.FocusEvent<HTMLInputElement>) => {
    const val = e.currentTarget.value.trim();
    if (k === "title" && !val) {
      e.currentTarget.value = v.title;
      return;
    }
    if ((k === "startDate" || k === "endDate") && !val) {
      e.currentTarget.value = v[k];
      return;
    }
    void save({ [k]: val });
  };
  const keyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") e.currentTarget.blur();
  };

  const mapOptions = project?.maps ?? [];
  const lostMap = v.mapId && !mapOptions.some((m) => m.id === v.mapId);

  return (
    <tr data-testid="schedule-row" data-status={v.status} aria-busy={busy} className="border-t border-border align-top">
      <td className="min-w-44 p-1.5">
        <Input key={`제목${rev}`} aria-label="제목" defaultValue={v.title} readOnly={!editable} maxLength={200} onBlur={blur("title")} onKeyDown={keyDown} className={cell} />
        <p className="mt-1 px-1 text-xs text-muted-foreground">{v.projectName}</p>
      </td>
      <td className="min-w-60 p-1.5">
        <div className="flex items-center gap-1.5">
          <Input key={`시작일${rev}`} aria-label="시작일" type="date" defaultValue={v.startDate} readOnly={!editable} onBlur={blur("startDate")} className={cn(cell, "w-[8.5rem]")} />
          <span aria-hidden className="text-muted-foreground">
            ~
          </span>
          <Input key={`종료일${rev}`} aria-label="종료일" type="date" defaultValue={v.endDate} readOnly={!editable} onBlur={blur("endDate")} className={cn(cell, "w-[8.5rem]")} />
        </div>
      </td>
      <td className="min-w-28 p-1.5">
        <Input key={`담당${rev}`} aria-label="담당" defaultValue={v.assignee ?? ""} readOnly={!editable} maxLength={50} onBlur={blur("assignee")} onKeyDown={keyDown} className={cell} placeholder="담당자" />
      </td>
      <td className="min-w-28 p-1.5">
        <Select aria-label="상태" value={v.status} disabled={!editable} onChange={(e) => void save({ status: e.target.value })} className={cn(cell, "pr-8")}>
          {STATUS_ORDER.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </Select>
      </td>
      <td className="min-w-44 p-1.5">
        <div className="flex items-center gap-1.5">
          <Select aria-label="연결된 맵" value={v.mapId ?? ""} disabled={!editable} onChange={(e) => void save({ mapId: e.target.value || null })} className={cn(cell, "pr-8")}>
            <option value="">연결 없음</option>
            {lostMap && <option value={v.mapId!}>{v.mapTitle ?? "(삭제된 맵)"}</option>}
            {mapOptions.map((m) => (
              <option key={m.id} value={m.id}>
                {m.title}
              </option>
            ))}
          </Select>
          {v.mapId && v.mapTitle && (
            <Link
              href={`/maps/${v.mapId}`}
              aria-label={`맵 열기: ${v.mapTitle}`}
              title="맵 열기"
              data-testid="schedule-map-link"
              className="grid size-10 shrink-0 place-items-center rounded-control text-primary hover:bg-accent pointer-coarse:size-11"
            >
              <ExternalLink aria-hidden className="size-4" />
            </Link>
          )}
        </div>
      </td>
      <td className="min-w-44 p-1.5">
        <Input key={`메모${rev}`} aria-label="메모" defaultValue={v.memo ?? ""} readOnly={!editable} maxLength={2000} onBlur={blur("memo")} onKeyDown={keyDown} className={cell} placeholder="메모" />
      </td>
      <td className="w-14 p-1.5">
        {editable && (
          <button
            type="button"
            onClick={remove}
            aria-label={`일정 지우기: ${v.title}`}
            className="grid size-10 place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-destructive focus-visible:ring-3 focus-visible:ring-ring/35 focus-visible:outline-none pointer-coarse:size-11"
          >
            <Trash2 aria-hidden className="size-4" />
          </button>
        )}
      </td>
    </tr>
  );
}

function AddForm({ projects, defaultProjectId, onError, onAdded }: { projects: TableProject[]; defaultProjectId?: string; onError: (m: string) => void; onAdded: () => void }) {
  const today = todayKst();
  const [projectId, setProjectId] = useState(defaultProjectId && projects.some((p) => p.id === defaultProjectId) ? defaultProjectId : projects[0].id);
  const [title, setTitle] = useState("");
  const [start, setStart] = useState(today);
  const [end, setEnd] = useState(today);
  const [busy, setBusy] = useState(false);
  // 「+ 일정」 from the calendar lands here with #schedule-add: start typing right away
  useEffect(() => {
    if (location.hash === "#schedule-add") document.getElementById("schedule-add-title")?.focus();
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    onError("");
    const r = await call("/api/schedule", "POST", { projectId, title, startDate: start, endDate: end });
    setBusy(false);
    if (!r.ok) return onError((r.data.message as string) ?? "추가하지 못했어요");
    setTitle("");
    onAdded();
  }

  return (
    <form id="schedule-add" onSubmit={submit} aria-label="일정 추가" className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-card p-4 shadow-card">
      {projects.length > 1 && (
        <label className="block space-y-1.5">
          <span className="block text-sm font-medium">프로젝트</span>
          <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="w-44">
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </label>
      )}
      <label className="block min-w-48 flex-1 space-y-1.5">
        <span className="block text-sm font-medium">새 일정 제목</span>
        <Input id="schedule-add-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required placeholder="예: 기획안 제출" />
      </label>
      <label className="block space-y-1.5">
        <span className="block text-sm font-medium">시작일</span>
        <Input type="date" value={start} onChange={(e) => setStart(e.target.value)} required className="w-40" />
      </label>
      <label className="block space-y-1.5">
        <span className="block text-sm font-medium">종료일</span>
        <Input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} required className="w-40" />
      </label>
      <Button type="submit" disabled={busy || !title.trim()}>
        <Plus aria-hidden />
        일정 추가
      </Button>
    </form>
  );
}

/** 「+ 일정」: brings the add form's title box into focus (in place on the table, via #schedule-add from elsewhere). */
export function AddScheduleLink({ href, className }: { href: string; className: string }) {
  return (
    <Link
      href={href}
      className={className}
      onClick={(e) => {
        const input = document.getElementById("schedule-add-title");
        if (!input) return;
        e.preventDefault();
        input.scrollIntoView({ block: "nearest" });
        input.focus();
      }}
    >
      <Plus aria-hidden />
      일정
    </Link>
  );
}

/** 관리표: edit cells in place, filter by status, sort. `canAdd` false hides the add form (e.g. a viewer's project is picked). */
export function ScheduleTable({
  items,
  projects,
  defaultProjectId,
  canAdd = true,
}: {
  items: TableItem[];
  projects: TableProject[];
  defaultProjectId?: string;
  canAdd?: boolean;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [status, setStatus] = useState<ScheduleStatus | "">("");
  const [sort, setSort] = useState<ScheduleSort>("start");
  const [error, setError] = useState("");
  const refresh = () => startTransition(() => router.refresh());
  const byId = new Map(projects.map((p) => [p.id, p]));
  const addable = canAdd ? projects.filter((p) => p.canEdit) : [];

  const shown = sortItems(items.filter((i) => !status || i.status === status), sort);

  return (
    <div className="space-y-4">
      {addable.length > 0 && <AddForm projects={addable} defaultProjectId={defaultProjectId} onError={setError} onAdded={refresh} />}

      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label="상태 필터" className="inline-flex rounded-control border border-input bg-card p-0.5">
          {([["", "전체"], ...STATUS_ORDER.map((s) => [s, STATUS_LABEL[s]])] as [string, string][]).map(([k, label]) => (
            <button
              key={k || "all"}
              type="button"
              aria-pressed={status === k}
              onClick={() => setStatus(k as ScheduleStatus | "")}
              className={cn(
                "inline-flex h-10 min-w-14 items-center justify-center rounded-[calc(var(--control-radius)-2px)] px-3 text-sm font-semibold transition-colors duration-150 pointer-coarse:h-11",
                status === k ? "bg-primary-soft text-primary-soft-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="ml-auto inline-flex items-center gap-2 text-sm text-muted-foreground">
          <ArrowUpDown aria-hidden className="size-4" />
          <span className="sr-only">정렬</span>
          <Select aria-label="정렬" value={sort} onChange={(e) => setSort(parseSort(e.target.value))} className="w-36">
            {SORTS.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </Select>
        </label>
      </div>

      <p role="alert" className={cn("text-sm text-destructive", !error && "hidden")}>
        {error}
      </p>

      {shown.length === 0 ? (
        <EmptyState Icon={CalendarDays} title={items.length ? "조건에 맞는 일정이 없어요" : "아직 일정이 없어요"} className="rounded-xl border border-dashed border-border bg-card py-12">
          {items.length === 0 && addable.length > 0 ? "위에서 제목과 기간을 넣어 첫 일정을 추가해 보세요." : undefined}
        </EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
          <table className="w-full min-w-[58rem] border-collapse text-left text-sm">
            <caption className="sr-only">일정 관리표</caption>
            <thead className="bg-muted/60 text-xs font-semibold text-muted-foreground">
              <tr>
                {["제목", "기간", "담당", "상태", "연결된 맵", "메모"].map((h) => (
                  <th key={h} scope="col" className="px-3 py-2.5">
                    {h}
                  </th>
                ))}
                <th scope="col" className="w-14 px-3 py-2.5">
                  <span className="sr-only">지우기</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((i) => (
                <Row key={i.id} item={i} project={byId.get(i.projectId)} onError={setError} onChanged={refresh} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
