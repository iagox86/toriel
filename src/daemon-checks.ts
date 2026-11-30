// The daemon's side of the checks after edits (ticket 314): it notes which files a run's write and edit calls touched, and when the
// run settles it runs the configured checks that the change wants (checks.ts) in the session's directory, like a `!command`, and
// tells the agent what failed as a `toriel-check` custom message, which starts its next turn. Passing checks say nothing to the agent.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bangEnv } from "./child-env.ts";
import {
  CHECK_TYPE,
  type CheckFailure,
  type ChecksConfig,
  checksFile,
  checksFor,
  EMPTY_CHECKS,
  FailStreaks,
  failureLabel,
  failureOf,
  failureReport,
  MAX_FAIL_STREAK,
  parseChecks,
  wants,
} from "./checks.ts";
import { SOCK } from "./config.ts";
import type { DaemonContext } from "./daemon-context.ts";
import { deliverToSession } from "./daemon-handlers-bridge.ts";
import type { DaemonSession } from "./daemon-session.ts";
import { type LocalResult, runLocal } from "./local-command.ts";
import { errText } from "./util.ts";

/** The most changed files a git listing contributes; a tree that changed more than this is checked on what was seen. */
const GIT_FILES_CAP = 5_000;

export interface PostTurnChecksOptions {
  /** The checks config (default: checks.yaml, read again when it changes). */
  load?: () => ChecksConfig;
  run?: (command: string, cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv) => Promise<LocalResult>;
  /** Files under `cwd` (relative to it) that git sees as changed or new and that were modified at or after `since`; undefined outside a repo. */
  gitChanged?: (cwd: string, since: number) => Promise<string[] | undefined>;
  log?: (line: string) => void;
  now?: () => number;
}

/** The changed and untracked files under `cwd` modified at or after `since` (ms), relative to `cwd`; undefined when it is not in a git work tree. */
export function gitChangedSince(cwd: string, since: number): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["ls-files", "-z", "--modified", "--others", "--exclude-standard"], { cwd, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        resolve(undefined);
        return;
      }
      const out = new Set<string>();
      for (const rel of stdout.split("\0")) {
        if (rel === "" || out.size >= GIT_FILES_CAP) {
          continue;
        }
        try {
          // a whole second of slack: some filesystems keep coarse modification times
          if (fs.statSync(path.join(cwd, rel)).mtimeMs >= since - 1000) {
            out.add(rel);
          }
        } catch {
          // deleted since: not a file a check can look at
        }
      }
      resolve([...out]);
    });
  });
}

/** Reads checks.yaml again only when its modification time changes; a missing file is no checks. */
function cachedLoader(log: (line: string) => void): () => ChecksConfig {
  let cache: { stamp: string; config: ChecksConfig } | undefined;
  return () => {
    const file = checksFile();
    let stamp: string;
    try {
      stamp = String(fs.statSync(file).mtimeMs);
    } catch {
      return EMPTY_CHECKS;
    }
    if (cache?.stamp !== stamp) {
      let config: ChecksConfig;
      try {
        config = parseChecks(fs.readFileSync(file, "utf8"), os.homedir());
      } catch (err) {
        config = { dirs: [], problems: [`cannot read it: ${errText(err)}`] };
      }
      for (const p of config.problems) {
        log(`checks: ${file}: ${p}`);
      }
      cache = { stamp, config };
    }
    return cache.config;
  };
}

export class PostTurnChecks {
  private readonly ctx: () => DaemonContext;
  private readonly load: () => ChecksConfig;
  private readonly run: NonNullable<PostTurnChecksOptions["run"]>;
  private readonly gitChanged: NonNullable<PostTurnChecksOptions["gitChanged"]>;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  /** When each session's current stretch of runs began (a follow-up run continues it until a settle takes it). */
  private readonly since = new Map<number, number>();
  /** Absolute paths each session's write and edit calls touched since its stretch began. */
  private readonly edited = new Map<number, Set<string>>();
  /** Sessions whose checks are running now: a settle meanwhile does not start a second pass. */
  private readonly running = new Set<number>();
  readonly streaks = new FailStreaks();

  constructor(ctx: () => DaemonContext, opts: PostTurnChecksOptions = {}) {
    this.ctx = ctx;
    this.log = opts.log ?? (() => {});
    this.load = opts.load ?? cachedLoader(this.log);
    this.run = opts.run ?? ((command, cwd, timeoutMs, env) => runLocal(command, cwd, undefined, timeoutMs, env));
    this.gitChanged = opts.gitChanged ?? gitChangedSince;
    this.now = opts.now ?? Date.now;
  }

  onRunStart(s: DaemonSession): void {
    if (!this.since.has(s.id)) {
      this.since.set(s.id, this.now());
    }
  }

  /** A tool call's start: write and edit name the file they change (a failed call changes nothing, and costs at most one check run). */
  noteTool(s: DaemonSession, event: Record<string, unknown>): void {
    if (event.type !== "tool_execution_start" || (event.toolName !== "write" && event.toolName !== "edit")) {
      return;
    }
    const file = (event.args as { path?: unknown } | undefined)?.path;
    if (typeof file !== "string" || file === "") {
      return;
    }
    const set = this.edited.get(s.id) ?? new Set<string>();
    set.add(path.resolve(s.cwd, file));
    this.edited.set(s.id, set);
  }

  forget(s: DaemonSession): void {
    this.since.delete(s.id);
    this.edited.delete(s.id);
    if (s.sessionId) {
      this.streaks.reset(s.sessionId);
    }
  }

  /**
   * A run settled: run the checks its changes want. Not after an abort (the user stopped the agent; a report would start it again)
   * or a compaction. The report is dropped when a run started meanwhile: that run's own settle checks again.
   */
  async onSettled(s: DaemonSession, info?: { aborted?: boolean; compaction?: boolean }): Promise<void> {
    if (info?.compaction) {
      return;
    }
    const since = this.since.get(s.id);
    const edited = this.edited.get(s.id) ?? new Set<string>();
    this.since.delete(s.id);
    this.edited.delete(s.id);
    if (info?.aborted || since === undefined || this.running.has(s.id) || !s.child) {
      return;
    }
    const checks = checksFor(this.load(), s.cwd);
    if (checks.length === 0) {
      return;
    }
    this.running.add(s.id);
    try {
      await this.pass(s, checks, since, edited);
    } catch (err) {
      this.log(`session ${s.id}: checks failed to run: ${errText(err)}`);
    } finally {
      this.running.delete(s.id);
    }
  }

  private async pass(s: DaemonSession, checks: ReturnType<typeof checksFor>, since: number, edited: Set<string>): Promise<void> {
    const inside = (abs: string): string | undefined => {
      const rel = path.relative(s.cwd, abs);
      return rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? undefined : rel.split(path.sep).join("/");
    };
    const changed = new Set<string>();
    for (const abs of edited) {
      const rel = inside(abs);
      if (rel !== undefined) {
        changed.add(rel);
      }
    }
    for (const rel of (await this.gitChanged(s.cwd, since)) ?? []) {
      changed.add(rel);
    }
    const list = [...changed].sort();
    const due = checks.filter((c) => wants(c, list));
    if (due.length === 0) {
      return;
    }
    const key = s.sessionId ?? `#${s.id}`;
    const failures: CheckFailure[] = [];
    const ctx = this.ctx();
    for (const c of due) {
      const r = await this.run(c.run, s.cwd, c.timeoutMs, bangEnv(s, SOCK));
      const why = failureOf(c, r);
      const wasHeld = this.streaks.held(key, c.name);
      const streak = this.streaks.record(key, c.name, why !== undefined);
      this.log(`session ${s.id}: check ${c.name}: ${why ?? "ok"}${streak > 0 ? ` (${streak} in a row)` : ""}`);
      if (why === undefined) {
        if (wasHeld) {
          ctx.hub.broadcast({ type: "notice", session: s.id, text: `check ${c.name} passes again; its failures reach the agent again`, durable: true });
        }
        continue;
      }
      if (wasHeld) {
        continue;
      }
      failures.push({ name: c.name, run: c.run, why, output: r.output });
      if (streak === MAX_FAIL_STREAK) {
        ctx.hub.broadcast({
          type: "notice",
          session: s.id,
          text: `check ${c.name} failed ${streak} runs in a row; the agent is not told again until it passes (it still runs after each change)`,
          durable: true,
        });
      }
    }
    if (failures.length === 0) {
      return;
    }
    if (s.streaming || !s.child) {
      this.log(`session ${s.id}: check report dropped (a run started or the session stopped while the checks ran)`);
      return;
    }
    const label = failureLabel(failures);
    await deliverToSession(ctx, s, failureReport(failures, list), { type: CHECK_TYPE, data: { label }, label });
  }
}
