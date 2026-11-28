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
  /** Stores a new chunk; false (nothing written) when that seq is already there (another tab's). */
  add(meetingId: string, seq: number, pcm: ArrayBuffer): Promise<boolean>;
  /** Highest stored seq of a meeting, -1 when none. */
  maxSeq(meetingId: string): Promise<number>;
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
  let db: IDBDatabase | null = null;

  async function openDb(first: boolean): Promise<IDBDatabase> {
    // the first open creates v1; a reopen takes whatever version another tab upgraded to
    const open = first ? factory.open(DB_NAME, 1) : factory.open(DB_NAME);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains(STORE)) {
        const store = open.result.createObjectStore(STORE, { keyPath: ["meetingId", "seq"] });
        store.createIndex(BY_MEETING, "meetingId");
      }
    };
    const d = await req(open);
    // another connection upgrading the schema: step aside; the next operation reopens
    d.onversionchange = () => {
      d.close();
      if (db === d) db = null;
    };
    d.onclose = () => {
      if (db === d) db = null; // closed by the browser (storage cleared, crash)
    };
    return d;
  }

  db = await openDb(true);

  /** Runs fn on a fresh transaction; a closed connection (InvalidStateError) is reopened once. */
  async function withStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore, t: IDBTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      db ??= await openDb(false);
      let t: IDBTransaction;
      try {
        t = db.transaction(STORE, mode);
      } catch (e) {
        if (attempt === 0 && (e as DOMException)?.name === "InvalidStateError") {
          db = null;
          continue;
        }
        throw e;
      }
      return fn(t.objectStore(STORE), t);
    }
  }

  return {
    put: (meetingId, seq, pcm) =>
      withStore("readwrite", async (store, t) => {
        store.put({ meetingId, seq, pcm } satisfies Row);
        await done(t);
      }),
    add: (meetingId, seq, pcm) =>
      withStore("readwrite", async (store, t) => {
        const r = store.add({ meetingId, seq, pcm } satisfies Row);
        r.onerror = (ev) => {
          if (r.error?.name === "ConstraintError") ev.preventDefault(); // handled: aborts the tx below
        };
        try {
          await done(t);
          return true;
        } catch (e) {
          if (r.error?.name === "ConstraintError") return false;
          throw e;
        }
      }),
    ack: (meetingId, seq) =>
      withStore("readwrite", async (store, t) => {
        store.delete([meetingId, seq]);
        await done(t);
      }),
    pending: (meetingId) =>
      withStore("readonly", async (store) => {
        const rows = (await req(store.getAll(range(meetingId)))) as Row[];
        return rows.map((r) => ({ seq: r.seq, pcm: r.pcm }));
      }),
    pendingSeqs: (meetingId) =>
      withStore("readonly", async (store) => {
        const keys = (await req(store.getAllKeys(range(meetingId)))) as unknown as [string, number][];
        return keys.map((k) => k[1]);
      }),
    maxSeq: (meetingId) =>
      withStore("readonly", async (store) => {
        const c = await req(store.openKeyCursor(range(meetingId), "prev"));
        return c ? (c.key as [string, number])[1] : -1;
      }),
    get: (meetingId, seq) =>
      withStore("readonly", async (store) => {
        const r = (await req(store.get([meetingId, seq]))) as Row | undefined;
        return r?.pcm ?? null;
      }),
    meetingsWithPending: () =>
      withStore("readonly", async (store) => {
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
      }),
    clear: (meetingId) =>
      withStore("readwrite", async (store, t) => {
        store.delete(range(meetingId));
        await done(t);
      }),
    close: () => {
      db?.close();
      db = null;
    },
  };
}
