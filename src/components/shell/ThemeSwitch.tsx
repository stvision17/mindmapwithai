"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { Moon, Sun, SunMoon } from "lucide-react";
import { cn } from "@/lib/utils";

export type Theme = "white" | "dark" | "mix";

const OPTIONS: { value: Theme; label: string; hint: string; Icon: typeof Sun }[] = [
  { value: "white", label: "화이트", hint: "밝고 깔끔한 화면", Icon: Sun },
  { value: "dark", label: "다크", hint: "어두워서 눈이 편한 화면", Icon: Moon },
  { value: "mix", label: "믹스", hint: "어두운 캔버스에 연한 하늘색 메뉴", Icon: SunMoon },
];

/** Applies the theme to <html> right away, then saves it to the user's profile. */
function useThemeSetter(current: Theme) {
  const router = useRouter();
  const [theme, setTheme] = useState(current);
  const [error, setError] = useState("");
  // Follow the server value when it changes (e.g. switched from another control).
  const [seen, setSeen] = useState(current);
  if (seen !== current) {
    setSeen(current);
    setTheme(current);
  }

  async function choose(next: Theme) {
    if (next === theme) return;
    const prev = theme;
    setTheme(next);
    setError("");
    document.documentElement.dataset.theme = next;
    const res = await fetch("/api/account/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: next }),
    }).catch(() => null);
    if (!res?.ok) {
      setTheme(prev);
      document.documentElement.dataset.theme = prev;
      setError("테마를 저장하지 못했어요");
      return;
    }
    router.refresh();
  }
  return { theme, choose, error };
}

/** Radio-group keyboard behaviour: arrows move and select. */
function useRovingKeys(theme: Theme, choose: (t: Theme) => void) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  return {
    refs,
    onKeyDown(e: KeyboardEvent) {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
      e.preventDefault();
      const i = OPTIONS.findIndex((o) => o.value === theme);
      const step = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
      const n = (i + step + OPTIONS.length) % OPTIONS.length;
      choose(OPTIONS[n].value);
      refs.current[n]?.focus();
    },
  };
}

/** Compact segmented switch for the top bar. */
export function ThemeSwitch({ current, className }: { current: Theme; className?: string }) {
  const { theme, choose, error } = useThemeSetter(current);
  const { refs, onKeyDown } = useRovingKeys(theme, choose);
  return (
    <div
      role="radiogroup"
      aria-label="화면 테마"
      onKeyDown={onKeyDown}
      title={error || undefined}
      className={cn("inline-flex h-12 items-center gap-0.5 rounded-control bg-muted p-0.5", className)}
    >
      {OPTIONS.map(({ value, label, Icon }, i) => {
        const on = theme === value;
        return (
          <button
            key={value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            title={label}
            tabIndex={on ? 0 : -1}
            onClick={() => choose(value)}
            className={cn(
              "inline-flex h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 rounded-control px-2.5 text-sm font-semibold transition-colors duration-150",
              on ? "bg-card text-foreground shadow-card" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Icon aria-hidden className="size-4" />
            <span className="max-xl:sr-only">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Large preview cards for the settings page. */
export function ThemeCards({ current }: { current: Theme }) {
  const { theme, choose, error } = useThemeSetter(current);
  const { refs, onKeyDown } = useRovingKeys(theme, choose);
  return (
    <div>
      <div role="radiogroup" aria-label="테마 선택" onKeyDown={onKeyDown} className="grid gap-3 sm:grid-cols-3">
        {OPTIONS.map(({ value, label, hint }, i) => {
          const on = theme === value;
          return (
            <button
              key={value}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              onClick={() => choose(value)}
              className={cn(
                "group cursor-pointer rounded-xl border-2 p-3 text-left transition-[border-color,box-shadow] duration-150",
                on ? "border-primary shadow-raised" : "border-border hover:border-input",
              )}
            >
              <ThemePreview theme={value} />
              <span className="mt-3 flex items-center justify-between gap-2">
                <span>
                  <span className="block font-semibold">{label}</span>
                  <span className="block text-sm text-muted-foreground">{hint}</span>
                </span>
                <span
                  aria-hidden
                  className={cn(
                    "grid size-5 place-items-center rounded-full border-2",
                    on ? "border-primary bg-primary" : "border-input",
                  )}
                >
                  {on && <span className="size-2 rounded-full bg-primary-foreground" />}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** Miniature of the app drawn with the target theme's own tokens. */
function ThemePreview({ theme }: { theme: Theme }) {
  return (
    <span data-theme={theme} aria-hidden className="block overflow-hidden rounded-lg border border-border bg-background" style={{ fontSize: "16px" }}>
      <span className="flex h-24">
        <span className="flex w-1/4 flex-col gap-1.5 border-r border-sidebar-border bg-sidebar p-2">
          <span className="h-2 w-3/4 rounded-full bg-primary" />
          <span className="h-1.5 w-full rounded-full bg-muted" />
          <span className="h-1.5 w-2/3 rounded-full bg-muted" />
        </span>
        <span className="grid flex-1 grid-cols-3 gap-1.5 p-2">
          {[1, 2, 3].map((b) => (
            <span key={b} className="rounded-lg border border-border bg-card p-1.5 shadow-card">
              <span className="block h-1.5 w-1/2 rounded-full" style={{ background: `var(--branch-${b})` }} />
              <span className="mt-1.5 block h-1 w-3/4 rounded-full bg-muted" />
            </span>
          ))}
        </span>
      </span>
    </span>
  );
}
