import {
  pgTable, text, timestamp, boolean, integer, date, jsonb, customType, doublePrecision,
  primaryKey, unique, index,
} from "drizzle-orm/pg-core";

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
  theme: text("theme", { enum: ["default", "kids"] }).default("default").notNull(),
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
});

export const mapMember = pgTable("map_member", {
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["editor", "viewer"] }).notNull(),
}, (t) => [primaryKey({ columns: [t.mapId, t.userId] })]);

export const mapFavorite = pgTable("map_favorite", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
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
});

export const comment = pgTable("comment", {
  id: id(),
  mapId: text("map_id").notNull().references(() => map.id, { onDelete: "cascade" }),
  nodeId: text("node_id").notNull(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at"),
});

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
