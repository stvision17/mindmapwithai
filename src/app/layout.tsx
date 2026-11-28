import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./globals.css";
import { getSessionUser } from "@/server/auth/session";

export const metadata: Metadata = {
  title: { default: "Stvision 마인드맵", template: "%s · Stvision 마인드맵" },
  description: "함께 그리는 마인드맵",
};

/** Browser chrome colour per theme: the page background of that theme. */
const THEME_COLOR = { white: "#f4f6fa", dark: "#11151d", mix: "#11151d" } as const;

export async function generateViewport(): Promise<Viewport> {
  const me = await getSessionUser(await headers()).catch(() => null);
  return { width: "device-width", initialScale: 1, themeColor: THEME_COLOR[me?.theme ?? "white"] };
}

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // The theme is a per-user setting; logged-out pages use the default theme.
  const me = await getSessionUser(await headers()).catch(() => null);
  return (
    <html lang="ko" data-theme={me?.theme ?? "white"} className="h-full">
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
