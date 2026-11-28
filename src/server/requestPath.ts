/**
 * Path of a request target, without query or hash, or null when the target is malformed.
 * Never throws: Node accepts request lines such as `GET // HTTP/1.1`, `GET /\ HTTP/1.1` or
 * `GET //x:99999/ HTTP/1.1`, on which `new URL(url, base)` throws ERR_INVALID_URL (an uncaught
 * throw in a request or upgrade listener exits the process). Such targets, and protocol-relative
 * ones (`//host/path`, which `new URL` would read as host + path), are refused as null; callers
 * answer 400 (requests) or destroy the socket (upgrades). Absolute-form targets
 * (`http://host/path`) are read in a try/catch.
 */
export function pathOf(req: { url?: string }): string | null {
  const raw = req.url ?? "/";
  if (raw.startsWith("//") || raw.startsWith("/\\")) return null;
  let u: URL;
  try {
    u = new URL(raw, "http://localhost");
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (raw.startsWith("/")) {
    // compare the raw path (no dot-segment or percent normalisation by URL)
    const cut = raw.search(/[?#]/);
    return cut < 0 ? raw : raw.slice(0, cut);
  }
  return /^https?:\/\//i.test(raw) ? u.pathname : null;
}
