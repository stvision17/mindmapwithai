/** An absolute address on this site (APP_URL): behind the proxy the request's own host is not the public one. */
export const siteUrl = (path: string) => new URL(path, process.env.APP_URL ?? "http://localhost:9094").href;

/** Back to a settings page with a message for the 저장소 section (`?storage_error=`). */
export function backWithError(path: string, message: string): Response {
  const [base, hash] = path.split("#");
  return Response.redirect(siteUrl(`${base}?storage_error=${encodeURIComponent(message)}${hash ? `#${hash}` : ""}`), 303);
}
