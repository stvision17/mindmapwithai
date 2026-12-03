export const BOT_USERNAME = "claude";

export interface BotCandidate {
  role: string | null;
  banned: boolean | null;
  status: string;
  mustChangePassword: boolean;
  /** A master account (auth.masterUserIds): its admin role is expected, so it may be reused. */
  isMaster?: boolean;
}

/**
 * Throws a Korean message unless the existing `claude` account may be reused (only with --reuse). An admin is refused
 * unless it is a master (migration 0015 makes `claude` a master and an admin).
 */
export function assertBotReusable(u: BotCandidate, reuse: boolean): void {
  const roleOk = u.role === "user" || (u.role === "admin" && !!u.isMaster);
  if (!roleOk || u.banned || u.status !== "active" || u.mustChangePassword) {
    throw new Error(`'${BOT_USERNAME}' 계정이 일반 사용자 계정이 아니거나 정지·대기·비밀번호 변경 필요 상태라 쓸 수 없습니다`);
  }
  if (!reuse) {
    throw new Error(`'${BOT_USERNAME}' 계정이 이미 있습니다. 이 계정에 새 토큰을 만들려면 --reuse 를 붙여 다시 실행하세요`);
  }
}
