import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

/**
 * Private header carrying the client address resolved by server.ts. Whatever the client
 * sent under this name is overwritten on every request, so Better Auth (which only sees
 * headers) can read it safely — see `advanced.ipAddress.ipAddressHeaders` in auth.ts.
 */
export const CLIENT_IP_HEADER = "x-mindmap-client-ip";

/** The Synology NAS reverse proxy (DSM nginx) on the office LAN. */
const DEFAULT_TRUSTED_PROXIES = ["192.168.0.10"];

/** `::ffff:1.2.3.4` → `1.2.3.4`; trims; returns null for anything that is not an IP. */
function normalize(ip: string | undefined | null): string | null {
  if (!ip) return null;
  let v = ip.trim();
  if (v.toLowerCase().startsWith("::ffff:") && isIP(v.slice(7)) === 4) v = v.slice(7);
  return isIP(v) ? v.toLowerCase() : null;
}

/** Comma-separated `TRUSTED_PROXY_IPS` (default: the NAS) as normalized addresses. */
export function parseTrustedProxies(value: string | undefined): string[] {
  if (value === undefined) return [...DEFAULT_TRUSTED_PROXIES];
  return value
    .split(",")
    .map((s) => normalize(s))
    .filter((s): s is string => !!s);
}

/** Startup diagnostics: what `parseTrustedProxies` kept and which non-empty entries it ignored. */
export function describeTrustedProxies(value: string | undefined): {
  proxies: string[];
  dropped: string[];
  source: "default" | "TRUSTED_PROXY_IPS";
} {
  if (value === undefined) return { proxies: [...DEFAULT_TRUSTED_PROXIES], dropped: [], source: "default" };
  const entries = value.split(",").map((s) => s.trim()).filter(Boolean);
  return {
    proxies: parseTrustedProxies(value),
    dropped: entries.filter((e) => !normalize(e)),
    source: "TRUSTED_PROXY_IPS",
  };
}

/**
 * The client address for a request. X-Forwarded-For is honoured only when the TCP peer is
 * a trusted proxy; then the rightmost hop that is not itself a trusted proxy wins, since
 * the proxy appends the address it saw and anything left of it came from the client.
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxies: readonly string[],
): string {
  const peer = normalize(remoteAddress) ?? "unknown";
  if (!trustedProxies.includes(peer) || !forwardedFor) return peer;
  const hops = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor).split(",");
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = normalize(hops[i]);
    if (!hop) return peer; // malformed chain: do not guess
    if (!trustedProxies.includes(hop)) return hop;
  }
  return peer;
}

/** Overwrites CLIENT_IP_HEADER on the incoming request with the resolved client address. */
export function applyClientIp(req: IncomingMessage, trustedProxies: readonly string[]): string {
  const ip = resolveClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], trustedProxies);
  req.headers[CLIENT_IP_HEADER] = ip;
  return ip;
}
