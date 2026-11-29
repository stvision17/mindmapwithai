"use client";

import { useEffect, useRef, useState } from "react";
import { Check, MessageCircle, RotateCcw, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { relativeTime } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { SidePanel } from "./SidePanel";

export interface CommentItem {
  id: string;
  nodeId: string;
  userId: string;
  nickname: string;
  body: string;
  createdAt: string;
  resolvedAt: string | null;
}

const MAX = 2000;

async function call(url: string, init: RequestInit): Promise<string | null> {
  try {
    const res = await fetch(url, { ...init, headers: { "content-type": "application/json" } });
    if (res.ok) return null;
    return ((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? "처리하지 못했어요";
  } catch {
    return "연결이 불안정해요. 잠시 뒤에 다시 해 주세요";
  }
}

export function CommentsPanel({
  mapId,
  comments,
  loaded,
  targetId,
  nodeLabel,
  meId,
  canEdit,
  canModerate,
  onJump,
  onChanged,
  onClose,
  focusComposer = 0,
}: {
  mapId: string;
  comments: CommentItem[];
  loaded: boolean;
  /** Node the composer writes to (the selected node). */
  targetId: string | null;
  /** Node text, or null when the node no longer exists. */
  nodeLabel: (nodeId: string) => string | null;
  meId: string;
  canEdit: boolean;
  canModerate: boolean;
  onJump: (nodeId: string) => void;
  onChanged: () => void;
  onClose: () => void;
  /** Bumped by the C shortcut: puts the cursor in the comment box (0 = leave focus alone). */
  focusComposer?: number;
}) {
  const [body, setBody] = useState("");
  const boxRef = useRef<HTMLTextAreaElement>(null);
  // Runs after SidePanel's own mount focus (child effects first), so the box wins.
  useEffect(() => {
    if (focusComposer > 0) boxRef.current?.focus({ preventScroll: true });
  }, [focusComposer]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);

  const open = comments.filter((c) => !c.resolvedAt);
  const resolved = comments.filter((c) => c.resolvedAt);
  const targetName = targetId ? nodeLabel(targetId) : null;
  const trimmed = body.trim();

  const send = async () => {
    if (!targetId || !trimmed || busy) return;
    setBusy(true);
    setError(null);
    const err = await call("/api/comments", { method: "POST", body: JSON.stringify({ mapId, nodeId: targetId, body: trimmed }) });
    setBusy(false);
    if (err) return setError(err);
    setBody("");
    onChanged();
  };

  const act = async (url: string, init: RequestInit) => {
    setError(null);
    const err = await call(url, init);
    if (err) setError(err);
    onChanged();
  };

  const renderItem = (c: CommentItem) => {
    const name = nodeLabel(c.nodeId);
    const mine = c.userId === meId;
    return (
      <li key={c.id} data-testid="comment-item" className={cn("rounded-xl border border-border bg-card p-3", c.resolvedAt && "opacity-70")}>
        <button
          type="button"
          disabled={name === null}
          onClick={() => onJump(c.nodeId)}
          className="mb-1.5 flex min-h-11 w-full cursor-pointer items-center gap-1.5 rounded-lg text-left text-xs font-semibold text-primary hover:underline disabled:cursor-default disabled:text-muted-foreground disabled:no-underline"
        >
          <MessageCircle aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{name === null ? "지워진 노드" : name.trim() || "새 생각"}</span>
        </button>
        <p className="text-sm break-words whitespace-pre-wrap">{c.body}</p>
        <div className="mt-2 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <span className="font-semibold text-foreground">{c.nickname}</span>
          <span>{relativeTime(new Date(c.createdAt))}</span>
          <span className="flex-1" />
          {(mine || canEdit) && (
            <button
              type="button"
              onClick={() => void act(`/api/comments/${c.id}`, { method: "PATCH", body: JSON.stringify({ resolved: !c.resolvedAt }) })}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-lg px-2 font-semibold hover:bg-accent hover:text-foreground"
            >
              {c.resolvedAt ? <RotateCcw aria-hidden className="size-3.5" /> : <Check aria-hidden className="size-3.5" />}
              {c.resolvedAt ? "다시 열기" : "해결"}
            </button>
          )}
          {(mine || canModerate) &&
            (confirmDelete === c.id ? (
              <button
                type="button"
                onClick={() => {
                  setConfirmDelete(null);
                  void act(`/api/comments/${c.id}`, { method: "DELETE" });
                }}
                className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-lg bg-destructive-soft px-2 font-semibold text-destructive"
              >
                <Trash2 aria-hidden className="size-3.5" />
                정말 삭제
              </button>
            ) : (
              <button
                type="button"
                aria-label="댓글 삭제"
                onClick={() => setConfirmDelete(c.id)}
                className="grid min-h-11 min-w-11 cursor-pointer place-items-center rounded-lg hover:bg-destructive-soft hover:text-destructive"
              >
                <Trash2 aria-hidden className="size-4" />
              </button>
            ))}
        </div>
      </li>
    );
  };

  return (
    <SidePanel title="댓글" label="comments-panel" onClose={onClose}>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {!loaded ? (
          <p className="p-4 text-center text-sm text-muted-foreground">불러오는 중…</p>
        ) : comments.length === 0 ? (
          <p className="p-4 text-center text-sm text-muted-foreground">아직 댓글이 없어요. 노드를 고르고 첫 댓글을 남겨 보세요.</p>
        ) : (
          <>
            <ul className="flex flex-col gap-2.5">{open.map(renderItem)}</ul>
            {resolved.length > 0 && (
              <div className="mt-3">
                <button
                  type="button"
                  aria-expanded={showResolved}
                  onClick={() => setShowResolved((v) => !v)}
                  className="min-h-11 w-full cursor-pointer rounded-lg text-sm font-semibold text-muted-foreground hover:bg-accent"
                >
                  해결된 댓글 {resolved.length}개 {showResolved ? "접기" : "보기"}
                </button>
                {showResolved && <ul className="mt-2 flex flex-col gap-2.5">{resolved.map(renderItem)}</ul>}
              </div>
            )}
          </>
        )}
      </div>
      <form
        className="shrink-0 border-t border-border p-3"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <p className="mb-1.5 truncate text-xs text-muted-foreground">
          {targetId && targetName !== null ? (
            <>
              <span className="font-semibold text-foreground">{targetName.trim() || "새 생각"}</span>에 댓글 달기
            </>
          ) : (
            "댓글을 달 노드를 먼저 골라 주세요"
          )}
        </p>
        <textarea
          ref={boxRef}
          aria-label="댓글 쓰기"
          value={body}
          maxLength={MAX}
          rows={2}
          disabled={!targetId}
          placeholder="댓글을 입력하세요"
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          className="max-h-40 min-h-[4.25rem] w-full resize-y rounded-control border border-input bg-card px-3 py-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/35 disabled:opacity-50"
        />
        {error && (
          <p role="alert" className="mt-1 text-xs text-destructive">
            {error}
          </p>
        )}
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {body.length}/{MAX}
          </span>
          <Button type="submit" disabled={!targetId || !trimmed || busy}>
            댓글 달기
          </Button>
        </div>
      </form>
    </SidePanel>
  );
}
