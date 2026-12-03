"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import {
  CalendarDays,
  FolderClosed,
  House,
  Map as MapIcon,
  LogOut,
  Menu,
  Mic,
  Search,
  Settings,
  ShieldCheck,
  Trash2,
  User,
  X,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { branchFor } from "@/lib/branch";
import { Avatar } from "@/components/ui/avatar";
import { Logo } from "./Logo";
import { ThemeSwitch, type Theme } from "./ThemeSwitch";
import { CreditChip } from "./CreditChip";

export interface ShellUser {
  username: string;
  nickname: string;
  role: "user" | "admin";
  theme: Theme;
  /** The user's own paid bundles (server: getFeatures; a master has all). Buttons of an off bundle hide or disable. */
  features: { ai: boolean; search: boolean; meeting: boolean };
  /** A master account (switches locked on). */
  isMaster: boolean;
}

export interface ShellProject {
  id: string;
  name: string;
  isPersonal: boolean;
}

interface NavItem {
  href: string;
  label: string;
  Icon: LucideIcon;
  match: (p: string) => boolean;
}

const under = (p: string, base: string) => p === base || p.startsWith(base + "/");

function navItems(isAdmin: boolean, meetings: boolean): NavItem[] {
  const items: NavItem[] = [
    { href: "/", label: "대시보드", Icon: House, match: (p) => p === "/" },
    { href: "/projects", label: "프로젝트", Icon: FolderClosed, match: (p) => under(p, "/projects") },
    { href: "/maps", label: "맵", Icon: MapIcon, match: (p) => p === "/maps" },
    { href: "/schedule", label: "일정", Icon: CalendarDays, match: (p) => under(p, "/schedule") },
    // meetings ship dark: the server layout passes meetingsEnabled() (this client file cannot read the env)
    ...(meetings ? [{ href: "/meetings", label: "회의", Icon: Mic, match: (p: string) => under(p, "/meetings") }] : []),
    { href: "/trash", label: "휴지통", Icon: Trash2, match: (p) => under(p, "/trash") },
  ];
  if (isAdmin) items.push({ href: "/admin/users", label: "관리자", Icon: ShieldCheck, match: (p) => under(p, "/admin") });
  return items;
}

export function AppShell({
  user,
  projects,
  meetingsEnabled = false,
  children,
}: {
  user: ShellUser;
  projects: ShellProject[];
  /** From the server layout (`meetingsEnabled()`): shows the 회의 nav item. */
  meetingsEnabled?: boolean;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  // Marks the page interactive (e2e waits on it before clicking client controls).
  useEffect(() => {
    document.documentElement.dataset.hydrated = "true";
  }, []);

  // The drawer closes when a link inside it is followed, and on Escape.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // The map editor is a full-screen canvas with its own top bar.
  if (pathname.startsWith("/maps/")) return <div className="flex h-dvh flex-col overflow-hidden">{children}</div>;

  return (
    <div className="flex min-h-dvh">
      {open && (
        <div aria-hidden className="fixed inset-0 z-40 bg-foreground/30 backdrop-blur-[2px] lg:hidden" onClick={() => setOpen(false)} />
      )}
      <aside
        id="app-sidebar"
        className={cn(
          "w-64 shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground",
          "lg:sticky lg:top-0 lg:flex lg:h-dvh",
          open ? "fixed inset-y-0 left-0 z-50 flex shadow-raised animate-in slide-in-from-left duration-200" : "max-lg:hidden",
        )}
      >
        <div className="flex h-16 items-center justify-between px-5">
          <Link href="/" aria-label="대시보드로" className="inline-flex min-h-11 items-center rounded-md">
            <Logo />
          </Link>
          <button
            type="button"
            aria-label="메뉴 닫기"
            onClick={() => setOpen(false)}
            className="grid size-11 cursor-pointer place-items-center rounded-lg text-muted-foreground hover:bg-accent lg:hidden"
          >
            <X aria-hidden className="size-5" />
          </button>
        </div>

        <nav
          aria-label="주 메뉴"
          onClick={(e) => (e.target as HTMLElement).closest("a") && setOpen(false)}
          className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-3 pt-2 pb-4">
          <ul className="space-y-0.5">
            {navItems(user.role === "admin", meetingsEnabled).map((it) => (
              <li key={it.href}>
                <NavLink href={it.href} active={it.match(pathname)} Icon={it.Icon}>
                  {it.label}
                </NavLink>
              </li>
            ))}
          </ul>

          {projects.length > 0 && (
            <div>
              <p className="px-3 pb-1.5 text-xs font-semibold tracking-wide text-muted-foreground">내 프로젝트</p>
              <ul className="space-y-0.5">
                {projects.slice(0, 8).map((p) => (
                  <li key={p.id}>
                    <Link
                      href={`/projects/${p.id}`}
                      aria-current={under(pathname, `/projects/${p.id}`) ? "page" : undefined}
                      className="flex min-h-11 items-center gap-3 rounded-control px-3 text-sm hover:bg-accent aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-semibold aria-[current=page]:text-sidebar-accent-foreground"
                    >
                      {p.isPersonal ? (
                        <User aria-hidden className="size-4 text-muted-foreground" />
                      ) : (
                        <span aria-hidden className="ml-1 size-2.5 shrink-0 rounded-full" style={{ background: `var(--branch-${branchFor(p.id)})` }} />
                      )}
                      <span className="truncate">{p.name}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="mt-auto">
            <NavLink href="/settings" active={under(pathname, "/settings")} Icon={Settings}>
              내 설정
            </NavLink>
          </div>
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-16 items-center gap-2 border-b border-border bg-background/85 px-3 backdrop-blur-md sm:gap-3 lg:px-8">
          <button
            type="button"
            aria-label="메뉴 열기"
            aria-controls="app-sidebar"
            aria-expanded={open}
            onClick={() => setOpen(true)}
            className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-lg text-foreground hover:bg-accent lg:hidden"
          >
            <Menu aria-hidden className="size-5" />
          </button>
          <Link href="/" aria-label="대시보드로" className="grid size-11 shrink-0 place-items-center rounded-md lg:hidden">
            <Logo compact />
          </Link>

          <Suspense fallback={<div className="flex-1" />}>
            <SearchBox />
          </Suspense>

          <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
            <CreditChip isAdmin={user.role === "admin"} />
            {/* phones: the theme lives in 내 설정 (ThemeCards), leaving room for the credit chip */}
            <ThemeSwitch current={user.theme} className="max-sm:hidden" />
            <Link
              href="/settings"
              className="flex h-11 items-center gap-2.5 rounded-lg py-1 pr-2 pl-1 hover:bg-accent"
              aria-label={`내 설정 (${user.nickname})`}
            >
              <Avatar name={user.nickname} seed={user.username} />
              <span data-testid="whoami" className="hidden min-w-0 leading-tight sm:block">
                <span className="block max-w-32 truncate text-sm font-semibold">{user.nickname}</span>
                <span className="block max-w-32 truncate text-xs text-muted-foreground">@{user.username}</span>
              </span>
            </Link>
            <LogoutButton />
          </div>
        </header>

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          <div className="mx-auto w-full max-w-6xl">{children}</div>
        </main>
      </div>
    </div>
  );
}

function NavLink({
  href,
  active,
  Icon,
  children,
}: {
  href: string;
  active: boolean;
  Icon: LucideIcon;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex min-h-11 items-center gap-3 rounded-control px-3 text-[0.9375rem] font-medium transition-colors duration-150",
        active ? "bg-sidebar-accent font-semibold text-sidebar-accent-foreground" : "hover:bg-accent hover:text-foreground",
      )}
    >
      <Icon aria-hidden className={cn("size-[1.125rem]", active ? "text-sidebar-accent-foreground" : "text-muted-foreground")} />
      {children}
    </Link>
  );
}

function SearchBox() {
  const q = useSearchParams().get("query") ?? "";
  return (
    <form action="/maps" role="search" className="relative min-w-0 flex-1 lg:max-w-md">
      <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3.5 size-[1.125rem] -translate-y-1/2 text-muted-foreground" />
      <input
        key={q}
        name="query"
        type="search"
        defaultValue={q}
        aria-label="맵 검색"
        placeholder="맵 제목이나 태그로 찾기"
        className="h-11 w-full rounded-control border border-transparent bg-muted pr-3 pl-10 text-[0.9375rem] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:bg-card focus-visible:ring-3 focus-visible:ring-ring/25 focus-visible:outline-none"
      />
    </form>
  );
}

function LogoutButton() {
  // A real form so it works even before hydration.
  return (
    <form action="/api/account/logout" method="post">
      <button
        type="submit"
        aria-label="로그아웃"
        title="로그아웃"
        className="grid size-11 cursor-pointer place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <LogOut aria-hidden className="size-5" />
      </button>
    </form>
  );
}
