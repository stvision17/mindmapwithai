import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";

/**
 * Mail settings from the environment, read at call time. Mail is ON only when SMTP_HOST and MAIL_FROM are set;
 * MAIL_FAKE=1 (development / tests) turns it on with nodemailer's jsonTransport, which never opens a connection.
 * SMTP_PASS is never logged.
 */
export interface MailConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  fake: boolean;
}

const env = (k: string) => (process.env[k] ?? "").trim();

export function mailConfig(): MailConfig | null {
  if (env("MAIL_FAKE") === "1") {
    return { host: "", port: 0, secure: false, from: env("MAIL_FROM") || "mindmap@example.test", fake: true };
  }
  const host = env("SMTP_HOST");
  const from = env("MAIL_FROM");
  if (!host || !from) return null;
  const port = Number.parseInt(env("SMTP_PORT"), 10);
  return {
    host,
    port: Number.isFinite(port) && port > 0 ? port : 587,
    secure: env("SMTP_SECURE") === "1",
    user: env("SMTP_USER") || undefined,
    pass: process.env.SMTP_PASS || undefined,
    from,
    fake: false,
  };
}

export const mailEnabled = (): boolean => mailConfig() !== null;

/** APP_URL without trailing slashes, or null (links cannot be built → nothing is enqueued). */
export function appBaseUrl(): string | null {
  const u = env("APP_URL").replace(/\/+$/, "");
  return u || null;
}

let warnedNoAppUrl = false;
/** Logs once per process that mail is skipped for want of APP_URL. */
export function warnNoAppUrl(): void {
  if (warnedNoAppUrl) return;
  warnedNoAppUrl = true;
  console.warn("[mail] APP_URL is not set: no mail is queued (links cannot be built)");
}

/** Minimal transport surface used by the outbox and the test mail (a stub in tests). */
export interface MailTransport {
  sendMail(msg: { from: string; to: string; subject: string; text: string; html: string }): Promise<unknown>;
  close?(): void;
}

/**
 * A new transport, or null when mail is off. Connecting fails fast; an open connection may wait up to 30 s.
 */
export function createMailTransport(cfg: MailConfig | null = mailConfig()): MailTransport | null {
  if (!cfg) return null;
  if (cfg.fake) return nodemailer.createTransport({ jsonTransport: true }) as Transporter;
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass ?? "" } : undefined,
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    // a server may pause after DATA to scan the message: allow it (shutdown does not wait for a send, worker.ts)
    socketTimeout: 30_000,
  }) as Transporter;
}

/** Short Korean reason for a send failure; never the server's own message (it can carry internals). */
export function sendErrorReason(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  switch (code) {
    case "EAUTH":
      return "메일 서버 로그인 실패";
    case "ECONNECTION":
    case "ESOCKET":
    case "EDNS":
      return "메일 서버에 연결할 수 없음";
    case "ETIMEDOUT":
      return "메일 서버 응답 없음";
    case "EENVELOPE":
      return "받는 주소를 받아 주지 않음";
    case "EMESSAGE":
      return "메일 내용을 받아 주지 않음";
    default:
      return "알 수 없는 오류";
  }
}
