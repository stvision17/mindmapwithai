/** Only http(s) links are rendered as links (shared by the editor and the server-side AI checks). */
export function safeLink(link: string | null | undefined): string | null {
  if (!link) return null;
  try {
    const u = new URL(link);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export const PATH_MAX = 500;

/** A PC path as stored: one trimmed line of at most PATH_MAX characters, or null when empty. */
export function cleanPath(raw: string): string | null {
  const p = raw.replace(/\s*[\r\n]+\s*/g, " ").trim().slice(0, PATH_MAX).trim();
  return p || null;
}
