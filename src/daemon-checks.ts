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
import { PROMPT_IN_FLIGHT_MS } from "./goal-idle.ts";
import { type LocalResult, runLocal } from "./local-command.ts";
import { errText } from "./util.ts";

/** The most changed files a git listing contributes; a tree that changed more than this is checked on what was seen. */
const GIT_FILES_CAP = 5_000;
/** The most listed files looked at (each is a stat on the daemon's thread): an untracked tree nobody ignores can list far more. */
const GIT_SCAN_CAP = 20_000;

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
      let scanned = 0;
      for (const rel of stdout.split("\0")) {
        if (out.size >= GIT_FILES_CAP || scanned >= GIT_SCAN_CAP) {
          break;
        }
        if (rel === "") {
          continue;
        }
        scanned++;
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
  /** Sessions that settled again while their checks ran: that pass's report is stale, and a new pass follows it. */
  private readonly again = new Set<number>();
  /** Sessions the user stopped while their checks ran: that pass's report is stale too, and its changes are gone by then. */
  private readonly stopping = new Set<number>();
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
    // pi's file tools expand a leading ~ themselves
    const expanded = file === "~" ? os.homedir() : file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file;
    set.add(path.resolve(s.cwd, expanded));
    this.edited.set(s.id, set);
  }

  forget(s: DaemonSession): void {
    this.since.delete(s.id);
    this.edited.delete(s.id);
    this.again.delete(s.id);
    this.stopping.delete(s.id);
    if (s.sessionId) {
      this.streaks.reset(s.sessionId);
    }
  }

  /** Put a stretch whose checks did not reach the agent back, so the next settle checks its changes too. */
  private carry(s: DaemonSession, since: number, edited: Set<string>): void {
    const current = this.since.get(s.id);
    this.since.set(s.id, current === undefined ? since : Math.min(current, since));
    const set = this.edited.get(s.id) ?? new Set<string>();
    for (const f of edited) {
      set.add(f);
    }
    this.edited.set(s.id, set);
  }

  /**
   * A run settled: run the checks its changes want. Not after an abort (the user stopped the agent; a report would start it again)
   * or a compaction, and not for a subagent (its settle hands its result to the parent and ends it; the parent's own settle sees
   * the files in a git work tree). A settle while the session's checks run leaves its changes for a pass right after that one;
   * the report of a pass is dropped when a run started, settled again, or the user stopped the session meanwhile, and a dropped
   * report's changes are carried to the next settle unless the settle that dropped them was the abort.
   */
  async onSettled(s: DaemonSession, info?: { aborted?: boolean; compaction?: boolean }): Promise<void> {
    if (info?.compaction) {
      return;
    }
    if (this.running.has(s.id) && !info?.aborted) {
      // the stretch stays in place for the pass that follows the running one
      this.again.add(s.id);
      return;
    }
    const since = this.since.get(s.id);
    const edited = this.edited.get(s.id) ?? new Set<string>();
    this.since.delete(s.id);
    this.edited.delete(s.id);
    if (info?.aborted && this.running.has(s.id)) {
      // the pass that runs is stale now: its report, which would start the agent, is dropped when it finishes
      this.stopping.add(s.id);
    }
    if (info?.aborted || since === undefined || this.running.has(s.id) || !s.child || this.ctx().subagents.isSubagent(s)) {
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
    if (this.again.delete(s.id) && s.child && !s.streaming) {
      await this.onSettled(s);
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
    const results: Array<{ c: (typeof due)[number]; r: LocalResult; why: string | undefined }> = [];
    for (const c of due) {
      const r = await this.run(c.run, s.cwd, c.timeoutMs, bangEnv(s, SOCK));
      const why = failureOf(c, r);
      this.log(`session ${s.id}: check ${c.name}: ${why ?? "ok"}`);
      results.push({ c, r, why });
    }
    const failures: CheckFailure[] = results
      .filter((x) => x.why !== undefined && !this.streaks.held(key, x.c.name))
      .map((x) => ({ name: x.c.name, run: x.c.run, why: x.why as string, output: x.r.output }));
    const ctx = this.ctx();
    if (failures.length > 0) {
      if (!s.child) {
        this.log(`session ${s.id}: check report dropped (the session stopped while the checks ran)`);
        return;
      }
      if (s.sessionBridge === undefined) {
        // awaited before the busy checks below, so nothing is awaited between them and the delivery
        await ctx.children.detectBridge(s);
      }
      // a prompt sent whose run has not started yet counts as busy too: the report would join that run (promptSentAt is on Date.now)
      const inFlight = s.promptSentAt !== undefined && Date.now() - s.promptSentAt < PROMPT_IN_FLIGHT_MS;
      if (s.streaming || s.compacting || inFlight || this.again.has(s.id) || this.stopping.has(s.id) || !s.child) {
        // the streaks are left as they were: the agent was not told; except on an abort, the next settle checks these changes again
        if (this.stopping.delete(s.id)) {
          this.log(`session ${s.id}: check report dropped (the user stopped the agent while the checks ran)`);
        } else {
          if (s.child) {
            this.carry(s, since, edited);
          }
          this.log(`session ${s.id}: check report dropped (the session got busy or stopped while the checks ran); its changes are checked at the next settle`);
        }
        return;
      }
    }
    // the streaks count reports the agent got: recorded only once the report is going out (or when nothing is reported)
    for (const { c, why } of results) {
      const wasHeld = this.streaks.held(key, c.name);
      const streak = this.streaks.record(key, c.name, why !== undefined);
      if (why === undefined && wasHeld) {
        ctx.hub.broadcast({ type: "notice", session: s.id, text: `check ${c.name} passes again; its failures reach the agent again`, durable: true });
      } else if (why !== undefined && !wasHeld && streak === MAX_FAIL_STREAK) {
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
    const label = failureLabel(failures);
    await deliverToSession(ctx, s, failureReport(failures, list), { type: CHECK_TYPE, data: { label }, label });
  }
}
