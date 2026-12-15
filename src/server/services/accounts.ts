import { randomBytes } from "node:crypto";
import { and, count, desc, eq, ne, or, sql } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { account, apiToken, calendarFeed, session, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import { emitUserBanned, emitUserRevoked } from "@/server/events";
import { BOT_USERNAME } from "@/server/services/bot";
import { MEETING_AI_USER_ID } from "@/server/meetings/system-user";
import { normalizeTheme, type Theme } from "@/lib/theme";
import { isValidContactEmail } from "@/lib/email";
import { ensurePersonalProject } from "@/server/services/projects";
import { getMasterUserIds, isMaster, type Features } from "@/server/authz/features";
import { consumeSignupInvite, isSignupInviteValid } from "@/server/services/invites";
import { notifySignup } from "@/server/mail/notify";
import { internalEmail, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, USERNAME_RE, type Auth } from "@/server/auth/auth";

export interface SignUpInput {
  username: string;
  password: string;
  nickname: string;
  contactEmail?: string;
  phone?: string;
  /** Consumed in Task 6 (consumeSignupInvite); ignored here, so signup is always pending. */
  inviteToken?: string;
}

/** Shared by signup and profile edits. */
function validNickname(v: unknown): string {
  const n = typeof v === "string" ? v.trim() : "";
  if (!n || n.length > 40) throw new AppError("VALIDATION", "닉네임을 1~40자로 입력하세요");
  return n;
}

/** Trimmed contact email, or null when blank. */
function validContactEmail(v: unknown): string | null {
  const e = typeof v === "string" ? v.trim() : "";
  if (e && !isValidContactEmail(e)) throw new AppError("VALIDATION", "이메일 형식을 확인하세요");
  return e || null;
}

/** Trimmed phone, or null when blank. */
function validPhone(v: unknown): string | null {
  const p = typeof v === "string" ? v.trim() : "";
  if (p.length > 40) throw new AppError("VALIDATION", "전화번호는 40자 이내로 입력하세요");
  return p || null;
}

function validNewPassword(v: unknown): string {
  if (typeof v !== "string" || v.length < MIN_PASSWORD_LENGTH) {
    throw new AppError("VALIDATION", `비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다`);
  }
  if (v.length > MAX_PASSWORD_LENGTH) {
    throw new AppError("VALIDATION", `비밀번호는 ${MAX_PASSWORD_LENGTH}자 이하여야 합니다`);
  }
  return v;
}

function validate(input: SignUpInput) {
  if (typeof input.username !== "string" || !USERNAME_RE.test(input.username)) {
    throw new AppError("VALIDATION", "아이디는 영문 소문자·숫자·_ 3~20자여야 합니다");
  }
  validNewPassword(input.password);
  validNickname(input.nickname);
  if (input.contactEmail !== undefined) validContactEmail(input.contactEmail);
  if (input.phone !== undefined) validPhone(input.phone);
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
        contactEmail: validContactEmail(input.contactEmail) ?? undefined,
        phone: validPhone(input.phone) ?? undefined,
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

/** Default cap on accounts awaiting approval before public signup closes (SIGNUP_PENDING_MAX). */
export function maxPendingAccounts(): number {
  const n = Number.parseInt(process.env.SIGNUP_PENDING_MAX ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 50;
}

/**
 * Usernames signup refuses: the bot (only the create-bot script, via createActiveUser, may
 * use it) and the seeded meeting AI system user (USERNAME_RE already rejects its hyphen).
 */
const RESERVED_USERNAMES: ReadonlySet<string> = new Set([BOT_USERNAME, MEETING_AI_USER_ID]);

export async function signUp(db: DB, auth: Auth, input: SignUpInput, o: { maxPending?: number } = {}) {
  if (typeof input.username === "string" && RESERVED_USERNAMES.has(input.username)) {
    throw new AppError("USERNAME_TAKEN", "이미 사용 중인 아이디입니다");
  }
  const token = input.inviteToken?.trim();
  if (!token) {
    validate(input);
    const [{ n }] = await db.select({ n: count() }).from(user).where(eq(user.status, "pending"));
    if (n >= (o.maxPending ?? maxPendingAccounts())) {
      throw new AppError("SIGNUP_CLOSED", "가입 신청이 많아 지금은 받지 않고 있습니다. 관리자에게 초대 링크를 요청하세요");
    }
    const r = await createAccount(db, auth, input, { status: "pending" });
    await notifySignup(db, r.userId); // best-effort, never throws
    return r;
  }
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
  /** The session making the change; every other session of the user is signed out. */
  keepSessionId?: string,
): Promise<void> {
  validNewPassword(next);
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
  await db
    .delete(session)
    .where(keepSessionId ? and(eq(session.userId, userId), ne(session.id, keepSessionId)) : eq(session.userId, userId));
  await db.delete(apiToken).where(eq(apiToken.userId, userId));
  await db.delete(calendarFeed).where(eq(calendarFeed.userId, userId));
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
  /** Effective paid bundles (a master reads all on, whatever the columns hold). */
  features: Features;
  /** A master account: its switches are locked; only another master may ban it or reset its password. */
  isMaster: boolean;
}

export async function listUsers(
  db: DB,
  f: { status?: "pending" | "active"; query?: string } = {},
): Promise<UserRow[]> {
  const conds = [ne(user.id, MEETING_AI_USER_ID)]; // system user: never listed or managed
  if (f.status) conds.push(eq(user.status, f.status));
  const q = f.query?.trim();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    conds.push(or(sql`${user.username} ilike ${like} escape '\\'`, sql`${user.name} ilike ${like} escape '\\'`)!);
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
      featAi: user.featAi,
      featSearch: user.featSearch,
      featMeeting: user.featMeeting,
      featStorage: user.featStorage,
    })
    .from(user)
    .where(and(...conds))
    .orderBy(desc(user.createdAt));
  const masters = new Set(await getMasterUserIds(db));
  return rows.map(({ featAi, featSearch, featMeeting, featStorage, ...r }) => {
    const master = masters.has(r.id);
    return {
      ...r,
      features: master
        ? { ai: true, search: true, meeting: true, storage: true }
        : { ai: featAi, search: featSearch, meeting: featMeeting, storage: featStorage },
      isMaster: master,
    };
  });
}

/** A manageable user; the meeting AI system user reads as missing (never approved, reset or banned). */
async function mustGetUser(db: DB, userId: string) {
  if (userId === MEETING_AI_USER_ID) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다");
  const [u] = await db.select().from(user).where(eq(user.id, userId)).limit(1);
  if (!u) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다");
  return u;
}

/** Only a master may ban a master or reset its password. */
async function guardMasterTarget(db: DB, actorId: string, userId: string): Promise<void> {
  if ((await isMaster(db, userId)) && !(await isMaster(db, actorId))) {
    throw new AppError("FORBIDDEN", "마스터 계정은 다른 마스터만 관리할 수 있어요");
  }
}

export type FeaturesPatch = Partial<Features>;

/**
 * Switches a user's paid bundles (any admin, own account included; the route checks the admin). Omitted keys stay.
 * A master's switches are locked; the meeting AI system user reads as missing.
 */
export async function setFeatures(db: DB, _actorId: string, userId: string, patch: FeaturesPatch): Promise<Features> {
  if (!patch || typeof patch !== "object") throw new AppError("VALIDATION", "잘못된 요청입니다");
  for (const [k, v] of Object.entries(patch)) {
    if ((k !== "ai" && k !== "search" && k !== "meeting" && k !== "storage") || typeof v !== "boolean") {
      throw new AppError("VALIDATION", "잘못된 요청입니다");
    }
  }
  await mustGetUser(db, userId);
  if (await isMaster(db, userId)) throw new AppError("FORBIDDEN", "마스터 계정의 기능 권한은 바꿀 수 없어요");
  const set: Partial<typeof user.$inferInsert> = {};
  if (patch.ai !== undefined) set.featAi = patch.ai;
  if (patch.search !== undefined) set.featSearch = patch.search;
  if (patch.meeting !== undefined) set.featMeeting = patch.meeting;
  if (patch.storage !== undefined) set.featStorage = patch.storage;
  if (Object.keys(set).length) await db.update(user).set(set).where(eq(user.id, userId));
  const [u] = await db
    .select({ ai: user.featAi, search: user.featSearch, meeting: user.featMeeting, storage: user.featStorage })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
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
  adminId: string,
  userId: string,
): Promise<{ tempPassword: string }> {
  await mustGetUser(db, userId);
  await guardMasterTarget(db, adminId, userId);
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
  await db.delete(apiToken).where(eq(apiToken.userId, userId));
  await db.delete(calendarFeed).where(eq(calendarFeed.userId, userId));
  emitUserRevoked(userId);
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
  if (banned) await guardMasterTarget(db, adminId, userId);
  await db
    .update(user)
    .set({ banned, banReason: banned ? (reason?.trim() || null) : null, banExpires: null })
    .where(eq(user.id, userId));
  if (banned) {
    await db.delete(session).where(eq(session.userId, userId));
    await db.delete(apiToken).where(eq(apiToken.userId, userId));
    await db.delete(calendarFeed).where(eq(calendarFeed.userId, userId));
    emitUserBanned(userId);
  }
}

// ---------------------------------------------------------------- own profile

export type { Theme } from "@/lib/theme";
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
  return { ...u, username: u.username ?? "", theme: normalizeTheme(u.theme) };
}

/** The user's own editable fields. Omitted fields stay as they are; blank contacts are cleared. */
export async function updateProfile(db: DB, userId: string, input: ProfileInput): Promise<void> {
  const set: Partial<typeof user.$inferInsert> = {};
  if (input.theme !== undefined) {
    if (input.theme !== "white" && input.theme !== "dark" && input.theme !== "mix") throw new AppError("VALIDATION", "잘못된 테마입니다");
    set.theme = input.theme;
  }
  if (input.nickname !== undefined) set.name = validNickname(input.nickname);
  if (input.contactEmail !== undefined) set.contactEmail = validContactEmail(input.contactEmail);
  if (input.phone !== undefined) set.phone = validPhone(input.phone);
  if (!Object.keys(set).length) return;
  const res = await db.update(user).set(set).where(eq(user.id, userId)).returning({ id: user.id });
  if (!res.length) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다");
}
