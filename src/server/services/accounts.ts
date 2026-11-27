import { and, eq } from "drizzle-orm";
import type { DB } from "@/server/db/client";
import { account, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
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
  return { userId, status: o.status };
}

export function signUp(db: DB, auth: Auth, input: SignUpInput) {
  return createAccount(db, auth, input, { status: "pending" });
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
