const UNSAFE = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

/** `attachment` header with an ASCII fallback plus an RFC 5987 UTF-8 `filename*` (Korean names). */
export function contentDisposition(filename: string): string {
  const safe = filename.replace(UNSAFE, "_").trim().slice(0, 120) || "mindmap";
  const ascii = safe.replace(/[^A-Za-z0-9._ -]/g, "_");
  const encoded = encodeURIComponent(safe).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
