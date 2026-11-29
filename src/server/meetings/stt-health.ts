import { getRuntime } from "@/server/runtime";
import { meetingsEnabled } from "./flag";

/** /api/health is public: the STT PC is asked at most once per this period (the client's own timeout is 2 s). */
const CACHE_MS = 10_000;

declare global {
  var __mindmapSttHealth: { at: number; up: Promise<boolean> } | undefined;
}

/**
 * Whether the STT service answers /health. False without asking while meetings are off (nothing needs it) or
 * when this process has no STT client. Never throws.
 */
export function sttHealthy(now = Date.now()): Promise<boolean> {
  if (!meetingsEnabled()) return Promise.resolve(false);
  const c = globalThis.__mindmapSttHealth;
  if (c && now - c.at < CACHE_MS) return c.up;
  const stt = getRuntime().stt;
  const up = stt ? stt.health().catch(() => false) : Promise.resolve(false);
  globalThis.__mindmapSttHealth = { at: now, up };
  return up;
}

/** Tests: forget the cached answer. */
export function resetSttHealthCache(): void {
  globalThis.__mindmapSttHealth = undefined;
}
