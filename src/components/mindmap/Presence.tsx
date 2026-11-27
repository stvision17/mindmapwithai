"use client";

import { useEffect, useState } from "react";
import { ViewportPortal, useViewport } from "@xyflow/react";
import { branchFor } from "@/lib/branch";
import { Avatar } from "@/components/ui/avatar";
import type { useCollabDoc } from "./useCollabDoc";

type Awareness = NonNullable<ReturnType<typeof useCollabDoc>["awareness"]>;

export interface PresenceUser {
  name: string;
  /** Stable seed (username) for the avatar/cursor hue. */
  seed: string;
}

export interface RemotePeer {
  clientId: number;
  name: string;
  seed: string;
  color: string;
  selectedNodeId: string | null;
  cursor: { x: number; y: number } | null;
}

/** Presence colours are theme token keys (`branch-1`…`branch-6`), never raw CSS from a peer. */
export const peerColorKey = (seed: string) => `branch-${branchFor(seed)}`;
const COLOR_KEY = /^branch-[1-6]$/;

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Reads other people's awareness states defensively (they are peer-controlled).
 * Published shape: `{ name, color, seed, selectedNodeId, cursor }`.
 */
function readPeers(awareness: Awareness): RemotePeer[] {
  const out: RemotePeer[] = [];
  awareness.getStates().forEach((s, clientId) => {
    if (clientId === awareness.clientID || !s) return;
    const name = str(s.name, 40);
    if (!name) return;
    const seed = str(s.seed, 64) || name;
    const key = str(s.color, 16);
    const c = (s.cursor ?? null) as Record<string, unknown> | null;
    const x = num(c?.x);
    const y = num(c?.y);
    out.push({
      clientId,
      name,
      seed,
      color: `var(--${COLOR_KEY.test(key) ? key : peerColorKey(seed)})`,
      selectedNodeId: str(s.selectedNodeId, 64) || null,
      cursor: x !== null && y !== null ? { x, y } : null,
    });
  });
  return out.sort((a, b) => a.clientId - b.clientId);
}

/** Publishes who I am and keeps the list of other people on this map. */
export function usePresence(awareness: Awareness | null, me: PresenceUser): RemotePeer[] {
  const [peers, setPeers] = useState<RemotePeer[]>([]);
  useEffect(() => {
    if (!awareness) return;
    awareness.setLocalStateField("name", me.name);
    awareness.setLocalStateField("color", peerColorKey(me.seed));
    awareness.setLocalStateField("seed", me.seed);
    const update = () => setPeers(readPeers(awareness));
    awareness.on("change", update);
    update();
    return () => {
      awareness.off("change", update);
      setPeers([]);
    };
  }, [awareness, me.name, me.seed]);
  return peers;
}

/** Other people's pointers, drawn in flow coordinates but at constant screen size. */
export function RemoteCursors({ peers }: { peers: RemotePeer[] }) {
  const { zoom } = useViewport();
  return (
    <ViewportPortal>
      {peers.map((p) =>
        p.cursor ? (
          <div
            key={p.clientId}
            data-testid="remote-cursor"
            aria-hidden
            className="pointer-events-none absolute top-0 left-0 z-[1000] transition-transform duration-75 ease-linear"
            style={{ transform: `translate(${p.cursor.x}px, ${p.cursor.y}px) scale(${1 / zoom})`, transformOrigin: "0 0" }}
          >
            <svg width="20" height="22" viewBox="0 0 20 22" className="drop-shadow-sm">
              <path
                d="M2 2 L2 18 L6.5 13.8 L9.6 20.4 L12.6 19 L9.6 12.6 L16 12.4 Z"
                fill={p.color}
                stroke="var(--card)"
                strokeWidth="1.6"
                strokeLinejoin="round"
              />
            </svg>
            <span
              className="absolute top-[18px] left-[14px] rounded-md px-1.5 py-0.5 text-xs font-semibold whitespace-nowrap text-primary-foreground shadow-card"
              style={{ background: `color-mix(in oklab, ${p.color}, black 22%)` }}
            >
              {p.name}
            </span>
          </div>
        ) : null,
      )}
    </ViewportPortal>
  );
}

/** Avatars of everyone else here (one per person, however many tabs they have open). */
export function PresenceAvatars({ peers }: { peers: RemotePeer[] }) {
  const people = [...new Map(peers.map((p) => [p.seed, p])).values()];
  if (!people.length) return null;
  const shown = people.slice(0, 4);
  return (
    <div className="flex items-center" aria-label={`함께 보는 사람 ${people.length}명: ${people.map((p) => p.name).join(", ")}`} role="group">
      <div className="flex -space-x-2">
        {shown.map((p) => (
          <span key={p.seed} title={p.name} className="rounded-full ring-2 ring-background">
            <Avatar name={p.name} seed={p.seed} className="size-8" />
          </span>
        ))}
      </div>
      {people.length > shown.length && (
        <span className="ml-1 text-xs font-semibold text-muted-foreground">+{people.length - shown.length}</span>
      )}
    </div>
  );
}
