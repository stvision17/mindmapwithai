import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./globals.css";
import { getSessionUser } from "@/server/auth/session";

export const metadata: Metadata = {
  title: { default: "Stvision 마인드맵", template: "%s · Stvision 마인드맵" },
  description: "함께 그리는 마인드맵",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#f6f6f3",
};

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // The theme is a per-user setting; logged-out pages use the default theme.
  const me = await getSessionUser(await headers()).catch(() => null);
  return (
    <html lang="ko" data-theme={me?.theme ?? "default"} className="h-full">
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
