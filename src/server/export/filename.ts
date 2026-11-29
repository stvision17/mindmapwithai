const UNSAFE = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

/** `attachment` header with an ASCII fallback plus an RFC 5987 UTF-8 `filename*` (Korean names). */
export function contentDisposition(filename: string): string {
  const cleaned = filename.replace(UNSAFE, "_").trim();
  // cut the name (by code point), never the extension
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(cleaned)?.[0] ?? "";
  const safe = ([...cleaned.slice(0, cleaned.length - ext.length)].slice(0, 120 - ext.length).join("") + ext).trim() || "mindmap";
  const ascii = safe.replace(/[^A-Za-z0-9._ -]/g, "_");
  const encoded = encodeURIComponent(safe).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
