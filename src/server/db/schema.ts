import { sql } from "drizzle-orm";
import {
  pgTable, text, timestamp, boolean, integer, date, jsonb, customType, doublePrecision,
  primaryKey, unique, index, uniqueIndex, bigint, type AnyPgColumn,
} from "drizzle-orm/pg-core";

import type { CompletionState, MeetingReport, ReviewItem, ScheduleCandidate, TermReviewItem } from "@/server/meetings/types";

const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType: () => "bytea",
  fromDriver: (v) => Buffer.from(v),
});

const id = () => text("id").primaryKey().$defaultFn(() => crypto.randomUUID());

// ---- Better Auth core + username + admin plugin ----
export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
  username: text("username").unique(),
  displayUsername: text("display_username"),
  role: text("role", { enum: ["user", "admin"] }).default("user").notNull(),
  banned: boolean("banned").default(false).notNull(),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires"),
  status: text("status", { enum: ["pending", "active"] }).default("pending").notNull(),
  mustChangePassword: boolean("must_change_password").default(false).notNull(),
  contactEmail: text("contact_email"),
  phone: text("phone"),
  theme: text("theme", { enum: ["white", "dark", "mix"] }).default("white").notNull(),
  // paid feature bundles (admin switches; a master has all regardless: src/server/authz/features.ts)
  featAi: boolean("feat_ai").default(false).notNull(),
  featSearch: boolean("feat_search").default(false).notNull(),
  /** Outside storage connections (spec 2026-12-15-external-storage 4.12). */
  featStorage: boolean("feat_storage").default(false).notNull(),
  featMeeting: boolean("feat_meeting").default(false).notNull(),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  impersonatedBy: text("impersonated_by"),
}, (t) => [index("session_user_id_idx").on(t.userId)]);

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
}, (t) => [index("account_user_id_idx").on(t.userId)]);

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
}, (t) => [index("verification_identifier_idx").on(t.identifier)]);

// ---- App tables ----
export const project = pgTable("project", {
  id: id(),
  name: text("name").notNull(),
  isPersonal: boolean("is_personal").default(false).notNull(),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  deletedAt: timestamp("deleted_at"),
});

export const projectMember = pgTable("project_member", {
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["owner", "editor", "viewer"] }).notNull(),
}, (t) => [primaryKey({ columns: [t.projectId, t.userId] })]);

export const folder = pgTable("folder", {
  id: id(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
});

export const map = pgTable("map", {
  id: id(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  folderId: text("folder_id").references(() => folder.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  templateKey: text("template_key"),
  tags: text("tags").array().default([]).notNull(),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  deletedAt: timestamp("deleted_at"),
  ydoc: bytea("ydoc"),
}, (t) => [index("map_project_idx").on(t.projectId)]);

export const mapMember = pgTable("map_member", {
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["editor", "viewer"] }).notNull(),
}, (t) => [primaryKey({ columns: [t.mapId, t.userId] })]);

export const mapFavorite = pgTable("map_favorite", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.userId, t.mapId] })]);

/** When each user last opened a map (one row per user and map), for "recently edited or viewed" order. */
export const mapView = pgTable("map_view", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
  viewedAt: timestamp("viewed_at").defaultNow().notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.mapId] })]);

export const mapActivity = pgTable("map_activity", {
  id: id(),
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["created", "edited"] }).notNull(),
  day: date("day").notNull(),
}, (t) => [unique("map_activity_uq").on(t.mapId, t.userId, t.kind, t.day)]);

export const mapVersion = pgTable("map_version", {
  id: id(),
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
  createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  label: text("label"),
  snapshot: bytea("snapshot").notNull(),
}, (t) => [index("map_version_map_idx").on(t.mapId, t.createdAt)]);

export const comment = pgTable("comment", {
  id: id(),
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
  nodeId: text("node_id").notNull(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at"),
}, (t) => [index("comment_map_idx").on(t.mapId)]);

export const scheduleItem = pgTable("schedule_item", {
  id: id(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  startDate: date("start_date").notNull(),
  endDate: date("end_date").notNull(),
  assignee: text("assignee"),
  status: text("status", { enum: ["planned", "in_progress", "done"] }).default("planned").notNull(),
  mapId: text("map_id").references(() => map.id, { onDelete: "set null" }),
  memo: text("memo"),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const signupInvite = pgTable("signup_invite", {
  token: text("token").primaryKey(),
  createdBy: text("created_by").notNull().references(() => user.id),
  projectId: text("project_id").references(() => project.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["owner", "editor", "viewer"] }).default("editor").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  usedBy: text("used_by").references(() => user.id, { onDelete: "set null" }),
  usedAt: timestamp("used_at"),
});

export const aiUsage = pgTable("ai_usage", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  month: text("month").notNull(),
  count: integer("count").default(0).notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.month] })]);

export const appSetting = pgTable("app_setting", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
});

/** One row per AI model call (API or the master-only CLI fallback), for cost tracking. */
export const aiCallLog = pgTable("ai_call_log", {
  id: id(),
  /** Null for system calls (the hourly credit recheck). */
  userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  feature: text("feature").notNull(),
  model: text("model").notNull(),
  inputTokens: integer("input_tokens").default(0).notNull(),
  outputTokens: integer("output_tokens").default(0).notNull(),
  cacheReadTokens: integer("cache_read_tokens").default(0).notNull(),
  cacheWriteTokens: integer("cache_write_tokens").default(0).notNull(),
  /** Web searches billed on this call (`usage.server_tool_use.web_search_requests`). */
  webSearches: integer("web_searches").default(0).notNull(),
  via: text("via", { enum: ["api", "cli"] }).notNull(),
  costUsdEstimate: doublePrecision("cost_usd_estimate").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("ai_call_log_created_idx").on(t.createdAt)]);

// ---- Meeting minutes (Phase 2A) ----
export const meeting = pgTable("meeting", {
  id: id(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  /** 1 = minutes only (the only mode in 2A). */
  mode: integer("mode").default(1).notNull(),
  source: text("source", { enum: ["live", "upload"] }).notNull(),
  status: text("status", {
    enum: ["ready", "recording", "uploading", "queued", "transcribing", "diarizing", "reporting", "done", "failed"],
  }).default("ready").notNull(),
  progress: integer("progress").default(0).notNull(),
  error: text("error"),
  limitSec: integer("limit_sec").notNull(),
  startedAt: timestamp("started_at"),
  endedAt: timestamp("ended_at"),
  durationMs: integer("duration_ms").default(0).notNull(),
  sttLiveAvailable: boolean("stt_live_available").default(true).notNull(),
  hasGaps: boolean("has_gaps").default(false).notNull(),
  lastSeq: integer("last_seq"),
  /** Mind map grown from this meeting (a later task fills it in). */
  mapId: text("map_id").references(() => map.id, { onDelete: "set null" }),
  /** When the meeting map was linked. Set with mapId and kept after a purge nulls mapId: a map once made is never recreated. */
  mapLinkedAt: timestamp("map_linked_at"),
  /** Who grows the meeting map: the AI during and after the meeting (auto), or the people only (manual; one-way switch). */
  mapMode: text("map_mode", { enum: ["auto", "manual"] }).default("auto").notNull(),
  /** The meeting was started on an existing map (음성회의로 전환): deleting the meeting leaves the map. */
  mapAdopted: boolean("map_adopted").default(false).notNull(),
  /** When the 「회의 전 (자동 저장)」 version of an adopted map was taken (before the meeting AI's first write). */
  adoptSnapshotAt: timestamp("adopt_snapshot_at"),
  /** meeting_terms model calls made for this meeting's materials (capped: MATERIAL_MAX_TERMS_CALLS). */
  materialTermsCalls: integer("material_terms_calls").default(0).notNull(),
  /** Speaker index (as string) → meeting_attendee.id; several speakers may share one attendee. */
  speakerMap: jsonb("speaker_map").$type<Record<string, string>>().default({}).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
  deletedAt: timestamp("deleted_at"),
}, (t) => [
  index("meeting_project_created_idx").on(t.projectId, t.createdAt),
  // one map = at most one meeting that isn't deleted
  uniqueIndex("meeting_map_live_uq").on(t.mapId).where(sql`${t.deletedAt} is null`),
]);

export const meetingAttendee = pgTable("meeting_attendee", {
  id: id(),
  meetingId: text("meeting_id").notNull().references(() => meeting.id, { onDelete: "cascade" }),
  userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  name: text("name").notNull(),
}, (t) => [index("meeting_attendee_meeting_idx").on(t.meetingId)]);

export const meetingSegment = pgTable("meeting_segment", {
  id: id(),
  meetingId: text("meeting_id").notNull().references(() => meeting.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["live", "final"] }).notNull(),
  seq: integer("seq").notNull(),
  startMs: integer("start_ms").notNull(),
  endMs: integer("end_ms").notNull(),
  text: text("text").notNull(),
  speaker: integer("speaker"),
}, (t) => [uniqueIndex("meeting_segment_uq").on(t.meetingId, t.kind, t.seq)]);

export const meetingReport = pgTable("meeting_report", {
  meetingId: text("meeting_id").primaryKey().references(() => meeting.id, { onDelete: "cascade" }),
  interim: jsonb("interim").$type<MeetingReport>(),
  final: jsonb("final").$type<MeetingReport>(),
  review: jsonb("review").$type<ReviewItem[]>().default([]).notNull(),
  /** Schedule candidates of the final pass (일정 검토); an approved one became a schedule_item. */
  schedules: jsonb("schedules").$type<ScheduleCandidate[]>().default([]).notNull(),
  /** 🟣 term review of the final pass (용어 검토); an accepted item records the exact changes it made. */
  termReview: jsonb("term_review").$type<TermReviewItem[]>().default([]).notNull(),
  /** Transcript time (ms from meeting start) the last interim report and map refresh covered. */
  interimThroughMs: integer("interim_through_ms").default(0).notNull(),
  /** Hash of the final transcript the final report was made from (a re-run with the same text is skipped). */
  finalHash: text("final_hash"),
  /** Hash of the meeting's materials the last final report was made with (null on older meetings = no materials). */
  materialsHash: text("materials_hash"),
  /** Final reports made for this meeting (AI cost bound, MAX_FINAL_REPORTS). */
  finalRuns: integer("final_runs").default(0).notNull(),
  /**
   * When the map completion (맵 완성, 2단계) was claimed: the first final pass claims it once (R2), 「자료로 다시 정리」
   * sets it again. Null = it never ran (also every meeting finalized before it existed: those never get it automatically).
   */
  completionRanAt: timestamp("completion_ran_at"),
  /** The last map completion's outcome (the meeting page banner); null = none. */
  completion: jsonb("completion").$type<CompletionState>(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
});

/** Meeting materials (자료): the converted markdown; the uploaded original is a stored_file (`fileId`, null on older rows). */
export const meetingMaterial = pgTable("meeting_material", {
  id: id(),
  meetingId: text("meeting_id").notNull().references(() => meeting.id, { onDelete: "cascade" }),
  /** The uploaded file name. */
  name: text("name").notNull(),
  format: text("format", { enum: ["md", "txt", "docx", "pptx"] }).notNull(),
  markdown: text("markdown").notNull(),
  fileId: text("file_id").references((): AnyPgColumn => storedFile.id, { onDelete: "set null" }),
  /** Key terms the AI found (meeting_terms); empty when AI was off or out of credit. */
  terms: jsonb("terms").$type<string[]>().default([]).notNull(),
  uploadedBy: text("uploaded_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("meeting_material_meeting_idx").on(t.meetingId)]);

/**
 * Key terms found for a material's text (sha-256 of the converted markdown), kept after the material is deleted: the
 * same text uploaded again to the meeting reuses them instead of a new meeting_terms call (quota loop).
 */
export const meetingMaterialTerms = pgTable("meeting_material_terms", {
  meetingId: text("meeting_id").notNull().references(() => meeting.id, { onDelete: "cascade" }),
  contentHash: text("content_hash").notNull(),
  terms: jsonb("terms").$type<string[]>().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [primaryKey({ columns: [t.meetingId, t.contentHash] })]);

// ---- Personal API tokens (Claude CLI / MCP) ----
export const apiToken = pgTable("api_token", {
  id: id(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** sha-256 hex of the token; the token itself is never stored. */
  tokenHash: text("token_hash").notNull().unique(),
  /** First characters of the token, for recognising it in the list. */
  prefix: text("prefix").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  lastUsedAt: timestamp("last_used_at"),
}, (t) => [index("api_token_user_idx").on(t.userId)]);

/** One secret calendar (ICS) subscription URL per user. Separate from api_token: not an API credential. */
export const calendarFeed = pgTable("calendar_feed", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  /** sha-256 hex of the token; the token itself is never stored. */
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  lastUsedAt: timestamp("last_used_at"),
});

/** What an MCP token last read of a map (outline), used to diff later reads. */
export const mcpSnapshot = pgTable("mcp_snapshot", {
  tokenId: text("token_id").notNull().references(() => apiToken.id, { onDelete: "cascade" }),
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
  outline: jsonb("outline").$type<unknown>().notNull(),
  readAt: timestamp("read_at").defaultNow().notNull(),
}, (t) => [primaryKey({ columns: [t.tokenId, t.mapId] })]);

// ---- Email alerts (off until SMTP is configured: src/server/mail/config.ts) ----
/** Mail waiting to be sent, and what was sent / given up (purged after 30 days). */
export const mailOutbox = pgTable("mail_outbox", {
  id: id(),
  kind: text("kind", { enum: ["invite", "digest", "meeting_report", "signup"] }).notNull(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  toAddr: text("to_addr").notNull(),
  subject: text("subject").notNull(),
  text: text("text").notNull(),
  html: text("html").notNull(),
  dedupeKey: text("dedupe_key").notNull().unique(),
  status: text("status", { enum: ["pending", "sent", "dead"] }).default("pending").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  nextAt: timestamp("next_at", { withTimezone: true }).defaultNow().notNull(),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
}, (t) => [
  index("mail_outbox_due_idx").on(t.status, t.nextAt),
  index("mail_outbox_user_kind_idx").on(t.userId, t.kind, t.createdAt),
]);

/** Per-user mail choices; no row = everything on. Created on the first save. */
export const mailPref = pgTable("mail_pref", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  invite: boolean("invite").default(true).notNull(),
  digest: boolean("digest").default(true).notNull(),
  meetingReport: boolean("meeting_report").default(true).notNull(),
  signup: boolean("signup").default(true).notNull(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdate(() => new Date()).notNull(),
});

/**
 * Every stored file (spec 2026-12-15-external-storage): meeting material originals, saved minutes and node
 * attachments. The bytes live in a storage driver (`local` = our server, FILE_DIR); `ref` is the driver's key.
 * Recordings and node images are not here.
 */
export const storedFile = pgTable("stored_file", {
  id: id(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["material", "minutes", "attachment"] }).notNull(),
  meetingId: text("meeting_id").references(() => meeting.id, { onDelete: "cascade" }),
  mapId: text("map_id").references(() => map.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  driver: text("driver", { enum: ["local", "google"] }).notNull(),
  /** The outside storage connection holding the file (driver google); null for our storage. */
  connectionId: text("connection_id").references((): AnyPgColumn => storageConnection.id, { onDelete: "set null" }),
  ref: text("ref").notNull(),
  uploadedBy: text("uploaded_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  /** Node attachments: when the sweep first found no node pointing at it; null = in use (or not an attachment). */
  orphanSince: timestamp("orphan_since"),
}, (t) => [
  index("stored_file_project_idx").on(t.projectId),
  index("stored_file_meeting_idx").on(t.meetingId),
  index("stored_file_map_idx").on(t.mapId),
]);

/**
 * A connection to an outside storage (spec 2026-12-15-external-storage 4.3/4.4): personal (projectId null) or a
 * project's storage. Tokens are sealed (src/server/crypto/secretBox.ts). A replaced or abandoned connection is kept
 * as `retired` so files stored through it can still be downloaded.
 */
export const storageConnection = pgTable("storage_connection", {
  id: id(),
  provider: text("provider", { enum: ["google"] }).notNull(),
  ownerUserId: text("owner_user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  projectId: text("project_id").references(() => project.id, { onDelete: "cascade" }),
  accountEmail: text("account_email"),
  /** Google's stable account id (id_token `sub`): a reconnect with the same account takes over the files. */
  accountSub: text("account_sub"),
  refreshToken: text("refresh_token").notNull(),
  accessToken: text("access_token"),
  accessExpiresAt: timestamp("access_expires_at"),
  /** The project's folder in the owner's drive (project connections). */
  folderId: text("folder_id"),
  status: text("status", { enum: ["ok", "broken", "retired"] }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("storage_connection_personal_uq").on(t.ownerUserId, t.provider).where(sql`${t.projectId} is null and ${t.status} <> 'retired'`),
  uniqueIndex("storage_connection_project_uq").on(t.projectId).where(sql`${t.projectId} is not null and ${t.status} <> 'retired'`),
]);

/** One OAuth round trip in flight (10 minutes, used once): who started it, for what, and the PKCE verifier (sealed). */
export const storageConnectState = pgTable("storage_connect_state", {
  id: id(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  purpose: jsonb("purpose").$type<{ kind: "personal" } | { kind: "project"; projectId: string }>().notNull(),
  verifier: text("verifier").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
});
