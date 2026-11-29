import type { DB } from "@/server/db/client";
import { createMailTransport, errInfo, mailConfig, type MailTransport } from "./config";
import { runDigestIfDue } from "./digest";
import { purgeOutbox, runOutboxOnce } from "./outbox";

export const MAIL_TICK_MS = 30_000;
const PURGE_EVERY_MS = 3_600_000;
/** How long stop() waits for the row being sent (the shutdown limit is 8 s; unsent rows are retried after restart). */
export const STOP_WAIT_MS = 3_000;

export interface MailWorker {
  stop(): Promise<void>;
  /** Runs one tick now (tests); resolves when it is done. Skipped (resolves) while a tick is running. */
  tick(): Promise<void>;
}

/**
 * The single per-process mail loop (server.ts): digest scheduling, outbox sending, hourly purge. Null while mail is
 * off. First tick right away (digest catch-up after a restart), then every 30 s; ticks never overlap.
 */
export function startMailWorker(
  db: DB,
  o: { transport?: MailTransport; now?: () => Date; tickMs?: number; stopWaitMs?: number } = {},
): MailWorker | null {
  const cfg = mailConfig();
  if (!cfg) return null;
  const transport = o.transport ?? createMailTransport(cfg)!;
  const now = o.now ?? (() => new Date());
  let lastPurge = 0;
  let running: Promise<void> | null = null;
  let stopped = false;

  const once = async () => {
    const t = now();
    try {
      await runDigestIfDue(db, t);
    } catch (e) {
      console.error(`[mail] digest failed: ${errInfo(e)}`);
    }
    try {
      // the wall clock is read per row unless a test injected one
      const r = await runOutboxOnce(db, transport, o.now ? t : undefined, () => stopped);
      if (r.sent || r.retried || r.dead) console.log(`[mail] sent ${r.sent}, retry ${r.retried}, gave up ${r.dead}`);
    } catch (e) {
      console.error(`[mail] outbox pass failed: ${errInfo(e)}`);
    }
    if (!stopped && t.getTime() - lastPurge >= PURGE_EVERY_MS) {
      lastPurge = t.getTime();
      await purgeOutbox(db, t).catch((e) => console.error(`[mail] purge failed: ${errInfo(e)}`));
    }
  };
  const tick = () => {
    if (stopped || running) return running ?? Promise.resolve();
    running = once().finally(() => void (running = null));
    return running;
  };

  const timer = setInterval(() => void tick(), o.tickMs ?? MAIL_TICK_MS);
  timer.unref?.();
  void tick();
  console.log(`> mail on (${cfg.fake ? "MAIL_FAKE, nothing leaves the server" : `${cfg.host}:${cfg.port}`})`);

  return {
    tick,
    async stop() {
      stopped = true;
      clearInterval(timer);
      // no new rows after the current one; a hung send is abandoned (its row stays leased, then comes due again)
      let timer2: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([running, new Promise<void>((r) => (timer2 = setTimeout(r, o.stopWaitMs ?? STOP_WAIT_MS)))]);
      clearTimeout(timer2);
      transport.close?.();
    },
  };
}
