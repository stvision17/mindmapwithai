"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CornerDownRight, Link2, ListMinus, ListPlus, ListTree, MessageCircle, Network, Palette, Sparkles, Trash2, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type NodeMenuAction = "addChild" | "addSibling" | "decorate" | "link" | "layout" | "comment" | "aiExpand" | "aiOrganize" | "aiReduce" | "delete";

const ITEMS: { key: NodeMenuAction; label: string; Icon: LucideIcon; hint?: string }[] = [
  { key: "addChild", label: "자식 추가", Icon: CornerDownRight, hint: "Space" },
  { key: "addSibling", label: "형제 추가", Icon: ListPlus, hint: "Tab" },
  { key: "decorate", label: "꾸미기", Icon: Palette },
  { key: "link", label: "링크", Icon: Link2 },
  { key: "layout", label: "디자인 적용 방식", Icon: Network },
  { key: "comment", label: "댓글", Icon: MessageCircle, hint: "C" },
  { key: "aiExpand", label: "AI 가지 늘리기", Icon: Sparkles, hint: "Q" },
  { key: "aiOrganize", label: "AI 가지 정리하기", Icon: ListTree, hint: "W" },
  { key: "aiReduce", label: "AI 가지 줄이기", Icon: ListMinus, hint: "E" },
  { key: "delete", label: "삭제", Icon: Trash2, hint: "Del" },
];

/** Node menu for long-press (touch) and right-click (mouse), placed at the pointer. */
export function NodeMenu({
  x,
  y,
  isRoot,
  hasChildren = false,
  canOrganize = hasChildren,
  editable = true,
  aiOff,
  onAction,
  onClose,
}: {
  x: number;
  y: number;
  isRoot: boolean;
  hasChildren?: boolean;
  /** 정리하기 also works on a childless node with long text (it splits the text). */
  canOrganize?: boolean;
  /** Viewers only get 댓글 (AI items are hidden for them). */
  editable?: boolean;
  /**
   * Paid bundle off: the refusal message per AI item. The item looks off (aria-disabled) and says why in its title; a
   * click still reaches `onAction`, which shows the message (touch has no title).
   */
  aiOff?: Partial<Record<"aiExpand" | "aiOrganize" | "aiReduce", string | null>>;
  onAction: (a: NodeMenuAction) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const m = 8;
    setPos({
      left: Math.max(m, Math.min(x + 4, window.innerWidth - r.width - m)),
      top: Math.max(m, Math.min(y + 4, window.innerHeight - r.height - m)),
    });
    el.querySelector<HTMLButtonElement>("[role=menuitem]:not([aria-disabled=true])")?.focus({ preventScroll: true });
  }, [x, y]);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    // Registered after the opening gesture has finished.
    const t = setTimeout(() => window.addEventListener("pointerdown", down, true), 0);
    window.addEventListener("keydown", key);
    return () => {
      clearTimeout(t);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);

  const disabled = (k: NodeMenuAction) =>
    k !== "comment" && (!editable || (isRoot && (k === "addSibling" || k === "delete")) || (k === "aiOrganize" && !canOrganize) || (k === "aiReduce" && !hasChildren));
  const items = editable ? ITEMS : ITEMS.filter((i) => !i.key.startsWith("ai"));

  return (
    <div
      ref={ref}
      role="menu"
      aria-label="노드 메뉴"
      style={pos}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        e.stopPropagation();
        const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not([aria-disabled=true])") ?? [])];
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }}
      className="fixed z-50 w-56 origin-top-left animate-in rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-raised duration-150 fade-in zoom-in-95"
    >
      {items.map(({ key, label, Icon, hint }, i) => {
        const off = disabled(key);
        const featureOff = !off && key.startsWith("ai") ? aiOff?.[key as "aiExpand" | "aiOrganize" | "aiReduce"] : null;
        return (
          <div key={key}>
            {i === items.length - 1 && <div role="separator" className="mx-2 my-1 h-px bg-border" />}
            <button
              type="button"
              role="menuitem"
              aria-disabled={off || !!featureOff || undefined}
              title={featureOff ?? undefined}
              onClick={() => !off && onAction(key)}
              className={cn(
                "flex min-h-12 w-full items-center gap-3 rounded-lg px-3 text-left text-[0.9375rem] font-medium outline-none",
                off ? "cursor-default text-muted-foreground opacity-60" : "cursor-pointer hover:bg-accent focus-visible:bg-accent",
                featureOff && "text-muted-foreground opacity-60",
                key === "delete" && !off && "text-destructive hover:bg-destructive-soft focus-visible:bg-destructive-soft",
              )}
            >
              <Icon aria-hidden className="size-[1.125rem] shrink-0" />
              <span className="flex-1">{label}</span>
              {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
            </button>
          </div>
        );
      })}
    </div>
  );
}
