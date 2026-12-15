import { createHash } from "node:crypto";
import { removeFile, saveFile } from "@/server/storage/files";
import { and, asc, count, desc, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { meeting, meetingAttendee, meetingMaterial, meetingMaterialTerms } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import type { AiClient } from "@/server/ai/client";
import { EFFORT, SYSTEM_PROMPTS } from "@/server/ai/branch";
import { modelFor, runAiCall, type AiDeps } from "@/server/ai/service";
import { convertMaterial, MATERIAL_MAX_TOTAL_CHARS, MATERIAL_TOO_LONG_MESSAGE } from "./material-convert";
import { getMeetingAccess } from "./service";
import type { MaterialDto } from "./types";

/**
 * Meeting materials (spec 5.2): files people upload to a meeting, kept as converted markdown only. Manage access, any
 * meeting status. Key terms (meeting_terms) are extracted once on upload and billed to the meeting creator (R5).
 */

/** Per file. Next's proxy buffer (10 MB) silently truncates larger bodies, so the limit stays under it. */
export const MATERIAL_MAX_BYTES = 9_000_000;
/** 100,000 (defined beside the converter, which refuses a single file over it early). */
export { MATERIAL_MAX_TOTAL_CHARS };
export const MATERIAL_MAX_FILES = 10;
export const MATERIAL_MAX_TERMS = 50;
/** meeting_terms model calls per meeting (counted on `meeting.material_terms_calls`). */
export const MATERIAL_MAX_TERMS_CALLS = 20;

/** The live and final STT hotwords string (`words.join(",")`) is at most this long. */
export const HOTWORDS_MAX_CHARS = 400;
/** Materials in the interim prompt: at most this many characters. */
export const INTERIM_MATERIAL_CHARS = 8_000;

const MAX_NAME = 200;
const MAX_TERM = 40;
const TERMS_INPUT_CHARS = 30_000;
/** The terms call runs inside the upload request (the row is already saved): short timeout, one retry. */
const TERMS_TIMEOUT_MS = 30_000;
const TERMS_MAX_RETRIES = 1;

const TOO_BIG_MESSAGE = "파일이 너무 커요 (최대 9MB)";
const TOO_MANY_MESSAGE = "자료는 회의당 10개까지 올릴 수 있어요";
const TOO_LONG_MESSAGE = MATERIAL_TOO_LONG_MESSAGE;

/** The meeting_terms answer (constraint-free: structured outputs and the CLI's --json-schema); cleaned below. */
export const MaterialTermsSchema = z.object({ terms: z.array(z.string()) });

/**
 * Reads a request body into memory, never past `max`: a declared length over `max` is refused before reading, and
 * reading stops (the stream is cancelled) as soon as the bytes pass `max`, whatever was declared.
 */
export async function readBodyLimited(body: ReadableStream<Uint8Array> | null, declared: number | null, max: number): Promise<Uint8Array> {
  if (declared !== null && declared > max) throw new AppError("VALIDATION", TOO_BIG_MESSAGE);
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new AppError("VALIDATION", TOO_BIG_MESSAGE);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** The file's own name (no folders), without control characters, at most 200 characters (the extension kept). */
function cleanName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const ext = /\.[A-Za-z0-9]{1,10}$/.exec(base)?.[0] ?? "";
  const stem = [...base.slice(0, base.length - ext.length)].slice(0, MAX_NAME - ext.length).join("");
  return stem + ext;
}

const chars = (s: string) => [...s].length;

/** Checks manage access to the meeting (any status). */
async function requireManage(db: DB, u: SessionUser, meetingId: string) {
  const { meeting: m, access } = await getMeetingAccess(db, u, meetingId);
  if (access !== "manage") throw new AppError("FORBIDDEN", "자료를 올리거나 지울 권한이 없습니다");
  return m;
}

/** Throws FORBIDDEN / NOT_FOUND before an upload body is read. */
export async function checkMaterialUpload(db: DB, u: SessionUser, meetingId: string): Promise<void> {
  await requireManage(db, u, meetingId);
}

const materialCols = {
  id: meetingMaterial.id,
  name: meetingMaterial.name,
  format: meetingMaterial.format,
  chars: sql<number>`char_length(${meetingMaterial.markdown})`.mapWith(Number),
  terms: meetingMaterial.terms,
  createdAt: meetingMaterial.createdAt,
  fileId: meetingMaterial.fileId,
};
const toDto = (r: { id: string; name: string; format: MaterialDto["format"]; chars: number; terms: string[]; createdAt: Date; fileId: string | null }): MaterialDto => ({
  ...r,
  createdAt: r.createdAt.toISOString(),
});

/** The meeting's materials, oldest first, without their markdown. */
export async function listMaterials(db: DB, meetingId: string): Promise<MaterialDto[]> {
  const rows = await db
    .select(materialCols)
    .from(meetingMaterial)
    .where(eq(meetingMaterial.meetingId, meetingId))
    .orderBy(asc(meetingMaterial.createdAt), asc(meetingMaterial.id));
  return rows.map(toDto);
}

/**
 * Key terms of one material (feature meeting_terms, billed to `billTo`). [] when there is nobody to bill or AI is
 * off, out of credit, over the limit or failing (R5). Terms are trimmed, comma-free, at most 40 characters, distinct,
 * at most 50.
 */
export async function extractMaterialTerms(deps: AiDeps, billTo: string | null, markdown: string): Promise<string[]> {
  return (await requestTerms(deps, billTo, markdown)).terms;
}

/**
 * Material text for a prompt fence: a `<material>` / `</material>` tag inside the text is neutralised (its `<` becomes
 * a full-width `＜`), so the text cannot close the fence it is put in.
 */
export const materialForPrompt = (text: string) => text.replace(/<(\s*\/?\s*material)/gi, "＜$1");

/**
 * STT hotwords of a meeting: attendee names first (by name), then the materials' terms taken in turns across the
 * files, newest file first (its 1st term, the next file's 1st term, ..., then every file's 2nd term), so a later
 * upload's terms are not crowded out by an earlier one's (final review Important 1). Trimmed,
 * commas removed, empty values dropped, distinct; cut so that the comma-joined string is at most HOTWORDS_MAX_CHARS
 * (a word that does not fit is skipped, never split).
 */
export async function meetingHotwords(db: DB, meetingId: string): Promise<string[]> {
  const names = await db
    .select({ name: meetingAttendee.name })
    .from(meetingAttendee)
    .where(eq(meetingAttendee.meetingId, meetingId))
    .orderBy(asc(meetingAttendee.name));
  const terms = await db
    .select({ terms: meetingMaterial.terms })
    .from(meetingMaterial)
    .where(eq(meetingMaterial.meetingId, meetingId))
    .orderBy(desc(meetingMaterial.createdAt), desc(meetingMaterial.id));
  const turns: string[] = [];
  for (let i = 0, more = true; more; i++) {
    more = false;
    for (const t of terms) {
      if (i < t.terms.length) {
        turns.push(t.terms[i]);
        more = true;
      }
    }
  }
  const seen = new Set<string>();
  const words: string[] = [];
  let len = 0;
  for (const raw of [...names.map((n) => n.name), ...turns]) {
    const w = raw.replace(/,/g, "").replace(/\s+/g, " ").trim();
    // Whisper special tokens (<|endoftext|> ...) are not words
    if (!w || w.includes("<|") || w.includes("|>") || seen.has(w)) continue;
    const next = len + (words.length ? 1 : 0) + w.length;
    if (next > HOTWORDS_MAX_CHARS) continue;
    seen.add(w);
    words.push(w);
    len = next;
  }
  return words;
}

/** The end of a material cut to its share of the prompt budget. */
export const MATERIAL_CUT_MARK = "\n…(이하 생략)";

/**
 * Materials as prompt text within `maxChars` characters (not UTF-16 units): each `### <name>`, a newline, then the
 * markdown, in upload order, joined by a blank line. When they do not all fit, every file gets a fair share (final
 * review Important 1): the budget left after the headings and separators is split evenly; a file shorter than its
 * share keeps all of it and gives the rest to the others (water-filling); a longer one is cut at its end and marked
 * MATERIAL_CUT_MARK. Never longer than `maxChars`. Not fenced (see materialForPrompt).
 */
export function shareMaterials(rows: { name: string; markdown: string }[], maxChars: number): string {
  const chars = (t: string) => [...t];
  const heads = rows.map((r) => `### ${r.name}\n`);
  const bodies = rows.map((r) => chars(r.markdown));
  const fixed = heads.reduce((n, h) => n + chars(h).length, 0) + Math.max(0, rows.length - 1) * 2;
  const total = fixed + bodies.reduce((n, b) => n + b.length, 0);
  let out: string;
  if (total <= maxChars) {
    out = rows.map((r, i) => heads[i] + r.markdown).join("\n\n");
  } else {
    const mark = chars(MATERIAL_CUT_MARK).length;
    let left = Math.max(0, maxChars - fixed);
    const take = new Array<number>(rows.length).fill(0);
    const order = bodies.map((_, i) => i).sort((a, b) => bodies[a].length - bodies[b].length);
    for (const [k, i] of order.entries()) {
      const share = Math.floor(left / (order.length - k));
      take[i] = Math.min(bodies[i].length, share);
      left -= take[i];
    }
    out = rows
      .map((r, i) => {
        if (take[i] >= bodies[i].length) return heads[i] + r.markdown;
        if (take[i] < mark) return heads[i] + bodies[i].slice(0, take[i]).join("");
        return heads[i] + bodies[i].slice(0, take[i] - mark).join("") + MATERIAL_CUT_MARK;
      })
      .join("\n\n");
  }
  return chars(out).slice(0, maxChars).join("");
}

/** The meeting's materials for a prompt (shareMaterials within `maxChars`), fence-safe (materialForPrompt); null when none. */
export async function materialsForPrompt(db: DB, meetingId: string, maxChars: number): Promise<string | null> {
  const rows = await db
    .select({ name: meetingMaterial.name, markdown: meetingMaterial.markdown })
    .from(meetingMaterial)
    .where(eq(meetingMaterial.meetingId, meetingId))
    .orderBy(asc(meetingMaterial.createdAt), asc(meetingMaterial.id));
  if (!rows.length) return null;
  return materialForPrompt(shareMaterials(rows, maxChars));
}

/** The materials hash of a meeting without materials (also what a missing `materials_hash` stands for: R-d). */
export const NO_MATERIALS_HASH = createHash("sha256").update(JSON.stringify([])).digest("hex");

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
type HashRow = { id: string; name: string; markdown: string };
async function hashRows(db: DB, meetingId: string): Promise<HashRow[]> {
  return db
    .select({ id: meetingMaterial.id, name: meetingMaterial.name, markdown: meetingMaterial.markdown })
    .from(meetingMaterial)
    .where(eq(meetingMaterial.meetingId, meetingId))
    .orderBy(asc(meetingMaterial.createdAt), asc(meetingMaterial.id));
}
/** Content identity: the sorted `[name, sha-256(markdown)]` pairs, so deleting a file and uploading it again is no change. */
function contentHash(rows: HashRow[]): string {
  if (!rows.length) return NO_MATERIALS_HASH;
  const pairs = rows.map((r) => `${r.name}\u0000${sha(r.markdown)}`).sort();
  return sha(["content", pairs]);
}
/** The hash stored before the final review (row ids): a meeting saved then still counts as unchanged. */
const legacyHash = (rows: HashRow[]) => sha(rows.map((r) => [r.id, r.markdown]));

/**
 * Identity of the meeting's materials as the final pass reads them: their content (names and markdown, not row ids:
 * final review Minor 9), NO_MATERIALS_HASH when there are none. A changed set means the final report is made again.
 */
export async function materialsHash(db: DB, meetingId: string): Promise<string> {
  return contentHash(await hashRows(db, meetingId));
}

/**
 * Whether the stored materials hash (null on older meetings = no materials, R-d) still matches the meeting's
 * materials, also when it was stored in the older id-keyed form; `hash` is the current one, to store.
 */
export async function materialsMatch(db: DB, meetingId: string, stored: string | null): Promise<{ same: boolean; hash: string }> {
  const rows = await hashRows(db, meetingId);
  const hash = contentHash(rows);
  const s = stored ?? NO_MATERIALS_HASH;
  return { same: s === hash || (rows.length > 0 && s === legacyHash(rows)), hash };
}

/** extractMaterialTerms, plus whether a model was asked (false: nobody to bill, or AI off / out of credit / over quota). */
async function requestTerms(deps: AiDeps, billTo: string | null, markdown: string): Promise<{ terms: string[]; called: boolean }> {
  if (!billTo) return { terms: [], called: false };
  const model = await modelFor(deps.db, "meeting_terms");
  let out: z.infer<typeof MaterialTermsSchema>;
  try {
    out = await runAiCall(deps, billTo, "meeting_terms", (ai) =>
      ai.generate({
        feature: "meeting_terms",
        model,
        effort: EFFORT.meeting_terms,
        system: SYSTEM_PROMPTS.meeting_terms,
        prompt: `<material>\n${materialForPrompt([...markdown].slice(0, TERMS_INPUT_CHARS).join(""))}\n</material>\n\nList the key terms.`,
        schema: MaterialTermsSchema,
        maxTokens: 2000,
        timeoutMs: TERMS_TIMEOUT_MS,
        maxRetries: TERMS_MAX_RETRIES,
      }),
    );
  } catch (e) {
    if (e instanceof AppError && ["AI_EXHAUSTED", "AI_LIMIT", "AI_UNAVAILABLE", "FEATURE_OFF"].includes(e.code)) return { terms: [], called: false };
    if (e instanceof AppError && e.code === "AI_FAILED") return { terms: [], called: true };
    throw e;
  }
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of out.terms) {
    const t = [...raw.replace(/[,\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()].slice(0, MAX_TERM).join("").trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    terms.push(t);
    if (terms.length === MATERIAL_MAX_TERMS) break;
  }
  return { terms, called: true };
}

const giveBack = (db: DB, meetingId: string) =>
  db
    .update(meeting)
    .set({ materialTermsCalls: sql`greatest(${meeting.materialTermsCalls} - 1, 0)` })
    .where(eq(meeting.id, meetingId));

/**
 * Key terms of a material's text: the terms once found for the same text in this meeting (the material may since be
 * deleted) are reused without an AI call, so uploading and deleting the same file again costs no quota. Terms the AI
 * finds are remembered by the text's sha-256; an empty answer is not. After MATERIAL_MAX_TERMS_CALLS model calls for
 * the meeting, new text gets no terms (quota loop with slightly changed files).
 */
async function termsFor(
  db: DB,
  ai: { api: AiClient | null; cli: AiClient | null },
  meetingId: string,
  billTo: string | null,
  markdown: string,
): Promise<string[]> {
  const contentHash = createHash("sha256").update(markdown).digest("hex");
  const key = and(eq(meetingMaterialTerms.meetingId, meetingId), eq(meetingMaterialTerms.contentHash, contentHash));
  const [known] = await db.select({ terms: meetingMaterialTerms.terms }).from(meetingMaterialTerms).where(key).limit(1);
  if (known?.terms.length) return known.terms;
  if (!billTo) return [];
  // at most MATERIAL_MAX_TERMS_CALLS model calls per meeting; a call that never reached a model gives its slot back
  const slot = await db
    .update(meeting)
    .set({ materialTermsCalls: sql`${meeting.materialTermsCalls} + 1` })
    .where(and(eq(meeting.id, meetingId), lt(meeting.materialTermsCalls, MATERIAL_MAX_TERMS_CALLS)))
    .returning({ id: meeting.id });
  if (!slot.length) return [];
  const { terms, called } = await requestTerms({ db, api: ai.api, cli: ai.cli }, billTo, markdown).catch(async (e) => {
    await giveBack(db, meetingId);
    throw e;
  });
  if (!called) await giveBack(db, meetingId);
  if (terms.length) {
    await db
      .insert(meetingMaterialTerms)
      .values({ meetingId, contentHash, terms })
      .onConflictDoUpdate({ target: [meetingMaterialTerms.meetingId, meetingMaterialTerms.contentHash], set: { terms } });
  }
  return terms;
}

/**
 * Converts and stores one material, then fills its key terms. Manage access, any meeting status. The file count and
 * the meeting's total characters are checked under a lock on the meeting row, so parallel uploads cannot pass them.
 * Terms are extracted after the row is committed; a failure there leaves the material with no terms.
 */
export async function addMaterial(
  db: DB,
  ai: { api: AiClient | null; cli: AiClient | null },
  u: SessionUser,
  meetingId: string,
  file: { name: string; bytes: Uint8Array },
): Promise<MaterialDto> {
  await requireManage(db, u, meetingId);
  const name = cleanName(file.name);
  const countOf = async (q: Pick<DB, "select">) =>
    (await q.select({ n: count() }).from(meetingMaterial).where(eq(meetingMaterial.meetingId, meetingId)))[0].n;
  if ((await countOf(db)) >= MATERIAL_MAX_FILES) throw new AppError("VALIDATION", TOO_MANY_MESSAGE);
  const { format, markdown } = await convertMaterial(name, file.bytes);
  // a UTF-16 length over twice the limit is over it in code points too (checked before spreading a huge string)
  if (markdown.length > 2 * MATERIAL_MAX_TOTAL_CHARS || chars(markdown) > MATERIAL_MAX_TOTAL_CHARS) throw new AppError("VALIDATION", TOO_LONG_MESSAGE);

  const [mt] = await db.select({ projectId: meeting.projectId }).from(meeting).where(eq(meeting.id, meetingId)).limit(1);
  if (!mt) throw new AppError("NOT_FOUND", "회의를 찾을 수 없습니다");
  // the original goes to our storage first (quota checked there); a refused material removes it again
  const kept = await saveFile(db, { projectId: mt.projectId, kind: "material", meetingId, name, bytes: file.bytes, uploadedBy: u.id });
  const { row, billTo } = await db.transaction(async (tx) => {
    const [m] = await tx.select({ createdBy: meeting.createdBy }).from(meeting).where(eq(meeting.id, meetingId)).limit(1).for("update");
    if (!m) throw new AppError("NOT_FOUND", "회의를 찾을 수 없습니다");
    if ((await countOf(tx)) >= MATERIAL_MAX_FILES) throw new AppError("VALIDATION", TOO_MANY_MESSAGE);
    const [{ total }] = await tx
      .select({ total: sql<number>`coalesce(sum(char_length(${meetingMaterial.markdown})), 0)`.mapWith(Number) })
      .from(meetingMaterial)
      .where(eq(meetingMaterial.meetingId, meetingId));
    if (total + chars(markdown) > MATERIAL_MAX_TOTAL_CHARS) throw new AppError("VALIDATION", TOO_LONG_MESSAGE);
    const [r] = await tx.insert(meetingMaterial).values({ meetingId, name, format, markdown, fileId: kept.id, uploadedBy: u.id }).returning();
    return { row: r, billTo: m.createdBy };
  }).catch(async (e) => {
    await removeFile(db, kept.id);
    throw e;
  });

  let terms: string[] = [];
  try {
    terms = await termsFor(db, ai, meetingId, billTo, markdown);
  } catch (e) {
    console.error(`[meetings] ${meetingId} material terms failed`, e);
  }
  if (terms.length) await db.update(meetingMaterial).set({ terms }).where(eq(meetingMaterial.id, row.id));
  return toDto({ id: row.id, name: row.name, format: row.format, chars: chars(markdown), terms, createdAt: row.createdAt, fileId: row.fileId });
}

/** Removes one material of the meeting (manage access, any status). */
export async function deleteMaterial(db: DB, u: SessionUser, meetingId: string, materialId: string): Promise<void> {
  await requireManage(db, u, meetingId);
  const r = await db
    .delete(meetingMaterial)
    .where(and(eq(meetingMaterial.id, materialId), eq(meetingMaterial.meetingId, meetingId)))
    .returning({ id: meetingMaterial.id, fileId: meetingMaterial.fileId });
  if (!r.length) throw new AppError("NOT_FOUND", "자료를 찾을 수 없어요");
  if (r[0].fileId) await removeFile(db, r[0].fileId);
}
