import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { AppError } from "@/server/errors";
import { SEARCH_REFUSED_MESSAGE, type AiClient, type AiRequest } from "./client";
import { isSelectableModel } from "./usage";

/**
 * Master-only fallback: runs a request on this PC's `claude` CLI (Claude Code, headless)
 * while the API account is out of credit. Isolation, all from `claude --help` (v2.1.322)
 * and checked with a real run (see the Task 15 report):
 *   -p                          headless; the prompt is read from stdin (never argv)
 *   --tools ""                  no built-in tools (only the StructuredOutput tool remains)
 *   --safe-mode                 no CLAUDE.md/rules, skills, installed plugins, hooks, MCP servers,
 *                               custom commands/agents, output styles
 *   --setting-sources ""        no user/project/local settings files
 *   --strict-mcp-config         no MCP servers (none given via --mcp-config)
 *   --disable-slash-commands    no skills/commands
 *   --no-session-persistence    nothing written to the session history
 *   --permission-mode dontAsk   nothing can prompt or be approved
 *   --system-prompt             our fixed per-feature prompt replaces Claude Code's
 *   --json-schema               structured output, validated again with zod here
 *   --output-format json        one JSON result object on stdout
 * The child gets an allowlisted environment (no API keys: it must use the CLI's own login),
 * runs in an empty folder (runtime/ai-cli), one at a time, and after 120 s its whole process tree is killed (plus an outer watchdog).
 */

export type CliExecResult = { stdout: string; stderr: string; code: number | null; timedOut: boolean };
export type CliExec = (
  exe: string,
  args: string[],
  input: string,
  o: { cwd: string; env: Env; timeoutMs: number },
) => Promise<CliExecResult>;

type Env = Record<string, string | undefined>;
const TIMEOUT_MS = 120_000;
/** Extra time the outer watchdog in runOne allows on top of the exec timeout. */
const WATCHDOG_MARGIN_MS = 10_000;
const MAX_STDOUT = 4 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;

/**
 * Kills the child and everything it started. On Windows `child.kill()` ends only the
 * process itself, so the tree goes through `taskkill /T /F` (no shell); elsewhere the
 * child leads its own process group (spawned detached) and the group is killed.
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      const k = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
      k.on("error", () => child.kill("SIGKILL"));
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    child.kill("SIGKILL");
  }
}

/** Default runner: no shell, args as an array, prompt on stdin, hard timeout. */
export const spawnExec: CliExec = (exe, args, input, o) =>
  new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd: o.cwd,
      env: o.env as NodeJS.ProcessEnv,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group (POSIX) so a timeout can kill the whole tree.
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (r: CliExecResult | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (r instanceof Error) reject(r);
      else resolve(r);
    };
    const timer = setTimeout(() => {
      // Settle now: 'close' waits for every stdio pipe, and a grandchild that inherited
      // them could keep it from ever firing (and with it the whole CLI queue).
      killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ stdout, stderr, code: null, timedOut: true });
    }, o.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      if (stdout.length < MAX_STDOUT) stdout += d.slice(0, MAX_STDOUT - stdout.length);
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      if (stderr.length < MAX_STDERR) stderr += d.slice(0, MAX_STDERR - stderr.length);
    });
    child.on("error", (e) => finish(e));
    child.on("close", (code) => finish({ stdout, stderr, code, timedOut: false }));
    child.stdin.on("error", () => {});
    child.stdin.end(input, "utf8");
  });

/** Environment for the child: only what the CLI needs to find its own login. */
export function cliEnv(source: Env = process.env): Env {
  const env: Env = {};
  const keep =
    process.platform === "win32"
      ? ["USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SystemRoot", "windir", "TEMP", "TMP", "ComSpec", "PATHEXT"]
      : ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "XDG_CONFIG_HOME"];
  for (const k of keep) if (source[k]) env[k] = source[k];
  const sysRoot = source.SystemRoot ?? "C:\\Windows";
  env.PATH = process.platform === "win32" ? `${sysRoot}\\System32` : "/usr/bin:/bin";
  env.DISABLE_AUTOUPDATER = "1";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  return env;
}

/** Finds the real `claude` executable on PATH (never a .cmd/.ps1 shim, which would need a shell). */
export function resolveClaudeExe(source: Env = process.env): string | null {
  if (source.CLAUDE_CLI_PATH) return fs.existsSync(source.CLAUDE_CLI_PATH) ? source.CLAUDE_CLI_PATH : null;
  const name = process.platform === "win32" ? "claude.exe" : "claude";
  const dirs = (source.PATH ?? source.Path ?? "").split(path.delimiter).filter(Boolean);
  const home = source.USERPROFILE ?? source.HOME;
  if (home) dirs.push(path.join(home, ".local", "bin"));
  for (const d of dirs) {
    const p = path.join(d, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

/** The CLI rejects a `$schema` URI it has no copy of, so it is left out. */
function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  void _ignored;
  return rest;
}

export function buildCliArgs(req: Pick<AiRequest<unknown>, "model" | "system" | "schema" | "effort">): string[] {
  if (!isSelectableModel(req.model)) throw new Error(`model not allowed for the CLI: ${req.model}`);
  return [
    "-p",
    "--output-format", "json",
    "--tools", "",
    "--safe-mode",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--permission-mode", "dontAsk",
    "--model", req.model,
    "--effort", req.effort,
    "--system-prompt", req.system,
    "--json-schema", JSON.stringify(jsonSchema(req.schema as z.ZodType)),
  ];
}

const CliResult = z.object({
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
  structured_output: z.unknown().optional(),
  usage: z
    .object({
      input_tokens: z.number().nullish(),
      output_tokens: z.number().nullish(),
      cache_read_input_tokens: z.number().nullish(),
      cache_creation_input_tokens: z.number().nullish(),
    })
    .partial()
    .optional(),
});

export function createClaudeCliClient(
  o: { exec?: CliExec; exePath?: string; workDir?: string; timeoutMs?: number; watchdogMarginMs?: number } = {},
): AiClient {
  const exec = o.exec ?? spawnExec;
  const timeoutMs = o.timeoutMs ?? TIMEOUT_MS;
  const watchdogMs = timeoutMs + (o.watchdogMarginMs ?? WATCHDOG_MARGIN_MS);
  const workDir = o.workDir ? path.resolve(/*turbopackIgnore: true*/ o.workDir) : path.join(process.cwd(), "runtime", "ai-cli");
  let queue: Promise<unknown> = Promise.resolve();

  async function runOne<T>(req: AiRequest<T>): Promise<T> {
    const limitMs = req.timeoutMs ?? timeoutMs;
    const watchdogAt = limitMs + (watchdogMs - timeoutMs);
    const exe = o.exePath ?? resolveClaudeExe();
    if (!exe) throw new Error("claude CLI not found");
    const args = buildCliArgs(req);
    fs.mkdirSync(workDir, { recursive: true });
    // Outer watchdog: even an exec that never settles can't hold the queue forever.
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const r = await Promise.race([
      exec(exe, args, req.prompt, { cwd: workDir, env: cliEnv(), timeoutMs: limitMs }),
      new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("claude CLI watchdog timeout")), watchdogAt);
      }),
    ]).finally(() => clearTimeout(watchdog));
    if (r.timedOut) throw new Error("claude CLI timed out");
    if (r.code !== 0) throw new Error(`claude CLI exited with ${r.code}: ${r.stderr.slice(0, 500)}`);
    const parsed = CliResult.parse(JSON.parse(r.stdout));
    const u = parsed.usage ?? {};
    req.onUsage?.({
      model: req.model,
      inputTokens: u.input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    });
    if (parsed.is_error || parsed.subtype !== "success") throw new Error(`claude CLI failed: ${parsed.subtype ?? "error"}`);
    return req.schema.parse(parsed.structured_output);
  }

  return {
    generate<T>(req: AiRequest<T>): Promise<T> {
      // One at a time: each job waits for the previous one, whether it failed or not.
      const job = queue.then(() => runOne(req));
      queue = job.catch(() => {});
      return job;
    },
    // Web search is an API server tool (and --tools "" leaves the CLI none): refused before
    // anything is spawned, so the request is not counted as billed.
    async search(): Promise<never> {
      throw new AppError("VALIDATION", SEARCH_REFUSED_MESSAGE);
    },
  };
}
