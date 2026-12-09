"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { Map as MapIcon, Mic, Plus, Upload } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { NewMapDialog, type NewMapProject } from "@/components/maps/NewMapDialog";
import { cn } from "@/lib/utils";

const item =
  "flex min-h-12 w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 text-left text-[0.9375rem] font-medium outline-none hover:bg-accent focus-visible:bg-accent [&_svg]:size-[1.125rem] [&_svg]:shrink-0";

/**
 * 「새로 만들기」: one button for a blank map (the 새 맵 dialog), a live recording or an uploaded recording
 * (both on /meetings/new). Without meetings (flag off) only 빈 맵 is offered; without the user's meeting bundle the
 * two meeting items are shown off with the reason.
 */
export function NewItemMenu({
  projects,
  lockedProjectId,
  defaultProjectId,
  meeting,
  size,
}: {
  projects: NewMapProject[];
  lockedProjectId?: string;
  defaultProjectId?: string;
  meeting: { enabled: boolean; offReason: string | null };
  /** Match the neighbouring buttons (the dashboard's row is "sm"). */
  size?: "sm";
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const reasonId = useId();
  const href = (source: "live" | "upload") => `/meetings/new?source=${source}${lockedProjectId ? `&project=${lockedProjectId}` : ""}`;

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    btnRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    // Space activates a link item too, as it does a button
    if (e.key === " " && e.target instanceof HTMLAnchorElement) {
      e.preventDefault();
      e.target.click();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  };

  // Focus leaving the button and its menu closes it; clicks outside are left to the pointerdown handler.
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (open && e.relatedTarget && !rootRef.current?.contains(e.relatedTarget as Node)) setOpen(false);
  };

  const off = meeting.offReason;
  return (
    <NewMapDialog
      projects={projects}
      lockedProjectId={lockedProjectId}
      defaultProjectId={defaultProjectId}
      trigger={(openMap) => (
        <div ref={rootRef} onKeyDown={onKeyDown} onBlur={onBlur} className="relative shrink-0">
          <button
            ref={btnRef}
            type="button"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            onClick={() => setOpen(!open)}
            className={buttonVariants({ size })}
          >
            <Plus aria-hidden />
            새로 만들기
          </button>
          {open && (
            <div
              // phones: a sheet along the bottom edge, so it never runs off whichever side the button wrapped to
              className="z-50 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-raised max-sm:fixed max-sm:inset-x-3 max-sm:bottom-3 sm:absolute sm:top-full sm:right-0 sm:mt-2 sm:w-60"
            >
              <div ref={menuRef} id={menuId} role="menu" aria-label="새로 만들기">
                <button
                  type="button"
                  role="menuitem"
                  className={item}
                  onClick={() => {
                    close(); // the dialog hands focus back to the button when it closes
                    openMap();
                  }}
                >
                  <MapIcon aria-hidden />빈 맵
                </button>
                {meeting.enabled &&
                  (
                    [
                      ["live", "녹음으로 시작", Mic],
                      ["upload", "파일 올리기", Upload],
                    ] as const
                  ).map(([source, label, Icon]) =>
                    off ? (
                      <button
                        key={source}
                        type="button"
                        role="menuitem"
                        aria-disabled="true"
                        aria-describedby={reasonId}
                        className={cn(item, "cursor-default text-muted-foreground opacity-60 hover:bg-transparent")}
                      >
                        <Icon aria-hidden />
                        {label}
                      </button>
                    ) : (
                      <Link key={source} href={href(source)} role="menuitem" className={item} onClick={() => setOpen(false)}>
                        <Icon aria-hidden />
                        {label}
                      </Link>
                    ),
                  )}
              </div>
              {meeting.enabled && off && (
                <p id={reasonId} data-testid="meeting-off" className="px-3 pt-1 pb-1.5 text-xs text-muted-foreground">
                  {off}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    />
  );
}
