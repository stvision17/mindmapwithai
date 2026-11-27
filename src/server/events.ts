import { getRuntime } from "@/server/runtime";

export interface AccessChange {
  userId: string;
  projectId?: string;
  mapId?: string;
}

const BANNED = "user:banned";
const ACCESS = "access:changed";
const REVOKED = "user:revoked";

// Thin wrappers over the shared runtime emitter (never a module-local one: the
// custom server and Next bundles may load this module twice).
export const emitUserBanned = (userId: string) => void getRuntime().events.emit(BANNED, userId);

export function onUserBanned(listener: (userId: string) => void): () => void {
  const ev = getRuntime().events;
  ev.on(BANNED, listener);
  return () => void ev.off(BANNED, listener);
}

/** The user's credentials were reset by an admin: cut live realtime connections. */
export const emitUserRevoked = (userId: string) => void getRuntime().events.emit(REVOKED, userId);

export function onUserRevoked(listener: (userId: string) => void): () => void {
  const ev = getRuntime().events;
  ev.on(REVOKED, listener);
  return () => void ev.off(REVOKED, listener);
}

export const emitAccessChanged = (change: AccessChange) => void getRuntime().events.emit(ACCESS, change);

export function onAccessChanged(listener: (change: AccessChange) => void): () => void {
  const ev = getRuntime().events;
  ev.on(ACCESS, listener);
  return () => void ev.off(ACCESS, listener);
}
