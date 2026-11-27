import { describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { createClaudeCliClient, spawnExec, type CliExec } from "@/server/ai/cli";

// Real child processes (harmless Node scripts, no `claude`): a child that never exits and
// starts a grandchild that inherits its stdout/stderr, so the pipes never close by themselves.
const HANG = [
  "const { spawn } = require('node:child_process');",
  "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
  "process.stdout.write('GRANDCHILD=' + g.pid + '\\n');",
  "setInterval(() => {}, 1000);",
].join("\n");

const TEST_CLI_DIR = path.join(os.tmpdir(), "mindmap-ai-cli-test");

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitUntilGone(pid: number, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !alive(pid);
}

const okOut = JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { ok: true }, usage: {} });
const req = {
  feature: "recheck" as const,
  model: "claude-haiku-5-5",
  system: "S",
  prompt: "P",
  schema: z.object({ ok: z.boolean() }),
  effort: "low" as const,
};

describe("CLI timeout (real processes)", () => {
  it("settles on timeout and kills the whole process tree", async () => {
    const started = Date.now();
    const r = await spawnExec(process.execPath, ["-e", HANG], "", { cwd: os.tmpdir(), env: { ...process.env }, timeoutMs: 1500 });
    const took = Date.now() - started;
    expect(r.timedOut).toBe(true);
    expect(took).toBeLessThan(1500 + 4000);
    const pid = Number(/GRANDCHILD=(\d+)/.exec(r.stdout)?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(await waitUntilGone(pid)).toBe(true);
  }, 20_000);

  it("the queue moves on to the next job after a timed-out one", async () => {
    let n = 0;
    const exec: CliExec = (_exe, _args, input, o) => {
      n++;
      return n === 1
        ? spawnExec(process.execPath, ["-e", HANG], input, { ...o, env: { ...process.env } })
        : spawnExec(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(okOut)})`], input, { ...o, env: { ...process.env } });
    };
    const cli = createClaudeCliClient({ exec, exePath: process.execPath, workDir: TEST_CLI_DIR, timeoutMs: 1500 });
    const [first, second] = await Promise.allSettled([cli.generate(req), cli.generate(req)]);
    expect(first.status).toBe("rejected");
    expect(second).toEqual({ status: "fulfilled", value: { ok: true } });
  }, 20_000);

  it("an exec that never settles is cut off by the watchdog", async () => {
    const never: CliExec = () => new Promise(() => {});
    const quick: CliExec = async () => ({ stdout: okOut, stderr: "", code: 0, timedOut: false });
    let n = 0;
    const exec: CliExec = (...a) => (++n === 1 ? never(...a) : quick(...a));
    const cli = createClaudeCliClient({ exec, exePath: "claude.exe", workDir: TEST_CLI_DIR, timeoutMs: 200, watchdogMarginMs: 300 });
    const started = Date.now();
    const [first, second] = await Promise.allSettled([cli.generate(req), cli.generate(req)]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("fulfilled");
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
