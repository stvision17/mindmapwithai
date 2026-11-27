import type { TreeNode } from "@/lib/mindmap/doc";

/** Largest map the exporters accept (keeps memory and generation time bounded). */
export const MAX_EXPORT_NODES = 2000;

// Control characters (except tab/newline), noncharacters and lone surrogates are invalid in XML.
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Strips characters that are not allowed in XML 1.0 documents; node text is other users' input. */
export const clean = (s: string): string => s.replace(/\r\n?/g, "\n").replace(INVALID_XML, "");

export const oneLine = (s: string): string => clean(s).replace(/\s*\n\s*/g, " ").trim();

export const escapeXml = (s: string): string =>
  clean(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

export const countNodes = (t: TreeNode): number => 1 + t.children.reduce((n, c) => n + countNodes(c), 0);

/** Node text with its checkbox and emoji prefix, on one line. */
export function nodeLabel(n: TreeNode): string {
  const box = n.checked === true ? "☑ " : n.checked === false ? "☐ " : "";
  const emoji = n.emoji ? `${clean(n.emoji)} ` : "";
  return `${box}${emoji}${oneLine(n.text)}`.trim();
}

export const noteLines = (n: TreeNode): string[] => (n.note ? clean(n.note).split("\n").filter((l) => l.trim()) : []);

export const THEME = { primary: "0E6B5F", primarySoft: "E3F0EC", background: "F6F6F3", text: "1B1D21", muted: "5B6068" };
