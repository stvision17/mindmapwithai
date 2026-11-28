"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, ExternalLink, LoaderCircle, Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ExpandIdea, OrganizeItem, ReduceItem } from "@/lib/mindmap/aiApply";
import { safeLink } from "@/lib/mindmap/links";

export type AiKind = "expand" | "organize" | "reduce" | "summarize" | "document";

export type AiApply =
  | { kind: "expand"; ideas: ExpandIdea[] }
  | { kind: "organize"; items: OrganizeItem[] }
  | { kind: "reduce"; items: ReduceItem[] };

const TITLES: Record<AiKind, string> = {
  expand: "AI 가지 늘리기",
  organize: "AI 가지 정리하기",
  reduce: "AI 가지 줄이기",
  summarize: "AI 맵 요약",
  document: "AI 문서화",
};

type Result =
  | { feature: "expand"; ideas: ExpandIdea[]; search?: boolean }
  | { feature: "organize"; items: OrganizeItem[] }
  | { feature: "reduce"; items: ReduceItem[] }
  | { feature: "summarize"; summary: string }
  | { feature: "document"; markdown: string };

const btn =
  "inline-flex h-11 cursor-pointer items-center justify-center gap-2 rounded-control px-4 text-[0.9375rem] font-semibold transition-colors disabled:cursor-default disabled:opacity-50";

/** The host of a source link, for the preview ("www." dropped). */
function domainOf(link: string): string {
  try {
    return new URL(link).hostname.replace(/^www\./, "");
  } catch {
    return link;
  }
}

/** What a key-opened dialog says it will do before anything is spent. */
function readyText(kind: AiKind, nodeLabel: string | undefined): string {
  if (kind === "expand") {
    return nodeLabel?.includes("검색")
      ? "웹을 검색해서 이 가지에 붙일 아이디어를 찾아요. 아이디어마다 출처 링크가 붙어요."
      : "이 가지에 붙일 하위 아이디어를 AI가 제안해요.";
  }
  if (kind === "organize") return "이 가지의 하위 항목을 뜻이 비슷한 것끼리 묶고, 너무 긴 이름은 짧게 줄여요.";
  if (kind === "reduce") return "이 가지의 하위 항목 중 뜻이 겹치는 것들을 하나로 합쳐서 가지를 줄여요.";
  if (kind === "summarize") return "맵 전체를 AI가 요약해요.";
  return "맵 전체를 AI가 문서로 만들어요.";
}

/**
 * Asks the server for an AI result and previews it. Nothing changes in the map until
 * 「적용」 (expand/organize/reduce); summaries and documents are only shown, copied or saved.
 * Keys typed inside never reach the editor's shortcuts.
 *
 * `ready` (opened by a keyboard shortcut): nothing is requested until the user presses Enter
 * or 「실행」, so a stray key press never spends credit. Toolbar/menu clicks start at once.
 */
export function AiPreviewDialog({
  kind,
  mapId,
  nodeId,
  nodeLabel,
  mapTitle,
  ready = false,
  onApply,
  onClose,
}: {
  kind: AiKind;
  ready?: boolean;
  mapId: string;
  nodeId?: string;
  nodeLabel?: string;
  mapTitle: string;
  onApply: (a: AiApply) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<
    { status: "ready" } | { status: "loading" } | { status: "error"; message: string } | { status: "done"; result: Result }
  >({ status: ready ? "ready" : "loading" });
  // Attempt -1 = waiting in the ready state; each attempt >= 0 is exactly one request.
  const [attempt, setAttempt] = useState(ready ? -1 : 0);
  const [picked, setPicked] = useState<boolean[]>([]);
  const [copied, setCopied] = useState(false);
  const title = TITLES[kind];

  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);

  // Each request costs money and quota: exactly one per attempt, even when React re-runs
  // effects (StrictMode), and a late answer after closing is simply dropped.
  const mounted = useRef(false);
  const started = useRef(-1);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (attempt < 0 || started.current === attempt) return;
    started.current = attempt;
    fetch(`/api/ai/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mapId, nodeId }),
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as Result & { message?: string };
        if (!mounted.current) return;
        if (!res.ok) return setState({ status: "error", message: body.message ?? "AI 요청을 처리하지 못했어요" });
        if (body.feature === "expand") setPicked(body.ideas.map(() => true));
        setState({ status: "done", result: body });
      })
      .catch(() => {
        if (mounted.current) setState({ status: "error", message: "네트워크 오류로 AI를 부르지 못했어요" });
      });
  }, [kind, mapId, nodeId, attempt]);

  const start = () => {
    // 실행 / 다시 시도 unmount once clicked; keep focus in the dialog so Esc still closes it.
    ref.current?.focus({ preventScroll: true });
    setState({ status: "loading" });
    setAttempt((a) => a + 1);
  };

  const result = state.status === "done" ? state.result : null;
  const text = result?.feature === "summarize" ? result.summary : result?.feature === "document" ? result.markdown : "";

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  function saveMarkdown() {
    const blob = new Blob([text.endsWith("\n") ? text : `${text}\n`], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(mapTitle || "마인드맵").replace(/[\\/:*?"<>|]+/g, "_")}${kind === "summarize" ? " 요약" : ""}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function apply() {
    if (result?.feature === "expand") {
      const ideas = result.ideas.filter((_, i) => picked[i]);
      if (ideas.length) onApply({ kind: "expand", ideas });
    } else if (result?.feature === "organize") {
      onApply({ kind: "organize", items: result.items });
    } else if (result?.feature === "reduce" && hasMerge) {
      onApply({ kind: "reduce", items: result.items });
    }
  }

  const hasMerge = result?.feature === "reduce" && result.items.some((i) => i.ids.length > 1);
  const canApply = result?.feature === "organize" || hasMerge || (result?.feature === "expand" && picked.some(Boolean));

  return (
    <div className="fixed inset-0 z-50 grid place-items-end bg-foreground/25 p-0 sm:place-items-center sm:p-4" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ai-dialog-title"
        tabIndex={-1}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
            return;
          }
          // Enter starts the call only from the dialog itself or 「실행」: on 취소/닫기 it must
          // keep activating that button, never spend credit.
          const t = e.target as HTMLElement;
          if (
            state.status === "ready" &&
            e.key === "Enter" &&
            !e.repeat &&
            !e.shiftKey &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.altKey &&
            !e.nativeEvent.isComposing &&
            e.keyCode !== 229 &&
            (t === ref.current || t.dataset.aiRun !== undefined)
          ) {
            e.preventDefault();
            start();
          }
        }}
        className="flex max-h-[85dvh] w-full flex-col rounded-t-2xl border border-border bg-popover text-popover-foreground shadow-raised outline-none animate-in duration-200 slide-in-from-bottom sm:max-w-lg sm:rounded-2xl sm:zoom-in-95"
      >
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border pr-1.5 pl-4">
          <Sparkles aria-hidden className="size-5 text-primary" />
          <h2 id="ai-dialog-title" className="min-w-0 flex-1 truncate text-base">
            {title}
          </h2>
          <button
            type="button"
            aria-label={`${title} 닫기`}
            onClick={onClose}
            className="grid size-11 cursor-pointer place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X aria-hidden className="size-5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {nodeLabel !== undefined && (
            <p className="mb-3 text-sm text-muted-foreground">
              대상 가지: <span className="font-semibold text-foreground">{nodeLabel || "(빈 노드)"}</span>
            </p>
          )}
          {state.status === "ready" && (
            <div data-testid="ai-ready" className="rounded-xl border border-border bg-card p-4 text-[0.9375rem]">
              <p>{readyText(kind, nodeLabel)}</p>
              <p className="mt-2 text-sm text-muted-foreground">
                <kbd className="rounded border border-border bg-muted px-1 py-px font-sans text-xs font-semibold text-foreground">Enter</kbd> 또는
                「실행」을 누르면 시작해요. 누르기 전에는 크레딧이 쓰이지 않아요.
              </p>
            </div>
          )}
          {state.status === "loading" && (
            <p role="status" className="flex items-center gap-2 py-6 text-muted-foreground">
              <LoaderCircle aria-hidden className="size-5 animate-spin" />
              AI가 생각하는 중…
            </p>
          )}
          {state.status === "error" && (
            <div role="alert" className="rounded-xl bg-destructive-soft p-4 text-[0.9375rem] text-destructive">
              {state.message}
            </div>
          )}
          {result?.feature === "expand" && (
            <ul aria-label="제안된 아이디어" className="space-y-1">
              {result.ideas.map((idea, i) => {
                const link = safeLink(idea.link);
                return (
                  <li key={i} data-testid="expand-idea" className="flex items-center gap-1 rounded-lg hover:bg-accent">
                    <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 px-2">
                      <input
                        type="checkbox"
                        checked={picked[i] ?? false}
                        onChange={(e) => setPicked((p) => p.map((v, j) => (j === i ? e.target.checked : v)))}
                        className="size-5 shrink-0 accent-[var(--primary)]"
                      />
                      <span className="text-[0.9375rem]">{idea.text}</span>
                    </label>
                    {link ? (
                      <a
                        href={link}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        title={link}
                        aria-label={`출처: ${domainOf(link)}`}
                        data-testid="idea-source"
                        className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-control px-2 text-sm text-primary underline-offset-2 hover:underline"
                      >
                        {domainOf(link)}
                        <ExternalLink aria-hidden className="size-3.5" />
                      </a>
                    ) : (
                      result.search && <span className="shrink-0 px-2 text-sm text-muted-foreground">출처 없음</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {result?.feature === "expand" && result.search && (
            <p className="mt-3 text-sm text-muted-foreground">
              웹 검색 결과로 만든 아이디어예요. 적용하면 출처 링크가 각 노드의 링크로 붙어요. 검색 결과에 없던 주소는 빼고 보여줘요.
            </p>
          )}
          {result?.feature === "organize" && <OrganizePreview branch={nodeLabel ?? ""} items={result.items} />}
          {result?.feature === "reduce" && <ReducePreview branch={nodeLabel ?? ""} items={result.items} />}
          {result?.feature === "reduce" && (
            <p className="mt-3 text-sm text-muted-foreground">
              {hasMerge
                ? "적용하면 합쳐진 항목은 하나로 남고 나머지는 지워져요. 지워지는 항목의 이름·링크·메모는 남는 항목의 메모에, 댓글은 남는 항목으로 옮겨져요."
                : "합칠 만한 항목을 찾지 못했어요. 가지는 그대로예요."}
            </p>
          )}
          {(result?.feature === "summarize" || result?.feature === "document") && (
            <pre className="rounded-xl border border-border bg-card p-3 font-sans text-[0.9375rem] leading-relaxed whitespace-pre-wrap">{text}</pre>
          )}
          {result?.feature === "organize" && (
            <p className="mt-3 text-sm text-muted-foreground">적용하면 이 가지의 하위 항목이 위 구조로 바뀌어요. 원래 항목의 꾸미기·메모·댓글은 그대로 남고, 줄인 이름의 원문은 메모에 남아요.</p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-4 py-3">
          {state.status === "error" && (
            <button type="button" onClick={start} className={cn(btn, "text-foreground hover:bg-accent")}>
              다시 시도
            </button>
          )}
          {(kind === "summarize" || kind === "document") && result ? (
            <>
              <button type="button" onClick={copy} className={cn(btn, "text-foreground hover:bg-accent")}>
                {copied ? <Check aria-hidden className="size-4" /> : <Copy aria-hidden className="size-4" />}
                {copied ? "복사됨" : "복사"}
              </button>
              <button type="button" onClick={saveMarkdown} className={cn(btn, "bg-primary-soft text-primary-soft-foreground")}>
                <Download aria-hidden className="size-4" />
                Markdown 저장
              </button>
              <button type="button" onClick={onClose} className={cn(btn, "bg-primary text-primary-foreground")}>
                닫기
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={onClose} className={cn(btn, "text-foreground hover:bg-accent")}>
                취소
              </button>
              {state.status === "ready" ? (
                <button type="button" data-ai-run onClick={start} className={cn(btn, "bg-primary text-primary-foreground")}>
                  <Sparkles aria-hidden className="size-4" />
                  실행
                </button>
              ) : (
                (kind === "expand" || kind === "organize" || kind === "reduce") && (
                  <button type="button" disabled={!canApply} onClick={apply} className={cn(btn, "bg-primary text-primary-foreground")}>
                    적용
                  </button>
                )
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function OrganizePreview({ branch, items }: { branch: string; items: OrganizeItem[] }) {
  return (
    <ul aria-label="정리된 구조" className="space-y-0.5 rounded-xl border border-border bg-card p-3">
      <li className="text-[0.9375rem] leading-relaxed font-semibold">{branch || "(빈 노드)"}</li>
      {items.map((it, i) => (
        <li
          key={i}
          data-testid="organize-item"
          data-kind={it.id === undefined ? "group" : it.from !== undefined ? "shortened" : "kept"}
          style={{ paddingLeft: `${(it.depth + 1) * 1.25}rem` }}
          className="text-[0.9375rem] leading-relaxed"
        >
          <span aria-hidden className="mr-1.5 text-muted-foreground">
            •
          </span>
          {it.id === undefined ? (
            <>
              <span className="font-semibold">{it.text}</span>
              <span className="ml-1.5 rounded bg-primary-soft px-1 py-px text-xs font-semibold text-primary-soft-foreground">새 묶음</span>
            </>
          ) : it.from !== undefined ? (
            <>
              <span className="sr-only">줄임: </span>
              <del className="text-muted-foreground">{it.from}</del>
              <span aria-hidden className="mx-1 text-muted-foreground">
                →
              </span>
              <span className="sr-only"> 에서 </span>
              <ins className="font-semibold no-underline">{it.text}</ins>
            </>
          ) : (
            it.text || "(빈 노드)"
          )}
        </li>
      ))}
    </ul>
  );
}

/** The reduced branch: a merge reads "A + B + C → 새 이름"; other items are listed as they stay. */
function ReducePreview({ branch, items }: { branch: string; items: ReduceItem[] }) {
  return (
    <ul aria-label="줄인 구조" className="space-y-0.5 rounded-xl border border-border bg-card p-3">
      <li className="text-[0.9375rem] leading-relaxed font-semibold">{branch || "(빈 노드)"}</li>
      {items.map((it, i) => (
        <li
          key={i}
          data-testid="reduce-item"
          data-kind={it.ids.length > 1 ? "merged" : "kept"}
          style={{ paddingLeft: `${(it.depth + 1) * 1.25}rem` }}
          className="text-[0.9375rem] leading-relaxed"
        >
          <span aria-hidden className="mr-1.5 text-muted-foreground">
            •
          </span>
          {it.ids.length > 1 ? (
            <>
              <span className="sr-only">합침: </span>
              <span data-testid="reduce-from" className="text-muted-foreground">
                {it.from.map((t) => t || "(빈 노드)").join(" + ")}
              </span>
              <span aria-hidden className="mx-1 text-muted-foreground">
                →
              </span>
              <span className="sr-only"> 에서 </span>
              <ins className="font-semibold no-underline">{it.text}</ins>
            </>
          ) : (
            it.text || "(빈 노드)"
          )}
        </li>
      ))}
    </ul>
  );
}
