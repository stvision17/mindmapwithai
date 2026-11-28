import { AppError } from "@/server/errors";
import { normalizeTheme } from "@/lib/theme";
import { getAuth, type Auth } from "./auth";

export interface SessionUser {
  id: string;
  username: string;
  nickname: string;
  role: "user" | "admin";
  mustChangePassword: boolean;
  theme: "white" | "dark" | "mix";
}

export async function getSessionUserWith(auth: Auth, headers: Headers): Promise<SessionUser | null> {
  const s = await auth.api.getSession({ headers });
  if (!s) return null;
  const u = s.user as typeof s.user & {
    username?: string | null;
    role?: string | null;
    status?: string;
    banned?: boolean | null;
    mustChangePassword?: boolean;
    theme?: string;
  };
  if (u.status !== "active" || u.banned) return null;
  return {
    id: u.id,
    username: u.username ?? "",
    nickname: u.name,
    role: u.role === "admin" ? "admin" : "user",
    mustChangePassword: !!u.mustChangePassword,
    theme: normalizeTheme(u.theme),
  };
}

export const getSessionUser = (headers: Headers) => getSessionUserWith(getAuth(), headers);

export async function requireUser(headers: Headers): Promise<SessionUser> {
  const u = await getSessionUser(headers);
  if (!u) throw new AppError("UNAUTHORIZED");
  return u;
}

export async function requireAdmin(headers: Headers): Promise<SessionUser> {
  const u = await requireUser(headers);
  if (u.role !== "admin") throw new AppError("FORBIDDEN");
  return u;
}
