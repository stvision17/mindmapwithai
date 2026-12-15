import { AppError } from "@/server/errors";

/**
 * Google OAuth 2.0 and Drive v3 over plain fetch (spec 2026-12-15-external-storage 4.2, 4.4). Only fixed Google hosts
 * are called, with file ids, never a URL from a user. Scope: drive.file (files the user picked or this app made).
 */

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
export const GOOGLE_SCOPES = ["https://www.googleapis.com/auth/drive.file", "openid", "email"];
const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Google's own documents have no bytes: they are exported to these. */
const EXPORTS: Record<string, { mime: string; ext: string }> = {
  "application/vnd.google-apps.document": { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx" },
  "application/vnd.google-apps.presentation": { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ext: "pptx" },
  "application/vnd.google-apps.spreadsheet": { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx" },
};
const TOO_BIG = "파일이 너무 커요 (최대 9MB)";

/** A refresh token Google no longer accepts (the user removed the app's access). */
export class GoogleRevokedError extends Error {}
/** Any other non-2xx answer from Google. */
export class GoogleHttpError extends Error {
  constructor(public status: number) {
    super(`google ${status}`);
  }
}

let fetchImpl: typeof fetch | null = null;
/** Tests: a fake of the Google endpoints (null = the real fetch). */
export function setGoogleFetch(f: typeof fetch | null): void {
  fetchImpl = f;
}
const gfetch = (url: string, init?: RequestInit) => (fetchImpl ?? fetch)(url, init);

/** Every setting present: otherwise the Google buttons are hidden and the routes answer 404. */
export function googleConfigured(): boolean {
  return ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_API_KEY", "GOOGLE_APP_ID", "STORAGE_SECRET"].every((k) => !!process.env[k]);
}

export const googleRedirectUri = () => `${(process.env.APP_URL ?? "http://localhost:9094").replace(/\/$/, "")}/api/storage/google/callback`;

/** The values the browser's Picker needs besides a short-lived access token. */
export const pickerConfig = () => ({ clientId: process.env.GOOGLE_CLIENT_ID!, apiKey: process.env.GOOGLE_API_KEY!, appId: process.env.GOOGLE_APP_ID! });

export function authUrl({ state, codeChallenge }: { state: string; codeChallenge: string }): string {
  const u = new URL(AUTH_URL);
  u.search = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID ?? "",
    redirect_uri: googleRedirectUri(),
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  }).toString();
  return u.href;
}

async function tokenRequest(params: Record<string, string>) {
  const res = await gfetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID ?? "", client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "", ...params }).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (body.error === "invalid_grant") throw new GoogleRevokedError("invalid_grant");
    throw new GoogleHttpError(res.status);
  }
  return body;
}

/** The consent screen lets people untick scopes: without drive.file the connection would never work. */
export const SCOPE_MISSING = "구글 드라이브 접근을 허용해 주세요";

export async function exchangeCode(
  code: string,
  codeVerifier: string,
): Promise<{ refreshToken: string; accessToken: string; expiresIn: number; email: string | null; sub: string | null }> {
  const b = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: codeVerifier, redirect_uri: googleRedirectUri() });
  if (typeof b.refresh_token !== "string" || typeof b.access_token !== "string") throw new GoogleHttpError(400);
  if (!String(b.scope ?? "").split(" ").includes(GOOGLE_SCOPES[0])) throw new AppError("VALIDATION", SCOPE_MISSING);
  let email: string | null = null;
  let sub: string | null = null;
  // the id_token came straight from Google's token endpoint over TLS: its payload is read, not verified
  try {
    const payload = JSON.parse(Buffer.from(String(b.id_token).split(".")[1], "base64url").toString("utf8")) as { email?: unknown; sub?: unknown };
    if (typeof payload.email === "string") email = payload.email;
    if (typeof payload.sub === "string") sub = payload.sub;
  } catch {
    email = null;
  }
  return { refreshToken: b.refresh_token, accessToken: b.access_token, expiresIn: Number(b.expires_in) || 3600, email, sub };
}

export async function refreshAccess(refreshToken: string): Promise<{ accessToken: string; expiresIn: number }> {
  const b = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
  if (typeof b.access_token !== "string") throw new GoogleHttpError(400);
  return { accessToken: b.access_token, expiresIn: Number(b.expires_in) || 3600 };
}

export async function revoke(token: string): Promise<void> {
  await gfetch(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString() });
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function ok(res: Response): Promise<Response> {
  if (!res.ok) throw new GoogleHttpError(res.status);
  return res;
}

const quote = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** The folder path (created when missing) in the user's drive, e.g. ["STVISION 마인드맵", "프로젝트"]; its id. */
export async function ensureFolder(token: string, path: string[]): Promise<string> {
  let parent = "root";
  for (const name of path) {
    const q = `name = ${quote(name)} and mimeType = '${FOLDER_MIME}' and ${quote(parent)} in parents and trashed = false`;
    const found = (await (await ok(await gfetch(`${DRIVE}?${new URLSearchParams({ q, fields: "files(id)", pageSize: "1" })}`, { headers: auth(token) }))).json()) as { files: { id: string }[] };
    if (found.files[0]) {
      parent = found.files[0].id;
      continue;
    }
    const made = (await (
      await ok(
        await gfetch(`${DRIVE}?fields=id`, {
          method: "POST",
          headers: { ...auth(token), "content-type": "application/json" },
          body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
        }),
      )
    ).json()) as { id: string };
    parent = made.id;
  }
  return parent;
}

/** Uploads one file (multipart) into the folder; its id and web link. */
export async function upload(token: string, folderId: string, name: string, bytes: Uint8Array): Promise<{ id: string; webViewLink: string | null }> {
  const boundary = `stv${Math.random().toString(36).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folderId] })}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
    "utf8",
  );
  const body = Buffer.concat([head, Buffer.from(bytes), Buffer.from(`\r\n--${boundary}--`, "utf8")]);
  const res = await ok(
    await gfetch(`${UPLOAD}?uploadType=multipart&fields=id,webViewLink`, {
      method: "POST",
      headers: { ...auth(token), "content-type": `multipart/related; boundary=${boundary}` },
      body,
    }),
  );
  const j = (await res.json()) as { id: string; webViewLink?: string };
  return { id: j.id, webViewLink: j.webViewLink ?? null };
}

async function readLimited(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new AppError("VALIDATION", TOO_BIG);
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new AppError("VALIDATION", TOO_BIG);
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** A file's bytes (Google documents exported to docx/pptx/xlsx, the name's extension following); stops past maxBytes. */
export async function download(token: string, fileId: string, maxBytes: number): Promise<{ name: string; bytes: Uint8Array }> {
  const id = encodeURIComponent(fileId);
  const meta = (await (await ok(await gfetch(`${DRIVE}/${id}?fields=id,name,mimeType,size`, { headers: auth(token) }))).json()) as {
    name: string;
    mimeType: string;
    size?: string;
  };
  const ex = EXPORTS[meta.mimeType];
  if (!ex && Number(meta.size) > maxBytes) throw new AppError("VALIDATION", TOO_BIG);
  const res = await ok(
    await gfetch(ex ? `${DRIVE}/${id}/export?${new URLSearchParams({ mimeType: ex.mime })}` : `${DRIVE}/${id}?alt=media`, { headers: auth(token) }),
  );
  const bytes = await readLimited(res, maxBytes);
  const name = ex && !meta.name.toLowerCase().endsWith(`.${ex.ext}`) ? `${meta.name}.${ex.ext}` : meta.name;
  return { name, bytes };
}

/** A stored file's bytes as a stream (files this app uploaded: never Google documents). */
export async function openStream(token: string, fileId: string): Promise<ReadableStream<Uint8Array>> {
  const res = await ok(await gfetch(`${DRIVE}/${encodeURIComponent(fileId)}?alt=media`, { headers: auth(token) }));
  if (!res.body) throw new GoogleHttpError(502);
  return res.body;
}

/** Moves the file to the user's Drive trash (restorable there). */
export async function trash(token: string, fileId: string): Promise<void> {
  await ok(
    await gfetch(`${DRIVE}/${encodeURIComponent(fileId)}`, {
      method: "PATCH",
      headers: { ...auth(token), "content-type": "application/json" },
      body: JSON.stringify({ trashed: true }),
    }),
  );
}
