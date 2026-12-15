/** An absolute address on this site (APP_URL): behind the proxy the request's own host is not the public one. */
export const siteUrl = (path: string) => new URL(path, process.env.APP_URL ?? "http://localhost:9094").href;

import { storageErrorCode, type StorageErrorCode } from "@/lib/storageErrors";

/** Back to a settings page with a known error code for the 저장소 section (`?storage_error=<code>`, never text). */
export function backWithError(path: string, error: StorageErrorCode | { message: string }): Response {
  const [base, hash] = path.split("#");
  const code = typeof error === "string" ? error : storageErrorCode(error.message);
  return Response.redirect(siteUrl(`${base}?storage_error=${code}${hash ? `#${hash}` : ""}`), 303);
}
