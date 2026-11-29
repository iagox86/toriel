// toriel jobs: lets the agent start a shell command in the background. It
// replaces pi's `bash` tool with one that has the same name (so every
// pi-permission-system `bash` rule keeps applying, with no config) plus an
// optional `run_in_background`, and adds `toriel_job` to list jobs, read their
// output and stop them. A job is a detached process group owned by this pi
// process: it is killed when the session shuts down. When it exits, the agent
// is told with a message that wakes an idle session. Runs only in children the
// toriel daemon starts (TORIEL_CHILD), so plain pi keeps its own `bash`.
import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createBashToolDefinition, getAgentDir } from "@earendil-works/pi-coding-agent";
import { PLAN_DIR_ENV, planOn, planWrap } from "./lib/plan-mode.ts";
import { makeWrap, hidePaths, readSandbox, type Spawnable, sandboxNote } from "./lib/sandbox.ts";

export const CUSTOM_TYPE = "toriel-job";
export const STATUS_KEY = "toriel-jobs";
/** The extension command the daemon sends to move running foreground commands to the background. */
export const BACKGROUND_COMMAND = "toriel-background";
export const MAX_RUNNING = 5;
export const MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;
/** A job's log stops growing here; the rest of its output is dropped. */
export const MAX_LOG_BYTES = 8 * 1024 * 1024;
/** What `toriel_job output` returns at most, and how much of the tail an exit notice carries. */
export const OUTPUT_LIMIT = 8000;
export const NOTICE_TAIL = 1500;
const KILL_GRACE_MS = 3000;
/** `toriel_job wait`: how long it blocks by default, and at most (ticket 296). */
export const WAIT_DEFAULT_S = 300;
export const WAIT_MAX_S = 1800;
/** An `output` read of a running job that printed nothing since the last read waits this long for news before answering (ticket 296). */
export const QUIET_READ_WAIT_MS = 60_000;
/** A foreground command that only sleeps longer than this is refused (ticket 296). */
export const SLEEP_LIMIT_S = 10;
const WAIT_POLL_MS = 250;

export type JobState = "running" | "exited" | "stopped" | "timed out";

export interface Job {
  id: string;
  command: string;
  pid: number | undefined;
  startedAt: number;
  endedAt?: number;
  state: JobState;
  exitCode?: number | null;
  signal?: string | null;
  logPath: string;
}

/** A foreground command's link to the tool call waiting for it. */
interface Foreground {
  onData(chunk: Buffer): void;
  /** The process ended (`error` when it never started). */
  onClose(code: number | null, signal: NodeJS.Signals | null, error?: Error): void;
  /** The command became a background job; the tool call can return. */
  onPromoted(job: Job): void;
}

interface Running {
  child: ChildProcess;
  logged: number;
  truncated: boolean;
  timer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  /** Set while a tool call is waiting for the command: not a background job yet. */
  fg?: Foreground;
}

export interface ForegroundOptions {
  onData(chunk: Buffer): void;
  signal?: AbortSignal;
  /** Seconds, as the bash tool takes it. */
  timeout?: number;
}

export interface RegistryOptions {
  /** Directory for the job logs; it must exist. */
  dir: string;
  maxRunning?: number;
  maxLifetimeMs?: number;
  /** Called once when a job ends on its own or hits the lifetime cap (not when it was stopped on request). */
  onEnd(job: Job): void;
  /** Called whenever the set of running jobs changes. */
  onChange?(): void;
  now?: () => number;
  /**
   * What to spawn for a command instead of plain `bash -c` (the per-command sandbox, lib/sandbox.ts).
   * It may throw to refuse the command; the command is then not run at all, never run unwrapped.
   */
  wrap?(command: string, cwd: string): Spawnable;
}

/** Jobs started by one session: spawn, log, stop. */
export class JobRegistry {
  private readonly jobs = new Map<string, Job>();
  private readonly running = new Map<string, Running>();
  private next = 1;
  private nextForeground = 1;

  private readonly opts: RegistryOptions;

  constructor(opts: RegistryOptions) {
    this.opts = opts;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  start(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Job {
    const max = this.opts.maxRunning ?? MAX_RUNNING;
    if (this.runningCount() >= max) {
      throw new Error(`already running ${max} background jobs; stop one with toriel_job (action "stop") or wait for one to finish`);
    }
    return this.launch(command, cwd, env, undefined, `j${this.next++}`);
  }

  private launch(command: string, cwd: string, env: NodeJS.ProcessEnv, fg: Foreground | undefined, id: string): Job {
    // before anything exists: a refusing wrapper leaves no log file and no job behind
    const spec: Spawnable = this.opts.wrap?.(command, cwd) ?? { file: "bash", args: ["-c", command] };
    const logPath = join(this.opts.dir, `${id}.log`);
    writeFileSync(logPath, "");
    const child = spawn(spec.file, spec.args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const job: Job = { id, command, pid: child.pid, startedAt: this.now(), state: "running", logPath };
    const state: Running = { child, logged: 0, truncated: false, fg };
    if (!fg) {
      this.armLifetime(job, state);
    }
    this.jobs.set(id, job);
    this.running.set(id, state);
    const log = (chunk: Buffer): void => {
      const room = MAX_LOG_BYTES - state.logged;
      if (room > 0) {
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
        appendFileSync(logPath, part);
        state.logged += part.length;
      }
      // output past the cap: say so once, also when an earlier chunk ended exactly at the cap
      if (chunk.length > room && !state.truncated) {
        state.truncated = true;
        appendFileSync(logPath, "\n[output limit reached, the rest is dropped]\n");
      }
      state.fg?.onData(chunk);
    };
    child.stdout?.on("data", log);
    child.stderr?.on("data", log);
    child.on("error", (spawnError) => {
      // a sandbox that cannot start must say so: the command did not run, and was not run unsandboxed
      const err = spec.failure ? new Error(`${spec.failure} (${spawnError.message})`) : this.opts.wrap && spec.file !== "bash" ? new Error(`sandbox: could not start ${spec.file} (${spawnError.message}); the command was not run. Install bubblewrap, or set "sandbox": "off" in the toriel settings.`) : spawnError;
      appendFileSync(logPath, `${err.message}\n`);
      this.finish(job, "exited", 127, null, err);
    });
    child.on("close", (code, signal) => {
      this.finish(job, job.state === "running" ? "exited" : job.state, code, signal);
    });
    this.opts.onChange?.();
    return job;
  }

  private armLifetime(job: Job, state: Running): void {
    state.timer = setTimeout(() => this.end(job, "timed out"), this.opts.maxLifetimeMs ?? MAX_LIFETIME_MS);
    state.timer.unref();
  }

  /**
   * Run a command for a bash tool call that is waiting for it (pi's bash tool,
   * through its `operations`). It is a registered process, so `backgroundAll` can
   * turn it into a job while the call waits; until then it is invisible (no id,
   * no listing, no notice, no cap) and behaves like pi's own: output streams to
   * `onData`, `signal` kills it, `timeout` kills it, and the promise settles with
   * the exit code (rejecting "aborted" / "timeout:N" as pi's tool expects).
   */
  runForeground(command: string, cwd: string, env: NodeJS.ProcessEnv, o: ForegroundOptions): Promise<{ exitCode: number }> {
    return new Promise((resolve, reject) => {
      if (o.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      if (!existsSync(cwd)) {
        reject(new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`));
        return;
      }
      let aborted = false;
      let timedOut = false;
      let timeoutHandle: NodeJS.Timeout | undefined;
      let job: Job | undefined;
      const onAbort = (): void => {
        aborted = true;
        if (job) {
          this.signalGroup(job, "SIGKILL");
        }
      };
      const detach = (): void => {
        clearTimeout(timeoutHandle);
        o.signal?.removeEventListener("abort", onAbort);
      };
      job = this.launch(
        command,
        cwd,
        env,
        {
          onData: o.onData,
          onClose: (code, signal, error) => {
            detach();
            if (error) {
              reject(error);
            } else if (aborted) {
              reject(new Error("aborted"));
            } else if (timedOut) {
              reject(new Error(`timeout:${o.timeout}`));
            } else {
              resolve({ exitCode: code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1) });
            }
          },
          onPromoted: (promoted) => {
            detach();
            o.onData(Buffer.from(movedNotice(promoted)));
            resolve({ exitCode: 0 });
          },
        },
        `fg${this.nextForeground++}`,
      );
      if (o.timeout !== undefined && Number.isFinite(o.timeout) && o.timeout > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          if (job) {
            this.signalGroup(job, "SIGKILL");
          }
        }, o.timeout * 1000);
      }
      o.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Turn every foreground command into a background job (the user's key). Commands
   * past the running limit stay in the foreground and are counted as refused.
   */
  backgroundAll(): { promoted: Job[]; refused: number } {
    const promoted: Job[] = [];
    let refused = 0;
    const max = this.opts.maxRunning ?? MAX_RUNNING;
    for (const [oldId, r] of [...this.running]) {
      const job = this.jobs.get(oldId);
      if (!r.fg || !job || job.state !== "running") {
        continue;
      }
      if (this.runningCount() >= max) {
        refused++;
        continue;
      }
      const fg = r.fg;
      const id = `j${this.next++}`;
      this.running.delete(oldId);
      this.jobs.delete(oldId);
      job.id = id;
      this.running.set(id, r);
      this.jobs.set(id, job);
      r.fg = undefined;
      this.armLifetime(job, r);
      promoted.push(job);
      this.opts.onChange?.();
      fg.onPromoted(job);
    }
    return { promoted, refused };
  }

  /** Ask a running job's process group to stop (SIGTERM, then SIGKILL). It is reported as stopped when it exits. */
  stop(id: string): Job | undefined {
    const job = this.get(id);
    if (job?.state === "running") {
      this.end(job, "stopped");
    }
    return job;
  }

  private end(job: Job, state: "stopped" | "timed out"): void {
    const r = this.running.get(job.id);
    if (!r || job.state !== "running") {
      return;
    }
    job.state = state;
    this.signalGroup(job, "SIGTERM");
    r.killTimer = setTimeout(() => this.signalGroup(job, "SIGKILL"), KILL_GRACE_MS);
    r.killTimer.unref();
  }

  private signalGroup(job: Job, signal: NodeJS.Signals): void {
    if (job.pid === undefined) {
      return;
    }
    try {
      process.kill(-job.pid, signal);
    } catch {
      // already gone
    }
  }

  private finish(job: Job, state: JobState, code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    const r = this.running.get(job.id);
    if (!r) {
      return;
    }
    clearTimeout(r.timer);
    clearTimeout(r.killTimer);
    this.running.delete(job.id);
    if (r.fg) {
      // a foreground command is the tool call's business: no job record, no notice
      this.jobs.delete(job.id);
      rmSync(job.logPath, { force: true });
      r.fg.onClose(code, signal, error);
      return;
    }
    const asked = job.state === "stopped";
    job.state = state;
    job.exitCode = code;
    job.signal = signal;
    job.endedAt = this.now();
    this.opts.onChange?.();
    if (!asked) {
      this.opts.onEnd(job);
    }
  }

  /** A background job by id; a foreground command is not one (so it cannot be read or stopped by the agent that is waiting for it). */
  get(id: string): Job | undefined {
    return this.running.get(id)?.fg ? undefined : this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()].filter((j) => !this.running.get(j.id)?.fg);
  }

  /** Running background jobs (a foreground command is not one until it is moved). */
  runningCount(): number {
    return [...this.running.values()].filter((r) => !r.fg).length;
  }

  /** A slice of the job's log from byte `since`; `next` is where to continue. Only the last `limit` bytes are returned. */
  output(id: string, since = 0, limit = OUTPUT_LIMIT): { text: string; next: number; skipped: number } | undefined {
    const job = this.jobs.get(id);
    if (!job) {
      return undefined;
    }
    // read only the tail that will be returned, not the whole log (a long job's log can be large and this is polled)
    const fd = openSync(job.logPath, "r");
    try {
      const size = fstatSync(fd).size;
      const from = Math.min(Math.max(0, since), size);
      const start = Math.max(from, size - limit);
      const buf = Buffer.alloc(size - start);
      let got = 0;
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, start + got);
        if (n === 0) {
          break;
        }
        got += n;
      }
      // a cut that lands inside a multi-byte character would decode to U+FFFD: skip to the next character start
      let skip = 0;
      if (start > from) {
        while (skip < got && skip < 3 && (buf[skip] & 0xc0) === 0x80) {
          skip++;
        }
      }
      return { text: buf.subarray(skip, got).toString("utf8"), next: size, skipped: start + skip - from };
    } finally {
      closeSync(fd);
    }
  }

  /** Session shutdown: SIGKILL every running job's process group at once, with no notices. */
  killAll(): void {
    for (const [id, r] of this.running) {
      clearTimeout(r.timer);
      clearTimeout(r.killTimer);
      const job = this.jobs.get(id);
      if (job) {
        job.state = "stopped";
        this.signalGroup(job, "SIGKILL");
      }
    }
    this.running.clear();
  }
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) {
    return `${s}s`;
  }
  if (s < 3600) {
    return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  }
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** What the waiting bash call returns after its command was moved to the background. */
export function movedNotice(job: Job): string {
  return `\n[The user moved this command to the background as job ${job.id}; it keeps running and the output above is what it printed so far. You will be told when it exits; read its output with toriel_job (action "output", id "${job.id}").]\n`;
}

function describeEnd(job: Job): string {
  if (job.state === "timed out") {
    return "was stopped after reaching the lifetime limit";
  }
  if (job.signal) {
    return `was killed by ${job.signal}`;
  }
  return `exited with code ${job.exitCode ?? "?"}`;
}

/** The message the agent receives when a job ends; the tail is cut at a line boundary. */
export function endNotice(job: Job, tail: string): string {
  const took = formatDuration((job.endedAt ?? job.startedAt) - job.startedAt);
  const lines = tail.trimEnd();
  const cut = lines.length > NOTICE_TAIL ? lines.slice(lines.indexOf("\n", lines.length - NOTICE_TAIL) + 1) : lines;
  const body = cut ? `\nLast output:\n${cut}` : "\n(no output)";
  return `Background job ${job.id} (${job.command}) ${describeEnd(job)} after ${took}.${body}\nRead the full output with toriel_job (action "output", id "${job.id}").`;
}

/**
 * When a job's end notice goes out (ticket 362). pi builds a follow-up's content when it is sent, not when it is delivered, so a
 * notice queued during a run cannot be taken back once the agent reads the job in that same run. A job that ends while the agent
 * works is therefore held until the run settles, and dropped then if the agent already read the job to its end after it exited (the
 * read showed the end state; the notice would repeat it). A job that ends while the agent is idle is announced at once: a notice
 * is the only way it hears. A read made before the end does not count.
 */
export class EndNotices {
  private busy = false;
  private readonly held = new Map<string, Job>();
  private readonly readAfterEnd = new Set<string>();

  /** A job ended (and no call was blocked on it): the jobs to announce now. */
  ended(job: Job): Job[] {
    if (!this.busy) {
      return [job];
    }
    this.held.set(job.id, job);
    return [];
  }

  /** The agent read the job; `toEnd` when the job had ended and the read reached the last byte. */
  read(id: string, toEnd: boolean): void {
    if (toEnd) {
      this.readAfterEnd.add(id);
    }
  }

  runStarted(): void {
    this.busy = true;
  }

  /**
   * The run settled: the held jobs the agent did not already read to the end. The reads are forgotten too: a job's end is held
   * only within the run it ended in, so an older read can never matter again (and the set would otherwise grow for the session).
   */
  settled(): Job[] {
    this.busy = false;
    const out = [...this.held.values()].filter((j) => !this.readAfterEnd.has(j.id));
    this.held.clear();
    this.readAfterEnd.clear();
    return out;
  }
}

/** One line per job for `toriel_job list`. */
export function describeJob(job: Job, now: number): string {
  const age = formatDuration((job.endedAt ?? now) - job.startedAt);
  const status = job.state === "running" ? `running ${age}` : `${job.state}${job.exitCode !== undefined && job.exitCode !== null ? ` (code ${job.exitCode})` : ""} after ${age}`;
  return `${job.id}  ${status}  ${job.command}`;
}

const BASH_ADDENDUM =
  ' Set run_in_background to true for a command that keeps running (a dev server, a watcher, a long build or test run): it starts at once and returns a job id, you carry on, and you are told when it exits. Read its output or stop it with toriel_job. Do not use it for commands that finish quickly, and do not poll in a loop: the exit notice arrives on its own. A command that only sleeps is refused: to wait for a job use toriel_job action "wait".';

const SLEEP_UNITS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

/**
 * The seconds a command spends sleeping when sleeping is all it does: `sleep N` (several arguments add up, with s/m/h/d
 * suffixes, `infinity`), alone or joined with `;`, `&&` or newlines to other sleeps and to `echo`, `true` or `:`. Undefined
 * for anything else, so a sleep that delays real work (`sleep 5 && curl ...`) is never counted.
 */
export function sleepOnlySeconds(command: string): number | undefined {
  const parts = command
    .split(/&&|;|\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    return undefined;
  }
  let total = 0;
  let slept = false;
  for (const part of parts) {
    if (/^(echo(\s[^|&<>`$()]*)?|true|:)$/.test(part)) {
      continue;
    }
    const m = /^sleep((?:\s+(?:\d+(?:\.\d+)?[smhd]?|infinity))+)$/.exec(part);
    if (!m) {
      return undefined;
    }
    slept = true;
    for (const arg of (m[1] as string).trim().split(/\s+/)) {
      if (arg === "infinity") {
        return Number.POSITIVE_INFINITY;
      }
      const [, n, unit] = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(arg) as RegExpExecArray;
      total += Number(n) * (SLEEP_UNITS[unit as string] as number);
    }
  }
  return slept ? total : undefined;
}

/** What a refused sleep returns: why, and what to do instead. */
export function sleepRefusal(seconds: number): string {
  const how = Number.isFinite(seconds) ? `${seconds}s` : "forever";
  return `Not run: this command only sleeps (${how}), and every turn spent waiting resends the whole conversation. A background job tells you when it exits, so carry on with other work; to block until one ends use toriel_job {"action":"wait","id":"j1"}; for a check much later use toriel_schedule_create. Sleeps of up to ${SLEEP_LIMIT_S}s are allowed.`;
}

/**
 * Resolves once `done()` holds (true), or after `timeoutMs` or when `signal` aborts (false). Polls: the job registry has one
 * end callback, owned by the exit notice.
 */
export function waitUntil(done: () => boolean, timeoutMs: number, signal?: AbortSignal, pollMs = WAIT_POLL_MS): Promise<boolean> {
  return new Promise((resolve) => {
    if (done()) {
      resolve(true);
      return;
    }
    const finish = (ok: boolean): void => {
      clearInterval(tick);
      clearTimeout(limit);
      signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = (): void => finish(false);
    const tick = setInterval(() => {
      if (done()) {
        finish(true);
      }
    }, pollMs);
    const limit = setTimeout(() => finish(done()), timeoutMs);
    signal?.addEventListener("abort", onAbort);
    if (signal?.aborted) {
      finish(false);
    }
  });
}

interface Ctx {
  cwd?: string;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  sessionManager?: { getSessionId(): string; getSessionFile(): string | undefined };
  ui?: { setStatus(key: string, text: string | undefined): void; notify?(message: string, type?: string): void };
}
interface Pi {
  registerTool(tool: Record<string, unknown>): void;
  registerCommand?(name: string, options: { description?: string; handler: (args: string, ctx: Ctx) => Promise<void> | void }): void;
  on(event: string, handler: (event: unknown, ctx: Ctx) => void): void;
  sendMessage(message: { customType: string; content: string; display: boolean; details: unknown }, options?: { triggerTurn?: boolean; deliverAs?: string }): Promise<void> | void;
}

type Params = { command: string; timeout?: number; run_in_background?: boolean };

/**
 * pi's `getShellEnv()` (not exported): the process environment with pi's own bin
 * directory (the vendored rg, fd, ...) in front of PATH, so a background command
 * finds the same tools a foreground one does.
 */
export function shellEnv(env: NodeJS.ProcessEnv = process.env, binDir: string = join(getAgentDir(), "bin")): NodeJS.ProcessEnv {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const current = env[pathKey] ?? "";
  const entries = current.split(delimiter).filter(Boolean);
  return { ...env, [pathKey]: entries.includes(binDir) ? current : [binDir, current].filter(Boolean).join(delimiter) };
}

/** The environment pi gives its own bash tool: its PATH, and the session's PI_* variables so a job can tell which session started it (stale ones inherited from the pi process are dropped first, as pi does). */
export function jobEnv(ctx: Ctx, env: NodeJS.ProcessEnv = shellEnv()): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) {
    delete out[key];
  }
  if (ctx.thinkingLevel) {
    out.PI_REASONING_LEVEL = ctx.thinkingLevel;
  }
  if (ctx.sessionManager) {
    out.PI_SESSION_ID = ctx.sessionManager.getSessionId();
    const file = ctx.sessionManager.getSessionFile();
    if (file) {
      out.PI_SESSION_FILE = file;
    }
  }
  if (ctx.model) {
    out.PI_PROVIDER = ctx.model.provider;
    out.PI_MODEL = ctx.model.id;
  }
  return out;
}

const text = (t: string, details: unknown = undefined) => ({ content: [{ type: "text" as const, text: t }], details });

export default function (pi: Pi) {
  if (!process.env.TORIEL_CHILD) {
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "toriel-jobs-"));
  let ui: Ctx["ui"] | undefined;
  // the per-command sandbox (board 190): off unless the daemon set TORIEL_SANDBOX for this scoped child
  const sandbox = readSandbox(process.env);
  const sandboxWrap = makeWrap(sandbox);
  // toriel_job calls blocked on a job, by id: a job that ends while one waits is reported by that call, not by a second notice
  const waiting = new Map<string, number>();
  // how far toriel_job output has read each job, so a read that would show nothing new waits for news instead (ticket 296)
  const readTo = new Map<string, number>();
  // end notices held while the agent works, dropped when it already read the job to its end (ticket 362)
  const notices = new EndNotices();
  const registry: JobRegistry = new JobRegistry({
    dir,
    // in plan mode (ticket 229) every command runs with the whole filesystem read-only, whatever the sandbox setting; the marker is read at each launch
    wrap: (command, cwd) => (planOn(process.env[PLAN_DIR_ENV], process.env.TORIEL_SESSION_ID) ? planWrap(command, cwd, process.env.TORIEL_SOCK, undefined, undefined, hidePaths(process.env)) : sandboxWrap ? sandboxWrap(command, cwd) : { file: "bash", args: ["-c", command] }),
    onChange: () => {
      const n = registry.runningCount();
      ui?.setStatus(STATUS_KEY, JSON.stringify({ v: 1, running: n }));
    },
    onEnd: (job) => {
      if ((waiting.get(job.id) ?? 0) > 0) {
        return;
      }
      for (const j of notices.ended(job)) {
        notifyEnd(j);
      }
    },
  });

  function notifyEnd(job: Job): void {
    const out = registry.output(job.id, 0, NOTICE_TAIL * 2);
    void Promise.resolve(
      pi.sendMessage({ customType: CUSTOM_TYPE, content: endNotice(job, out?.text ?? ""), display: true, details: { id: job.id, state: job.state, exitCode: job.exitCode } }, { triggerTurn: true, deliverAs: "followUp" }),
    ).catch(() => {});
  }

  /**
   * Runs `wait` with the job marked as waited on, so its end is reported by this call and not by a notice as well. A call that
   * was cancelled returns nothing to the agent, so a job that ended meanwhile still gets its notice. A stopped job's end counts
   * too (endedAt is set when the process is gone, also on the stop path). The lifetime cap's "timed out" state change is not an
   * end: the process may linger up to the kill grace, so a wait keeps blocking and reports the real exit once.
   */
  const blockOn = async (job: Job, wait: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> => {
    const wasRunning = job.state === "running";
    waiting.set(job.id, (waiting.get(job.id) ?? 0) + 1);
    try {
      return await wait();
    } finally {
      waiting.set(job.id, (waiting.get(job.id) ?? 1) - 1);
      if (signal?.aborted && wasRunning && job.endedAt !== undefined) {
        notifyEnd(job);
      }
    }
  };

  pi.on("agent_start", () => notices.runStarted());
  pi.on("agent_settled", () => {
    for (const j of notices.settled()) {
      notifyEnd(j);
    }
  });
  pi.on("session_start", (_event, ctx) => {
    ui = ctx.ui;
  });
  pi.on("session_shutdown", () => {
    registry.killAll();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // temp dir; the OS cleans it up
    }
  });

  // pi's bash tool with our process runner: a foreground command is a registered process, so the
  // user can move it to the background while the call waits (everything else is pi's code)
  const operations = {
    exec: (command: string, cwd: string, o: { onData: (chunk: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv }) =>
      registry.runForeground(command, cwd, o.env ?? shellEnv(), { onData: o.onData, signal: o.signal, timeout: o.timeout }),
  };
  const base = createBashToolDefinition(process.cwd(), { operations } as never) as unknown as {
    description: string;
    execute(id: string, params: Params, signal: unknown, onUpdate: unknown, ctx: Ctx): Promise<unknown>;
  };
  pi.registerTool({
    ...base,
    description: base.description + BASH_ADDENDUM + sandboxNote(sandbox),
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute" },
        timeout: { type: "number", description: "Timeout in seconds (optional, no default timeout); not used with run_in_background" },
        run_in_background: { type: "boolean", description: "Start the command in the background and return a job id at once" },
      },
      required: ["command"],
      additionalProperties: false,
    },
    async execute(id: string, params: Params, signal: unknown, onUpdate: unknown, ctx: Ctx) {
      if (!params.run_in_background) {
        const slept = sleepOnlySeconds(params.command);
        if (slept !== undefined && slept > SLEEP_LIMIT_S) {
          return { ...text(sleepRefusal(slept)), isError: true };
        }
        return base.execute(id, params, signal, onUpdate, ctx);
      }
      try {
        const job = registry.start(params.command, ctx.cwd ?? process.cwd(), jobEnv(ctx));
        return text(`Started background job ${job.id} (pid ${job.pid}). You will be told when it exits. Read output: toriel_job {"action":"output","id":"${job.id}"}.`, { job: job.id });
      } catch (err) {
        return { ...text(`Could not start the job: ${err instanceof Error ? err.message : String(err)}`), isError: true };
      }
    },
  });

  pi.registerCommand?.(BACKGROUND_COMMAND, {
    description: "toriel: move the running foreground bash command(s) to the background",
    handler: async (_args, ctx) => {
      const { promoted, refused } = registry.backgroundAll();
      const parts = promoted.map((j) => `${j.id} (${j.command})`);
      const stayed = `${refused} stayed in the foreground: already ${MAX_RUNNING} background jobs.`;
      let message = "No command is running in the foreground.";
      if (promoted.length > 0) {
        message = `Moved to the background: ${parts.join(", ")}${refused > 0 ? `. ${stayed}` : ""}`;
      } else if (refused > 0) {
        message = stayed;
      }
      ctx.ui?.notify?.(message, promoted.length > 0 ? "info" : "warning");
    },
  });

  pi.registerTool({
    name: "toriel_job",
    label: "Job",
    description:
      'Manage this session\'s background shell jobs (started with bash and run_in_background). You are told when a job exits, so you never need to check on one. action "wait": block until the job (id required) exits, or timeoutSeconds passes, and return its output: use it when you have nothing else to do until the job is done, instead of reading its output again and again. action "output": the job\'s output (id required; the last part of it, or from byte offset `since` where a previous call said to continue); reading a running job that has nothing new to show, with or without `since`, waits up to a minute for news first. action "list": every job with its state. action "stop": stop a running job (id required).',
    promptSnippet: "list, wait for, read the output of, or stop background shell jobs",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "wait", "output", "stop"] },
        id: { type: "string", description: 'Job id such as "j1"' },
        since: { type: "number", description: "output: byte offset to read from (the next offset is printed after each read)" },
        timeoutSeconds: { type: "integer", minimum: 1, description: `wait only: give up after this long (default ${WAIT_DEFAULT_S}, at most ${WAIT_MAX_S})` },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(_id: string, params: { action: string; id?: string; since?: number; timeoutSeconds?: number }, signal?: AbortSignal) {
      const now = Date.now();
      if (params.action === "list") {
        const jobs = registry.list();
        return text(jobs.length === 0 ? "No background jobs." : jobs.map((j) => describeJob(j, now)).join("\n"));
      }
      const job = params.id ? registry.get(params.id) : undefined;
      if (!job) {
        return { ...text(`No job ${params.id ?? "(no id given)"}. Use action "list".`), isError: true };
      }
      if (params.action === "stop") {
        if (job.state !== "running") {
          return text(`${describeJob(job, now)} - not running.`);
        }
        registry.stop(job.id);
        return text(`Stopping ${job.id}.`);
      }
      if (params.action === "wait" || params.action === "output") {
        const logSize = (): number => registry.output(job.id, Number.MAX_SAFE_INTEGER)?.next ?? 0;
        // the process's own end, not a state change: the lifetime cap sets "timed out" before the kill lands, and a wait
        // that returned then would be followed by a second notice at the real exit
        const ended = (): boolean => job.endedAt !== undefined;
        let note = "";
        if (params.action === "wait") {
          const limitS = Math.min(Math.max(1, Math.floor(params.timeoutSeconds ?? WAIT_DEFAULT_S)), WAIT_MAX_S);
          const done = await blockOn(job, () => waitUntil(ended, limitS * 1000, signal), signal);
          if (!done) {
            note = signal?.aborted ? " (the wait was cancelled)" : ` (still running after ${limitS}s; you will be told when it exits)`;
          }
        } else if (job.state === "running" && (params.since !== undefined ? params.since >= logSize() : logSize() === readTo.get(job.id))) {
          // a read that would show nothing new (a plain re-read, or one from an offset at or past the end): wait for the job to print or end first
          const before = logSize();
          await blockOn(job, () => waitUntil(() => ended() || logSize() !== before, QUIET_READ_WAIT_MS, signal), signal);
          if (job.state === "running" && logSize() === before) {
            note = ` (nothing new for ${QUIET_READ_WAIT_MS / 1000}s; you will be told when it exits, or use action "wait")`;
          }
        }
        const out = registry.output(job.id, params.action === "wait" ? 0 : params.since);
        readTo.set(job.id, out?.next ?? 0);
        notices.read(job.id, job.endedAt !== undefined && (out?.next ?? 0) >= logSize());
        const skipped = out && out.skipped > 0 ? `[${out.skipped} earlier bytes not shown]\n` : "";
        const state = job.state === "running" ? "still running" : `${job.state}${job.exitCode !== undefined && job.exitCode !== null ? `, code ${job.exitCode}` : ""}`;
        return text(`${skipped}${out?.text.trimEnd() || "(no output yet)"}\n[${job.id} ${state}${note}; continue from byte ${out?.next ?? 0}]`);
      }
      return { ...text(`Unknown action ${params.action}.`), isError: true };
    },
  });
}
