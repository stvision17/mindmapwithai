"use client";

import { useRef, useState } from "react";
import {
  Ban,
  CheckCheck,
  ImagePlus,
  Link2,
  ListMinus,
  ListTree,
  LoaderCircle,
  Network,
  Paperclip,
  Palette,
  Shapes,
  Smile,
  Sparkles,
  SquareCheck,
  StickyNote,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { LayoutKind, NodeData, NodeFile } from "@/lib/mindmap/doc";
import { NODE_COLORS, NODE_EMOJI, NODE_ICONS, colorVar, safeImage, safeLink } from "./nodeVisuals";
import { PATH_MAX, cleanPath } from "@/lib/mindmap/links";
import { DrivePickerButton } from "@/components/storage/DrivePickerButton";

type Patch = Partial<Omit<NodeData, "id" | "parentId">>;
export type Section = "color" | "emoji" | "icon" | "note" | "link" | "image" | "layout";

/** 디자인 적용 방식: the map shapes, in menu order. 양쪽 펼침 and 방사형 only on the root. */
export const SHAPE_CHOICES: { kind: LayoutKind; label: string; rootOnly?: boolean }[] = [
  { kind: "both", label: "양쪽 펼침", rootOnly: true },
  { kind: "right", label: "오른쪽 트리" },
  { kind: "fishbone", label: "생선 가시" },
  { kind: "org", label: "위→아래 조직도" },
  { kind: "radial", label: "방사형", rootOnly: true },
  { kind: "flow", label: "업무 흐름" },
];
export const LAYOUT_LABEL = "디자인 적용 방식";
export const INHERIT_LABEL = "위 디자인 따르기";

const SECTIONS: { key: Section; label: string; Icon: LucideIcon }[] = [
  { key: "color", label: "색", Icon: Palette },
  { key: "emoji", label: "이모지", Icon: Smile },
  { key: "icon", label: "아이콘", Icon: Shapes },
  { key: "note", label: "메모", Icon: StickyNote },
  { key: "link", label: "링크", Icon: Link2 },
  { key: "image", label: "이미지", Icon: ImagePlus },
  { key: "layout", label: LAYOUT_LABEL, Icon: Network },
];

const MAX_IMAGE = 10 * 1024 * 1024;

const toolBtn =
  "grid size-11 shrink-0 cursor-pointer place-items-center rounded-control text-foreground transition-colors duration-150 hover:bg-accent aria-pressed:bg-primary-soft aria-pressed:text-primary-soft-foreground disabled:opacity-40";
/** An AI button whose paid bundle is off: dimmed, but still clickable so a tap shows why. */
const featureOffBtn = "text-muted-foreground opacity-50";

/**
 * Decorations for one node: colour, emoji, icon, checkbox, note, link, image. It docks at
 * the bottom of the canvas (never on top of other nodes); a section's panel opens above it.
 */
export function NodeToolbar({
  node,
  mapId,
  isRoot,
  driveEnabled = false,
  initialSection = null,
  onPatch,
  onDelete,
  onAi,
  hasChildren = false,
  canOrganize = hasChildren,
  aiOff,
  layout,
  onConfirmFlag,
}: {
  node: NodeData;
  mapId: string;
  isRoot: boolean;
  /** Google Drive is set up on this server: 「내 드라이브에서」 for attachments. */
  driveEnabled?: boolean;
  initialSection?: Section | null;
  onPatch: (p: Patch) => void;
  onDelete?: () => void;
  /** AI 가지 늘리기 / 정리하기 / 줄이기 (editors only; the toolbar is never shown to viewers). */
  onAi?: (kind: "expand" | "organize" | "reduce") => void;
  hasChildren?: boolean;
  /** 정리하기 also works on a childless node with long text (it splits the text). */
  canOrganize?: boolean;
  /**
   * Paid bundle off: the refusal message per AI button. Such a button looks off and says why in its title; a click
   * still reaches `onAi`, which shows the message (touch has no title).
   */
  aiOff?: Partial<Record<"expand" | "organize" | "reduce", string | null>>;
  /** The shape the node is drawn in (own or inherited); without it there is no 디자인 section. */
  layout?: LayoutKind;
  /** 「확인함」 on a 「확인 필요」 node: deletes its `flag` (the node becomes the person's). */
  onConfirmFlag?: () => void;
}) {
  const [open, setOpen] = useState<Section | null>(initialSection);
  const toggle = (s: Section) => setOpen((o) => (o === s ? null : s));

  return (
    <div
      className="nodrag nopan nowheel flex flex-col-reverse items-center gap-2"
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") setOpen(null);
      }}
    >
      <div
        role="toolbar"
        aria-label="노드 꾸미기"
        className="flex max-w-[calc(100vw-2rem)] items-center gap-0.5 overflow-x-auto rounded-2xl border border-border bg-popover p-1 text-popover-foreground shadow-raised"
      >
        {SECTIONS.filter((x) => x.key !== "layout" || layout).map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            title={label}
            aria-label={label}
            aria-pressed={open === key}
            onClick={() => toggle(key)}
            className={toolBtn}
          >
            <Icon aria-hidden className="size-[1.125rem]" />
          </button>
        ))}
        <button
          type="button"
          title="체크박스"
          aria-label="체크박스"
          aria-pressed={node.checked !== null}
          onClick={() => onPatch({ checked: node.checked === null ? false : null })}
          className={toolBtn}
        >
          <SquareCheck aria-hidden className="size-[1.125rem]" />
        </button>
        {onAi && (
          <>
            <span aria-hidden className="mx-0.5 h-6 w-px shrink-0 bg-border" />
            <button
              type="button"
              title={aiOff?.expand ? `AI 가지 늘리기 (${aiOff.expand})` : "AI 가지 늘리기"}
              aria-label="AI 가지 늘리기"
              aria-disabled={!!aiOff?.expand || undefined}
              onClick={() => onAi("expand")}
              className={cn(toolBtn, aiOff?.expand ? featureOffBtn : "text-primary")}
            >
              <Sparkles aria-hidden className="size-[1.125rem]" />
            </button>
            <button
              type="button"
              title={aiOff?.organize ? `AI 가지 정리하기 (${aiOff.organize})` : canOrganize ? "AI 가지 정리하기" : "AI 가지 정리하기 (하위 가지가 있어야 해요)"}
              aria-label="AI 가지 정리하기"
              aria-disabled={!!aiOff?.organize || undefined}
              disabled={!canOrganize}
              onClick={() => onAi("organize")}
              className={cn(toolBtn, aiOff?.organize ? featureOffBtn : "text-primary")}
            >
              <ListTree aria-hidden className="size-[1.125rem]" />
            </button>
            <button
              type="button"
              title={aiOff?.reduce ? `AI 가지 줄이기 (${aiOff.reduce})` : hasChildren ? "AI 가지 줄이기" : "AI 가지 줄이기 (하위 가지가 있어야 해요)"}
              aria-label="AI 가지 줄이기"
              aria-disabled={!!aiOff?.reduce || undefined}
              disabled={!hasChildren}
              onClick={() => onAi("reduce")}
              className={cn(toolBtn, aiOff?.reduce ? featureOffBtn : "text-primary")}
            >
              <ListMinus aria-hidden className="size-[1.125rem]" />
            </button>
          </>
        )}
        {onDelete && !isRoot && (
          <>
            <span aria-hidden className="mx-0.5 h-6 w-px shrink-0 bg-border" />
            <button
              type="button"
              title="삭제"
              aria-label="노드 삭제"
              onClick={onDelete}
              className={cn(toolBtn, "text-destructive hover:bg-destructive-soft")}
            >
              <Trash2 aria-hidden className="size-[1.125rem]" />
            </button>
          </>
        )}
      </div>

      {/* flex-col-reverse: this sits just above the toolbar */}
      {node.flag && open !== "note" && <FlagNotice reason={node.flag.reason} onConfirm={onConfirmFlag} compact />}
      {open && (
        <div
          role="group"
          aria-label={SECTIONS.find((x) => x.key === open)?.label}
          className="relative w-[20rem] max-w-[calc(100vw-2rem)] animate-in rounded-2xl border border-border bg-popover p-3 text-popover-foreground shadow-raised duration-150 fade-in slide-in-from-bottom-1"
        >
          <button
            type="button"
            aria-label="닫기"
            onClick={() => setOpen(null)}
            className="absolute top-1 right-1 grid size-11 cursor-pointer place-items-center rounded-control text-muted-foreground hover:bg-accent"
          >
            <X aria-hidden className="size-4" />
          </button>
          {open === "color" && <ColorPicker value={node.color} onPick={(color) => onPatch({ color })} />}
          {open === "emoji" && <EmojiPicker value={node.emoji} onPick={(emoji) => onPatch({ emoji })} />}
          {open === "icon" && <IconPicker value={node.icon} onPick={(icon) => onPatch({ icon })} />}
          {open === "note" && (
            <>
              {node.flag && <FlagNotice reason={node.flag.reason} onConfirm={onConfirmFlag} />}
              <NoteEditor key={node.id} value={node.note} onSave={(note) => onPatch({ note })} />
            </>
          )}
          {open === "link" && (
            <>
              <LinkEditor key={node.id} value={node.link} onSave={(link) => onPatch({ link })} />
              <PathEditor key={`p${node.id}`} value={node.path} onSave={(path) => onPatch({ path })} />
              <AttachmentEditor key={`f${node.id}`} mapId={mapId} value={node.file} driveEnabled={driveEnabled} onSave={(file) => onPatch({ file })} />
            </>
          )}
          {open === "layout" && layout && (
            <LayoutPicker isRoot={isRoot} shown={layout} own={node.layout} onPick={(l) => onPatch({ layout: l })} />
          )}
          {open === "image" && (
            <ImageEditor mapId={mapId} value={node.imageUrl} onSave={(imageUrl) => onPatch({ imageUrl })} />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 디자인 적용 방식: the shape for this branch and everything below it (a deeper branch's own
 * shape still wins). The shape it is drawn in now is checked. 「위 디자인 따르기」 drops the
 * branch's own shape so it follows the one above again.
 */
function LayoutPicker({
  isRoot,
  shown,
  own,
  onPick,
}: {
  isRoot: boolean;
  shown: LayoutKind;
  own: LayoutKind | null;
  onPick: (l: LayoutKind | null) => void;
}) {
  return (
    <div>
      <SectionTitle>{LAYOUT_LABEL}</SectionTitle>
      <div role="radiogroup" aria-label={LAYOUT_LABEL} className="grid grid-cols-2 gap-1">
        {SHAPE_CHOICES.filter((c) => isRoot || !c.rootOnly).map((c) => (
          <button
            key={c.kind}
            type="button"
            role="radio"
            aria-checked={shown === c.kind}
            onClick={() => onPick(c.kind)}
            className="h-11 cursor-pointer rounded-control border border-border bg-card px-3 text-left text-sm font-medium hover:bg-accent aria-checked:border-primary aria-checked:bg-primary-soft aria-checked:text-primary-soft-foreground"
          >
            {c.label}
          </button>
        ))}
      </div>
      {!isRoot && own !== null && (
        <button
          type="button"
          onClick={() => onPick(null)}
          className="mt-2 h-11 w-full cursor-pointer rounded-control border border-dashed border-border px-3 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {INHERIT_LABEL}
        </button>
      )}
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <p className="mb-2 flex h-6 items-center text-xs font-semibold text-muted-foreground">{children}</p>;
}

function ColorPicker({ value, onPick }: { value: string | null; onPick: (c: string | null) => void }) {
  return (
    <div>
      <SectionTitle>가지 색</SectionTitle>
      <div role="radiogroup" aria-label="노드 색" className="flex flex-wrap gap-1.5">
        <button
          type="button"
          role="radio"
          aria-checked={value === null}
          aria-label="기본 색"
          onClick={() => onPick(null)}
          className="grid size-11 cursor-pointer place-items-center rounded-full border border-border bg-card text-muted-foreground aria-checked:ring-2 aria-checked:ring-ring"
        >
          <Ban aria-hidden className="size-4" />
        </button>
        {NODE_COLORS.map((c, i) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={value === c}
            aria-label={`색 ${i + 1}`}
            onClick={() => onPick(c)}
            className="grid size-11 cursor-pointer place-items-center rounded-full aria-checked:ring-2 aria-checked:ring-ring aria-checked:ring-offset-2 aria-checked:ring-offset-popover"
          >
            <span aria-hidden className="size-7 rounded-full" style={{ background: colorVar(c)! }} />
          </button>
        ))}
      </div>
    </div>
  );
}

function EmojiPicker({ value, onPick }: { value: string | null; onPick: (e: string | null) => void }) {
  return (
    <div>
      <SectionTitle>이모지</SectionTitle>
      <div className="grid grid-cols-8 gap-0.5">
        {NODE_EMOJI.map((e) => (
          <button
            key={e}
            type="button"
            aria-label={`이모지 ${e}`}
            aria-pressed={value === e}
            onClick={() => onPick(value === e ? null : e)}
            className="grid size-11 cursor-pointer place-items-center rounded-lg text-xl hover:bg-accent aria-pressed:bg-primary-soft"
          >
            {e}
          </button>
        ))}
      </div>
      {value && (
        <button type="button" onClick={() => onPick(null)} className="mt-2 min-h-11 cursor-pointer px-1 text-sm font-medium text-primary hover:underline">
          이모지 빼기
        </button>
      )}
    </div>
  );
}

function IconPicker({ value, onPick }: { value: string | null; onPick: (i: string | null) => void }) {
  return (
    <div>
      <SectionTitle>아이콘</SectionTitle>
      <div className="grid grid-cols-6 gap-0.5">
        {Object.entries(NODE_ICONS).map(([key, { Icon, label }]) => (
          <button
            key={key}
            type="button"
            aria-label={`아이콘 ${label}`}
            title={label}
            aria-pressed={value === key}
            onClick={() => onPick(value === key ? null : key)}
            className="grid size-11 cursor-pointer place-items-center rounded-lg text-foreground hover:bg-accent aria-pressed:bg-primary-soft aria-pressed:text-primary-soft-foreground"
          >
            <Icon aria-hidden className="size-5" />
          </button>
        ))}
      </div>
    </div>
  );
}

const field =
  "w-full rounded-control border border-input bg-card px-3 text-[0.9375rem] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/25 focus-visible:outline-none";
const smallBtn =
  "inline-flex h-11 cursor-pointer items-center justify-center rounded-control px-4 text-sm font-semibold transition-colors";

/**
 * 「확인 필요: <reason>」 from the meeting AI, shown above the note (never written into it) and on the toolbar, with
 * 「확인함」: it removes the red and the reason; fixing the branch's text does too.
 */
function FlagNotice({ reason, onConfirm, compact = false }: { reason: string; onConfirm?: () => void; compact?: boolean }) {
  return (
    <div
      data-testid="flag-notice"
      className={cn(
        "flex items-center gap-2 rounded-xl border border-(--node-flag-border) bg-(--node-flag-bg) text-sm text-card-foreground",
        compact ? "max-w-[calc(100vw-2rem)] py-1 pr-1 pl-3 shadow-raised" : "mb-3 py-2 pr-2 pl-3",
      )}
    >
      <p className="min-w-0 flex-1 leading-snug">
        <span className="font-semibold">확인 필요:</span> {reason}
      </p>
      {onConfirm && (
        <button
          type="button"
          onClick={onConfirm}
          title="확인함 — 빨간 표시를 지우고 이 가지를 내 것으로 해요 (AI가 더는 고치지 않아요)"
          className={cn(smallBtn, "shrink-0 bg-card text-foreground hover:bg-accent")}
        >
          <CheckCheck aria-hidden className="size-4" />
          확인함
        </button>
      )}
    </div>
  );
}

function NoteEditor({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave(v.trim());
      }}
    >
      <SectionTitle>메모</SectionTitle>
      <textarea
        aria-label="메모"
        value={v}
        maxLength={2000}
        rows={4}
        onChange={(e) => setV(e.target.value)}
        placeholder="이 생각에 덧붙일 내용을 적어 두세요"
        className={cn(field, "resize-y py-2 leading-relaxed")}
      />
      <div className="mt-2 flex justify-end gap-2">
        {value && (
          <button type="button" onClick={() => (setV(""), onSave(""))} className={cn(smallBtn, "text-muted-foreground hover:bg-accent")}>
            지우기
          </button>
        )}
        <button type="submit" className={cn(smallBtn, "bg-primary text-primary-foreground")}>
          메모 저장
        </button>
      </div>
    </form>
  );
}

function PathEditor({ value, onSave }: { value: string | null; onSave: (v: string | null) => void }) {
  const [v, setV] = useState(value ?? "");
  return (
    <form
      className="mt-4"
      onSubmit={(e) => {
        e.preventDefault();
        const p = cleanPath(v);
        setV(p ?? "");
        if (p !== value) onSave(p); // an unchanged save would still stamp the node as edited
      }}
    >
      <SectionTitle>PC 경로</SectionTitle>
      <input
        aria-label="PC 경로"
        value={v}
        maxLength={PATH_MAX}
        onChange={(e) => setV(e.target.value)}
        placeholder={"\\\\NAS\\폴더 또는 D:\\자료"}
        className={cn(field, "h-11")}
      />
      <p className="mt-1.5 text-sm text-muted-foreground">누르면 경로가 복사돼요. 탐색기 주소창에 붙여 넣으세요.</p>
      <div className="mt-2 flex justify-end gap-2">
        {value && (
          <button type="button" onClick={() => (setV(""), onSave(null))} className={cn(smallBtn, "text-muted-foreground hover:bg-accent")}>
            경로 빼기
          </button>
        )}
        <button type="submit" className={cn(smallBtn, "bg-primary text-primary-foreground")}>
          경로 저장
        </button>
      </div>
    </form>
  );
}

function LinkEditor({ value, onSave }: { value: string | null; onSave: (v: string | null) => void }) {
  const [v, setV] = useState(value ?? "");
  const [err, setErr] = useState<string | null>(null);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const raw = v.trim();
        if (!raw) return onSave(null);
        const url = safeLink(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
        if (!url) return setErr("http:// 또는 https:// 주소만 넣을 수 있어요");
        setErr(null);
        setV(url);
        onSave(url);
      }}
    >
      <SectionTitle>링크</SectionTitle>
      <input
        aria-label="링크 주소"
        type="url"
        inputMode="url"
        value={v}
        onChange={(e) => setV(e.target.value)}
        placeholder="https://"
        className={cn(field, "h-11")}
        aria-invalid={!!err}
      />
      {err && <p className="mt-1.5 text-sm text-destructive">{err}</p>}
      <div className="mt-2 flex justify-end gap-2">
        {value && (
          <button type="button" onClick={() => (setV(""), onSave(null))} className={cn(smallBtn, "text-muted-foreground hover:bg-accent")}>
            링크 빼기
          </button>
        )}
        <button type="submit" className={cn(smallBtn, "bg-primary text-primary-foreground")}>
          링크 저장
        </button>
      </div>
    </form>
  );
}

function ImageEditor({ mapId, value, onSave }: { mapId: string; value: string | null; onSave: (v: string | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const current = safeImage(value);

  async function upload(file: File) {
    setErr(null);
    if (file.size > MAX_IMAGE) return setErr("이미지는 10MB까지 올릴 수 있어요");
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("mapId", mapId);
      fd.set("file", file);
      const res = await fetch("/api/uploads", { method: "POST", body: fd });
      const body = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
      if (!res.ok || !body.url) return setErr(body.message ?? "이미지를 올리지 못했어요");
      onSave(body.url);
    } catch {
      setErr("네트워크 오류로 올리지 못했어요");
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <div>
      <SectionTitle>이미지</SectionTitle>
      {current && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={current} alt="노드 이미지" className="mb-2 max-h-32 w-full rounded-lg border border-border object-contain" />
      )}
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="sr-only"
        aria-label="이미지 파일"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void upload(f);
        }}
      />
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => input.current?.click()}
          className={cn(smallBtn, "gap-2 bg-primary-soft text-primary-soft-foreground disabled:opacity-60")}
        >
          {busy ? <LoaderCircle aria-hidden className="size-4 animate-spin" /> : <ImagePlus aria-hidden className="size-4" />}
          {current ? "다른 이미지로" : "이미지 올리기"}
        </button>
        {current && (
          <button type="button" onClick={() => onSave(null)} className={cn(smallBtn, "text-muted-foreground hover:bg-accent")}>
            이미지 빼기
          </button>
        )}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">PNG · JPEG · GIF · WebP, 10MB까지</p>
      {err && <p className="mt-1.5 text-sm text-destructive">{err}</p>}
    </div>
  );
}

/** Same as the server's attachment limit (Next's proxy buffer). */
const MAX_ATTACHMENT = 9_000_000;
const sizeText = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1000))}KB`);

/** 「파일 첨부」: one file per node, kept in the project's storage and downloaded from the node. */
function AttachmentEditor({
  mapId,
  value,
  onSave,
  driveEnabled,
}: {
  mapId: string;
  value: NodeFile | null;
  onSave: (v: NodeFile | null) => void;
  driveEnabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function upload(file: File) {
    setErr(null);
    if (file.size > MAX_ATTACHMENT) return setErr("파일이 너무 커요 (최대 9MB)");
    if (!file.size) return setErr("빈 파일은 첨부할 수 없어요");
    setBusy(true);
    try {
      const res = await fetch(`/api/maps/${encodeURIComponent(mapId)}/files?name=${encodeURIComponent(file.name)}`, { method: "PUT", body: file });
      const body = (await res.json().catch(() => ({}))) as { file?: NodeFile; message?: string };
      if (!res.ok || !body.file) return setErr(body.message ?? "파일을 올리지 못했어요");
      onSave(body.file);
    } catch {
      setErr("네트워크 오류로 올리지 못했어요");
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <div className="mt-4">
      <SectionTitle>파일 첨부</SectionTitle>
      {value && (
        <a href={`/api/files/${value.id}`} download className="mb-2 flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-accent">
          <Paperclip aria-hidden className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{value.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{sizeText(value.size)}</span>
        </a>
      )}
      <input
        ref={input}
        type="file"
        className="sr-only"
        aria-label="첨부할 파일"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void upload(f);
        }}
      />
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => input.current?.click()}
          className={cn(smallBtn, "gap-2 bg-primary-soft text-primary-soft-foreground disabled:opacity-60")}
        >
          {busy ? <LoaderCircle aria-hidden className="size-4 animate-spin" /> : <Paperclip aria-hidden className="size-4" />}
          {value ? "다른 파일로" : "파일 첨부"}
        </button>
        {driveEnabled && (
          <DrivePickerButton
            disabled={busy}
            onPick={async (fileId) => {
              setErr(null);
              setBusy(true);
              try {
                const res = await fetch(`/api/maps/${encodeURIComponent(mapId)}/files/import`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ fileId }),
                });
                const body = (await res.json().catch(() => ({}))) as { file?: NodeFile; message?: string };
                if (!res.ok || !body.file) setErr(body.message ?? "파일을 가져오지 못했어요");
                else onSave(body.file);
              } catch {
                setErr("네트워크 오류로 가져오지 못했어요");
              } finally {
                setBusy(false);
              }
            }}
          />
        )}
        {value && (
          <button type="button" onClick={() => onSave(null)} className={cn(smallBtn, "text-muted-foreground hover:bg-accent")}>
            첨부 빼기
          </button>
        )}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">9MB까지 · 프로젝트 저장 공간에 보관돼요</p>
      {err && <p className="mt-1.5 text-sm text-destructive">{err}</p>}
    </div>
  );
}
