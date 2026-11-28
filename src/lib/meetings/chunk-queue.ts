/**
 * Browser-side store for recorded audio chunks that the server has not acked yet (IndexedDB
 * `meeting-chunks`, store `chunks` keyed [meetingId, seq]). Chunks survive refreshes, crashes and
 * offline stretches; a chunk is deleted only by its own server ack (or `clear` once nothing is pending).
 */

const DB_NAME = "meeting-chunks";
const STORE = "chunks";
const BY_MEETING = "byMeeting";

interface Row {
  meetingId: string;
  seq: number;
  pcm: ArrayBuffer;
}

export interface ChunkQueue {
  put(meetingId: string, seq: number, pcm: ArrayBuffer): Promise<void>;
  ack(meetingId: string, seq: number): Promise<void>;
  /** Un-acked chunks of a meeting, ascending by seq. */
  pending(meetingId: string): Promise<{ seq: number; pcm: ArrayBuffer }[]>;
  meetingsWithPending(): Promise<string[]>;
  clear(meetingId: string): Promise<void>;
  /** Pending seqs only (no audio), ascending. */
  pendingSeqs(meetingId: string): Promise<number[]>;
  get(meetingId: string, seq: number): Promise<ArrayBuffer | null>;
  close?(): void;
}

const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });

/** All keys [meetingId, seq] of one meeting (numbers sort below strings/arrays, so [id] … [id, []] spans every seq). */
const range = (meetingId: string) => IDBKeyRange.bound([meetingId], [meetingId, []]);

export async function openChunkQueue(factory: IDBFactory = globalThis.indexedDB): Promise<ChunkQueue> {
  if (!factory) throw new Error("IndexedDB is not available");
  const open = factory.open(DB_NAME, 1);
  open.onupgradeneeded = () => {
    const store = open.result.createObjectStore(STORE, { keyPath: ["meetingId", "seq"] });
    store.createIndex(BY_MEETING, "meetingId");
  };
  const db = await req(open);
  // another tab upgrading the schema: let it, this instance reopens on the next page load
  db.onversionchange = () => db.close();

  const tx = (mode: IDBTransactionMode) => {
    const t = db.transaction(STORE, mode);
    return { t, store: t.objectStore(STORE) };
  };

  return {
    async put(meetingId, seq, pcm) {
      const { t, store } = tx("readwrite");
      store.put({ meetingId, seq, pcm } satisfies Row);
      await done(t);
    },
    async ack(meetingId, seq) {
      const { t, store } = tx("readwrite");
      store.delete([meetingId, seq]);
      await done(t);
    },
    async pending(meetingId) {
      const { store } = tx("readonly");
      const rows = (await req(store.getAll(range(meetingId)))) as Row[];
      return rows.map((r) => ({ seq: r.seq, pcm: r.pcm }));
    },
    async pendingSeqs(meetingId) {
      const { store } = tx("readonly");
      const keys = (await req(store.getAllKeys(range(meetingId)))) as unknown as [string, number][];
      return keys.map((k) => k[1]);
    },
    async get(meetingId, seq) {
      const { store } = tx("readonly");
      const r = (await req(store.get([meetingId, seq]))) as Row | undefined;
      return r?.pcm ?? null;
    },
    async meetingsWithPending() {
      const { store } = tx("readonly");
      const ids: string[] = [];
      await new Promise<void>((resolve, reject) => {
        const c = store.index(BY_MEETING).openKeyCursor(null, "nextunique");
        c.onerror = () => reject(c.error);
        c.onsuccess = () => {
          const cur = c.result;
          if (!cur) return resolve();
          ids.push(cur.key as string);
          cur.continue();
        };
      });
      return ids;
    },
    async clear(meetingId) {
      const { t, store } = tx("readwrite");
      store.delete(range(meetingId));
      await done(t);
    },
    close: () => db.close(),
  };
}
