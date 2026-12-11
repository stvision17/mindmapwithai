"use client";

import { createContext, useContext } from "react";
import type { NodeData } from "@/lib/mindmap/doc";
import type { Side } from "@/lib/mindmap/layouts";

export interface RemoteMark {
  clientId: number;
  name: string;
  /** CSS colour (a theme token var). */
  color: string;
}

export type MindNodeData = {
  n: NodeData;
  depth: number;
  /** The side of this node's box its incoming edge attaches to; null for the root. */
  inSide: Side | null;
  /** The side this node's children come out of (its collapse button sits there). */
  grow: Side;
  /** CSS colour of the branch this node belongs to. */
  hue: string;
  width: number;
  height: number;
  /** In the selection (one of possibly several). */
  selected: boolean;
  /** The primary selected node: keyboard, AI and the toolbar act on it. */
  primary: boolean;
  /** The primary node is the only one selected (no multi-select). */
  solo: boolean;
  editing: boolean;
  editable: boolean;
  childCount: number;
  remote: RemoteMark[];
  dropTarget: boolean;
  dragging: boolean;
  pressing: boolean;
  /** Unresolved comment count. */
  comments: number;
  /** Recent-edit highlight (toggle on, edited within RECENT_MS), else null. */
  recent: "ai" | "human" | null;
  /** Hover text for the highlight: "닉네임 · 3시간 전". */
  recentTip: string | null;
};

/** Callbacks from nodes to the editor (kept out of node data so data stays cheap to diff). */
export interface EditorActions {
  nodePointerDown(e: React.PointerEvent, id: string): void;
  nodeClick(e: React.MouseEvent, id: string): void;
  nodeDoubleClick(e: React.MouseEvent, id: string): void;
  nodeContextMenu(e: React.MouseEvent, id: string): void;
  commitEdit(id: string, text: string): void;
  cancelEdit(id: string): void;
  toggleChecked(id: string): void;
  toggleCollapse(id: string): void;
  openComments(id: string): void;
  /** Copies a node's PC path as text (browsers cannot open local paths). */
  copyPath(path: string): void;
}

export const EditorActionsContext = createContext<EditorActions | null>(null);

export function useEditorActions(): EditorActions {
  const a = useContext(EditorActionsContext);
  if (!a) throw new Error("EditorActionsContext missing");
  return a;
}
