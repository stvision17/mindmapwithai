"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import { TEMPLATES, type TemplateKey } from "@/lib/mindmap/templates";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/input";
import { Select } from "@/components/ui/input";

export interface NewMapProject {
  id: string;
  name: string;
  isPersonal: boolean;
}

/** "새 맵" button + modal: title, project and template, then opens the new map. */
export function NewMapDialog({
  projects,
  lockedProjectId,
  defaultProjectId,
  trigger,
}: {
  projects: NewMapProject[];
  /** On a project page the map always goes into that project. */
  lockedProjectId?: string;
  defaultProjectId?: string;
  /** Renders what opens the dialog instead of the 새 맵 button (e.g. a menu item). */
  trigger?: (open: () => void) => ReactNode;
}) {
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState(defaultProjectId ?? projects[0]?.id ?? "");
  const [template, setTemplate] = useState<TemplateKey>("blank");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);

  // open() only sets state, so a trigger can be handed it during render
  useEffect(() => {
    if (show && !ref.current?.open) ref.current?.showModal();
  }, [show]);
  const open = () => {
    setError("");
    setShow(true);
  };
  const close = () => ref.current?.close();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/maps", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, templateKey: template, projectId: (lockedProjectId ?? projectId) || undefined }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.message ?? "맵을 만들지 못했어요");
        setBusy(false);
        return;
      }
      router.push(`/maps/${body.map.id}`);
    } catch {
      setError("네트워크 오류가 났어요. 다시 시도해 주세요");
      setBusy(false);
    }
  }

  return (
    <>
      {trigger ? (
        trigger(open)
      ) : (
        <Button type="button" onClick={open}>
          <Plus aria-hidden />새 맵
        </Button>
      )}
      <dialog
        ref={ref}
        aria-labelledby={titleId}
        onClose={() => setShow(false)}
        onClick={(e) => e.target === ref.current && close()}
        className="m-auto max-h-[92dvh] w-[min(42rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-border bg-card p-0 text-card-foreground shadow-raised backdrop:bg-foreground/35 backdrop:backdrop-blur-[2px]"
      >
        <form onSubmit={submit} className="flex max-h-[92dvh] flex-col">
          <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
            <h2 id={titleId} className="text-lg">
              새 맵 만들기
            </h2>
            <button type="button" aria-label="닫기" onClick={close} className="grid size-11 cursor-pointer place-items-center rounded-control text-muted-foreground hover:bg-accent">
              <X aria-hidden className="size-5" />
            </button>
          </header>

          <div className="space-y-5 overflow-y-auto px-5 py-4">
            <div className={cn("grid gap-4", !lockedProjectId && projects.length > 1 && "sm:grid-cols-2")}>
              <Field label="맵 제목" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required autoFocus placeholder="예: 여름 여행 계획" />
              {!lockedProjectId && projects.length > 1 && (
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">프로젝트</span>
                  <Select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.isPersonal ? "개인" : p.name}
                      </option>
                    ))}
                  </Select>
                </label>
              )}
            </div>

            <fieldset>
              <legend className="mb-2 text-sm font-medium">템플릿</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {(Object.entries(TEMPLATES) as [TemplateKey, (typeof TEMPLATES)[TemplateKey]][]).map(([key, t]) => (
                  <label
                    key={key}
                    className="relative flex min-h-16 cursor-pointer flex-col rounded-lg border border-input bg-card px-3.5 py-2.5 transition-colors duration-150 hover:bg-accent has-checked:border-primary has-checked:bg-primary-soft has-focus-visible:ring-3 has-focus-visible:ring-ring/35"
                  >
                    <input
                      type="radio"
                      name="template"
                      value={key}
                      checked={template === key}
                      onChange={() => setTemplate(key)}
                      className="absolute inset-0 size-full cursor-pointer opacity-0"
                    />
                    <span className="font-semibold">{t.label}</span>
                    <span className="text-[0.8125rem] leading-snug text-muted-foreground">{t.description}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            {error && (
              <p role="alert" className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">
                {error}
              </p>
            )}
          </div>

          <footer className="flex justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="outline" onClick={close}>
              취소
            </Button>
            <Button type="submit" disabled={busy || !title.trim()}>
              {busy ? "만드는 중…" : "만들기"}
            </Button>
          </footer>
        </form>
      </dialog>
    </>
  );
}
