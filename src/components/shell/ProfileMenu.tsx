"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { LogOut, Settings, ShieldCheck, Trash2, type LucideIcon } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";

/** 내 설정, 휴지통 and (admins) 관리자: the profile menu's links, also listed in the mobile drawer. */
export function profileLinks(isAdmin: boolean): { href: string; label: string; Icon: LucideIcon }[] {
  return [
    { href: "/settings", label: "내 설정", Icon: Settings },
    { href: "/trash", label: "휴지통", Icon: Trash2 },
    ...(isAdmin ? [{ href: "/admin/users", label: "관리자", Icon: ShieldCheck }] : []),
  ];
}

/** A plain POST form: logging out needs no client code. */
export function LogoutForm({ className, role }: { className: string; role?: "menuitem" }) {
  return (
    <form action="/api/account/logout" method="post" role={role && "none"}>
      <button type="submit" role={role} className={className}>
        <LogOut aria-hidden className="size-[1.125rem] text-muted-foreground" />
        로그아웃
      </button>
    </form>
  );
}

const ITEM = "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg px-3 text-sm font-medium hover:bg-accent focus-visible:bg-accent focus-visible:outline-none";

/** The header avatar: opens a menu with 내 설정, 휴지통, 관리자 (admins) and 로그아웃. Same open/close rules as CreditChip. */
export function ProfileMenu({ user, isAdmin }: { user: { username: string; nickname: string }; isAdmin: boolean }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      btnRef.current?.focus();
    };
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  // Menu keys: Up/Down wrap, Home/End jump.
  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    items[(next + items.length) % items.length]?.focus();
  };

  // Focus leaving the button and its menu closes it; null relatedTarget is left to the pointerdown handler.
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (open && e.relatedTarget && !rootRef.current?.contains(e.relatedTarget as Node)) setOpen(false);
  };

  return (
    <div ref={rootRef} onBlur={onBlur} className="relative shrink-0">
      <button
        ref={btnRef}
        type="button"
        aria-label={`프로필 메뉴 (${user.nickname})`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" || open) return;
          e.preventDefault();
          setOpen(true);
        }}
        className="flex h-11 cursor-pointer items-center gap-2.5 rounded-lg py-1 pr-2 pl-1 text-left hover:bg-accent"
      >
        <Avatar name={user.nickname} seed={user.username} />
        <span data-testid="whoami" className="hidden min-w-0 leading-tight sm:block">
          <span className="block max-w-32 truncate text-sm font-semibold">{user.nickname}</span>
          <span className="block max-w-32 truncate text-xs text-muted-foreground">@{user.username}</span>
        </span>
      </button>

      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label="프로필 메뉴"
          onKeyDown={onMenuKey}
          className="absolute top-full right-0 z-50 mt-2 w-52 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-raised"
        >
          {profileLinks(isAdmin).map(({ href, label, Icon }) => (
            <Link
              key={href}
              href={href}
              role="menuitem"
              onClick={() => {
                setOpen(false);
                btnRef.current?.focus(); // the header stays across navigations; don't leave focus on <body>
              }}
              className={ITEM}
            >
              <Icon aria-hidden className="size-[1.125rem] text-muted-foreground" />
              {label}
            </Link>
          ))}
          <div role="separator" className="my-1 border-t border-border" />
          <LogoutForm role="menuitem" className={ITEM} />
        </div>
      )}
    </div>
  );
}
