import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMailTransport, errInfo, mailConfig, mailFakeActive } from "@/server/mail/config";

const KEYS = ["MAIL_FAKE", "SMTP_HOST", "MAIL_FROM", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS", "NODE_ENV"] as const;
let saved: Record<string, string | undefined> = {};
const env = process.env as Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, env[k]]));
  for (const k of KEYS) if (k !== "NODE_ENV") delete env[k];
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete env[k];
    else env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

describe("mail config", () => {
  it("off without SMTP_HOST + MAIL_FROM", () => {
    expect(mailConfig()).toBeNull();
    env.SMTP_HOST = "smtp.example.com";
    expect(mailConfig()).toBeNull();
  });

  it("MAIL_FAKE=1 turns on the fake path outside production", () => {
    env.NODE_ENV = "test";
    env.MAIL_FAKE = "1";
    expect(mailConfig()).toMatchObject({ fake: true });
    expect(mailFakeActive()).toBe(true);
  });

  it("MAIL_FAKE=1 is ignored (with a warning) when NODE_ENV=production", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    env.NODE_ENV = "production";
    env.MAIL_FAKE = "1";
    expect(mailConfig()).toBeNull();
    expect(mailFakeActive()).toBe(false);
    mailConfig();
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("ignored in production"))).toHaveLength(1);
  });

  it("a real SMTP config always wins over MAIL_FAKE", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    env.NODE_ENV = "test";
    env.MAIL_FAKE = "1";
    env.SMTP_HOST = "smtp.example.com";
    env.MAIL_FROM = "a@example.com";
    expect(mailConfig()).toMatchObject({ fake: false, host: "smtp.example.com", port: 587, secure: false });
  });

  it("STARTTLS is required unless SMTP_SECURE=1 (implicit TLS)", () => {
    env.SMTP_HOST = "smtp.example.com";
    env.MAIL_FROM = "a@example.com";
    const opts = (t: unknown) => (t as { options: Record<string, unknown> }).options;
    expect(opts(createMailTransport())).toMatchObject({ requireTLS: true, secure: false });
    env.SMTP_SECURE = "1";
    env.SMTP_PORT = "465";
    expect(opts(createMailTransport())).toMatchObject({ requireTLS: false, secure: true, port: 465 });
  });

  it("errInfo gives name and code only", () => {
    expect(errInfo(Object.assign(new Error("535 secret server text"), { code: "EAUTH" }))).toBe("Error (EAUTH)");
    expect(errInfo(new TypeError("x"))).toBe("TypeError");
  });
});
