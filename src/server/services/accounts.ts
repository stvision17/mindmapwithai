import { randomBytes } from "node:crypto";
import { and, desc, eq, ilike, or } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { account, session, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { emitUserBanned } from "@/server/events";
import { ensurePersonalProject } from "@/server/services/projects";
import { consumeSignupInvite, isSignupInviteValid } from "@/server/services/invites";
import { internalEmail, MIN_PASSWORD_LENGTH, USERNAME_RE, type Auth } from "@/server/auth/auth";

export interface SignUpInput {
  username: string;
  password: string;
  nickname: string;
  contactEmail?: string;
  phone?: string;
  /** Consumed in Task 6 (consumeSignupInvite); ignored here, so signup is always pending. */
  inviteToken?: string;
}

function validate(input: Pick<SignUpInput, "username" | "password" | "nickname">) {
  if (typeof input.username !== "string" || !USERNAME_RE.test(input.username)) {
    throw new AppError("VALIDATION", "아이디는 영문 소문자·숫자·_ 3~20자여야 합니다");
  }
  if (typeof input.password !== "string" || input.password.length < MIN_PASSWORD_LENGTH) {
    throw new AppError("VALIDATION", `비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다`);
  }
  if (typeof input.nickname !== "string" || !input.nickname.trim() || input.nickname.trim().length > 40) {
    throw new AppError("VALIDATION", "닉네임을 1~40자로 입력하세요");
  }
}

interface CreateOpts {
  status: "pending" | "active";
  role?: "user" | "admin";
  mustChangePassword?: boolean;
}

async function createAccount(db: DB, auth: Auth, input: SignUpInput, o: CreateOpts) {
  validate(input);
  const taken = await db.select({ id: user.id }).from(user).where(eq(user.username, input.username)).limit(1);
  if (taken.length) throw new AppError("USERNAME_TAKEN", "이미 사용 중인 아이디입니다");

  let userId: string;
  try {
    const res = await auth.api.signUpEmail({
      body: {
        email: internalEmail(input.username),
        password: input.password,
        name: input.nickname.trim(),
        username: input.username,
        displayUsername: input.username,
        contactEmail: input.contactEmail?.trim() || undefined,
        phone: input.phone?.trim() || undefined,
      },
    });
    userId = res.user.id;
  } catch (e) {
    const code = (e as { body?: { code?: string } })?.body?.code ?? "";
    if (/USERNAME_IS_ALREADY_TAKEN|USER_ALREADY_EXISTS/.test(code)) {
      throw new AppError("USERNAME_TAKEN", "이미 사용 중인 아이디입니다");
    }
    throw e;
  }
  // status/role/mustChangePassword are not client-settable (input:false) -> set server-side.
  await db
    .update(user)
    .set({ status: o.status, role: o.role ?? "user", mustChangePassword: o.mustChangePassword ?? false })
    .where(eq(user.id, userId));
  if (o.status === "active") await onUserActivated(db, userId);
  return { userId, status: o.status };
}

export async function signUp(db: DB, auth: Auth, input: SignUpInput) {
  const token = input.inviteToken?.trim();
  if (!token) return createAccount(db, auth, input, { status: "pending" });
  if (!(await isSignupInviteValid(db, token))) {
    throw new AppError("INVITE_INVALID", "유효하지 않거나 만료된 초대입니다");
  }
  const r = await createAccount(db, auth, input, { status: "pending" });
  try {
    await consumeSignupInvite(db, token, r.userId);
  } catch (e) {
    // Lost a race for the token: don't leave a pending account behind.
    await db.delete(user).where(eq(user.id, r.userId));
    throw e;
  }
  return { userId: r.userId, status: "active" as const };
}

/** Admin-side / seed / CLI creation of an already-active account. */
export function createActiveUser(
  db: DB,
  auth: Auth,
  input: Omit<SignUpInput, "inviteToken">,
  o: { role?: "user" | "admin"; mustChangePassword?: boolean } = {},
) {
  return createAccount(db, auth, input, { status: "active", ...o });
}

export async function changeOwnPassword(
  db: DB,
  auth: Auth,
  userId: string,
  current: string,
  next: string,
): Promise<void> {
  if (typeof next !== "string" || next.length < MIN_PASSWORD_LENGTH) {
    throw new AppError("VALIDATION", `비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다`);
  }
  const ctx = await auth.$context;
  const [acc] = await db
    .select()
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
    .limit(1);
  if (!acc?.password || !(await ctx.password.verify({ hash: acc.password, password: String(current) }))) {
    throw new AppError("VALIDATION", "현재 비밀번호가 올바르지 않습니다");
  }
  const hash = await ctx.password.hash(next);
  await db.update(account).set({ password: hash }).where(eq(account.id, acc.id));
  await db.update(user).set({ mustChangePassword: false }).where(eq(user.id, userId));
}

// ---- admin ----------------------------------------------------------------

export interface UserRow {
  id: string;
  username: string | null;
  nickname: string;
  status: string;
  role: string | null;
  banned: boolean | null;
  banReason: string | null;
  contactEmail: string | null;
  phone: string | null;
  mustChangePassword: boolean;
  createdAt: Date;
}

export async function listUsers(
  db: DB,
  f: { status?: "pending" | "active"; query?: string } = {},
): Promise<UserRow[]> {
  const conds = [];
  if (f.status) conds.push(eq(user.status, f.status));
  const q = f.query?.trim();
  if (q) {
    const like = `%${q.replace(/[\%_]/g, "\$&")}%`;
    conds.push(or(ilike(user.username, like), ilike(user.name, like))!);
  }
  const rows = await db
    .select({
      id: user.id,
      username: user.username,
      nickname: user.name,
      status: user.status,
      role: user.role,
      banned: user.banned,
      banReason: user.banReason,
      contactEmail: user.contactEmail,
      phone: user.phone,
      mustChangePassword: user.mustChangePassword,
      createdAt: user.createdAt,
    })
    .from(user)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(user.createdAt));
  return rows;
}

async function mustGetUser(db: DB, userId: string) {
  const [u] = await db.select().from(user).where(eq(user.id, userId)).limit(1);
  if (!u) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다");
  return u;
}

export async function onUserActivated(db: DB, userId: string): Promise<void> {
  await ensurePersonalProject(db, userId);
}

export async function approveUser(db: DB, _adminId: string, userId: string): Promise<void> {
  const u = await mustGetUser(db, userId);
  if (u.status === "active") return;
  await db.update(user).set({ status: "active" }).where(eq(user.id, userId));
  await onUserActivated(db, userId);
}

const TEMP_PW_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"; // no 0 O l 1 I

export function generateTempPassword(length = 12): string {
  const limit = 256 - (256 % TEMP_PW_CHARS.length); // rejection sampling: no modulo bias
  let out = "";
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) {
      if (b < limit && out.length < length) out += TEMP_PW_CHARS[b % TEMP_PW_CHARS.length];
    }
  }
  return out;
}

export async function resetPassword(
  db: DB,
  auth: Auth,
  _adminId: string,
  userId: string,
): Promise<{ tempPassword: string }> {
  await mustGetUser(db, userId);
  const tempPassword = generateTempPassword();
  const ctx = await auth.$context;
  const hash = await ctx.password.hash(tempPassword);
  const res = await db
    .update(account)
    .set({ password: hash })
    .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
    .returning({ id: account.id });
  if (!res.length) throw new AppError("NOT_FOUND", "비밀번호 계정을 찾을 수 없습니다");
  await db.update(user).set({ mustChangePassword: true }).where(eq(user.id, userId));
  await db.delete(session).where(eq(session.userId, userId));
  return { tempPassword };
}

export async function setBanned(
  db: DB,
  _auth: Auth,
  adminId: string,
  userId: string,
  banned: boolean,
  reason?: string,
): Promise<void> {
  await mustGetUser(db, userId);
  if (banned && adminId === userId) throw new AppError("VALIDATION", "자기 자신은 정지할 수 없습니다");
  await db
    .update(user)
    .set({ banned, banReason: banned ? (reason?.trim() || null) : null, banExpires: null })
    .where(eq(user.id, userId));
  if (banned) {
    await db.delete(session).where(eq(session.userId, userId));
    emitUserBanned(userId);
  }
}

// ---------------------------------------------------------------- own profile

export type Theme = "default" | "kids";
export interface ProfileInput {
  theme?: Theme;
  nickname?: string;
  contactEmail?: string | null;
  phone?: string | null;
}

export interface Profile {
  username: string;
  nickname: string;
  contactEmail: string | null;
  phone: string | null;
  theme: Theme;
}

export async function getProfile(db: DB, userId: string): Promise<Profile> {
  const [u] = await db
    .select({ username: user.username, nickname: user.name, contactEmail: user.contactEmail, phone: user.phone, theme: user.theme })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!u) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다");
  return { ...u, username: u.username ?? "" };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The user's own editable fields. Omitted fields stay as they are; blank contacts are cleared. */
export async function updateProfile(db: DB, userId: string, input: ProfileInput): Promise<void> {
  const set: Partial<typeof user.$inferInsert> = {};
  if (input.theme !== undefined) {
    if (input.theme !== "default" && input.theme !== "kids") throw new AppError("VALIDATION", "잘못된 테마입니다");
    set.theme = input.theme;
  }
  if (input.nickname !== undefined) {
    const n = typeof input.nickname === "string" ? input.nickname.trim() : "";
    if (!n || n.length > 40) throw new AppError("VALIDATION", "닉네임을 1~40자로 입력하세요");
    set.name = n;
  }
  if (input.contactEmail !== undefined) {
    const e = typeof input.contactEmail === "string" ? input.contactEmail.trim() : "";
    if (e && (e.length > 200 || !EMAIL_RE.test(e))) throw new AppError("VALIDATION", "이메일 형식을 확인하세요");
    set.contactEmail = e || null;
  }
  if (input.phone !== undefined) {
    const p = typeof input.phone === "string" ? input.phone.trim() : "";
    if (p.length > 40) throw new AppError("VALIDATION", "전화번호는 40자 이내로 입력하세요");
    set.phone = p || null;
  }
  if (!Object.keys(set).length) return;
  const res = await db.update(user).set(set).where(eq(user.id, userId)).returning({ id: user.id });
  if (!res.length) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다");
}
