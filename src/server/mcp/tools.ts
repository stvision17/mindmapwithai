import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import * as Y from "yjs";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { DB } from "@/server/db/client";
import { map, mapVersion, mcpSnapshot, project, user } from "@/server/db/schema";
import { AppError } from "@/server/errors";
import type { CollabHandle } from "@/server/runtime";
import { can, getMapAccess, type Action } from "@/server/authz/permissions";
import { listProjectsForUser } from "@/server/services/projects";
import { createMap, listMaps } from "@/server/services/maps";
import { currentState, insertVersion } from "@/server/services/versions";
import { getTree } from "@/lib/mindmap/doc";
import {
  MAX_BRANCHES,
  addOutline,
  applyDelete,
  applyMove,
  applyUpdate,
  checkDeletable,
  diffSnapshots,
  flattenTree,
  parseBranchOutline,
  readSnapshot,
  snapshotFromFlat,
  type FlatNode,
  type Snapshot,
} from "./mapOps";
import { brand } from "@/brand";

export const DELETE_VERSION_LABEL = "Claude 삭제 전";
/** A delete_branch within this window reuses the map's last "Claude 삭제 전" version. */
export const DELETE_VERSION_REUSE_MS = 60_000;

/** Serialises jobs per key (see createKeyedQueue in handler.ts). */
export interface KeyedQueue {
  run<T>(key: string, job: () => Promise<T>): Promise<T>;
}

export interface McpContext {
  db: DB;
  collab: CollabHandle | null;
  tokenId: string;
  userId: string;
  /** Shared across requests: MCP writes to one map run one at a time. */
  writeQueue?: KeyedQueue;
}

const direct: KeyedQueue = { run: (_key, job) => job() };

/** True when the stored version contains every node of `nodes` with the same text and note. */
function versionHolds(snapshot: Uint8Array, nodes: Snapshot): boolean {
  const d = new Y.Doc();
  try {
    Y.applyUpdate(d, snapshot);
    const kept = snapshotFromFlat(flattenTree(d));
    return Object.entries(nodes).every(([id, n]) => kept[id]?.text === n.text && kept[id]?.note === n.note);
  } catch {
    return false;
  } finally {
    d.destroy();
  }
}

const HANGUL = /[가-힣]/;
const FALLBACK: Partial<Record<string, string>> = {
  UNAUTHORIZED: "인증이 필요해요",
  FORBIDDEN: "권한이 없어요",
  NOT_FOUND: "찾을 수 없어요",
  ROOT_NODE: "제목(가운데 가지)에는 할 수 없는 작업이에요",
  CYCLE: "가지를 자기 하위 가지 아래로 옮길 수 없어요",
  VALIDATION: "입력값이 잘못됐어요",
  LIMIT: "한도를 넘었어요",
  TOO_LARGE: "내용이 너무 커요",
  RATE_LIMITED: "요청이 너무 많아요. 잠시 뒤 다시 시도하세요",
};

/** Korean, user-meaningful message; never a stack trace. */
export function toolErrorMessage(err: unknown): string {
  if (err instanceof AppError) {
    if (HANGUL.test(err.message)) return err.message;
    return FALLBACK[err.code] ?? "요청을 처리하지 못했어요";
  }
  return "서버 오류로 요청을 처리하지 못했어요. 잠시 뒤 다시 시도하세요";
}

const ok = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });

function run<A>(name: string, fn: (args: A) => Promise<unknown>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return ok(await fn(args));
    } catch (err) {
      if (!(err instanceof AppError)) console.error(`[mcp] ${name} failed:`, err instanceof Error ? err.message : err);
      return { isError: true, content: [{ type: "text", text: toolErrorMessage(err) }] };
    }
  };
}

const idArg = (what: string) => z.string({ error: `${what}를 문자열로 주세요` }).min(1, { error: `${what}가 비어 있어요` }).max(100);

export function buildMcpServer(ctx: McpContext): McpServer {
  const { db, userId } = ctx;
  const actor = { userId, kind: "ai" as const };

  const collab = (): CollabHandle => {
    if (!ctx.collab) throw new AppError("CONFLICT", "실시간 편집 서버가 아직 준비되지 않았어요. 잠시 뒤 다시 시도하세요");
    return ctx.collab;
  };
  const queue = ctx.writeQueue ?? direct;
  /** One MCP write to a map at a time (queued per map id). */
  const edit = (mapId: string, fn: (doc: Y.Doc) => void) => queue.run(mapId, () => collab().editMap(mapId, actor, fn));

  /** The map must exist, not be in the trash (nor its project), and the owner must have `action`. */
  async function liveMap(mapId: string, action: Action): Promise<{ title: string }> {
    const [m] = await db
      .select({ title: map.title, deletedAt: map.deletedAt, projectDeletedAt: project.deletedAt })
      .from(map)
      .innerJoin(project, eq(project.id, map.projectId))
      .where(eq(map.id, mapId))
      .limit(1);
    const missing = () => new AppError("NOT_FOUND", "맵을 찾을 수 없어요 (없거나 휴지통에 있어요)");
    if (!m || m.deletedAt || m.projectDeletedAt) throw missing();
    const access = await getMapAccess(db, userId, mapId);
    if (!access) throw missing();
    if (!can(access, action)) {
      throw new AppError("FORBIDDEN", action === "view" ? "이 맵을 볼 권한이 없어요" : "이 맵을 고칠 권한이 없어요 (보기 전용)");
    }
    return { title: m.title };
  }

  async function loadDoc(mapId: string): Promise<{ doc: Y.Doc; state: Uint8Array }> {
    const state = await currentState(db, ctx.collab, mapId);
    if (!state) throw new AppError("NOT_FOUND", "맵 내용이 없어요");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    return { doc, state };
  }

  async function names(ids: Iterable<string | null>): Promise<Map<string, string>> {
    const list = [...new Set([...ids].filter((x): x is string => typeof x === "string"))];
    if (!list.length) return new Map();
    const rows = await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, list));
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  const nodeOut = (n: FlatNode, who: Map<string, string>) => ({
    id: n.id,
    parentId: n.parentId,
    depth: n.depth,
    text: n.text,
    note: n.note,
    layout: n.layout,
    editedBy: n.editedBy,
    editedByName: n.editedBy ? (who.get(n.editedBy) ?? null) : null,
    editedKind: n.editedKind,
    editedAt: n.editedAt === null ? null : new Date(n.editedAt).toISOString(),
  });

  async function saveSnapshot(mapId: string, snap: Snapshot): Promise<void> {
    await db
      .insert(mcpSnapshot)
      .values({ tokenId: ctx.tokenId, mapId, outline: snap })
      .onConflictDoUpdate({ target: [mcpSnapshot.tokenId, mcpSnapshot.mapId], set: { outline: snap, readAt: sql`now()` } });
  }

  async function readFlat(mapId: string): Promise<{ title: string; rootId: string; flat: FlatNode[] }> {
    const { title } = await liveMap(mapId, "view");
    const { doc } = await loadDoc(mapId);
    try {
      const flat = flattenTree(doc);
      return { title, rootId: getTree(doc).id, flat };
    } finally {
      doc.destroy();
    }
  }

  const server = new McpServer(
    { name: "stvision-mindmap", version: "1.0.0" },
    {
      instructions:
        `${brand.name}(마인드맵)를 읽고 고치는 도구입니다. 권한은 토큰 주인과 같습니다. 가지를 고치기 전에 read_map으로 id를 확인하세요. ` +
        "map_changes는 이 토큰이 마지막으로 읽은 뒤 바뀐 모든 가지를 줍니다. 이 토큰으로 한 편집도 포함되며 editedKind \"ai\"로 보이고, " +
        "사람이 고친 것은 editedKind \"human\"입니다. update_branch에는 읽었을 때의 글을 expectedText로 주는 것을 권장합니다(그 사이 사람이 고쳤으면 거절). " +
        "개요(outline)는 '- 글' 한 줄에 가지 하나, 한 단계마다 공백 두 칸 들여쓰기입니다.",
    },
  );

  server.registerTool(
    "list_projects",
    { description: "내가 속한 프로젝트 목록 (개인 공간이 먼저).", inputSchema: {} },
    run("list_projects", async () => {
      const rows = await listProjectsForUser(db, userId);
      return { projects: rows.map((p) => ({ id: p.id, name: p.name, isPersonal: p.isPersonal, myRole: p.myRole })) };
    }),
  );

  server.registerTool(
    "list_maps",
    {
      description: "볼 수 있는 맵 목록 (최근 수정 순). projectId를 주면 그 프로젝트만.",
      inputSchema: { projectId: idArg("projectId").optional() },
    },
    run("list_maps", async ({ projectId }: { projectId?: string }) => {
      const rows = await listMaps(db, userId, { projectId, sort: "updated" });
      return {
        maps: rows.map((m) => ({
          id: m.id,
          title: m.title,
          projectId: m.projectId,
          projectName: m.projectName,
          access: m.access,
          updatedAt: m.updatedAt.toISOString(),
        })),
      };
    }),
  );

  server.registerTool(
    "read_map",
    {
      description:
        "맵 전체를 가지 목록으로 읽는다 (위→아래 순서, depth 0 = 제목). 각 가지의 id, 글, 메모, 모양(layout), 마지막 수정자·시각·종류(human/ai). " +
        "읽은 시점이 map_changes의 기준이 된다.",
      inputSchema: { mapId: idArg("mapId") },
    },
    run("read_map", async ({ mapId }: { mapId: string }) => {
      const { title, rootId, flat } = await readFlat(mapId);
      const who = await names(flat.map((n) => n.editedBy));
      await saveSnapshot(mapId, snapshotFromFlat(flat));
      return { mapId, title, rootId, nodes: flat.map((n) => nodeOut(n, who)) };
    }),
  );

  server.registerTool(
    "map_changes",
    {
      description:
        "이 토큰이 이 맵을 마지막으로 읽은(read_map / map_changes) 뒤 바뀐 가지: added, updated(글·메모), moved(옮긴 가지만, 하위는 제외), deleted. " +
        "사람의 편집만이 아니라 이 토큰으로 한 편집(add_branches 등)도 포함된다. 그런 가지는 editedKind \"ai\", 사람이 고친 가지는 \"human\"이다. " +
        "처음이면 firstRead와 전체 가지를 준다. 호출하면 기준 시점이 지금으로 바뀐다.",
      inputSchema: { mapId: idArg("mapId") },
    },
    run("map_changes", async ({ mapId }: { mapId: string }) => {
      const { flat } = await readFlat(mapId);
      const next = snapshotFromFlat(flat);
      const [row] = await db
        .select({ outline: mcpSnapshot.outline })
        .from(mcpSnapshot)
        .where(and(eq(mcpSnapshot.tokenId, ctx.tokenId), eq(mcpSnapshot.mapId, mapId)))
        .limit(1);
      const prev = row ? readSnapshot(row.outline) : null;
      const who = await names(flat.map((n) => n.editedBy));
      await saveSnapshot(mapId, next);
      if (!prev) return { firstRead: true, nodes: flat.map((n) => nodeOut(n, who)) };

      const d = diffSnapshots(prev, next);
      const byId = new Map(flat.map((n) => [n.id, n]));
      const out = (id: string) => nodeOut(byId.get(id)!, who);
      const prevChildren = new Map<string, string[]>();
      for (const [id, n] of Object.entries(prev)) {
        if (n.parentId) prevChildren.set(n.parentId, [...(prevChildren.get(n.parentId) ?? []), id]);
      }
      const subtreeSize = (id: string): number => {
        let count = 0;
        const stack = [id];
        const seen = new Set<string>();
        while (stack.length) {
          const cur = stack.pop()!;
          if (seen.has(cur)) continue;
          seen.add(cur);
          count++;
          stack.push(...(prevChildren.get(cur) ?? []));
        }
        return count;
      };
      return {
        added: d.added.map(out),
        updated: d.updated.map((id) => ({ ...out(id), before: { text: prev[id].text, note: prev[id].note } })),
        moved: d.moved.map((id) => ({ ...out(id), fromParentId: prev[id].parentId })),
        deleted: d.deleted.map((id) => ({ id, text: prev[id].text, parentId: prev[id].parentId, removedCount: subtreeSize(id) })),
      };
    }),
  );

  server.registerTool(
    "add_branches",
    {
      description: `parentId 가지 아래(끝)에 개요를 한 번에 추가한다. outline: '- 글' 한 줄에 가지 하나, 한 단계마다 공백 두 칸 들여쓰기. 최대 ${MAX_BRANCHES}개.`,
      inputSchema: {
        mapId: idArg("mapId"),
        parentId: idArg("parentId"),
        outline: z.string({ error: "outline을 문자열로 주세요" }),
      },
    },
    run("add_branches", async ({ mapId, parentId, outline }: { mapId: string; parentId: string; outline: string }) => {
      await liveMap(mapId, "edit");
      const items = parseBranchOutline(outline);
      let added: { id: string; text: string; parentId: string }[] = [];
      await edit(mapId, (doc) => {
        added = addOutline(doc, parentId, items);
      });
      return { added };
    }),
  );

  server.registerTool(
    "update_branch",
    {
      description:
        "가지의 글(text)이나 메모(note)를 바꾼다. 주지 않은 항목은 그대로. " +
        "권장: expectedText에 read_map에서 읽은 그 가지의 글을 주면, 그 사이 사람이 글을 바꿨을 때 덮어쓰지 않고 거절한다(그러면 다시 읽고 고칠 것). " +
        "제목(depth 0) 가지의 글을 바꿔도 맵 목록의 맵 이름은 바뀌지 않는다(웹 편집과 같음).",
      inputSchema: {
        mapId: idArg("mapId"),
        id: idArg("id"),
        text: z.string({ error: "text는 문자열이어야 해요" }).optional(),
        note: z.string({ error: "note는 문자열이어야 해요" }).optional(),
        expectedText: z.string({ error: "expectedText는 문자열이어야 해요" }).optional(),
      },
    },
    run(
      "update_branch",
      async ({ mapId, id, text, note, expectedText }: { mapId: string; id: string; text?: string; note?: string; expectedText?: string }) => {
        await liveMap(mapId, "edit");
        if (text === undefined && note === undefined) throw new AppError("VALIDATION", "바꿀 text나 note를 주세요");
        // the check runs inside the edit, against the live doc, before any write
        await edit(mapId, (doc) => applyUpdate(doc, id, { text, note, expectedText }));
        return { updated: id };
      },
    ),
  );

  server.registerTool(
    "move_branch",
    {
      description: "가지(하위 포함)를 newParentId 아래로 옮긴다. index = 형제 중 위치(0부터), 없으면 맨 끝.",
      inputSchema: {
        mapId: idArg("mapId"),
        id: idArg("id"),
        newParentId: idArg("newParentId"),
        index: z.number({ error: "index는 숫자여야 해요" }).int({ error: "index는 정수여야 해요" }).min(0).optional(),
      },
    },
    run(
      "move_branch",
      async ({ mapId, id, newParentId, index }: { mapId: string; id: string; newParentId: string; index?: number }) => {
        await liveMap(mapId, "edit");
        await edit(mapId, (doc) => applyMove(doc, id, newParentId, index));
        return { moved: id, newParentId };
      },
    ),
  );

  server.registerTool(
    "delete_branch",
    {
      description: `가지와 그 하위를 지운다. 지우기 전 상태를 맵 버전 기록("${DELETE_VERSION_LABEL}")에 저장해 되돌릴 수 있다. 제목은 지울 수 없다.`,
      inputSchema: { mapId: idArg("mapId"), id: idArg("id") },
    },
    run("delete_branch", async ({ mapId, id }: { mapId: string; id: string }) => {
      await liveMap(mapId, "edit");
      const live = collab();
      // the whole read → version → delete sequence runs in the map's write queue
      return queue.run(mapId, async () => {
        const { doc, state } = await loadDoc(mapId);
        let doomed: Snapshot;
        try {
          checkDeletable(doc, id);
          const flat = flattenTree(doc);
          const under = new Set([id]);
          for (const n of flat) if (n.parentId && under.has(n.parentId)) under.add(n.id); // pre-order: parents first
          doomed = snapshotFromFlat(flat.filter((n) => under.has(n.id)));
        } finally {
          doc.destroy();
        }
        const removedCount = Object.keys(doomed).length;
        // A burst of deletes keeps one version (the state before the first of them), but only
        // when that version still holds the whole subtree being deleted, as it is now.
        const [candidate] = await db
          .select({ id: mapVersion.id, snapshot: mapVersion.snapshot })
          .from(mapVersion)
          .where(
            and(
              eq(mapVersion.mapId, mapId),
              eq(mapVersion.label, DELETE_VERSION_LABEL),
              gt(mapVersion.createdAt, new Date(Date.now() - DELETE_VERSION_REUSE_MS)),
            ),
          )
          .orderBy(desc(mapVersion.createdAt))
          .limit(1);
        const recent = candidate && versionHolds(candidate.snapshot, doomed) ? candidate : undefined;
        const versionId =
          recent?.id ?? (await insertVersion(db, { mapId, createdBy: userId, label: DELETE_VERSION_LABEL, snapshot: state })).id;
        await live.editMap(mapId, actor, (d) => applyDelete(d, id));
        return { deleted: id, removedCount, versionId, versionLabel: DELETE_VERSION_LABEL, versionReused: !!recent };
      });
    }),
  );

  server.registerTool(
    "create_map",
    {
      description: `새 맵을 만든다. projectId에 프로젝트 id 또는 "personal"(내 개인 공간). title은 제목(가운데 가지). outline이 있으면 제목 아래 가지로 넣는다(최대 ${MAX_BRANCHES}개). 모양은 오른쪽 트리.`,
      inputSchema: {
        projectId: idArg("projectId"),
        title: z.string({ error: "title을 문자열로 주세요" }),
        outline: z.string({ error: "outline은 문자열이어야 해요" }).optional(),
      },
    },
    run("create_map", async ({ projectId, title, outline }: { projectId: string; title: string; outline?: string }) => {
      // validate the outline first so a bad one leaves no empty map behind
      const items = outline === undefined || !outline.trim() ? [] : parseBranchOutline(outline);
      const live = collab();
      const row = await createMap(db, userId, {
        projectId: projectId === "personal" ? undefined : projectId,
        title,
        templateKey: "blank",
      });
      let rootId = "";
      let added: { id: string; text: string; parentId: string }[] = [];
      await queue.run(row.id, () => live.editMap(row.id, actor, (doc) => {
        rootId = doc.getMap("meta").get("rootId") as string;
        // layout is not a stamped key: the root keeps no AI stamp
        (doc.getMap("nodes") as Y.Map<Y.Map<unknown>>).get(rootId)?.set("layout", "right");
        if (items.length) added = addOutline(doc, rootId, items);
      }));
      return { mapId: row.id, title: row.title, projectId: row.projectId, rootId, added };
    }),
  );

  return server;
}
