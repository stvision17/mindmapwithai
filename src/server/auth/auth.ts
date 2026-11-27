import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { admin, username } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import { getRuntime } from "@/server/runtime";
import type { DB } from "@/server/db/client";
import * as schema from "@/server/db/schema";
import { CLIENT_IP_HEADER } from "@/server/clientIp";

export const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
export const INTERNAL_EMAIL_DOMAIN = "users.mindmap.local";
export const internalEmail = (u: string) => `${u}@${INTERNAL_EMAIL_DOMAIN}`;

export interface AuthOptions {
  secret?: string;
  baseURL?: string;
}

/** Local origins accepted besides APP_URL outside production (dev server, e2e harness). */
const DEV_ORIGINS = ["http://localhost:9094", "http://127.0.0.1:9094", "http://localhost:9194", "http://127.0.0.1:9194"];

/**
 * Better Auth endpoints refused over HTTP. The app has its own routes for these (signup,
 * profile, password change, admin UI under /api/admin/*); server-side `auth.api.*` calls
 * (no request) are unaffected.
 */
const BLOCKED_HTTP_PATHS = [
  "/sign-up/email",
  "/is-username-available",
  "/update-user",
  "/change-email",
  "/delete-user",
  "/change-password",
];

export function isBlockedAuthPath(path: string): boolean {
  if (path.startsWith("/admin/")) return true;
  return BLOCKED_HTTP_PATHS.some((p) => path === p || path.startsWith(p + "/"));
}

const envInt = (v: string | undefined, fallback: number) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function createAuth(db: DB, opts: AuthOptions = {}) {
  const baseURL = opts.baseURL ?? process.env.APP_URL ?? "http://localhost:9094";
  const appOrigin = new URL(baseURL).origin;
  const trustedOrigins =
    process.env.NODE_ENV === "production" ? [appOrigin] : [...new Set([appOrigin, ...DEV_ORIGINS])];
  return betterAuth({
    secret: opts.secret ?? process.env.BETTER_AUTH_SECRET,
    baseURL,
    trustedOrigins,
    database: drizzleAdapter(db as never, { provider: "pg", schema }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
      autoSignIn: false,
    },
    user: {
      additionalFields: {
        status: { type: "string", required: false, defaultValue: "pending", input: false },
        mustChangePassword: { type: "boolean", required: false, defaultValue: false, input: false },
        contactEmail: { type: "string", required: false },
        phone: { type: "string", required: false },
        theme: { type: "string", required: false, defaultValue: "default", input: false },
      },
    },
    plugins: [
      username({
        minUsernameLength: 3,
        maxUsernameLength: 20,
        usernameValidator: (u) => USERNAME_RE.test(u),
      }),
      admin({ defaultRole: "user", adminRoles: ["admin"] }),
    ],
    advanced: {
      // Secure (and __Secure- prefixed) whenever the public URL is https, e.g. behind the NAS.
      // Keyed on the URL, not NODE_ENV: the e2e harness runs a production build over plain http.
      useSecureCookies: baseURL.startsWith("https://"),
      // Rate-limit key = client address resolved by server.ts from the TCP peer, trusting
      // X-Forwarded-For only from TRUSTED_PROXY_IPS (src/server/clientIp.ts). Never read
      // X-Forwarded-For directly: any client can send it.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    rateLimit: (() => {
      // Password guessing: per client IP (see ipAddress above). Defaults 10 per 15 minutes;
      // AUTH_SIGNIN_MAX / AUTH_SIGNIN_WINDOW_MIN raise it if the office shares one public IP.
      const signIn = {
        window: envInt(process.env.AUTH_SIGNIN_WINDOW_MIN, 15) * 60,
        max: envInt(process.env.AUTH_SIGNIN_MAX, 10),
      };
      return {
        enabled: process.env.AUTH_RATE_LIMIT !== "off",
        customRules: { "/sign-in/username": signIn, "/sign-in/email": signIn },
      };
    })(),
    hooks: {
      // Public self-signup goes through POST /api/account/signup (pending approval).
      before: createAuthMiddleware(async (ctx) => {
        if (!ctx.request) return; // server-side auth.api call
        if (ctx.path === "/sign-up/email") {
          throw new APIError("FORBIDDEN", { message: "SIGNUP_DISABLED", code: "SIGNUP_DISABLED" });
        }
        if (isBlockedAuthPath(ctx.path)) {
          throw new APIError("FORBIDDEN", { message: "NOT_AVAILABLE", code: "NOT_AVAILABLE" });
        }
      }),
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const [u] = await db
              .select({ status: schema.user.status, banned: schema.user.banned })
              .from(schema.user)
              .where(eq(schema.user.id, session.userId))
              .limit(1);
            if (u?.banned) {
              throw new APIError("FORBIDDEN", { message: "ACCOUNT_BANNED", code: "ACCOUNT_BANNED" });
            }
            if (u?.status === "pending") {
              throw new APIError("FORBIDDEN", { message: "ACCOUNT_PENDING", code: "ACCOUNT_PENDING" });
            }
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

declare global {
  var __mindmapAuth: Auth | undefined;
}

/** Lazy per-process singleton bound to the runtime DB (no second connection). */
export function getAuth(): Auth {
  return (globalThis.__mindmapAuth ??= createAuth(getRuntime().db));
}
