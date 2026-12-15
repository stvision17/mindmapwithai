"use client";

import { memo, useLayoutEffect, useRef, useState } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { Check, ExternalLink, FolderOpen, Paperclip, StickyNote } from "lucide-react";
import { cn } from "@/lib/utils";
import { resolveKey } from "@/lib/mindmap/keyboard";
import type { Side } from "@/lib/mindmap/layouts";
import { useEditorActions, type MindNodeData } from "./editorContext";
import { NODE_ICONS, safeImage, safeLink } from "./nodeVisuals";

export type MindFlowNode = Node<MindNodeData, "mind">;

const hidden = "!pointer-events-none !opacity-0 !size-px !min-w-0 !min-h-0 !border-0";

/** The branch-colour stripe, on the side the incoming line attaches to. */
const STRIPE: Record<Side, string> = {
  left: "inset-y-[22%] left-0 w-(--stripe)",
  right: "inset-y-[22%] right-0 w-(--stripe)",
  top: "inset-x-[22%] top-0 h-(--stripe)",
  bottom: "inset-x-[22%] bottom-0 h-(--stripe)",
};

/** The collapse button, half outside the side the children come out of. */
const KNOB: Record<Side, string> = {
  right: "top-1/2 -right-[0.7rem] translate-x-1/2 -translate-y-1/2 before:-inset-2",
  left: "top-1/2 -left-[0.7rem] -translate-x-1/2 -translate-y-1/2 before:-inset-2",
  // The 22px knob is taller than the 14px gap to the children: it overlaps the node ~7px; hit area grows sideways only.
  bottom: "left-1/2 -bottom-1 -translate-x-1/2 translate-y-1/2 before:inset-y-0 before:-inset-x-2",
  top: "left-1/2 -top-1 -translate-x-1/2 -translate-y-1/2 before:inset-y-0 before:-inset-x-2",
};

function MindNodeImpl({ id, data }: NodeProps<MindFlowNode>) {
  const a = useEditorActions();
  const { n, depth, inSide, grow, hue, width, height, selected, primary, solo, editing, editable, childCount, remote, dropTarget, dragging, pressing, comments, recent, recentTip } =
    data;
  const isRoot = depth === 0;
  const Icon = n.icon ? NODE_ICONS[n.icon]?.Icon : undefined;
  const image = safeImage(n.imageUrl);
  const link = safeLink(n.link);
  const label = n.text.replace(/\s+/g, " ").trim();
  // meeting map 「확인 필요」: light-red fill, the reason first in the tooltip (never on the root)
  const flagged = !!n.flag && !isRoot;
  // The full text always leads the tooltip; the 「확인 필요」 reason and the recent-edit note follow it.
  const tip = [label || null, flagged ? `확인 필요: ${n.flag!.reason}` : null, recentTip].filter(Boolean).join("\n");
  // A single selected branch whose text is cut off shows the whole text in a bubble below it
  // (a tooltip needs a mouse, so phones and tablets could not read long branches).
  const textRef = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  // Measured on every render of the selected node (no deps): size, weight and fonts all change the cut.
  useLayoutEffect(() => {
    if (!primary) return;
    const el = textRef.current;
    setCut(!!el && el.scrollWidth > el.clientWidth + 1);
  });
  const showFull = primary && solo && !editing && !dragging && cut && !!label;
  // The stripe marks the side the line comes in on; the collapse button sits where the children grow.
  const knob = KNOB[grow];

  return (
    <div
      data-testid="mind-node"
      data-node-id={id}
      data-root={isRoot ? "true" : undefined}
      data-selected={selected ? "true" : "false"}
      data-primary={primary ? "true" : undefined}
      data-drop-target={dropTarget ? "true" : undefined}
      data-recent={recent ?? undefined}
      data-flagged={flagged ? "true" : undefined}
      title={tip || undefined}
      onPointerDown={(e) => a.nodePointerDown(e, id)}
      onClick={(e) => a.nodeClick(e, id)}
      onDoubleClick={(e) => a.nodeDoubleClick(e, id)}
      onContextMenu={(e) => a.nodeContextMenu(e, id)}
      style={{ width, height, "--hue": hue } as React.CSSProperties}
      className={cn(
        "mind-node group/node relative flex cursor-pointer items-center gap-[0.4rem] select-none",
        "transition-[outline-color,box-shadow,background-color,opacity,transform] duration-150 [-webkit-touch-callout:none]",
        isRoot
          ? "rounded-2xl bg-(--hue) px-[1.5rem] text-[1.125rem] font-bold text-primary-foreground shadow-raised"
          : depth === 1
            ? "rounded-xl border-[1.5px] border-[color-mix(in_oklab,var(--hue)_55%,transparent)] bg-[color-mix(in_oklab,var(--hue)_15%,var(--card))] px-[1rem] text-[0.9375rem] font-semibold text-card-foreground shadow-card"
            : "rounded-lg border border-border bg-card px-[0.875rem] text-[0.9375rem] font-medium text-card-foreground shadow-card",
        selected && "outline-[2.5px] outline-offset-[3px] outline-ring outline-solid",
        dropTarget && "outline-2 outline-offset-4 outline-primary outline-dashed",
        dragging && "opacity-85 shadow-raised",
        flagged && "border-(--node-flag-border) bg-(--node-flag-bg)",
        recent === "ai" && "shadow-[0_0_0_3px_var(--edit-ai)]",
        recent === "human" && "shadow-[0_0_0_3px_var(--edit-human)]",
        pressing && "scale-[1.04]",
      )}
    >
      {/* Connection points for the branch lines (not interactive). */}
      <Handle type="target" position={Position.Left} id="l-tgt" isConnectable={false} className={hidden} />
      <Handle type="target" position={Position.Right} id="r-tgt" isConnectable={false} className={hidden} />
      <Handle type="target" position={Position.Top} id="t-tgt" isConnectable={false} className={hidden} />
      <Handle type="target" position={Position.Bottom} id="b-tgt" isConnectable={false} className={hidden} />
      <Handle type="source" position={Position.Left} id="l-src" isConnectable={false} className={hidden} />
      <Handle type="source" position={Position.Right} id="r-src" isConnectable={false} className={hidden} />
      <Handle type="source" position={Position.Top} id="t-src" isConnectable={false} className={hidden} />
      <Handle type="source" position={Position.Bottom} id="b-src" isConnectable={false} className={hidden} />

      {depth >= 2 && (
        <span
          aria-hidden
          className={cn("absolute rounded-full bg-(--hue)", STRIPE[inSide ?? "left"])}
        />
      )}

      {n.checked !== null && (
        <button
          type="button"
          role="checkbox"
          aria-checked={n.checked}
          aria-label="완료 표시"
          disabled={!editable}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            a.toggleChecked(id);
          }}
          className={cn(
            "relative grid size-[1.25rem] shrink-0 place-items-center rounded-md border-2 transition-colors",
            "before:absolute before:-inset-3 before:content-['']",
            n.checked ? "border-success bg-success text-primary-foreground" : "border-input bg-card",
            editable ? "cursor-pointer" : "cursor-default",
          )}
        >
          {n.checked && <Check aria-hidden className="size-3.5" strokeWidth={3} />}
        </button>
      )}
      {n.emoji && (
        <span aria-hidden className="shrink-0 text-[1.1em] leading-none">
          {n.emoji}
        </span>
      )}
      {Icon && <Icon aria-hidden className={cn("size-[1.05em] shrink-0", isRoot ? "" : "text-(--hue)")} />}
      {image && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={image} alt="" draggable={false} className="size-8 shrink-0 rounded-md object-cover" />
      )}
      <span
        ref={textRef}
        className={cn(
          "min-w-0 flex-1 truncate leading-snug",
          isRoot && "text-center",
          !label && "font-normal text-muted-foreground",
          n.checked === true && "text-muted-foreground line-through decoration-2",
        )}
      >
        {label || (isRoot ? "중심 주제" : "새 생각")}
      </span>
      {n.note && <StickyNote aria-label="메모 있음" className="size-4 shrink-0 opacity-70" />}
      {link && (
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer nofollow"
          aria-label="링크 열기"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="relative shrink-0 rounded-sm opacity-75 before:absolute before:-inset-3 before:content-[''] hover:opacity-100"
        >
          <ExternalLink aria-hidden className="size-4" />
        </a>
      )}
      {n.path && (
        <button
          type="button"
          title={n.path}
          aria-label="경로 복사"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            a.copyPath(n.path!);
          }}
          className="relative shrink-0 cursor-pointer rounded-sm opacity-75 before:absolute before:-inset-x-1 before:-inset-y-3 before:content-[''] hover:opacity-100"
        >
          <FolderOpen aria-hidden className="size-4" />
        </button>
      )}
      {n.file && (
        <a
          href={`/api/files/${n.file.id}`}
          download
          title={`${n.file.name} 받기`}
          aria-label={`첨부 파일 ${n.file.name} 받기`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="relative shrink-0 rounded-sm opacity-75 before:absolute before:-inset-x-1 before:-inset-y-3 before:content-[''] hover:opacity-100"
        >
          <Paperclip aria-hidden className="size-4" />
        </a>
      )}

      {childCount > 0 && !isRoot && editable && (
        <button
          type="button"
          aria-label={n.collapsed ? `펼치기 (${childCount}개)` : "접기"}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            a.toggleCollapse(id);
          }}
          className={cn(
            "absolute z-10 grid h-[1.375rem] min-w-[1.375rem] cursor-pointer place-items-center rounded-full border-[1.5px] border-(--hue) bg-card px-1 text-[0.6875rem] font-bold text-foreground shadow-card",
            "before:absolute before:content-['']",
            knob,
          )}
        >
          {n.collapsed ? childCount : "−"}
        </button>
      )}
      {childCount > 0 && !isRoot && n.collapsed && !editable && (
        <span
          aria-label={`접힌 생각 ${childCount}개`}
          className={cn(
            "absolute grid h-[1.375rem] min-w-[1.375rem] place-items-center rounded-full border-[1.5px] border-(--hue) bg-card px-1 text-[0.6875rem] font-bold",
            knob,
          )}
        >
          {childCount}
        </span>
      )}

      {comments > 0 && (
        <button
          type="button"
          data-testid="comment-badge"
          aria-label={`댓글 ${comments}개 보기`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            a.openComments(id);
          }}
          className="absolute -top-2.5 -right-2 z-10 inline-flex h-[1.375rem] min-w-[1.375rem] cursor-pointer items-center justify-center gap-0.5 rounded-full border border-border bg-card px-1.5 text-[0.6875rem] font-bold text-foreground shadow-card before:absolute before:-inset-2.5 before:bottom-0 before:content-['']"
        >
          <span aria-hidden>💬</span>
          <span>{comments}</span>
        </button>
      )}

      {remote.map((r, i) => (
        <span
          key={r.clientId}
          data-testid="remote-selection"
          aria-hidden
          className="pointer-events-none absolute -inset-[6px] rounded-[inherit] border-2 border-dashed"
          style={{ borderColor: r.color, inset: -6 - i * 4 }}
        >
          {i === 0 && (
            <span
              className="absolute -top-[1.35rem] left-1 rounded-md px-1.5 py-px text-[0.6875rem] leading-4 font-semibold whitespace-nowrap text-primary-foreground"
              style={{ background: `color-mix(in oklab, ${r.color}, black 22%)` }}
            >
              {remote.map((x) => x.name).join(", ")}
            </span>
          )}
        </span>
      ))}

      {showFull && (
        <span
          data-testid="node-full-text"
          role="tooltip"
          className={cn(
            "pointer-events-none absolute left-1/2 z-30 w-max max-w-[min(24rem,80vw)] -translate-x-1/2 rounded-lg border border-border bg-popover px-3 py-2 text-left text-[0.875rem] leading-snug font-normal break-words whitespace-pre-wrap text-popover-foreground shadow-raised",
            // above the branch when its children (and the add button) grow downward
            grow === "bottom" ? "bottom-[calc(100%+0.9rem)]" : "top-[calc(100%+0.9rem)]",
          )}
        >
          {n.text.trim()}
        </span>
      )}
      {editing && <NodeTextEditor id={id} initial={n.text} depth={depth} minWidth={width} />}
      {dropTarget && (
        <span
          aria-hidden
          className="pointer-events-none absolute -bottom-[1.6rem] left-1/2 -translate-x-1/2 rounded-full bg-primary px-2 py-0.5 text-[0.6875rem] font-semibold whitespace-nowrap text-primary-foreground"
        >
          여기에 넣기
        </span>
      )}
    </div>
  );
}

/** Grows the text field with its content (Shift+Enter adds lines). */
function fitHeight(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

function NodeTextEditor({ id, initial, depth, minWidth }: { id: string; initial: string; depth: number; minWidth: number }) {
  const a = useEditorActions();
  const ref = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    // Re-editing opens with all text selected: typing replaces it, Enter/Esc keep it, and an
    // arrow key collapses the selection (the field's own behaviour).
    el.setSelectionRange(0, el.value.length);
    fitHeight(el);
  }, []);

  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (commit) a.commitEdit(id, ref.current?.value ?? initial);
    else a.cancelEdit(id);
  };

  return (
    <textarea
      ref={ref}
      aria-label="노드 텍스트"
      defaultValue={initial}
      rows={1}
      maxLength={500}
      enterKeyHint="done"
      spellCheck={false}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onInput={(e) => fitHeight(e.currentTarget)}
      onBlur={() => finish(true)} // click-away ends the edit exactly like Enter
      onKeyDown={(e) => {
        e.stopPropagation();
        const cmd = resolveKey(
          {
            key: e.key,
            code: e.code,
            altKey: e.altKey,
            isComposing: e.nativeEvent.isComposing || e.keyCode === 229,
            shiftKey: e.shiftKey,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
          },
          "edit",
        );
        if (cmd === "commitEdit") {
          e.preventDefault();
          finish(true);
        } else if (cmd === "cancelEdit") {
          e.preventDefault();
          finish(false);
        }
      }}
      style={{ minWidth: Math.max(minWidth, 200) }}
      className={cn(
        "nodrag nopan nowheel absolute top-0 left-0 z-20 resize-none overflow-hidden rounded-[inherit] border-2 border-ring bg-card leading-snug text-card-foreground shadow-raised outline-none",
        depth === 0 ? "px-[1.5rem] py-[0.95rem] text-[1.125rem] font-bold" : "px-[0.875rem] py-[0.6rem] text-[0.9375rem] font-medium",
      )}
    />
  );
}

export const MindNode = memo(MindNodeImpl);
