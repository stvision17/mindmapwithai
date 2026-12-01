"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, ExternalLink, LoaderCircle, Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ExpandIdea, OrganizeItem, ReduceItem, SplitResult } from "@/lib/mindmap/aiApply";
import { isLongText } from "@/lib/mindmap/editRules";
import { resolveBatchParts } from "@/lib/mindmap/organizeTarget";
import { safeLink } from "@/lib/mindmap/links";
import { notifyAiUsageChanged } from "@/lib/aiCredit";
import { categoryFromText, SEARCH_CATEGORIES, SEARCH_CATEGORY_LABELS, type SearchCategory } from "@/lib/mindmap/searchCategory";

export type AiKind = "expand" | "organize" | "reduce" | "summarize" | "document";

/**
 * One node's part of a 정리하기 apply: tidied children, or long text split into branches. `targetId` (a meeting-map W
 * on a short leaf, Task 7c): the node the result belongs to, the leaf's parent; the editor applies to `targetId ?? nodeId`.
 */
export type OrganizeApply =
  | { kind: "organize"; items: OrganizeItem[]; targetId?: string }
  | ({ kind: "split"; targetId?: string } & SplitResult);

export type AiApply =
  | { kind: "expand"; ideas: ExpandIdea[] }
  | OrganizeApply
  | { kind: "reduce"; items: ReduceItem[] }
  /** 정리하기 on several selected nodes: every part applied in one transaction. */
  | { kind: "batch"; parts: { nodeId: string; apply: OrganizeApply }[] };

/** A node of a multi-select 정리하기, in the order it is called. */
export type AiTarget = { id: string; label: string };

/** Most nodes one multi-select 정리하기 calls (one AI call each, one after another). */
export const MAX_BATCH = 10;

const TITLES: Record<AiKind, string> = {
  expand: "AI 가지 늘리기",
  organize: "AI 가지 정리하기",
  reduce: "AI 가지 줄이기",
  summarize: "AI 맵 요약",
  document: "AI 문서화",
};

type OrganizeResult = { feature: "organize"; mode?: undefined; items: OrganizeItem[]; targetId?: string };
type SplitResultBody = { feature: "organize"; mode: "split"; targetId?: string } & SplitResult;
type BatchPart = AiTarget & { result?: OrganizeResult | SplitResultBody; error?: string };

type Result =
  | { feature: "expand"; ideas: ExpandIdea[]; search?: boolean; category?: SearchCategory; requested?: number }
  | OrganizeResult
  | SplitResultBody
  | { feature: "batch"; parts: BatchPart[] }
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

/** Keys 1–5 (top row or numpad) pick a search category in the ready dialog. */
const CATEGORY_KEYS: Record<string, SearchCategory> = Object.fromEntries(
  SEARCH_CATEGORIES.flatMap((c, i) => [
    [`Digit${i + 1}`, c],
    [`Numpad${i + 1}`, c],
  ]),
);

/** Whether a result has something 「적용」 would change. */
function applicable(r: Result): boolean {
  if (r.feature === "expand") return r.ideas.length > 0;
  if (r.feature === "organize") return true;
  if (r.feature === "batch") return r.parts.some((p) => p.result);
  if (r.feature === "reduce") return r.items.some((i) => i.ids.length > 1);
  return false;
}

/** What a key-opened dialog says it will do before anything is spent. */
function readyText(kind: AiKind, nodeLabel: string | undefined): string {
  if (kind === "expand") {
    return nodeLabel?.includes("검색")
      ? "웹을 검색해서 이 가지에 붙일 아이디어를 찾아요. 아이디어마다 출처 링크가 붙어요."
      : "이 가지에 붙일 하위 아이디어를 AI가 제안해요.";
  }
  if (kind === "organize" && isLongText(nodeLabel ?? "")) {
    return "이 가지의 긴 글을 내용 단위로 나눠 하위 가지로 만들어요. 가지 이름은 짧은 제목으로 바뀌고, 원문은 메모에 남아요.";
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
 *
 * Enter goes straight through: ready → Enter = 실행, result → Enter = 적용; while the call is in
 * flight Enter does nothing. The primary button holds focus. Enter on another button (취소,
 * 닫기, 다시 시도) or a link keeps doing that control's own thing. A held (repeat), modified or
 * IME-composing Enter is ignored. For a web search, the ready state asks for a category
 * (keys 1–5; preselected from the node text).
 */
export function AiPreviewDialog({
  kind,
  mapId,
  nodeId,
  nodeLabel,
  mapTitle,
  ready = false,
  targets,
  skipped = 0,
  over = 0,
  labelOf,
  onApply,
  onClose,
}: {
  kind: AiKind;
  ready?: boolean;
  /**
   * 정리하기 on several selected nodes (2..MAX_BATCH): one call per node, one after another,
   * one combined preview. `skipped` = selected nodes left out (short and childless), `over` =
   * nodes left out past MAX_BATCH.
   */
  targets?: AiTarget[];
  skipped?: number;
  over?: number;
  mapId: string;
  nodeId?: string;
  nodeLabel?: string;
  mapTitle: string;
  /** A node's current text, for the target a meeting-map W answers with (`targetId`). */
  labelOf?: (id: string) => string | undefined;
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
  const search = kind === "expand" && !!nodeLabel?.includes("검색");
  // Computed once: the label is live, and a later edit must not overwrite the user's pick.
  const [category, setCategory] = useState<SearchCategory>(() => categoryFromText(nodeLabel ?? ""));
  // The category the current attempt sends (set by start(), read by the request effect).
  const categoryRef = useRef(category);
  const runRef = useRef<HTMLButtonElement>(null);
  const applyRef = useRef<HTMLButtonElement>(null);

  // The primary button holds focus (실행 when ready, 적용 when there is something to apply);
  // otherwise the dialog itself, so Esc still closes it.
  useEffect(() => {
    const target =
      state.status === "ready" ? runRef.current : state.status === "done" && applicable(state.result) ? applyRef.current : null;
    (target ?? ref.current)?.focus({ preventScroll: true });
  }, [state]);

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
  // Multi-select 정리하기: the parts so far, so 다시 시도 only calls the nodes that failed.
  const partsRef = useRef<BatchPart[]>(targets?.map((t) => ({ ...t })) ?? []);
  const [progress, setProgress] = useState<{ at: number; of: number } | null>(null);
  const batch = kind === "organize" && !!targets;
  useEffect(() => {
    if (attempt < 0 || started.current === attempt) return;
    started.current = attempt;
    if (batch) {
      void (async () => {
        const parts = partsRef.current;
        const todo = parts.filter((p) => !p.result);
        for (const [k, part] of todo.entries()) {
          // Closing the dialog stops the run: no further call is made (or billed).
          if (!mounted.current) break;
          setProgress({ at: k + 1, of: todo.length });
          try {
            const res = await fetch("/api/ai/organize", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ mapId, nodeId: part.id }),
            });
            const body = (await res.json().catch(() => ({}))) as (OrganizeResult | SplitResultBody) & { message?: string };
            if (!res.ok || body.feature !== "organize") part.error = body.message ?? "AI 요청을 처리하지 못했어요";
            else {
              part.result = body;
              part.error = undefined;
            }
          } catch {
            part.error = "네트워크 오류로 AI를 부르지 못했어요";
          }
        }
        // calls may have been made (and billed) even if the dialog closed mid-run
        notifyAiUsageChanged();
        if (!mounted.current) return;
        setProgress(null);
        setState({ status: "done", result: { feature: "batch", parts: parts.map((p) => ({ ...p })) } });
      })();
      return;
    }
    fetch(`/api/ai/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mapId, nodeId, ...(search ? { category: categoryRef.current } : {}) }),
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as Result & { message?: string };
        // a failed request may still have been billed: refresh either way
        notifyAiUsageChanged();
        if (!mounted.current) return;
        if (!res.ok) return setState({ status: "error", message: body.message ?? "AI 요청을 처리하지 못했어요" });
        if (body.feature === "expand") setPicked(body.ideas.map(() => true));
        setState({ status: "done", result: body });
      })
      .catch(() => {
        if (mounted.current) setState({ status: "error", message: "네트워크 오류로 AI를 부르지 못했어요" });
      });
  }, [kind, mapId, nodeId, attempt, search, batch]);

  const start = () => {
    // 실행 / 다시 시도 unmount once clicked; keep focus in the dialog so Esc still closes it.
    ref.current?.focus({ preventScroll: true });
    categoryRef.current = category;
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
      onApply(toApply(result));
    } else if (result?.feature === "batch") {
      // each part applies to its target (a meeting leaf's parent); two parts for one target apply once
      const parts = resolveBatchParts(
        result.parts.flatMap((p) => (p.result ? [{ nodeId: p.id, targetId: p.result.targetId, apply: toApply(p.result) }] : [])),
      );
      if (parts.length) onApply({ kind: "batch", parts });
    } else if (result?.feature === "reduce" && hasMerge) {
      onApply({ kind: "reduce", items: result.items });
    }
  }

  const hasMerge = result?.feature === "reduce" && result.items.some((i) => i.ids.length > 1);
  const canApply =
    result?.feature === "organize" ||
    hasMerge ||
    (result?.feature === "batch" && result.parts.some((p) => p.result)) ||
    (result?.feature === "expand" && picked.some(Boolean));
  const failedParts = result?.feature === "batch" ? result.parts.filter((p) => !p.result).length : 0;
  // A meeting-map W on a short leaf answers for the leaf's parent: the preview names that branch.
  const single = result?.feature === "organize" ? result : null;
  const retargeted = !!single?.targetId && single.targetId !== nodeId;
  const shownLabel = retargeted ? (labelOf?.(single!.targetId!) ?? "") : nodeLabel;
  const partLabel = (p: BatchPart) => (p.result?.targetId && p.result.targetId !== p.id ? (labelOf?.(p.result.targetId) ?? p.label) : p.label);

  return (
    <div className="fixed inset-0 z-50 grid place-items-end bg-foreground/25 p-0 sm:place-items-center sm:p-4" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ai-dialog-title"
        tabIndex={-1}
        onKeyUp={(e) => {
          // A button is activated by Space on keyup: blocked on 실행 / 적용 (see onKeyDown).
          if (e.key === " " && (e.target as HTMLElement).dataset.aiPrimary !== undefined) e.preventDefault();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
            return;
          }
          const t = e.target as HTMLElement;
          const plain = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
          // Keys 1–5 pick the search category (physical key, so the Korean IME does not matter).
          const picked = CATEGORY_KEYS[e.code];
          if (picked && search && state.status === "ready" && plain && !e.repeat && !e.nativeEvent.isComposing) {
            e.preventDefault();
            setCategory(picked);
            return;
          }
          // Space on the focused 실행 / 적용 does nothing: on the canvas Space means "new child",
          // so a reflex Space must never spend credit or apply (Enter is the one key for that).
          if (e.key === " " && t.dataset.aiPrimary !== undefined) {
            e.preventDefault();
            return;
          }
          if (e.key !== "Enter") return;
          // Enter on 취소 / 닫기 / 다시 시도 or a source link keeps activating that control: it
          // must never spend credit or apply.
          const own = t === ref.current || t.dataset.aiPrimary !== undefined || t.dataset.aiChip !== undefined;
          if (!own && t.closest("button, a")) return;
          // From here Enter is the dialog's: also block the primary button's native click, so
          // a held or composing Enter can never run or apply.
          e.preventDefault();
          if (e.repeat || !plain || e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (state.status === "ready") start();
          else if (state.status === "done" && canApply) apply();
          // loading / error: nothing (no second call; 다시 시도 is a click).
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
          {batch && targets && (
            <p className="mb-3 text-sm text-muted-foreground">
              대상 가지: <span className="font-semibold text-foreground">{targets.length}개</span>
            </p>
          )}
          {!batch && shownLabel !== undefined && (
            <p data-testid="ai-target" className="mb-3 text-sm text-muted-foreground">
              대상 가지: <span className="font-semibold text-foreground">{oneLine(shownLabel) || "(빈 노드)"}</span>
              {retargeted && <span> (고른 가지의 상위 가지를 회의 받아쓰기와 함께 정리해요)</span>}
            </p>
          )}
          {state.status === "ready" && (
            <div data-testid="ai-ready" className="rounded-xl border border-border bg-card p-4 text-[0.9375rem]">
              <p>
                {batch && targets
                  ? `고른 가지 ${targets.length}개를 하나씩 AI로 정리해요(AI 호출 ${targets.length}번). 긴 글은 하위 가지로 나누고 가지 이름은 짧은 제목으로 바꿔요(원문은 메모에). 짧은 가지는 하위 항목을 묶어요.`
                  : readyText(kind, nodeLabel)}
              </p>
              {search && (
                <div className="mt-3">
                  <p id="ai-category-label" className="mb-1.5 text-sm font-semibold">
                    검색 분류
                  </p>
                  <div role="radiogroup" aria-labelledby="ai-category-label" className="flex flex-wrap gap-1.5">
                    {SEARCH_CATEGORIES.map((c, i) => (
                      <button
                        key={c}
                        type="button"
                        role="radio"
                        aria-checked={category === c}
                        aria-keyshortcuts={String(i + 1)}
                        data-ai-chip
                        data-testid="search-category"
                        onClick={() => setCategory(c)}
                        className={cn(
                          "inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-control border px-3 text-sm font-semibold transition-colors",
                          category === c
                            ? "border-primary bg-primary-soft text-primary-soft-foreground"
                            : "border-border text-foreground hover:bg-accent",
                        )}
                      >
                        <kbd aria-hidden className="font-sans text-xs text-muted-foreground">
                          {i + 1}
                        </kbd>
                        {SEARCH_CATEGORY_LABELS[c]}
                      </button>
                    ))}
                  </div>
                  {category === "paper" && (
                    <p className="mt-1.5 text-sm text-muted-foreground">논문은 검색 결과의 제목과 초록만 써요.</p>
                  )}
                </div>
              )}
              <p className="mt-2 text-sm text-muted-foreground">
                <kbd className="rounded border border-border bg-muted px-1 py-px font-sans text-xs font-semibold text-foreground">Enter</kbd> 또는
                「실행」을 누르면 시작해요. 누르기 전에는 크레딧이 쓰이지 않아요.
              </p>
            </div>
          )}
          {state.status === "loading" && (
            <p role="status" className="flex items-center gap-2 py-6 text-muted-foreground">
              <LoaderCircle aria-hidden className="size-5 animate-spin" />
              AI가 생각하는 중…{progress && progress.of > 1 ? ` (${progress.at}/${progress.of})` : ""}
            </p>
          )}
          {batch && (skipped > 0 || over > 0) && (
            <p data-testid="batch-skipped" className="mb-3 text-sm text-muted-foreground">
              {[
                skipped > 0 && `하위 가지가 없는 짧은 가지 ${skipped}개는 건너뛰었어요.`,
                over > 0 && `한 번에 ${MAX_BATCH}개까지만 정리해서 ${over}개는 건너뛰었어요.`,
              ]
                .filter(Boolean)
                .join(" ")}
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
          {result?.feature === "expand" && result.search && result.category === "sns" && result.ideas.length < (result.requested ?? 5) && (
            <p data-testid="sns-few" className="mt-3 text-sm font-semibold text-foreground">
              SNS 결과가 적어요
            </p>
          )}
          {result?.feature === "expand" && result.search && (
            <p className="mt-3 text-sm text-muted-foreground">
              웹 검색 결과로 만든 아이디어예요. 적용하면 출처 링크가 각 노드의 링크로 붙어요. 검색 결과에 없던 주소는 빼고 보여줘요.
            </p>
          )}
          {result?.feature === "organize" && result.mode === "split" && <SplitPreview result={result} />}
          {result?.feature === "organize" && result.mode !== "split" && <OrganizePreview branch={shownLabel ?? ""} items={result.items} />}
          {result?.feature === "batch" && (
            <div className="space-y-3">
              {result.parts.map((p) => (
                <section key={p.id} data-testid="batch-part" aria-label={oneLine(partLabel(p)) || "(빈 노드)"}>
                  {p.result?.mode === "split" ? (
                    <SplitPreview result={p.result} />
                  ) : p.result ? (
                    <OrganizePreview branch={partLabel(p)} items={p.result.items} />
                  ) : (
                    <div role="alert" className="rounded-xl bg-destructive-soft p-3 text-[0.9375rem] text-destructive">
                      <span className="font-semibold">{oneLine(p.label) || "(빈 노드)"}</span>: {p.error}
                    </div>
                  )}
                </section>
              ))}
            </div>
          )}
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
          {result?.feature === "organize" && result.mode !== "split" && (
            <p className="mt-3 text-sm text-muted-foreground">적용하면 이 가지의 하위 항목이 위 구조로 바뀌어요. 원래 항목의 꾸미기·메모·댓글은 그대로 남고, 줄인 이름의 원문은 메모에 남아요.</p>
          )}
          {result?.feature === "organize" && result.mode === "split" && (
            <p className="mt-3 text-sm text-muted-foreground">적용하면 위 항목이 이 가지의 하위 가지로 붙고, 가지 이름은 짧은 제목으로 바뀌어요. 원래 글은 메모에 「원문:」으로 남아요.</p>
          )}
          {result?.feature === "batch" && (
            <p className="mt-3 text-sm text-muted-foreground">
              적용하면 위 가지들이 한꺼번에 바뀌어요(되돌리기 한 번에 모두 돌아와요). 긴 글의 원문은 메모에 「원문:」으로 남아요.
              {failedParts > 0 && ` 실패한 ${failedParts}개는 빼고 적용해요.`}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-4 py-3">
          {(state.status === "error" || failedParts > 0) && (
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
                <button
                  ref={runRef}
                  type="button"
                  data-ai-primary
                  aria-keyshortcuts="Enter"
                  onClick={start}
                  className={cn(btn, "bg-primary text-primary-foreground")}
                >
                  <Sparkles aria-hidden className="size-4" />
                  실행
                </button>
              ) : (
                (kind === "expand" || kind === "organize" || kind === "reduce") && (
                  <button
                    ref={applyRef}
                    type="button"
                    data-ai-primary
                    aria-keyshortcuts="Enter"
                    disabled={!canApply}
                    onClick={apply}
                    className={cn(btn, "bg-primary text-primary-foreground")}
                  >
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

/** The batch apply for one part's server result. */
function toApply(r: OrganizeResult | SplitResultBody): OrganizeApply {
  const target = r.targetId ? { targetId: r.targetId } : {};
  return r.mode === "split"
    ? { kind: "split", title: r.title, items: r.items, from: r.from, ...target }
    : { kind: "organize", items: r.items, ...target };
}

const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();

/** Long text split into branches: "원래 글 → 짧은 제목", then the new sub-branches. */
function SplitPreview({ result }: { result: SplitResult }) {
  return (
    <ul aria-label="나눈 구조" className="space-y-0.5 rounded-xl border border-border bg-card p-3">
      <li data-testid="split-title" className="text-[0.9375rem] leading-relaxed">
        <span className="sr-only">제목 바꿈: </span>
        <del className="line-clamp-3 text-muted-foreground">{oneLine(result.from)}</del>
        <span aria-hidden className="mr-1 text-muted-foreground">
          →
        </span>
        <span className="sr-only"> 에서 </span>
        <ins className="font-semibold no-underline">{result.title}</ins>
      </li>
      {result.items.map((it, i) => (
        <li key={i} data-testid="split-item" style={{ paddingLeft: `${(it.depth + 1) * 1.25}rem` }} className="text-[0.9375rem] leading-relaxed">
          <span aria-hidden className="mr-1.5 text-muted-foreground">
            •
          </span>
          {it.text}
        </li>
      ))}
    </ul>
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
