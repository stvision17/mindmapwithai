"use client";

import { memo } from "react";
import { BaseEdge, type Edge, type EdgeProps } from "@xyflow/react";
import { pathD, spineD } from "@/lib/mindmap/layouts";
import type { MindEdgeData, SpineEdgeData } from "./flowNodes";

type MindEdgeT = Edge<MindEdgeData, "mind">;
type SpineEdgeT = Edge<SpineEdgeData, "spine">;

/**
 * A routed branch line. The route was laid out with the source at `s0`; while a subtree is
 * dragged the live handles move, so the route follows the source and the last point is the
 * live target handle.
 */
function MindEdgeImpl({ data, sourceX, sourceY, targetX, targetY, style, markerEnd }: EdgeProps<MindEdgeT>) {
  if (!data) return null;
  const dx = sourceX - data.s0.x;
  const dy = sourceY - data.s0.y;
  const pts = dx === 0 && dy === 0 ? data.points : data.points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  const sw = typeof style?.strokeWidth === "number" ? style.strokeWidth : 2;
  return <BaseEdge path={pathD(data, pts, { x: targetX, y: targetY }, 6 * (sw / 2))} style={style} markerEnd={markerEnd} />;
}

/** A shape's backbone (the fishbone spine, the flow spine): moves with its owner. */
function SpineEdgeImpl({ data, sourceX, sourceY, style }: EdgeProps<SpineEdgeT>) {
  if (!data) return null;
  const dx = sourceX - data.s0.x;
  const dy = sourceY - data.s0.y;
  return <BaseEdge path={spineD(data.points.map((p) => ({ x: p.x + dx, y: p.y + dy })))} style={style} />;
}

export const MindEdge = memo(MindEdgeImpl);
export const SpineEdge = memo(SpineEdgeImpl);
export const EDGE_TYPES = { mind: MindEdge, spine: SpineEdge };
