/**
 * The meeting AI system user's id. A leaf module with no imports: accounts.ts, invites.ts and
 * projects.ts (bundled by Next) import it, so it must never pull in Yjs or collab code.
 * Seeded by drizzle/0006_meeting_map.sql: banned, no password, never listed or managed.
 */
export const MEETING_AI_USER_ID = "meeting-ai";
