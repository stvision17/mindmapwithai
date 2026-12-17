import type { TreeNode } from "@/lib/mindmap/doc";
import { brand } from "@/brand";

/** Largest map the exporters accept (keeps memory and generation time bounded). */
export const MAX_EXPORT_NODES = 2000;
/** Largest total of node texts and notes (characters) the exporters accept; nothing is truncated. */
export const MAX_EXPORT_CHARS = 200_000;

// Control characters (except tab/newline), noncharacters and lone surrogates are invalid in XML.
// Written with numeric code points (no literal control/noncharacter text in the source).
const isInvalidXmlChar = (c: number): boolean => (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0xfffe || c === 0xffff;

/** Strips characters that are not allowed in XML 1.0 documents (and lone surrogates); node text is other users' input. */
export function clean(s: string): string {
  let out = "";
  for (const ch of s.replace(/\r\n?/g, "\n").toWellFormed()) if (!isInvalidXmlChar(ch.codePointAt(0)!)) out += ch;
  return out;
}

export const oneLine = (s: string): string => clean(s).replace(/\s*\n\s*/g, " ").trim();

export const escapeXml = (s: string): string =>
  clean(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

export const countNodes = (t: TreeNode): number => 1 + t.children.reduce((n, c) => n + countNodes(c), 0);

/** Characters of every node's text and note. */
export const countChars = (t: TreeNode): number => t.text.length + (t.note?.length ?? 0) + t.children.reduce((n, c) => n + countChars(c), 0);

/** Node text with its checkbox and emoji prefix, on one line. */
export function nodeLabel(n: TreeNode): string {
  const box = n.checked === true ? "☑ " : n.checked === false ? "☐ " : "";
  const emoji = n.emoji ? `${clean(n.emoji)} ` : "";
  return `${box}${emoji}${oneLine(n.text)}`.trim();
}

export const noteLines = (n: TreeNode): string[] => (n.note ? clean(n.note).split("\n").filter((l) => l.trim()) : []);

export const THEME = { primary: "0E6B5F", primarySoft: "E3F0EC", background: "F6F6F3", text: "1B1D21", muted: "5B6068" };

/** The editor's white theme (src/app/globals.css `[data-theme="white"]`), for drawn exports (PDF). */
export const MAP_THEME = {
  background: "#f4f6fa",
  card: "#ffffff",
  text: "#1d2433",
  muted: "#5b6475",
  primary: brand.exportPrimary,
  onPrimary: "#ffffff",
  border: "#dde2ec",
  input: "#c3cad8",
  success: "#2f7d46",
  /** --branch-1 … --branch-6 */
  branches: ["#2a9d8f", "#d99a2b", "#cf6140", "#5a67b5", "#9a5ba6", "#6a994e"],
} as const;
