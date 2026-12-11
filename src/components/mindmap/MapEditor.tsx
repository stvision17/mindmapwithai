"use client";

import "@xyflow/react/dist/base.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import Link from "next/link";
import * as Y from "yjs";
import {
  Background,
  BackgroundVariant,
  NodeToolbar as FlowNodeToolbar,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeTypes,
  type NodeTypes,
} from "@xyflow/react";
import {
  ArrowLeft,
  CircleHelp,
  CloudCheck,
  CloudOff,
  Eye,
  History,
  LoaderCircle,
  Maximize,
  MessageCircle,
  Plus,
  Redo2,
  Sparkles,
  SquareDashedMousePointer,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
  Clock,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { branchAiOffMessage, featureOffMessage, type Features } from "@/lib/features";
import { useFeatures } from "@/lib/useFeatures";
import { AppError } from "@/server/errors";
import {
  addChild,
  addSibling,
  clearFlag,
  deleteNodes,
  deleteSubtree,
  getTree,
  moveNode,
  outdentNode,
  reorderSibling,
  updateNode,
  type LayoutKind,
  type NodeData,
  type TreeNode,
} from "@/lib/mindmap/doc";
import { effectiveLayout, layoutMap, shownLayout, type MapLayout, type Side } from "@/lib/mindmap/layouts";
import { resolveKey, type EditorCommand } from "@/lib/mindmap/keyboard";
import { endEditAction } from "@/lib/mindmap/editRules";
import { findInTree } from "@/lib/mindmap/outline";
import { NO_SELECTION, selectionReducer } from "@/lib/mindmap/selection";
import { useCollabDoc, type CollabDoc, type CollabStatus } from "./useCollabDoc";
import { MindNode, type MindFlowNode } from "./MindNode";
import { NodeToolbar, type Section } from "./NodeToolbar";
import { NodeMenu, type NodeMenuAction } from "./NodeMenu";
import { PresenceAvatars, RemoteCursors, usePresence, type RemotePeer } from "./Presence";
import { EditorActionsContext, type EditorActions } from "./editorContext";
import { BASE, colorVar, nodeWidth } from "./nodeVisuals";
import { NoAccess } from "./NoAccess";
import { CommentsPanel, type CommentItem } from "./CommentsPanel";
import { VersionsPanel } from "./VersionsPanel";
import { ExportMenu } from "./ExportMenu";
import { buildFlowEdges, buildFlowNodes, remoteMarks, type NodeCache } from "./flowNodes";
import { EDGE_TYPES as EDGE_COMPONENTS } from "./MindEdges";
import { AiPreviewDialog, MAX_BATCH, type AiApply, type AiKind, type AiTarget, type OrganizeApply } from "./AiPreviewDialog";
import { ShortcutHelp } from "./ShortcutHelp";
import { CreditChip } from "@/components/shell/CreditChip";
import { applyExpand, applyOrganize, applyReduce, applySplit, type CommentMove } from "@/lib/mindmap/aiApply";
import { canOrganizeNode, organizeBatchOrder } from "@/lib/mindmap/organizeTarget";

/** Transaction origin of this user's edits; the undo manager tracks only these. */
const LOCAL = "mindmap-local-edit";
const LONG_PRESS_MS = 480;
const DOUBLE_TAP_MS = 350;
const NODE_TYPES: NodeTypes = { mind: MindNode };
const EDGE_TYPES: EdgeTypes = EDGE_COMPONENTS;
const noop = () => {};
const FIT = { padding: 0.15, maxZoom: 1, minZoom: 0.35 };
const TOAST_MS = 2600;
const NEEDS_CHILDREN = "하위 가지가 있어야 해요";
const NO_LAYOUT: MapLayout = { positions: {}, edges: [], spines: [], grow: {} };
const EDGE_POS: Record<Side, Position> = { left: Position.Left, right: Position.Right, top: Position.Top, bottom: Position.Bottom };

export interface MapEditorProps {
  mapId: string;
  title: string;
  projectName: string;
  backHref: string;
  initialReadOnly: boolean;
  me: { id: string; nickname: string; username: string };
  /** Project owner or admin: may delete anyone's comment. */
  canModerate: boolean;
  /** Site admin: the credit chip's popover links to the admin AI page. */
  isAdmin?: boolean;
  /**
   * Inside another page (the meeting page's map pane): no back link or title, fills its container, and canvas
   * shortcuts only while focus is inside the canvas (never from the page around it). Toolbar and collab unchanged.
   */
  embedded?: boolean;
  /**
   * The user's own paid bundles (from the server page). Absent: fetched from /api/account/features. Branch AI
   * is billed to the acting user, so the AI buttons follow these on every map (a meeting map too).
   */
  features?: Features | null;
}

export function MapEditor(props: MapEditorProps) {
  const collab = useCollabDoc(props.mapId, props.initialReadOnly);
  if (collab.status === "noAccess") return <NoAccess />;
  return (
    <ReactFlowProvider>
      <Editor {...props} collab={collab} />
    </ReactFlowProvider>
  );
}

// ---------------------------------------------------------------- model helpers

type Info = {
  node: TreeNode;
  parentId: string | null;
  depth: number;
  hue: string;
  /** All descendants (shown on a collapsed node). */
  descendants: number;
};

function readTree(doc: Y.Doc): TreeNode | null {
  try {
    return getTree(doc); // throws until the first sync brings meta.rootId
  } catch {
    return null;
  }
}

function buildIndex(tree: TreeNode | null): Map<string, Info> {
  const index = new Map<string, Info>();
  if (!tree) return index;
  const walk = (n: TreeNode, parentId: string | null, depth: number, hue: string): number => {
    const info: Info = { node: n, parentId, depth, hue, descendants: 0 };
    index.set(n.id, info);
    n.children.forEach((c, i) => {
      const own = colorVar(c.color);
      const h = own ?? (depth === 0 ? `var(--branch-${(i % 6) + 1})` : hue);
      info.descendants += 1 + walk(c, n.id, depth + 1, h);
    });
    return info.descendants;
  };
  walk(tree, null, 0, colorVar(tree.color) ?? "var(--primary)");
  return index;
}

/** Re-renders whenever the shared document changes (local or remote). */
function useDocVersion(doc: Y.Doc): number {
  const [v, setV] = useState(0);
  useEffect(() => {
    const nodes = doc.getMap("nodes");
    const meta = doc.getMap("meta");
    const bump = () => setV((x) => x + 1);
    nodes.observeDeep(bump);
    meta.observe(bump);
    bump();
    return () => {
      nodes.unobserveDeep(bump);
      meta.unobserve(bump);
    };
  }, [doc]);
  return v;
}

/** Root font size relative to 16px, re-read once web fonts load. */
function readTypeScale(): number {
  if (typeof document === "undefined") return 1;
  return (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16;
}

function useTypeScale(): { scale: number; fontsTick: number } {
  const [s, setS] = useState(() => ({ scale: readTypeScale(), fontsTick: 0 }));
  useEffect(() => {
    let alive = true;
    const bump = () => alive && setS((p) => ({ scale: readTypeScale(), fontsTick: p.fontsTick + 1 }));
    // Web fonts load lazily per glyph range; re-measure whenever more of them arrive.
    void document.fonts?.ready.then(bump);
    document.fonts?.addEventListener("loadingdone", bump);
    return () => {
      alive = false;
      document.fonts?.removeEventListener("loadingdone", bump);
    };
  }, []);
  return s;
}

type Gesture = {
  kind: "mouse" | "touch";
  id: string;
  pointerId: number;
  x0: number;
  y0: number;
  armed: boolean;
  active: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

type DragState = { id: string; subtree: Set<string>; dx: number; dy: number; target: string | null };

/** Shift+drag on empty canvas: the selection box, in client pixels. */
type BoxState = {
  pointerId: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Ctrl/⌘ held too: add to the current selection instead of replacing it. */
  add: boolean;
  /** The canvas's client offset when the box started (to draw it inside the canvas). */
  ox: number;
  oy: number;
};

// ---------------------------------------------------------------- editor

const RECENT_KEY = "mindmap.recentEdits";

function Editor({ mapId, title, projectName, backHref, me, canModerate, isAdmin = false, embedded = false, features: givenFeatures, collab }: MapEditorProps & { collab: CollabDoc }) {
  const { doc, status, readOnly, awareness, unsynced } = collab;
  const features = useFeatures(givenFeatures);
  const editable = !readOnly;
  const rf = useReactFlow<MindFlowNode>();
  const wrapRef = useRef<HTMLDivElement>(null);

  const version = useDocVersion(doc);
  const { scale, fontsTick } = useTypeScale();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tree = useMemo(() => readTree(doc), [doc, version]);
  const index = useMemo(() => buildIndex(tree), [tree]);
  const rootId = tree?.id ?? null;

  const widths = useMemo(() => {
    void fontsTick;
    const w = new Map<string, number>();
    for (const [id, info] of index) w.set(id, nodeWidth(info.node, info.depth, scale));
    return w;
  }, [index, scale, fontsTick]);

  // Top-left boxes (the root's at 0,0), edges and spines from the region layout engine. Each
  // branch is drawn in its own shape (its `layout`, else its nearest ancestor's).
  const layout = useMemo<MapLayout>(() => {
    if (!tree) return NO_LAYOUT;
    return layoutMap(tree, {
      nodeWidth: (n) => widths.get(n.id) ?? BASE.minWidth * scale,
      nodeHeight: BASE.height * scale,
      rootHeight: BASE.rootHeight * scale,
      hGap: BASE.hGap * scale,
      vGap: BASE.vGap * scale,
    });
  }, [tree, widths, scale]);
  const positions = layout.positions;

  // ---- selection, editing, menus
  // `setSelectedId` keeps its old single-select meaning (a value or an updater); the object
  // actions add multi-select. A reducer, so the dispatcher is stable for every callback.
  const [selection, setSelectedId] = useReducer(selectionReducer, NO_SELECTION);
  // 선택 모드 (touch): taps toggle nodes in the selection instead of selecting one.
  const [selectMode, setSelectMode] = useState(false);
  const [box, setBox] = useState<BoxState | null>(null);
  const [editing, setEditing] = useState<{ id: string; fresh: boolean } | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  // Bumped by the menu's 꾸미기/링크/디자인 적용 방식: reopens the toolbar with that section showing.
  const [decor, setDecor] = useState<{ id: string; nonce: number; section: Section } | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [pressing, setPressing] = useState<string | null>(null);
  const [pointerKind, setPointerKind] = useState<"mouse" | "touch">("mouse");
  // AI preview dialog (editors only); while it is open the canvas shortcuts are off.
  // `ready`: opened by a key, so it waits for Enter / 「실행」 before calling (no credit spent).
  // `targets` (W on several nodes): one 정리하기 call per node, one combined preview.
  const [ai, setAi] = useState<{
    kind: AiKind;
    nodeId?: string;
    ready?: boolean;
    targets?: AiTarget[];
    skipped?: number;
    over?: number;
  } | null>(null);
  const [help, setHelp] = useState(false);
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null);
  const showToast = useCallback((text: string) => setToast((t) => ({ text, n: (t?.n ?? 0) + 1 })), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(t);
  }, [toast]);

  const selIds = useMemo(() => {
    const out = new Set<string>();
    for (const id of selection.ids) if (positions[id]) out.add(id);
    return out;
  }, [selection.ids, positions]);
  // If the primary disappears (undo, a peer's delete) while others stay selected, the last
  // remaining one takes over, so the selection is never outlined without a primary. The
  // effect makes the stored selection match, so updaters and a redo never see a ghost id.
  useEffect(() => {
    if (tree) setSelectedId({ keep: positions });
  }, [tree, positions]);
  const sel =
    selection.primary && positions[selection.primary] ? selection.primary : ([...selIds].pop() ?? null);
  const multi = selIds.size > 1;
  const edit = editable && editing && positions[editing.id] ? editing : null;
  const menuFor = menu && index.has(menu.id) ? menu : null;

  // ---- comments & version panels
  const [panel, setPanel] = useState<"comments" | "versions" | null>(null);
  // Bumped by the C shortcut / menu 댓글: the comments panel focuses its input.
  const [commentFocus, setCommentFocus] = useState(0);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [commentsLoaded, setCommentsLoaded] = useState(false);
  const [commentsTick, setCommentsTick] = useState(0);
  const refreshComments = useCallback(() => setCommentsTick((t) => t + 1), []);
  useEffect(() => {
    let alive = true;
    fetch(`/api/comments?mapId=${encodeURIComponent(mapId)}`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok || !alive) return;
        const body = (await res.json()) as { comments: CommentItem[] };
        if (!alive) return;
        setComments(body.comments);
        setCommentsLoaded(true);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [mapId, commentsTick]);
  const commentCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of comments) if (!c.resolvedAt) m.set(c.nodeId, (m.get(c.nodeId) ?? 0) + 1);
    return m;
  }, [comments]);

  // ---- recent-edit highlight (off by default, remembered per browser)
  const [recentOn, setRecentOn] = useState(false);
  const [recentNow, setRecentNow] = useState(() => Date.now());
  const [people, setPeople] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    try {
      if (localStorage.getItem(RECENT_KEY) === "1") setRecentOn(true);
    } catch {}
  }, []);
  const toggleRecent = () => {
    const next = !recentOn;
    setRecentOn(next);
    try {
      localStorage.setItem(RECENT_KEY, next ? "1" : "0");
    } catch {}
  };
  // While on: fetch nicknames and keep "n분 전" fresh once a minute.
  useEffect(() => {
    if (!recentOn) return;
    let alive = true;
    const load = () => {
      setRecentNow(Date.now());
      fetch(`/api/maps/${encodeURIComponent(mapId)}/people`, { cache: "no-store" })
        .then(async (res) => {
          if (!res.ok || !alive) return;
          const body = (await res.json()) as { people: { id: string; nickname: string }[] };
          if (alive) setPeople(new Map(body.people.map((p) => [p.id, p.nickname])));
        })
        .catch(() => {});
    };
    load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [recentOn, mapId]);
  const recent = useMemo(() => (recentOn ? { now: recentNow, people } : null), [recentOn, recentNow, people]);

  // ---- undo (only my own edits)
  // Lives as long as the document (one per page); not destroyed on effect cleanup so a
  // StrictMode remount keeps working.
  const [um] = useState(
    () => new Y.UndoManager(doc.getMap("nodes"), { trackedOrigins: new Set([LOCAL]), captureTimeout: 2 ** 31 }),
  );
  const [stacks, setStacks] = useState({ undo: false, redo: false });
  useEffect(() => {
    const sync = () => setStacks({ undo: um.undoStack.length > 0, redo: um.redoStack.length > 0 });
    um.on("stack-item-added", sync);
    um.on("stack-item-popped", sync);
    um.on("stack-cleared", sync);
    return () => {
      um.off("stack-item-added", sync);
      um.off("stack-item-popped", sync);
      um.off("stack-cleared", sync);
    };
  }, [um]);

  // ---- presence
  const peers = usePresence(awareness, { name: me.nickname, seed: me.username });
  useEffect(() => {
    awareness?.setLocalStateField("selectedNodeId", sel);
  }, [awareness, sel]);
  // Cursor-only awareness updates return the same Map, so nodes don't re-render for them.
  const selectionKey = JSON.stringify(peers.map((p) => [p.clientId, p.name, p.color, p.selectedNodeId]));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the selection signature, not on cursor moves
  const remoteByNode = useMemo(() => remoteMarks(peers, null), [selectionKey]);

  // Latest values for event handlers registered once.
  const aiOpen = !!ai;
  const live = useRef({ sel, selIds, selectMode, edit, index, positions, editable, um, rootId, drag, scale, menuFor, aiOpen, help, panel, pressing, features });
  useLayoutEffect(() => {
    live.current = { sel, selIds, selectMode, edit, index, positions, editable, um, rootId, drag, scale, menuFor, aiOpen, help, panel, pressing, features };
  });

  const focusCanvas = useCallback(() => wrapRef.current?.focus({ preventScroll: true }), []);

  /** Runs one undoable edit as this user. `merge` folds it into the previous undo step. */
  const run = useCallback(
    (fn: () => void, merge = false): boolean => {
      if (!live.current.editable) return false;
      if (!merge) live.current.um.stopCapturing();
      try {
        doc.transact(fn, LOCAL);
        return true;
      } catch (e) {
        if (!(e instanceof AppError)) console.error(e);
        return false;
      }
    },
    [doc],
  );

  const addChildTo = useCallback(
    (id: string) => {
      let created: string | null = null;
      run(() => {
        if (live.current.index.get(id)?.node.collapsed) updateNode(doc, id, { collapsed: false });
        created = addChild(doc, id, "");
      });
      if (created) {
        setSelectedId(created);
        setEditing({ id: created, fresh: true });
      }
    },
    [doc, run],
  );

  const addSiblingOf = useCallback(
    (id: string) => {
      if (id === live.current.rootId) return addChildTo(id);
      let created: string | null = null;
      run(() => {
        created = addSibling(doc, id, "");
      });
      if (created) {
        setSelectedId(created);
        setEditing({ id: created, fresh: true });
      }
    },
    [addChildTo, doc, run],
  );

  const removeNode = useCallback(
    (id: string) => {
      const { index: idx, rootId: root } = live.current;
      const info = idx.get(id);
      if (!info || id === root || !info.parentId) return;
      const siblings = idx.get(info.parentId)!.node.children;
      const i = siblings.findIndex((s) => s.id === id);
      const next = siblings[i + 1]?.id ?? siblings[i - 1]?.id ?? info.parentId;
      if (run(() => deleteSubtree(doc, id))) {
        live.current.um.stopCapturing();
        // Only move the selection if it was on the deleted node (a click-away may have moved it).
        setSelectedId((s) => (s === id || s === null ? next : s));
      }
    },
    [doc, run],
  );

  /**
   * Deletes every selected node (each with its subtree) as one undo step; the root stays.
   * The selection lands next to where the primary was.
   */
  const removeSelected = useCallback(() => {
    const { index: idx, selIds: ids, sel: primary } = live.current;
    let tops: string[] = [];
    if (!run(() => (tops = deleteNodes(doc, ids))) || !tops.length) return;
    live.current.um.stopCapturing();
    const gone = new Set(tops);
    // The deleted branch that held the primary, if any (the root survives everything).
    let top: string | null = null;
    for (let cur = primary; cur; cur = idx.get(cur)?.parentId ?? null) if (gone.has(cur)) top = cur;
    const keep = primary && !top ? primary : null;
    let next: string | null = keep;
    if (top) {
      const parentId = idx.get(top)?.parentId ?? null;
      const siblings = parentId ? idx.get(parentId)!.node.children : [];
      const i = siblings.findIndex((x) => x.id === top);
      next =
        siblings.slice(i + 1).find((x) => !gone.has(x.id))?.id ??
        siblings.slice(0, i).reverse().find((x) => !gone.has(x.id))?.id ??
        parentId;
    }
    setSelectedId(next);
  }, [doc, run]);

  /** Takes back a brand-new node (its creation is the newest undo step), leaving no undo step. */
  const takeBackFresh = useCallback((id: string, parentId: string | null) => {
    const u = live.current.um;
    if (u.undoStack.length) {
      u.undo();
      u.redoStack.pop();
      setStacks({ undo: u.undoStack.length > 0, redo: u.redoStack.length > 0 });
    }
    setSelectedId((s) => (s === id ? parentId : s));
  }, []);

  const patchNode = useCallback(
    (id: string, patch: Partial<Omit<NodeData, "id" | "parentId">>) => {
      run(() => updateNode(doc, id, patch));
      live.current.um.stopCapturing();
    },
    [doc, run],
  );

  const undo = useCallback(() => {
    if (!live.current.editable) return;
    live.current.um.stopCapturing();
    live.current.um.undo();
  }, []);
  const redo = useCallback(() => {
    if (!live.current.editable) return;
    live.current.um.stopCapturing();
    live.current.um.redo();
  }, []);

  const startEdit = useCallback((id: string) => {
    if (!live.current.editable) return;
    setSelectedId(id);
    setMenu(null);
    setEditing({ id, fresh: false });
  }, []);

  const navigate = useCallback((cmd: EditorCommand) => {
    const { sel: cur, positions: pos, rootId: root } = live.current;
    if (!cur) return root && setSelectedId(root);
    // Box centres: an arrow moves to the nearest node in its direction, whatever the map's shape.
    const center = (id: string) => ({ x: pos[id].x + pos[id].w / 2, y: pos[id].y + pos[id].h / 2 });
    const c = center(cur);
    let best: string | null = null;
    let bestScore = Infinity;
    for (const id of Object.keys(pos)) {
      if (id === cur) continue;
      const q = center(id);
      const dx = q.x - c.x;
      const dy = q.y - c.y;
      let score: number | null = null;
      if (cmd === "navRight" && dx > 1) score = dx + 2.5 * Math.abs(dy);
      if (cmd === "navLeft" && dx < -1) score = -dx + 2.5 * Math.abs(dy);
      if (cmd === "navDown" && dy > 1) score = dy + 2 * Math.abs(dx);
      if (cmd === "navUp" && dy < -1) score = -dy + 2 * Math.abs(dx);
      if (score !== null && score < bestScore) {
        bestScore = score;
        best = id;
      }
    }
    if (best) setSelectedId(best);
  }, []);

  const openComments = useCallback(
    (id: string) => {
      setSelectedId(id);
      setMenu(null);
      setPanel("comments");
      setCommentFocus((n) => n + 1);
      refreshComments();
    },
    [refreshComments],
  );

  /**
   * A click on 가지 늘리기 for a node whose text has 검색 would start a paid web search, so it
   * opens the ready state (which says it searches the web) like Q; other clicks call at once.
   * Mirrors the server's `wantsSearch`.
   */
  const paidSearch = useCallback(
    (kind: AiKind, id: string) => kind === "expand" && (live.current.index.get(id)?.node.text ?? "").includes("검색"),
    [],
  );

  /**
   * The paid-bundle refusal for a branch AI action (null = allowed): a 검색 expand needs `search`, the rest `ai`.
   * Every entry point (buttons, node menu, Q/W/E, the header menu) asks this before opening the dialog.
   */
  const aiOff = useCallback(
    (kind: AiKind, id?: string) => branchAiOffMessage(live.current.features, kind, id ? live.current.index.get(id)?.node.text : null),
    [],
  );

  /** Q/W/E: opens the AI preview in its ready state (the call waits for Enter / 「실행」). */
  const openAiReady = useCallback(
    (kind: "expand" | "organize" | "reduce", id: string) => {
      if (!live.current.editable) return showToast("보기 전용 맵에서는 AI를 쓸 수 없어요");
      const info = live.current.index.get(id);
      if (!info) return;
      const off = aiOff(kind, id);
      if (off) return showToast(off);
      // 정리하기 on long text splits it into sub-branches, so it needs no children (spec 2.6); on a meeting
      // map a short leaf organizes its parent with the transcript (Task 7c).
      const lookup = (x: string) => live.current.index.get(x);
      const canRun = kind === "expand" || info.node.children.length > 0 || (kind === "organize" && canOrganizeNode(lookup, id));
      if (!canRun) return showToast(NEEDS_CHILDREN);
      setSelectedId(id);
      setMenu(null);
      setAi({ kind, nodeId: id, ready: true });
    },
    [aiOff, showToast],
  );

  /**
   * W with several nodes selected: every selected node that 정리하기 can work on (long text, or
   * children) gets its own call, one after another (at most MAX_BATCH), in one preview. Short
   * childless nodes are skipped and the dialog says how many. The selection stays as it is.
   */
  const openOrganizeMany = useCallback(() => {
    const { index: idx, selIds: ids, editable: canEdit } = live.current;
    if (!canEdit) return showToast("보기 전용 맵에서는 AI를 쓸 수 없어요");
    const off = aiOff("organize");
    if (off) return showToast(off);
    // Long nodes first, so the MAX_BATCH cap never drops a long node for a short one; meeting leaves last.
    const { picked: usable, skipped } = organizeBatchOrder((x) => idx.get(x), ids);
    if (!usable.length) return showToast(NEEDS_CHILDREN);
    const over = Math.max(0, usable.length - MAX_BATCH);
    const picked = usable.slice(0, MAX_BATCH);
    setMenu(null);
    if (picked.length === 1 && !skipped && !over) return setAi({ kind: "organize", nodeId: picked[0].id, ready: true });
    setAi({ kind: "organize", ready: true, targets: picked.map((n) => ({ id: n.id, label: n.text })), skipped, over });
  }, [aiOff, showToast]);

  /**
   * Alt+up/down. Under a `both` root the children alternate right/left, so they swap within
   * their own side (±2); everywhere else it is the next sibling (±1).
   */
  const moveAmongSiblings = useCallback(
    (id: string, dir: -1 | 1) => {
      const { index: idx, rootId: root } = live.current;
      const info = idx.get(id);
      if (!info?.parentId) return;
      const parent = idx.get(info.parentId)?.node;
      const stride = parent && info.parentId === root && effectiveLayout(parent, true) === "both" ? 2 : 1;
      run(() => {
        reorderSibling(doc, id, dir * stride);
      });
      live.current.um.stopCapturing();
    },
    [doc, run],
  );

  const exec = useCallback(
    (cmd: EditorCommand) => {
      const { sel: cur, rootId: root } = live.current;
      const target = cur ?? root;
      if (!target) return;
      switch (cmd) {
        case "aiExpand":
          return openAiReady("expand", target);
        case "aiOrganize":
          if (live.current.selIds.size > 1) return openOrganizeMany();
          return openAiReady("organize", target);
        case "aiReduce":
          return openAiReady("reduce", target);
        case "comment":
          return openComments(target);
        case "help":
          return setHelp(true);
        case "clearSelection":
          if (live.current.panel) return setPanel(null);
          return setSelectedId(null);
        case "moveUp":
        case "moveDown":
          return cur && moveAmongSiblings(cur, cmd === "moveUp" ? -1 : 1);
        case "outdent":
          if (cur) {
            run(() => {
              outdentNode(doc, cur);
            });
            live.current.um.stopCapturing();
          }
          return;
        case "toggleCollapse": {
          const n = cur ? live.current.index.get(cur)?.node : undefined;
          if (!cur || !n || cur === root || n.children.length === 0) return;
          return patchNode(cur, { collapsed: !n.collapsed });
        }
        case "addChild":
          return addChildTo(target);
        case "addSibling":
          return addSiblingOf(target);
        case "delete":
          if (live.current.selIds.size > 1) return removeSelected();
          return cur && removeNode(cur);
        case "startEdit":
          return startEdit(target);
        case "undo":
          return undo();
        case "redo":
          return redo();
        case "navUp":
        case "navDown":
        case "navLeft":
        case "navRight":
          return navigate(cmd);
        default:
          return;
      }
    },
    [addChildTo, addSiblingOf, doc, moveAmongSiblings, navigate, openAiReady, openComments, openOrganizeMany, patchNode, redo, removeNode, removeSelected, run, startEdit, undo],
  );

  // ---- keyboard (select mode; the node text field handles edit mode itself)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || live.current.menuFor || live.current.aiOpen || live.current.help) return;
      const t = e.target as HTMLElement | null;
      if (t && t !== document.body && !wrapRef.current?.contains(t)) return;
      // embedded beside other content: keys typed on the page around the map are not map shortcuts
      if (embedded && !(t && wrapRef.current?.contains(t))) return;
      if (t?.closest("input, textarea, select, button, a, [contenteditable='true'], [role=menu]")) return;
      // No text field has focus here, so only a real composition counts: with the Korean IME
      // on, a plain letter arrives as key "Process" / keyCode 229 and must still be a shortcut
      // (resolveKey matches letters on `code`). The node's text field keeps the 229 check.
      const input = {
        key: e.key,
        code: e.code,
        isComposing: e.isComposing,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        repeat: e.repeat,
      };
      const cmd = resolveKey(input, "select");
      if (!cmd) {
        // A held shortcut does nothing more, but its repeats stay ours: otherwise a held
        // Shift+Tab moves focus off the canvas and a held Ctrl+E reaches the address bar.
        if (e.repeat && resolveKey({ ...input, repeat: false }, "select")) e.preventDefault();
        return;
      }
      e.preventDefault();
      exec(cmd);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [exec, embedded]);

  // ---- pointer gestures on nodes: tap/click select, double tap edit, long-press menu, drag to reparent
  const gesture = useRef<Gesture | null>(null);
  const lastPointer = useRef<"mouse" | "touch">("mouse");
  const suppressClickUntil = useRef(0);
  const lastTap = useRef<{ id: string; t: number } | null>(null);

  const subtreeOf = useCallback((id: string): Set<string> => {
    const out = new Set<string>();
    const walk = (n: TreeNode) => {
      out.add(n.id);
      n.children.forEach(walk);
    };
    const info = live.current.index.get(id);
    if (info) walk(info.node);
    return out;
  }, []);

  const hitTest = useCallback((x: number, y: number, skip: Set<string>): string | null => {
    for (const el of document.elementsFromPoint(x, y)) {
      const n = (el as HTMLElement).closest?.<HTMLElement>('[data-testid="mind-node"]');
      const id = n?.dataset.nodeId;
      if (id && !skip.has(id)) return id;
    }
    return null;
  }, []);

  const cancelGesture = useCallback(() => {
    const g = gesture.current;
    if (g?.timer) clearTimeout(g.timer);
    gesture.current = null;
    setPressing(null);
    setDrag(null);
  }, []);

  const tapNode = useCallback(
    (id: string) => {
      if (live.current.selectMode) {
        lastTap.current = null; // in 선택 모드 a tap only toggles (no double-tap edit)
        setSelectedId({ toggle: id });
        setMenu(null);
        focusCanvas();
        return;
      }
      const now = Date.now();
      const prev = lastTap.current;
      lastTap.current = { id, t: now };
      if (prev && prev.id === id && now - prev.t < DOUBLE_TAP_MS) {
        lastTap.current = null;
        startEdit(id);
        return;
      }
      setSelectedId(id);
      setMenu(null);
      focusCanvas(); // also ends an edit in progress elsewhere
    },
    [focusCanvas, startEdit],
  );

  useEffect(() => {
    const wrap = wrapRef.current;
    const move = (e: PointerEvent) => {
      const g = gesture.current;
      if (!g || e.pointerId !== g.pointerId) return;
      const dist = Math.hypot(e.clientX - g.x0, e.clientY - g.y0);
      const canDrag = live.current.editable && g.id !== live.current.rootId;
      if (g.kind === "touch" && !g.armed) {
        if (dist > 10) {
          // It's a pan (React Flow handles it); this is no longer a press on the node.
          if (g.timer) clearTimeout(g.timer);
          gesture.current = null;
        }
        return;
      }
      if (!g.active) {
        if (dist < (g.kind === "mouse" ? 5 : 8) || !canDrag) return;
        g.active = true;
        setMenu(null);
        setPressing(null);
      }
      const zoom = rf.getViewport().zoom;
      const subtree = live.current.drag?.subtree ?? subtreeOf(g.id);
      setDrag({
        id: g.id,
        subtree,
        dx: (e.clientX - g.x0) / zoom,
        dy: (e.clientY - g.y0) / zoom,
        target: hitTest(e.clientX, e.clientY, subtree),
      });
    };
    const up = (e: PointerEvent) => {
      const g = gesture.current;
      if (!g || e.pointerId !== g.pointerId) return;
      if (g.timer) clearTimeout(g.timer);
      gesture.current = null;
      setPressing(null);
      if (g.active) {
        const d = live.current.drag;
        const target = d ? hitTest(e.clientX, e.clientY, d.subtree) : null;
        setDrag(null);
        suppressClickUntil.current = Date.now() + 300;
        if (target && target !== live.current.index.get(g.id)?.parentId) {
          run(() => {
            if (live.current.index.get(target)?.node.collapsed) updateNode(doc, target, { collapsed: false });
            moveNode(doc, g.id, target, Number.MAX_SAFE_INTEGER);
          });
          live.current.um.stopCapturing();
        }
        setSelectedId(g.id);
        return;
      }
      if (g.kind === "touch") {
        suppressClickUntil.current = Date.now() + 400;
        if (g.armed) {
          setMenu({ id: g.id, x: e.clientX, y: e.clientY });
        } else {
          tapNode(g.id);
        }
      }
    };
    const down = (e: PointerEvent) => {
      // A second finger means pinch: whatever the first finger was doing on a node is off.
      const g = gesture.current;
      if (g && e.pointerId !== g.pointerId) cancelGesture();
    };
    // While a long-press is armed, the finger moves the node, not the canvas.
    const blockPan = (e: TouchEvent) => {
      const g = gesture.current;
      if (g?.kind === "touch" && g.armed && e.touches.length === 1) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancelGesture);
    window.addEventListener("pointerdown", down, true);
    wrap?.addEventListener("touchmove", blockPan, { capture: true, passive: false });
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancelGesture);
      window.removeEventListener("pointerdown", down, true);
      wrap?.removeEventListener("touchmove", blockPan, { capture: true });
    };
  }, [cancelGesture, doc, hitTest, rf, run, subtreeOf, tapNode]);

  // ---- Shift+drag on empty canvas: selection box (a plain drag still pans)
  const boxRef = useRef<BoxState | null>(null);
  const suppressPaneClickUntil = useRef(0);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const set = (b: BoxState | null) => {
      boxRef.current = b;
      setBox(b);
    };
    const down = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || e.button !== 0 || !e.shiftKey || !live.current.editable) return;
      const t = e.target as HTMLElement | null;
      if (!t?.closest(".react-flow__pane")) return;
      if (t.closest(".react-flow__node, .react-flow__panel, .react-flow__node-toolbar, button, a, input, textarea")) return;
      // Ours, not React Flow's: no pan (the compatibility mousedown is suppressed) and no text selection.
      e.preventDefault();
      e.stopPropagation();
      const r = wrap.getBoundingClientRect();
      set({ pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY, add: e.ctrlKey || e.metaKey, ox: r.left, oy: r.top });
    };
    const move = (e: PointerEvent) => {
      const b = boxRef.current;
      if (b && e.pointerId === b.pointerId) set({ ...b, x1: e.clientX, y1: e.clientY });
    };
    const up = (e: PointerEvent) => {
      const b = boxRef.current;
      if (!b || e.pointerId !== b.pointerId) return;
      set(null);
      const [l, r] = [Math.min(b.x0, e.clientX), Math.max(b.x0, e.clientX)];
      const [t, btm] = [Math.min(b.y0, e.clientY), Math.max(b.y0, e.clientY)];
      if (r - l < 4 && btm - t < 4) return; // a Shift+click: the pane click behaves as usual
      suppressPaneClickUntil.current = Date.now() + 300; // the click that ends the drag must not clear it
      const inside: string[] = [];
      wrap.querySelectorAll<HTMLElement>('[data-testid="mind-node"]').forEach((el) => {
        const n = el.getBoundingClientRect();
        const id = el.dataset.nodeId;
        if (id && n.left >= l && n.right <= r && n.top >= t && n.bottom <= btm) inside.push(id);
      });
      if (inside.length || !b.add) setSelectedId({ many: inside, add: b.add });
      setMenu(null);
      focusCanvas();
    };
    const cancel = () => set(null);
    wrap.addEventListener("pointerdown", down, true);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    return () => {
      wrap.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
  }, [focusCanvas]);

  const actions = useMemo<EditorActions>(
    () => ({
      nodePointerDown(e, id) {
        const kind = e.pointerType === "touch" ? "touch" : "mouse";
        lastPointer.current = kind;
        setPointerKind(kind);
        if ((e.target as HTMLElement).closest("button, a, textarea, input")) return;
        if (live.current.edit?.id === id) return;
        if (kind === "mouse") {
          if (e.button !== 0) return;
          e.preventDefault(); // no canvas pan and no text selection: this press belongs to the node
          if (e.ctrlKey || e.metaKey) return; // Ctrl/⌘+click toggles the node (in nodeClick), never drags
          gesture.current = { kind, id, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, armed: true, active: false, timer: null };
          return;
        }
        if (gesture.current) return;
        const g: Gesture = { kind, id, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, armed: false, active: false, timer: null };
        g.timer = setTimeout(() => {
          if (gesture.current !== g) return;
          g.armed = true;
          g.timer = null;
          setPressing(id);
          if (!live.current.selectMode) setSelectedId(id); // 선택 모드 keeps the picked set
          navigator.vibrate?.(12);
        }, LONG_PRESS_MS);
        gesture.current = g;
      },
      nodeClick(e, id) {
        e.stopPropagation();
        if (lastPointer.current === "touch" || Date.now() < suppressClickUntil.current) return;
        setSelectedId(e.ctrlKey || e.metaKey || live.current.selectMode ? { toggle: id } : id);
        setMenu(null);
        focusCanvas();
      },
      nodeDoubleClick(e, id) {
        e.stopPropagation();
        if (lastPointer.current === "touch" || e.ctrlKey || e.metaKey || live.current.selectMode) return;
        startEdit(id);
      },
      nodeContextMenu(e, id) {
        e.preventDefault();
        e.stopPropagation();
        if (lastPointer.current !== "mouse") return;
        setSelectedId(id);
        setMenu({ id, x: e.clientX, y: e.clientY });
      },
      // Enter and blur/click-away both end here. An empty node is a deleted node: a fresh one
      // is taken back (no undo step), an existing leaf is deleted (one undo step), and the
      // root or a node with children keeps its previous text.
      commitEdit(id, text) {
        const e = live.current.edit;
        setEditing(null);
        const info = live.current.index.get(id);
        const fresh = !!e?.fresh && e.id === id;
        if (info) {
          const act = endEditAction({
            text,
            previous: info.node.text,
            fresh,
            isRoot: id === live.current.rootId,
            hasChildren: info.node.children.length > 0,
          });
          if (act.kind === "removeFresh") takeBackFresh(id, info.parentId);
          else if (act.kind === "delete") removeNode(id);
          else if (act.kind === "write") run(() => updateNode(doc, id, { text: act.text }), fresh);
        }
        live.current.um.stopCapturing();
        focusCanvas();
      },
      cancelEdit(id) {
        const e = live.current.edit;
        setEditing(null);
        const info = live.current.index.get(id);
        // Escape on a brand-new node takes it back (no empty orphans), leaving no undo step.
        // On an existing node nothing was written, so its text simply stays as it was.
        if (e?.fresh && e.id === id && info) takeBackFresh(id, info.parentId);
        focusCanvas();
      },
      toggleChecked(id) {
        const n = live.current.index.get(id)?.node;
        if (n && n.checked !== null) patchNode(id, { checked: !n.checked });
      },
      toggleCollapse(id) {
        const n = live.current.index.get(id)?.node;
        if (n) patchNode(id, { collapsed: !n.collapsed });
      },
      openComments(id) {
        setSelectedId(id);
        setMenu(null);
        setPanel("comments");
        // Only C / the menu's 댓글 focus the comment box.
        setCommentFocus(0);
        refreshComments();
      },
      copyPath(path) {
        const write = navigator.clipboard?.writeText(path) ?? Promise.reject(new Error("no clipboard"));
        write.then(
          () => showToast("경로를 복사했어요"),
          () => showToast("경로를 복사하지 못했어요"),
        );
      },
    }),
    [doc, focusCanvas, patchNode, refreshComments, removeNode, run, showToast, startEdit, takeBackFresh],
  );

  // ---- cursor presence (mouse/pen only; a finger isn't a cursor)
  const lastCursor = useRef(0);
  const onPointerMove = (e: React.PointerEvent) => {
    if (!awareness || e.pointerType === "touch") return;
    const now = performance.now();
    if (now - lastCursor.current < 40) return;
    lastCursor.current = now;
    awareness.setLocalStateField("cursor", rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  };
  const onPointerLeave = () => awareness?.setLocalStateField("cursor", null);

  // ---- React Flow nodes & edges
  // Unchanged nodes keep their object identity, so React Flow and memo(MindNode) skip them.
  const [nodeCache] = useState<NodeCache>(() => new Map());
  const flowNodes = useMemo<MindFlowNode[]>(
    () =>
      buildFlowNodes(
        {
          positions,
          edges: layout.edges,
          grow: layout.grow,
          index,
          selectedId: sel,
          selectedIds: selIds,
          editingId: edit?.id ?? null,
          editable,
          remoteByNode,
          drag,
          pressingId: pressing,
          commentCounts,
          recent,
        },
        nodeCache,
      ),
    [positions, layout.edges, layout.grow, index, drag, sel, selIds, edit, editable, remoteByNode, pressing, commentCounts, recent, nodeCache],
  );

  // Edges only care which subtree is being dragged, not every pointer move.
  const dragSubtree = drag?.subtree ?? null;
  const edges = useMemo<Edge[]>(
    () => buildFlowEdges(layout.edges, index, scale, dragSubtree, { positions, spines: layout.spines }),
    [layout.edges, layout.spines, positions, index, scale, dragSubtree],
  );

  // ---- viewport: fit once on load, keep the selection in view
  useEffect(() => {
    if (!sel) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    type Box = { left: number; right: number; top: number; bottom: number };
    const outside = (r: Box, w: Box, m: number, bottom: number) =>
      r.left < w.left + m || r.right > w.right - m || r.top < w.top + m || r.bottom > bottom;
    const raf = requestAnimationFrame(() => {
      const wrap = wrapRef.current;
      const el = wrap?.querySelector(`[data-node-id="${CSS.escape(sel)}"]`);
      if (!wrap || !el) return;
      const w = wrap.getBoundingClientRect();
      /** Centres `r` (the node, or node plus bubble) in the canvas area above the bottom toolbar. */
      const pan = (n: Box, r: Box, bar: Box | undefined) => {
        const p = live.current.positions[sel];
        if (!p) return;
        const z = rf.getZoom();
        const dx = ((r.left + r.right) / 2 - (n.left + n.right) / 2) / z;
        const covered = bar ? w.bottom - Math.min(w.bottom, bar.top) : 0;
        const dy = ((r.top + r.bottom) / 2 - (n.top + n.bottom) / 2) / z + covered / 2 / z;
        void rf.setCenter(p.x + p.w / 2 + dx, p.y + p.h / 2 + dy, { zoom: z, duration: 220 });
      };
      const n = el.getBoundingClientRect();
      const m = 64;
      if (outside(n, w, m, w.bottom - m)) {
        pan(n, n, undefined);
        return;
      }
      // The node is in view but the full-text bubble of a cut-off branch may not be (or sit under the
      // bottom toolbar). Pan for it only after a double tap / long press could have started, and not
      // while one is under way, so the node does not move under the second tap.
      timer = setTimeout(() => {
        const cur = live.current;
        if (cur.sel !== sel || cur.drag || cur.pressing || cur.edit || cur.menuFor) return;
        const b = el.querySelector('[data-testid="node-full-text"]')?.getBoundingClientRect();
        if (!b) return;
        const n2 = el.getBoundingClientRect();
        const bar = wrap.querySelector(".react-flow__panel.bottom.center")?.getBoundingClientRect();
        const e = 8;
        const bottom = Math.min(w.bottom - e, bar ? bar.top - e : Infinity);
        if (!outside(b, w, e, bottom)) return;
        const r = { left: Math.min(n2.left, b.left), right: Math.max(n2.right, b.right), top: Math.min(n2.top, b.top), bottom: Math.max(n2.bottom, b.bottom) };
        pan(n2, r, bar);
      }, DOUBLE_TAP_MS + 50);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
    };
  }, [sel, edit?.id, rf]);

  const selInfo = sel ? index.get(sel) : undefined;
  // The shape the selected node is drawn in (its own layout, else the nearest ancestor's).
  const selShape = useMemo<LayoutKind | undefined>(() => {
    if (!sel || !index.has(sel)) return undefined;
    const chain: NodeData[] = [];
    for (let id: string | null = sel; id; id = index.get(id)?.parentId ?? null) {
      const info = index.get(id);
      if (!info) break;
      chain.push(info.node);
    }
    return shownLayout(chain);
  }, [sel, index]);
  const showTools = editable && !!sel && !edit && !drag && !menuFor && !ai && !help && !box;
  // Several nodes selected: a count bar with 삭제 replaces the node toolbar.
  const showMulti = showTools && multi;
  // 자식 추가 sits where the children grow.
  const plusSide = EDGE_POS[(sel && layout.grow[sel]) || "right"];

  const jumpToNode = useCallback(
    (id: string) => {
      const p = live.current.positions[id];
      if (!p) return;
      setSelectedId(id);
      void rf.setCenter(p.x + p.w / 2, p.y + p.h / 2, { zoom: Math.max(rf.getZoom(), 0.8), duration: 250 });
    },
    [rf],
  );
  const nodeLabel = useCallback((id: string) => index.get(id)?.node.text ?? null, [index]);

  const onMenuAction = (a: NodeMenuAction) => {
    const id = menuFor?.id;
    setMenu(null);
    if (!id) return;
    if (a === "comment") openComments(id);
    else if (a === "addChild") addChildTo(id);
    else if (a === "addSibling") addSiblingOf(id);
    else if (a === "delete") removeNode(id);
    else if (a === "aiExpand" || a === "aiOrganize" || a === "aiReduce") {
      setSelectedId(id);
      const kind = a === "aiExpand" ? "expand" : a === "aiOrganize" ? "organize" : "reduce";
      const off = aiOff(kind, id);
      if (off) showToast(off);
      else if (editable) setAi({ kind, nodeId: id, ready: paidSearch(kind, id) });
    }
    else if (a === "decorate" || a === "link" || a === "layout") {
      setSelectedId(id);
      setDecor((d) => ({ id, nonce: (d?.nonce ?? 0) + 1, section: a === "decorate" ? "color" : a }));
    }
  };

  /** One node's 정리하기 result: tidied children, or long text split into branches. */
  const applyOrganizePart = (nodeId: string, a: OrganizeApply) => {
    if (a.kind === "split") applySplit(doc, nodeId, a);
    else applyOrganize(doc, nodeId, a.items);
  };

  /** Applies a confirmed AI result as one undoable edit of this user. */
  const applyAi = (picked: string, a: AiApply) => {
    let moves: CommentMove[] = [];
    // a meeting-map W on a short leaf answers for the leaf's parent (Task 7c): apply there
    const nodeId = (a.kind === "organize" || a.kind === "split") && a.targetId ? a.targetId : picked;
    // the target was deleted meanwhile (a peer, or the AI refresh): nothing to apply, nothing to select
    if ((a.kind === "organize" || a.kind === "split") && !findInTree(getTree(doc), nodeId)) return showToast("정리할 가지가 지워졌어요");
    const ok = run(() => {
      if (a.kind === "expand") {
        if (live.current.index.get(nodeId)?.node.collapsed) updateNode(doc, nodeId, { collapsed: false });
        applyExpand(doc, nodeId, a.ideas);
      } else if (a.kind === "organize" || a.kind === "split") {
        applyOrganizePart(nodeId, a);
      } else if (a.kind === "batch") {
        // Several nodes, one transaction (one undo step). A node a peer deleted meanwhile is
        // skipped; the others still apply.
        for (const part of a.parts) {
          if (!findInTree(getTree(doc), part.nodeId)) continue;
          applyOrganizePart(part.nodeId, part.apply);
        }
      } else {
        moves = applyReduce(doc, nodeId, a.items);
      }
    });
    live.current.um.stopCapturing();
    if (ok && a.kind !== "batch") setSelectedId(nodeId); // a batch keeps the multi-selection
    // 가지 줄이기: the merged-away nodes' comments follow their survivor. Not undone by Ctrl+Z
    // (comments live on the server, the undo stack only covers the map).
    if (ok && moves.length) {
      fetch("/api/comments/move", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mapId, moves }),
      })
        .then((res) => {
          if (!res.ok) showToast("지워진 노드의 댓글을 옮기지 못했어요");
        })
        .catch(() => showToast("지워진 노드의 댓글을 옮기지 못했어요"))
        .finally(refreshComments);
    }
  };

  const body = (
    <>
      <header
        className={cn(
          "z-30 flex shrink-0 items-center gap-2 border-b border-border bg-background/90 px-2 backdrop-blur-md sm:gap-3",
          embedded ? "h-14 overflow-x-auto sm:px-2" : "h-16 sm:px-4",
        )}
      >
        {embedded ? (
          <div className="min-w-0 flex-1" />
        ) : (
          <>
            <Link
              href={backHref}
              aria-label="목록으로"
              className="grid size-11 shrink-0 place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ArrowLeft aria-hidden className="size-5" />
            </Link>
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-base leading-tight sm:text-lg">{title}</h1>
              <p className="truncate text-xs text-muted-foreground">{projectName}</p>
            </div>
          </>
        )}
        {/* the app top bar's credit chip; embedded (meeting page) already sits under that bar */}
        {/* hidden on phones: this header has no scroll and the chip would push the editor buttons off-screen */}
        {!embedded && (
          <div className="hidden shrink-0 sm:block">
            <CreditChip isAdmin={isAdmin} compactBelow="xl" />
          </div>
        )}
        <PresenceAvatars peers={peers} />
        <StatusBadge status={status} unsynced={unsynced} readOnly={readOnly} />
        {readOnly && (
          <span className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-secondary px-3 text-sm font-semibold text-secondary-foreground">
            <Eye aria-hidden className="size-4" />
            보기 전용
          </span>
        )}
        <div className="flex shrink-0 items-center">
          <IconButton
            label="댓글"
            onClick={() => {
              // Only C / the menu's 댓글 focus the comment box; the header button leaves focus alone.
              setCommentFocus(0);
              setPanel((p) => (p === "comments" ? null : "comments"));
            }}
          >
            <MessageCircle aria-hidden className="size-5" />
          </IconButton>
          <IconButton label="버전 기록" onClick={() => setPanel((p) => (p === "versions" ? null : "versions"))}>
            <History aria-hidden className="size-5" />
          </IconButton>
          <ExportMenu mapId={mapId} title={title} />
          {editable && (
            <MapAiMenu
              offMessage={featureOffMessage(features, "ai")}
              onPick={(kind) => {
                const off = aiOff(kind);
                if (off) showToast(off);
                else setAi({ kind });
              }}
            />
          )}
          <button
            type="button"
            aria-label="최근 수정"
            title="최근 수정 — 3일 안에 고친 노드를 표시 (보라: AI, 주황: 사람)"
            aria-pressed={recentOn}
            onClick={toggleRecent}
            className="grid size-11 cursor-pointer place-items-center rounded-control text-foreground transition-colors hover:bg-accent aria-pressed:bg-primary-soft aria-pressed:text-primary-soft-foreground"
          >
            <Clock aria-hidden className="size-5" />
          </button>
          {editable && (
            <button
              type="button"
              aria-label="선택 모드"
              title="선택 모드 — 탭해서 여러 노드 고르기"
              aria-pressed={selectMode}
              onClick={() => {
                setSelectMode((m) => !m);
                focusCanvas();
              }}
              className="grid size-11 cursor-pointer place-items-center rounded-control text-foreground transition-colors hover:bg-accent aria-pressed:bg-primary-soft aria-pressed:text-primary-soft-foreground"
            >
              <SquareDashedMousePointer aria-hidden className="size-5" />
            </button>
          )}
          <IconButton label="단축키 도움말" onClick={() => setHelp(true)}>
            <CircleHelp aria-hidden className="size-5" />
          </IconButton>
        </div>
        {editable && (
          <div className="flex shrink-0 items-center">
            <IconButton label="실행 취소" onClick={undo} disabled={!stacks.undo}>
              <Undo2 aria-hidden className="size-5" />
            </IconButton>
            <IconButton label="다시 실행" onClick={redo} disabled={!stacks.redo}>
              <Redo2 aria-hidden className="size-5" />
            </IconButton>
          </div>
        )}
      </header>

      <div
        ref={wrapRef}
        tabIndex={-1}
        aria-label="마인드맵 캔버스"
        role="application"
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        className="mind-canvas relative min-h-0 flex-1 bg-background outline-none"
      >
        {!tree ? (
          <div className="grid h-full place-items-center text-muted-foreground">
            <span className="inline-flex items-center gap-2 text-sm">
              <LoaderCircle aria-hidden className="size-5 animate-spin" />
              {status === "offline" ? "연결을 기다리는 중…" : "맵을 불러오는 중…"}
            </span>
          </div>
        ) : (
          <ReactFlow<MindFlowNode>
            nodes={flowNodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            nodesDraggable={false}
            nodesConnectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            zoomOnDoubleClick={false}
            zoomOnPinch
            zoomOnScroll
            panOnDrag
            deleteKeyCode={null}
            selectionKeyCode={null}
            multiSelectionKeyCode={null}
            zoomActivationKeyCode={null}
            panActivationKeyCode={null}
            disableKeyboardA11y
            minZoom={0.2}
            maxZoom={2.5}
            attributionPosition="bottom-left"
            fitView
            fitViewOptions={FIT}
            // Any node handler makes React Flow give nodes pointer events; ours live in MindNode.
            onNodeClick={noop}
            onPaneClick={() => {
              if (Date.now() < suppressPaneClickUntil.current) return;
              // In 선택 모드 a stray tap on the canvas keeps the picked set (Esc or 「선택 해제」 clears it).
              if (!live.current.selectMode) setSelectedId(null);
              setMenu(null);
              focusCanvas();
            }}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1.6} color="var(--input)" />
            {selectMode && (
              <Panel position="top-center" className="!mt-3 pointer-events-none">
                <p className="rounded-full bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground shadow-card">
                  선택 모드 — 노드를 탭해서 고르고 빼요
                </p>
              </Panel>
            )}
            <RemoteCursors peers={peers} />

            {showTools && !multi && sel && (
              <FlowNodeToolbar
                nodeId={sel}
                isVisible
                position={plusSide}
                offset={selInfo && selInfo.descendants > 0 && sel !== rootId ? 30 : 14}
                className="nodrag nopan"
              >
                <button
                  type="button"
                  aria-label="자식 추가"
                  title="자식 추가 (Space)"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => addChildTo(sel)}
                  className="grid size-12 cursor-pointer place-items-center rounded-full bg-primary text-primary-foreground shadow-raised transition-transform duration-150 hover:scale-105 active:scale-95"
                >
                  <Plus aria-hidden className="size-6" strokeWidth={2.6} />
                </button>
              </FlowNodeToolbar>
            )}

            <Panel position="bottom-right" className="!m-3 sm:!m-4">
              <ZoomControls />
            </Panel>
            {showMulti ? (
              <Panel position="bottom-center" className="!mb-3 sm:!mb-4">
                <MultiSelectBar
                  count={selIds.size}
                  onDelete={removeSelected}
                  onClear={() => {
                    setSelectedId(null);
                    focusCanvas();
                  }}
                />
              </Panel>
            ) : showTools && sel && selInfo ? (
              <Panel position="bottom-center" className="!mb-3 sm:!mb-4">
                <NodeToolbar
                  key={`${sel}:${decor?.id === sel ? decor.nonce : 0}`}
                  node={selInfo.node}
                  mapId={mapId}
                  isRoot={sel === rootId}
                  initialSection={decor?.id === sel ? decor.section : null}
                  onPatch={(p) => patchNode(sel, p)}
                  onDelete={() => removeNode(sel)}
                  onAi={(kind) => {
                    const off = aiOff(kind, sel);
                    if (off) showToast(off);
                    else setAi({ kind, nodeId: sel, ready: paidSearch(kind, sel) });
                  }}
                  aiOff={{
                    expand: branchAiOffMessage(features, "expand", selInfo.node.text),
                    organize: branchAiOffMessage(features, "organize"),
                    reduce: branchAiOffMessage(features, "reduce"),
                  }}
                  hasChildren={selInfo.node.children.length > 0}
                  canOrganize={canOrganizeNode((x) => index.get(x), sel)}
                  layout={selShape}
                  onConfirmFlag={() => {
                    run(() => clearFlag(doc, sel));
                    live.current.um.stopCapturing();
                  }}
                />
              </Panel>
            ) : (
              editable &&
              pointerKind === "mouse" && (
                <Panel position="bottom-center" className="!mb-4 max-md:hidden">
                  <p className="rounded-full border border-border bg-card/90 px-3 py-1.5 text-xs text-muted-foreground shadow-card backdrop-blur">
                    <Kbd>Space</Kbd> 자식 · <Kbd>Tab</Kbd> 형제 · <Kbd>Enter</Kbd> 고치기 · <Kbd>Del</Kbd> 지우기 · <Kbd>?</Kbd> 단축키
                  </p>
                </Panel>
              )
            )}
          </ReactFlow>
        )}
        {box && (
          <div
            aria-hidden
            data-testid="selection-box"
            className="pointer-events-none absolute z-40 rounded-sm border-[1.5px] border-dashed border-primary bg-primary/10"
            style={{
              left: Math.min(box.x0, box.x1) - box.ox,
              top: Math.min(box.y0, box.y1) - box.oy,
              width: Math.abs(box.x1 - box.x0),
              height: Math.abs(box.y1 - box.y0),
            }}
          />
        )}
      </div>

      {menuFor && (
        <NodeMenu
          x={menuFor.x}
          y={menuFor.y}
          isRoot={menuFor.id === rootId}
          hasChildren={(index.get(menuFor.id)?.node.children.length ?? 0) > 0}
          canOrganize={canOrganizeNode((x) => index.get(x), menuFor.id)}
          editable={editable}
          aiOff={{
            aiExpand: branchAiOffMessage(features, "expand", index.get(menuFor.id)?.node.text),
            aiOrganize: branchAiOffMessage(features, "organize"),
            aiReduce: branchAiOffMessage(features, "reduce"),
          }}
          onAction={onMenuAction}
          onClose={() => setMenu(null)}
        />
      )}
      {panel === "comments" && (
        <CommentsPanel
          mapId={mapId}
          comments={comments}
          loaded={commentsLoaded}
          targetId={sel}
          nodeLabel={nodeLabel}
          meId={me.id}
          canEdit={editable}
          canModerate={canModerate}
          onJump={jumpToNode}
          onChanged={refreshComments}
          onClose={() => {
            setPanel(null);
            focusCanvas();
          }}
          focusComposer={commentFocus}
        />
      )}
      {panel === "versions" && <VersionsPanel mapId={mapId} canEdit={editable} onClose={() => setPanel(null)} />}
      {ai && editable && (
        <AiPreviewDialog
          kind={ai.kind}
          mapId={mapId}
          nodeId={ai.nodeId}
          nodeLabel={ai.nodeId ? (index.get(ai.nodeId)?.node.text ?? "") : undefined}
          mapTitle={title}
          labelOf={(id) => index.get(id)?.node.text}
          ready={ai.ready}
          targets={ai.targets}
          skipped={ai.skipped}
          over={ai.over}
          onApply={(a) => {
            const nodeId = ai.nodeId ?? (a.kind === "batch" ? a.parts[0]?.nodeId : undefined);
            setAi(null);
            if (nodeId) applyAi(nodeId, a);
            focusCanvas();
          }}
          onClose={() => {
            setAi(null);
            focusCanvas();
          }}
        />
      )}
      {help && (
        <ShortcutHelp
          onClose={() => {
            setHelp(false);
            focusCanvas();
          }}
        />
      )}
      {toast && (
        <div
          key={toast.n}
          role="status"
          data-testid="editor-toast"
          className="pointer-events-none fixed inset-x-0 top-20 z-50 flex justify-center px-4"
        >
          <p className="animate-in rounded-full bg-foreground px-4 py-2 text-sm font-semibold text-background shadow-raised duration-150 fade-in slide-in-from-top-2">
            {toast.text}
          </p>
        </div>
      )}
    </>
  );

  return (
    <EditorActionsContext.Provider value={actions}>
      {embedded ? (
        <div data-testid="embedded-map" className="flex h-full min-h-0 flex-col overflow-hidden">
          {body}
        </div>
      ) : (
        body
      )}
    </EditorActionsContext.Provider>
  );
}

// ---------------------------------------------------------------- chrome

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border border-border bg-muted px-1 py-px font-sans text-[0.6875rem] font-semibold text-foreground">
      {children}
    </kbd>
  );
}

/** Shown instead of the node toolbar while several nodes are selected. */
function MultiSelectBar({ count, onDelete, onClear }: { count: number; onDelete: () => void; onClear: () => void }) {
  const btn = "grid size-11 shrink-0 cursor-pointer place-items-center rounded-control transition-colors duration-150";
  return (
    <div
      role="toolbar"
      aria-label="여러 노드 선택"
      onPointerDown={(e) => e.stopPropagation()}
      className="nodrag nopan flex items-center gap-1 rounded-2xl border border-border bg-popover p-1 pl-4 text-popover-foreground shadow-raised"
    >
      <span data-testid="selection-count" className="pr-1 text-[0.9375rem] font-semibold whitespace-nowrap">
        {count}개 선택
      </span>
      <span aria-hidden className="mx-0.5 h-6 w-px shrink-0 bg-border" />
      <button
        type="button"
        title="선택한 노드 삭제 (Delete)"
        aria-label="선택한 노드 삭제"
        onClick={onDelete}
        className={cn(btn, "text-destructive hover:bg-destructive-soft")}
      >
        <Trash2 aria-hidden className="size-[1.125rem]" />
      </button>
      <button type="button" title="선택 해제 (Esc)" aria-label="선택 해제" onClick={onClear} className={cn(btn, "text-foreground hover:bg-accent")}>
        <X aria-hidden className="size-[1.125rem]" />
      </button>
    </div>
  );
}

function IconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="grid size-11 cursor-pointer place-items-center rounded-control text-foreground transition-colors hover:bg-accent disabled:cursor-default disabled:text-muted-foreground disabled:opacity-50 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

/** Header menu for whole-map AI: 요약 and 문서화. `offMessage`: the user lacks `ai` (items shown off, with why). */
function MapAiMenu({ onPick, offMessage }: { onPick: (kind: "summarize" | "document") => void; offMessage?: string | null }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, [open]);
  const pick = (k: "summarize" | "document") => {
    setOpen(false);
    onPick(k);
  };
  const item =
    "flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-lg px-3 text-left text-[0.9375rem] font-medium outline-none hover:bg-accent focus-visible:bg-accent";
  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        aria-label="AI 정리"
        title="AI 정리"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="grid size-11 cursor-pointer place-items-center rounded-control text-primary transition-colors hover:bg-accent aria-expanded:bg-primary-soft"
      >
        <Sparkles aria-hidden className="size-5" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="AI 정리"
          className="absolute top-12 right-0 z-50 w-52 animate-in rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-raised duration-150 fade-in zoom-in-95"
        >
          <button type="button" role="menuitem" aria-disabled={!!offMessage || undefined} title={offMessage ?? undefined} className={cn(item, offMessage && "text-muted-foreground opacity-60")} onClick={() => pick("summarize")}>
            맵 요약
          </button>
          <button type="button" role="menuitem" aria-disabled={!!offMessage || undefined} title={offMessage ?? undefined} className={cn(item, offMessage && "text-muted-foreground opacity-60")} onClick={() => pick("document")}>
            문서로 만들기
          </button>
          {offMessage && (
            <p data-testid="map-ai-off" className="px-3 pt-1 pb-1.5 text-xs text-muted-foreground">
              {offMessage}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function ZoomControls() {
  const rf = useReactFlow();
  const btn =
    "grid size-11 cursor-pointer place-items-center text-foreground transition-colors hover:bg-accent first:rounded-t-[inherit] last:rounded-b-[inherit]";
  return (
    <div role="group" aria-label="화면 크기" className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card shadow-card">
      <button type="button" aria-label="확대" title="확대" className={btn} onClick={() => void rf.zoomIn({ duration: 150 })}>
        <ZoomIn aria-hidden className="size-5" />
      </button>
      <button type="button" aria-label="축소" title="축소" className={btn} onClick={() => void rf.zoomOut({ duration: 150 })}>
        <ZoomOut aria-hidden className="size-5" />
      </button>
      <button
        type="button"
        aria-label="화면에 맞추기"
        title="화면에 맞추기"
        className={btn}
        onClick={() => void rf.fitView({ ...FIT, duration: 250 })}
      >
        <Maximize aria-hidden className="size-5" />
      </button>
    </div>
  );
}

function StatusBadge({ status, unsynced, readOnly }: { status: CollabStatus; unsynced: number; readOnly: boolean }) {
  const saving = status === "connected" && unsynced > 0;
  const view =
    status === "connected"
      ? readOnly
        ? { label: "실시간 보는 중", Icon: CloudCheck, cls: "text-success", spin: false }
        : saving
        ? { label: "저장 중…", Icon: LoaderCircle, cls: "text-muted-foreground", spin: true }
        : { label: "저장됨", Icon: CloudCheck, cls: "text-success", spin: false }
      : status === "offline"
        ? { label: "오프라인", Icon: CloudOff, cls: "bg-destructive-soft text-destructive", spin: false }
        : { label: "연결 중", Icon: LoaderCircle, cls: "text-muted-foreground", spin: true };
  return (
    <span
      data-testid="collab-status"
      data-status={status}
      role="status"
      title={status === "offline" ? "오프라인 — 다시 연결되면 자동 반영돼요" : view.label}
      className={cn("inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-sm font-semibold", view.cls)}
    >
      <view.Icon aria-hidden className={cn("size-4", view.spin && "animate-spin")} />
      <span>{view.label}</span>
      {status === "offline" && <span className="hidden font-medium lg:inline">· 다시 연결되면 자동 반영</span>}
    </span>
  );
}

export type { RemotePeer };
