"use client";

import { useEffect, useRef } from "react";
import { X } from "lucide-react";

/**
 * Right-hand sheet on desktop, bottom sheet on tablet-portrait / phone.
 * Escape closes it; keys typed inside never reach the editor's shortcuts.
 */
export function SidePanel({
  title,
  label,
  onClose,
  children,
}: {
  title: string;
  /** data-testid */
  label: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);
  return (
    <aside
      ref={ref}
      tabIndex={-1}
      role="complementary"
      aria-label={title}
      data-testid={label}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
      className="fixed inset-x-0 bottom-0 z-40 flex h-[68dvh] flex-col rounded-t-2xl border border-border bg-popover text-popover-foreground shadow-raised outline-none animate-in duration-200 slide-in-from-bottom lg:inset-x-auto lg:top-16 lg:right-0 lg:h-auto lg:w-[24rem] lg:rounded-none lg:border-y-0 lg:border-r-0 lg:slide-in-from-right"
    >
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border pr-1.5 pl-4">
        <h2 className="flex-1 truncate text-base">{title}</h2>
        <button
          type="button"
          aria-label={`${title} 닫기`}
          onClick={onClose}
          className="grid size-11 cursor-pointer place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X aria-hidden className="size-5" />
        </button>
      </div>
      {children}
    </aside>
  );
}
