"use client";

import { useEffect, useState } from "react";
import * as Y from "yjs";
import { HocuspocusProvider } from "@hocuspocus/provider";

export type CollabStatus = "connecting" | "connected" | "offline" | "noAccess";
type Awareness = NonNullable<HocuspocusProvider["awareness"]>;

export interface CollabDoc {
  doc: Y.Doc;
  status: CollabStatus;
  readOnly: boolean;
  awareness: Awareness | null;
  /** Local changes the server has not acknowledged yet. */
  unsynced: number;
}

class Denied extends Error {}
class Transient extends Error {}

/** A fresh 5-minute token for every (re)connection; 401/403 means the user lost access. */
async function fetchToken(): Promise<string> {
  let res: Response;
  try {
    res = await fetch("/api/collab-token", { cache: "no-store", credentials: "same-origin" });
  } catch {
    throw new Transient("network");
  }
  if (res.status === 401 || res.status === 403) throw new Denied(String(res.status));
  if (!res.ok) throw new Transient(String(res.status));
  const body = (await res.json().catch(() => null)) as { token?: unknown } | null;
  if (typeof body?.token !== "string") throw new Transient("bad body");
  return body.token;
}

function collabUrl(): string {
  const { protocol, host } = window.location;
  return `${protocol === "https:" ? "wss:" : "ws:"}//${host}/collab`;
}

/**
 * Connects one map document to the realtime server. `status` is `connected` only once the
 * document has synced; after a drop it reads `offline` until the next sync (local edits keep
 * working and are merged then). Losing access — ban, removal — ends in `noAccess`.
 */
export function useCollabDoc(mapId: string, initialReadOnly = false): CollabDoc {
  const [doc] = useState(() => new Y.Doc());
  const [state, setState] = useState<{
    socket: "connecting" | "connected" | "disconnected";
    synced: boolean;
    everSynced: boolean;
    noAccess: boolean;
    readOnly: boolean;
    unsynced: number;
  }>({ socket: "connecting", synced: false, everSynced: false, noAccess: false, readOnly: initialReadOnly, unsynced: 0 });
  const [awareness, setAwareness] = useState<Awareness | null>(null);

  useEffect(() => {
    let disposed = false;
    let tokenError: Error | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = 1000;
    const patch = (p: Partial<typeof state>) => !disposed && setState((s) => ({ ...s, ...p }));

    const provider = new HocuspocusProvider({
      url: collabUrl(),
      name: `map:${mapId}`,
      document: doc,
      token: async () => {
        tokenError = null;
        try {
          return await fetchToken();
        } catch (e) {
          tokenError = e as Error;
          throw e;
        }
      },
    });
    const socket = provider.configuration.websocketProvider;

    const giveUp = () => {
      patch({ noAccess: true, synced: false });
      if (retry) clearTimeout(retry);
      provider.destroy();
    };

    provider.on("status", ({ status }: { status: "connecting" | "connected" | "disconnected" }) => {
      patch(status === "connected" ? { socket: status } : { socket: status, synced: false });
    });
    provider.on("synced", ({ state: synced }: { state: boolean }) => {
      if (synced) retryDelay = 1000;
      patch(synced ? { synced: true, everSynced: true } : { synced: false });
    });
    provider.on("authenticated", ({ scope }: { scope: string }) => {
      patch({ readOnly: scope === "readonly" });
    });
    provider.on("unsyncedChanges", ({ number }: { number: number }) => patch({ unsynced: number }));
    provider.on("authenticationFailed", () => {
      if (disposed) return;
      if (tokenError instanceof Transient) {
        // Couldn't reach the token endpoint (flaky network, server restarting): this is not
        // an access decision. Drop the socket and try again shortly.
        tokenError = null;
        patch({ synced: false });
        socket.disconnect();
        retry = setTimeout(() => {
          retry = null;
          if (!disposed) void socket.connect();
        }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 15_000);
        return;
      }
      giveUp(); // the token endpoint said 401/403, or the server refused the token
    });

    // The provider is an external system created here; its awareness is published once.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAwareness(provider.awareness ?? null);
    return () => {
      disposed = true;
      if (retry) clearTimeout(retry);
      provider.destroy();
      setAwareness(null);
    };
  }, [doc, mapId]);

  const status: CollabStatus = state.noAccess
    ? "noAccess"
    : state.synced && state.socket === "connected"
      ? "connected"
      : state.everSynced
        ? "offline"
        : "connecting";

  return { doc, status, readOnly: state.readOnly, awareness: state.noAccess ? null : awareness, unsynced: state.unsynced };
}
