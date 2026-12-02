import type { Server } from "node:http";

/** How long to wait for the HTTP server to report closed after connections were cut. */
const CLOSE_GRACE_MS = 1_000;

export interface ShutdownDeps {
  server: Server;
  /** The realtime server, if started; `destroy` closes sockets and stores pending Yjs edits. */
  getCollab: () => { destroy(): Promise<void> } | null | undefined;
  /** The meeting audio socket, if started; `destroy` closes sockets and waits for chunk writes. */
  getMeetingAudio?: () => { destroy(): Promise<void> } | null | undefined;
  /** The meeting final-pass queue, if started; `stop` ends polling and timers (a running job is requeued at next start). */
  getMeetingQueue?: () => { stop(): Promise<void> } | null | undefined;
  /** The mail worker, if started; `stop` ends its timer and waits for a running pass (before the DB closes). */
  getMailWorker?: () => { stop(): Promise<void> } | null | undefined;
  /** Ends the DB pool (after the collab flush, which still writes). */
  closeDb: () => Promise<void>;
  exit?: (code: number) => void;
  /** Hard limit for the whole sequence (default 10s); then exit(1). */
  timeoutMs?: number;
  log?: (msg: string) => void;
}

/**
 * Returns an idempotent `shutdown(signal)`: stop accepting connections, store unsaved
 * realtime edits, close the DB pool, exit 0 — or exit 1 when that takes longer than the
 * hard timeout. Repeated signals (Ctrl+C twice) share the first run.
 */
export function createGracefulShutdown(deps: ShutdownDeps): (signal: string) => Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const log = deps.log ?? ((m: string) => console.log(m));
  const timeoutMs = deps.timeoutMs ?? 10_000;
  let running: Promise<void> | null = null;

  return (signal: string) => {
    if (running) return running;
    log(`> ${signal}: shutting down (saving realtime edits)…`);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      log(`> shutdown did not finish within ${timeoutMs}ms; forcing exit`);
      exit(1);
    }, timeoutMs);
    timer.unref?.();

    running = (async () => {
      let code = 0;
      try {
        const closed = new Promise<void>((resolve) => deps.server.close(() => resolve()));
        deps.server.closeIdleConnections?.();
        // started first (no new jobs or status writes), awaited after the flushes so it never delays them
        const queueStopped = Promise.resolve()
          .then(() => deps.getMeetingQueue?.()?.stop())
          .then(() => true, (e: unknown) => (console.error("[shutdown] meeting queue stop failed", e), false));
        const mailStopped = Promise.resolve()
          .then(() => deps.getMailWorker?.()?.stop())
          .then(() => true, (e: unknown) => (console.error("[shutdown] mail worker stop failed", e), false));
        try {
          await deps.getCollab()?.destroy();
        } catch (e) {
          code = 1;
          console.error("[shutdown] realtime flush failed", e);
        }
        try {
          await deps.getMeetingAudio?.()?.destroy();
        } catch (e) {
          code = 1;
          console.error("[shutdown] meeting audio close failed", e);
        }
        if (!(await queueStopped)) code = 1;
        if (!(await mailStopped)) code = 1;
        deps.server.closeAllConnections?.();
        // Upgraded sockets the realtime server does not own (e.g. dev HMR, a stray upgrade)
        // keep `close` pending; exiting destroys them, so wait only briefly.
        await Promise.race([closed, new Promise<void>((r) => setTimeout(r, CLOSE_GRACE_MS))]);
        await deps.closeDb();
      } catch (e) {
        code = 1;
        console.error("[shutdown] failed", e);
      }
      if (done) return;
      done = true;
      clearTimeout(timer);
      log("> shutdown complete");
      exit(code);
    })();
    return running;
  };
}

/**
 * Launcher stop channel: the Windows tray (ServerTray) starts this server with a pipe on stdin and
 * no console, so it cannot send Ctrl+C. Closing that pipe means "shut down gracefully". Only when
 * SHUTDOWN_ON_STDIN_END=1 (set by the tray alone): under other launchers stdin may be NUL or a
 * terminal, and NUL would end at once.
 */
export function shutdownOnStdinEnd(
  env: Record<string, string | undefined>,
  stdin: NodeJS.ReadableStream,
  shutdown: (signal: string) => unknown,
): boolean {
  if (env.SHUTDOWN_ON_STDIN_END !== "1") return false;
  const stop = () => void shutdown("stdin closed");
  stdin.once("end", stop);
  stdin.once("close", stop);
  stdin.on("error", stop);
  stdin.on("data", () => {}); // discard input; flowing mode lets "end" fire
  stdin.resume();
  return true;
}
