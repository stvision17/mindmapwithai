/**
 * A fake of the Google endpoints the storage code calls (OAuth token/revoke, Drive v3 files, upload, export).
 * Install with `setGoogleFetch(fake.fetch)`; inspect `fake.calls` and `fake.files`.
 */
export type FakeFile = { id: string; name: string; mimeType: string; bytes: Uint8Array; parents: string[]; trashed?: boolean; noSize?: boolean };

export function fakeGoogle() {
  const files = new Map<string, FakeFile>();
  const calls: { method: string; url: string }[] = [];
  let seq = 0;
  const state = {
    revoked: false,
    refreshes: 0,
    deny: new Set<string>(),
    /** Scopes the consent screen hands back (the user may untick drive.file). */
    scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive.file",
    sub: "google-sub-1",
    /** Access tokens Drive answers 401 to (access removed, token not yet expired). */
    deadAccess: new Set<string>(),
  };
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

  async function fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url: url.href });
    if (url.href.startsWith("https://oauth2.googleapis.com/token")) {
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (body.get("grant_type") === "refresh_token") {
        if (state.revoked) return json({ error: "invalid_grant" }, 400);
        state.refreshes++;
        return json({ access_token: `access-${state.refreshes + 1}`, expires_in: 3600 });
      }
      // a fake id_token: header.payload.sig with the email in the payload
      const payload = Buffer.from(JSON.stringify({ email: "kim@example.com", sub: state.sub })).toString("base64url");
      return json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, scope: state.scope, id_token: `e30.${payload}.sig` });
    }
    if (url.href.startsWith("https://oauth2.googleapis.com/revoke")) return new Response(null, { status: 200 });
    const bearer = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer /, "");
    if (state.deadAccess.has(bearer)) return json({ error: { code: 401 } }, 401);
    if (url.pathname.startsWith("/upload/drive/v3/files")) {
      const raw = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
      const text = Buffer.from(raw).toString("latin1");
      // the JSON part is UTF-8 (Korean names); the file part may be any bytes
      const meta = JSON.parse(/\{[^]*?\}/.exec(Buffer.from(raw).toString("utf8"))![0]) as { name: string; parents?: string[] };
      const boundary = /boundary=([^;]+)/.exec(String((init?.headers as Record<string, string>)?.["content-type"] ?? ""))![1];
      const partStart = text.indexOf("\r\n\r\n", text.indexOf(`--${boundary}`, text.indexOf("}"))) + 4;
      const partEnd = text.lastIndexOf(`\r\n--${boundary}--`);
      if ((meta.parents ?? []).some((p) => !files.has(p))) return json({ error: { code: 404 } }, 404);
      const id = `file${++seq}abcdefgh`;
      files.set(id, { id, name: meta.name, mimeType: "application/octet-stream", bytes: raw.slice(partStart, partEnd), parents: meta.parents ?? [] });
      return json({ id, webViewLink: `https://drive.google.com/file/d/${id}/view` });
    }
    const m = /^\/drive\/v3\/files(?:\/([^/]+))?(\/export)?$/.exec(url.pathname);
    if (m) {
      const [, id, isExport] = m;
      if (!id && method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const name = /name = '([^']*)'/.exec(q)?.[1];
        const parent = /'([^']+)' in parents/.exec(q)?.[1];
        const hit = [...files.values()].filter((f) => f.mimeType === "application/vnd.google-apps.folder" && f.name === name && !f.trashed && (!parent || f.parents.includes(parent)));
        return json({ files: hit.map((f) => ({ id: f.id })) });
      }
      if (!id && method === "POST") {
        const meta = JSON.parse(String(init?.body)) as { name: string; mimeType: string; parents?: string[] };
        const fid = `folder${++seq}abcdefgh`;
        files.set(fid, { id: fid, name: meta.name, mimeType: meta.mimeType, bytes: new Uint8Array(), parents: meta.parents ?? [] });
        return json({ id: fid });
      }
      const f = id ? files.get(id) : undefined;
      if (!f || state.deny.has(id!)) return json({ error: { code: 404 } }, 404);
      if (method === "PATCH") {
        f.trashed = true;
        return json({ id: f.id });
      }
      if (isExport) return new Response(Buffer.from(`exported:${url.searchParams.get("mimeType")}`), { status: 200 });
      if (url.searchParams.get("alt") === "media") return new Response(Buffer.from(f.bytes), { status: 200 });
      return json(f.noSize ? { id: f.id, name: f.name, mimeType: f.mimeType } : { id: f.id, name: f.name, mimeType: f.mimeType, size: String(f.bytes.length) });
    }
    return json({ error: "unexpected" }, 500);
  }

  const add = (f: Omit<FakeFile, "parents"> & { parents?: string[] }) => files.set(f.id, { parents: [], ...f });
  return { fetch, calls, files, state, add };
}
