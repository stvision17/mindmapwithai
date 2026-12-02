"use client";

import { useEffect, useRef, useState } from "react";
import { getNodesBounds, getViewportForBounds, useReactFlow } from "@xyflow/react";
import { toPng } from "html-to-image";
import { Download, LoaderCircle } from "lucide-react";

type Kind = "md" | "png" | "pdf" | "docx" | "pptx" | "hwpx";

const ITEMS: { kind: Kind; label: string; hint: string; sub?: string }[] = [
  { kind: "md", label: "Markdown", hint: ".md" },
  { kind: "png", label: "이미지", hint: ".png" },
  { kind: "pdf", label: "PDF", hint: ".pdf", sub: "크게 확대해도 선명" },
  { kind: "docx", label: "Word", hint: ".docx" },
  { kind: "pptx", label: "PowerPoint", hint: ".pptx" },
  { kind: "hwpx", label: "한글", hint: ".hwpx" },
];

const PAD = 48;
const MAX_PIXELS = 16_000_000; // iOS/iPadOS Safari caps a canvas at ~16.7M px
const MAX_SIDE = 16_000;

const safeName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 100) || "mindmap";

/** First non-transparent background walking up from `el`, so the PNG is never see-through. */
function solidBackground(el: Element | null): string {
  for (let e: Element | null = el; e; e = e.parentElement) {
    const c = getComputedStyle(e).backgroundColor;
    const transparent = c === "transparent" || /^rgba\(.*,\s*0\)$/.test(c) || /\/\s*0\)$/.test(c);
    if (c && !transparent) return c;
  }
  return "#ffffff";
}

function save(href: string, filename: string) {
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Header menu: download the map as Markdown / PNG / PDF / Word / PowerPoint / 한글. Available to viewers. */
export function ExportMenu({ mapId, title }: { mapId: string; title: string }) {
  const rf = useReactFlow();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<Kind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, [open]);

  async function exportPng() {
    const el = document.querySelector<HTMLElement>(".react-flow__viewport");
    const nodes = rf.getNodes();
    if (!el || nodes.length === 0) throw new Error("내보낼 내용이 없어요");
    const b = getNodesBounds(nodes);
    const width = Math.ceil(b.width + PAD * 2);
    const height = Math.ceil(b.height + PAD * 2);
    // zoom fixed to 1 so the image covers the whole map, offscreen parts included
    const vp = getViewportForBounds(b, width, height, 1, 1, PAD / width);
    const backgroundColor = solidBackground(document.querySelector(".mind-canvas"));
    // 2x when it fits, otherwise as sharp as the canvas area limit allows; below 1x we refuse
    const pixelRatio = Math.min(2, Math.sqrt(MAX_PIXELS / (width * height)));
    if (pixelRatio < 1 || Math.max(width, height) > MAX_SIDE) {
      throw new Error("맵이 너무 커서 이미지로 만들 수 없어요. Markdown이나 Word로 내보내 보세요");
    }
    const url = await toPng(el, {
      // the selected branch's full-text bubble is a screen aid, never part of the picture
      filter: (n) => !(n instanceof HTMLElement && n.dataset.testid === "node-full-text"),
      backgroundColor,
      width,
      height,
      pixelRatio,
      cacheBust: true,
      style: { width: `${width}px`, height: `${height}px`, transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})` },
    });
    save(url, `${safeName(title)}.png`);
  }

  async function exportServer(kind: Exclude<Kind, "png">) {
    const res = await fetch(`/api/maps/${encodeURIComponent(mapId)}/export?format=${kind}`);
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { message?: string } | null;
      throw new Error(j?.message ?? "내보내지 못했어요");
    }
    const url = URL.createObjectURL(await res.blob());
    save(url, `${safeName(title)}.${kind}`);
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  async function run(kind: Kind) {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "png") await exportPng();
      else await exportServer(kind);
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "내보내지 못했어요");
    } finally {
      setBusy(null);
    }
  }

  const item =
    "flex min-h-12 w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-3 text-left text-[0.9375rem] font-medium outline-none hover:bg-accent focus-visible:bg-accent disabled:cursor-default disabled:opacity-60";
  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={(e) => {
        e.stopPropagation(); // keep editor shortcuts out of the menu
        if (e.key === "Escape" && open) setOpen(false);
      }}
    >
      <button
        type="button"
        aria-label="내보내기"
        title="내보내기"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="export-menu"
        onClick={() => {
          setError(null);
          setOpen((o) => !o);
        }}
        className="grid size-11 cursor-pointer place-items-center rounded-control text-foreground transition-colors hover:bg-accent aria-expanded:bg-accent"
      >
        <Download aria-hidden className="size-5" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="내보내기"
          className="absolute top-12 right-0 z-50 w-56 animate-in rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-raised duration-150 fade-in zoom-in-95"
        >
          {ITEMS.map((it) => (
            <button
              key={it.kind}
              type="button"
              role="menuitem"
              data-testid={`export-${it.kind}`}
              disabled={busy !== null}
              className={item}
              onClick={() => void run(it.kind)}
            >
              {it.sub ? (
                <span className="flex flex-col py-1.5 leading-tight">
                  <span>{it.label}</span>
                  <span className="mt-0.5 text-xs font-normal text-muted-foreground">{it.sub}</span>
                </span>
              ) : (
                <span>{it.label}</span>
              )}
              {busy === it.kind ? (
                <LoaderCircle aria-hidden className="size-4 animate-spin" />
              ) : (
                <span className="text-xs font-normal text-muted-foreground">{it.hint}</span>
              )}
            </button>
          ))}
          {error && (
            <p role="alert" className="px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
