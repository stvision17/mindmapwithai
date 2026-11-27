import {
  Bookmark,
  CalendarDays,
  CircleCheck,
  CircleQuestionMark,
  Flag,
  Heart,
  Lightbulb,
  Rocket,
  Star,
  Target,
  TriangleExclamationPoint,
  User,
  type LucideIcon,
} from "lucide-react";
import type { NodeData, TreeNode } from "@/lib/mindmap/doc";

/** Node colours are stored as theme token keys, so they follow the theme (and peers can't inject CSS). */
export const NODE_COLORS = ["branch-1", "branch-2", "branch-3", "branch-4", "branch-5", "branch-6"] as const;
const COLOR_KEY = /^branch-[1-6]$/;
export const colorVar = (key: string | null | undefined): string | null =>
  key && COLOR_KEY.test(key) ? `var(--${key})` : null;

export const NODE_ICONS: Record<string, { Icon: LucideIcon; label: string }> = {
  star: { Icon: Star, label: "별" },
  flag: { Icon: Flag, label: "깃발" },
  heart: { Icon: Heart, label: "하트" },
  idea: { Icon: Lightbulb, label: "아이디어" },
  done: { Icon: CircleCheck, label: "완료" },
  warn: { Icon: TriangleExclamationPoint, label: "주의" },
  question: { Icon: CircleQuestionMark, label: "질문" },
  date: { Icon: CalendarDays, label: "날짜" },
  person: { Icon: User, label: "사람" },
  rocket: { Icon: Rocket, label: "로켓" },
  target: { Icon: Target, label: "목표" },
  bookmark: { Icon: Bookmark, label: "책갈피" },
};

export const NODE_EMOJI = [
  "💡", "⭐", "🔥", "✅", "❗", "❓", "🎯", "🚀",
  "📌", "📅", "💬", "❤️", "😀", "🎉", "🐶", "🌱",
  "🍎", "🎨", "📚", "⚽", "🏠", "✈️", "🎵", "🧩",
];

/** Only http(s) links are rendered as links. */
export function safeLink(link: string | null): string | null {
  if (!link) return null;
  try {
    const u = new URL(link);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Only images uploaded to this app are shown (no remote tracking pixels, no data: URLs). */
const UPLOAD_URL = /^\/api\/uploads\/[A-Za-z0-9_-]{1,64}\/[a-f0-9]{32}\.(png|jpg|gif|webp)$/;
export const safeImage = (url: string | null): string | null => (url && UPLOAD_URL.test(url) ? url : null);

// ---------------------------------------------------------------- sizing

/** Base metrics in CSS px at a 16px root; scaled by the theme's root font size (kids is larger). */
export const BASE = {
  height: 44,
  rootHeight: 58,
  vGap: 14,
  hGap: 64,
  minWidth: 64,
  maxWidth: 260,
  rootMinWidth: 120,
  rootMaxWidth: 320,
};

export const FONT_STACK = `"Pretendard Variable", Pretendard, -apple-system, "Apple SD Gothic Neo", "Malgun Gothic", system-ui, sans-serif`;

let canvas: CanvasRenderingContext2D | null = null;
function measure(text: string, font: string): number {
  if (typeof document === "undefined") return text.length * 9;
  canvas ??= document.createElement("canvas").getContext("2d");
  if (!canvas) return text.length * 9;
  canvas.font = font;
  return canvas.measureText(text).width;
}

export function nodeTypography(depth: number): { size: number; weight: number; padX: number } {
  if (depth === 0) return { size: 18, weight: 700, padX: 24 };
  if (depth === 1) return { size: 15, weight: 600, padX: 16 };
  return { size: 15, weight: 500, padX: 14 };
}

/** Estimated box width for a node (text is single-line; longer text is truncated in the box). */
export function nodeWidth(n: NodeData | TreeNode, depth: number, scale: number): number {
  const t = nodeTypography(depth);
  const text = (n.text || "").replace(/\s+/g, " ").trim() || "      ";
  // +6: rounding and sub-pixel differences between canvas and DOM text.
  let w = measure(text, `${t.weight} ${t.size * scale}px ${FONT_STACK}`) + 2 * t.padX * scale + 6;
  const extra = (px: number) => (w += px * scale);
  if (n.emoji) extra(30);
  if (n.icon && NODE_ICONS[n.icon]) extra(25);
  if (n.checked !== null) extra(28);
  if (safeImage(n.imageUrl)) extra(42);
  if (n.note) extra(24);
  if (safeLink(n.link)) extra(24);
  const min = (depth === 0 ? BASE.rootMinWidth : BASE.minWidth) * scale;
  const max = (depth === 0 ? BASE.rootMaxWidth : BASE.maxWidth) * scale;
  return Math.ceil(Math.min(max, Math.max(min, w)));
}
