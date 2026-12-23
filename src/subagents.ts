// Subagent bookkeeping and limits (docs/design.md item 9). Pure: the daemon
// side (daemon-subagents.ts) starts and stops the sessions; this decides
// whether a spawn is allowed and keeps the records the tools read back. The
// profile verify gate's runner (runVerify) lives here too, so it stays unit
// tested without the daemon's imports.
import { spawn, type ChildProcess } from "node:child_process";
import type { AgentProfile } from "./agents.ts";
import { BUDGET_WARNING_TYPE } from "./subagent-budget.ts";
import { errText } from "./util.ts";

export interface SubagentLimits {
  /** How many subagent links may sit above a session that spawns (1 = only the user's sessions spawn). */
  maxDepth: number;
  /** Subagents running at once, daemon-wide. */
  maxConcurrent: number;
  /** Spawns one session may make within a rolling window (spawnWindowMs). */
  maxSpawnsPerParent: number;
  /** The sliding window maxSpawnsPerParent counts over (ms): at most that many spawns in any windowMs stretch. */
  spawnWindowMs: number;
  /** Default token budget of one subagent when its profile sets none. */
  budget: number;
  /** A running subagent that has produced no event for this long is stopped (ms; 0 = never). A pending permission dialog does not count as quiet. */
  idleMs: number;
  /** A running subagent silent this long (ms) gets its parent one early notice first, so it can stop or nudge it before the watchdog does (0 = no notice). */
  noticeMs: number;
  /** A running background subagent is stopped after this long in all (ms; 0 = never). Foreground ones have a caller who can stop them. */
  maxMs: number;
}

/** How long a subagent may be silent before the watchdog stops it. */
export const DEFAULT_IDLE_MS = 15 * 60_000;

/** `maxDepth` may be raised, but never past this. */
export const HARD_MAX_DEPTH = 2;

export const DEFAULT_SUBAGENT_LIMITS: SubagentLimits = { maxDepth: 1, maxConcurrent: 3, maxSpawnsPerParent: 10, spawnWindowMs: 60 * 60_000, budget: 150_000, idleMs: DEFAULT_IDLE_MS, noticeMs: DEFAULT_IDLE_MS / 2, maxMs: 0 };

/** The notice threshold when the settings do not say: half the idle limit, never less than a minute. */
function noticeMsFor(idleMs: number): number {
  if (idleMs <= 0) {
    return 0;
  }
  return Math.max(60_000, Math.floor(idleMs / 2));
}

/** How long a finished subagent stays in the switcher before it is deleted (the trash keeps its file). */
export const DEFAULT_KEEP_MS = 30 * 60_000;

/** The grace window from `TORIEL_SUBAGENT_KEEP_MS`: a whole number of ms, 0 allowed; anything else (unset, negative, not a number) means `fallback` (the settings' value, or the default). */
export function keepMsFrom(raw: string | undefined, fallback: number = DEFAULT_KEEP_MS): number {
  const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** The subagent settings that shape the limits (a subset of TorielSettings, so this module needs no settings import). */
export interface SubagentSettings {
  subagentMaxConcurrent?: number;
  subagentMaxDepth?: number;
  subagentMaxSpawns?: number;
  subagentSpawnWindowMinutes?: number;
  subagentBudgetTokens?: number;
  subagentKeepMinutes?: number;
  subagentIdleMinutes?: number;
  subagentIdleNoticeMinutes?: number;
  subagentMaxMinutes?: number;
}

/** The built-in limits with the settings applied; depth is held to HARD_MAX_DEPTH. */
export function subagentLimitsFrom(s: SubagentSettings): SubagentLimits {
  const idleMs = s.subagentIdleMinutes !== undefined ? s.subagentIdleMinutes * 60_000 : DEFAULT_SUBAGENT_LIMITS.idleMs;
  return {
    maxDepth: Math.min(s.subagentMaxDepth ?? DEFAULT_SUBAGENT_LIMITS.maxDepth, HARD_MAX_DEPTH),
    maxConcurrent: s.subagentMaxConcurrent ?? DEFAULT_SUBAGENT_LIMITS.maxConcurrent,
    maxSpawnsPerParent: s.subagentMaxSpawns ?? DEFAULT_SUBAGENT_LIMITS.maxSpawnsPerParent,
    spawnWindowMs: s.subagentSpawnWindowMinutes !== undefined ? s.subagentSpawnWindowMinutes * 60_000 : DEFAULT_SUBAGENT_LIMITS.spawnWindowMs,
    budget: s.subagentBudgetTokens ?? DEFAULT_SUBAGENT_LIMITS.budget,
    idleMs,
    noticeMs: s.subagentIdleNoticeMinutes !== undefined ? s.subagentIdleNoticeMinutes * 60_000 : noticeMsFor(idleMs),
    maxMs: s.subagentMaxMinutes !== undefined ? s.subagentMaxMinutes * 60_000 : DEFAULT_SUBAGENT_LIMITS.maxMs,
  };
}

/** The grace window: the environment's if it is valid, else the settings' minutes, else the default. */
export function subagentKeepMs(s: SubagentSettings, raw: string | undefined): number {
  return keepMsFrom(raw, s.subagentKeepMinutes !== undefined ? s.subagentKeepMinutes * 60_000 : DEFAULT_KEEP_MS);
}

export type SubagentState = "running" | "done" | "stopped" | "limit" | "failed";

export interface SubagentRecord {
  /** The number the tools use (#1, #2...), unique per daemon run. */
  handle: number;
  /** UUID of the session that started it. */
  parent: string;
  /** Daemon session number of the subagent. */
  session: number;
  childId?: string;
  childName?: string;
  agent: string;
  description: string;
  background: boolean;
  state: SubagentState;
  startedAt: number;
  endedAt?: number;
  /** The subagent's final assistant text (partial after a stop or a limit). */
  result?: string;
  /** Why it ended early, or anything else the parent should know. */
  note?: string;
  /** When the parent had the result: the tool call answered (foreground) or the message delivered (background). */
  deliveredAt?: number;
  /** When pi's process last said anything (any event), or when it started: the idle watchdog's clock. */
  lastEventAt: number;
  /** The parent has had this run's one notice about the silent stretch it is in now: a fresh event starts a new one. */
  idleNoticed?: boolean;
  /** Assistant messages so far. */
  turns: number;
  /** Tokens counted against the budget so far (see messageTokens). */
  tokens: number;
  /** How the newest assistant message ended ("stop", "toolUse", "error", "aborted") and its error text. */
  lastStop?: string;
  lastError?: string;
  /** The profile's `verify` shell command, captured at spawn; the daemon runs it after this record settles (ticket 432). Daemon-internal, never on the wire. */
  verify?: string;
  /** How the verify gate went, once it has run (see VerifyOutcome). Daemon-internal, never on the wire. */
  verifyOutcome?: VerifyOutcome;
  /** Token budget of this run (profile or default, capped by what the parent had left). */
  budget: number;
  maxTurns?: number;
  /** The near-the-limit warning went to this run (ticket 382): it is sent once. */
  budgetWarned?: boolean;
}

/** A spawn waiting for a free slot (tickets 341, 345): no session exists yet, so it is only a line on its parent's row and in its toriel_agents list. */
export interface QueuedSpawn {
  /** Its id while it waits, shown and stoppable as `#q<id>` (ticket 380); a started subagent gets a plain `#<handle>` instead. */
  id: number;
  /** UUID of the session that asked for it. */
  parent: string;
  agent: string;
  description: string;
  since: number;
}

/** What toriel_agents list shows for a spawn still waiting: its place in the whole line (every session's waiting spawns, first come first served). */
export function describeQueued(q: QueuedSpawn, place: number, now = Date.now()): string {
  return `#q${q.id} (waiting) ${q.agent}: ${q.description} [waiting for a free slot, ${place} in line, ${Math.round((now - q.since) / 1000)}s; it starts when a running subagent ends; stop #q${q.id} cancels it]`;
}

/** The id of a waiting spawn from "#q2", "q2" or "#Q2"; undefined for anything else (a plain "#2" is a started subagent). */
export function parseQueuedRef(ref: string | undefined): number | undefined {
  const m = /^#?q(\d+)$/i.exec((ref ?? "").trim());
  return m ? Number(m[1]) : undefined;
}

/** A waiting spawn its parent cancelled (toriel_agents stop #qN, ticket 380). */
export class QueuedSpawnCancelled extends Error {
  constructor() {
    super("cancelled by its parent while waiting for a free subagent slot");
  }
}

export class SubagentBook {
  private readonly records: SubagentRecord[] = [];
  private readonly queue: QueuedSpawn[] = [];
  private readonly cancels = new Map<QueuedSpawn, () => void>();
  /** Spawn times per parent for the sliding-window spawn cap: the keep window prunes the records before the spawn window would, so the ledger outlives them. */
  private readonly spawnTimes = new Map<string, number[]>();
  private nextHandle = 1;
  private nextQueued = 1;

  /** A spawn starts waiting for a slot; `cancel` takes it out of the line for good (its parent stopped it, ticket 380). */
  enqueue(q: Omit<QueuedSpawn, "id">, cancel: () => void): QueuedSpawn {
    const spawn: QueuedSpawn = { ...q, id: this.nextQueued++ };
    this.queue.push(spawn);
    this.cancels.set(spawn, cancel);
    return spawn;
  }

  /** It got its slot, or its caller went away. */
  dequeue(q: QueuedSpawn): void {
    const i = this.queue.indexOf(q);
    if (i >= 0) {
      this.queue.splice(i, 1);
    }
    this.cancels.delete(q);
  }

  /** Cancel a waiting spawn: it leaves the line and its spawn fails with `QueuedSpawnCancelled`. False when it is not waiting. */
  cancelQueued(q: QueuedSpawn): boolean {
    const cancel = this.cancels.get(q);
    if (!cancel) {
      return false;
    }
    cancel();
    return true;
  }

  /** One session's waiting spawns, each with its place in the whole line (1 = next). */
  queuedFor(parent: string): Array<{ spawn: QueuedSpawn; place: number }> {
    return this.queue.flatMap((spawn, i) => (spawn.parent === parent ? [{ spawn, place: i + 1 }] : []));
  }

  /** How many spawns of every session wait for a free slot: the line's total length, for the activity strip's "position N of M" (ticket 436). */
  queuedTotal(): number {
    return this.queue.length;
  }

  /** Every spawn still waiting for a free slot, in line order; the sleep logic reads them (ticket 435). */
  waitingSpawns(): readonly QueuedSpawn[] {
    return [...this.queue];
  }

  add(init: Omit<SubagentRecord, "handle" | "state" | "startedAt" | "lastEventAt" | "turns" | "tokens">, now = Date.now()): SubagentRecord {
    const rec: SubagentRecord = { ...init, handle: this.nextHandle++, state: "running", startedAt: now, lastEventAt: now, turns: 0, tokens: 0 };
    this.records.push(rec);
    const times = this.spawnTimes.get(init.parent) ?? [];
    times.push(now);
    this.spawnTimes.set(init.parent, times);
    return rec;
  }

  /** The parent's spawn times within the sliding window ending at `now`, dropping the older ones from the ledger.
   *  Ledger entries prune only when that parent spawns again; a quiet parent's timestamps live until the daemon
   *  restarts. Bounded by the spawns actually made, so that is fine. */
  spawnsInWindow(parent: string, now: number, windowMs: number): number[] {
    const kept = (this.spawnTimes.get(parent) ?? []).filter((t) => now - t < windowMs);
    this.spawnTimes.set(parent, kept);
    return kept;
  }

  get(handle: number): SubagentRecord | undefined {
    return this.records.find((r) => r.handle === handle);
  }

  bySession(session: number): SubagentRecord | undefined {
    return this.records.find((r) => r.session === session);
  }

  /** The record of the session with this UUID, when it is a subagent. */
  byChild(uuid: string): SubagentRecord | undefined {
    return this.records.find((r) => r.childId === uuid);
  }

  ofParent(parent: string): SubagentRecord[] {
    return this.records.filter((r) => r.parent === parent);
  }

  running(): SubagentRecord[] {
    return this.records.filter((r) => r.state === "running");
  }
}

export interface SpawnContext {
  limits: SubagentLimits;
  book: SubagentBook;
  parent: string;
  /** The spawning session's own profile; undefined = a plain session the user started. */
  parentProfile?: AgentProfile;
  /** Subagent links above the parent. */
  parentDepth: number;
  /** Slots promised to spawns that are about to create their record (ticket 341): they count as running. */
  reserved?: number;
  /** The clock the spawn-window count uses (default Date.now()). */
  now?: number;
}

/** Whether another subagent may start now: fewer running (or about to) than the concurrency limit. */
export function slotFree(running: number, reserved: number, limits: SubagentLimits): boolean {
  return running + reserved < limits.maxConcurrent;
}

/** Whether a session gets the toriel_agent tools: its profile (none = a session the user started) allows spawning and it has depth left. */
export function mayDelegate(profile: AgentProfile | undefined, depth: number, limits: SubagentLimits): boolean {
  return (!profile || profile.canSpawn) && depth < Math.min(limits.maxDepth, HARD_MAX_DEPTH);
}

/** Why a spawn is refused, in words the calling model can act on; undefined when it may go ahead. */
export function refuseSpawn(c: SpawnContext): string | undefined {
  const maxDepth = Math.min(c.limits.maxDepth, HARD_MAX_DEPTH);
  if (c.parentProfile && !c.parentProfile.canSpawn) {
    return `This agent profile ("${c.parentProfile.name}") may not start subagents (canSpawn is false). Do the work yourself.`;
  }
  if (c.parentDepth >= maxDepth) {
    return `Subagents may not start subagents here (depth limit ${maxDepth}). Do the work yourself.`;
  }
  const recent = c.book.spawnsInWindow(c.parent, c.now ?? Date.now(), c.limits.spawnWindowMs);
  if (recent.length >= c.limits.maxSpawnsPerParent) {
    return `This session has started ${recent.length} subagents in ${windowPhrase(c.limits.spawnWindowMs)} (limit ${c.limits.maxSpawnsPerParent}). Wait for the window to free up or do the work yourself.`;
  }
  // a session the user started waits for a free slot instead (ticket 341); a subagent cannot, since the slots may all be
  // held by subagents waiting on children of their own, so it is refused at once and told not to retry
  const running = c.book.running().length + (c.reserved ?? 0);
  if (c.parentDepth > 0 && running >= c.limits.maxConcurrent) {
    return `${running} subagents are already running (limit ${c.limits.maxConcurrent}), and a subagent cannot wait for a slot. Do the work yourself; retrying will not help.`;
  }
  return undefined;
}

/** Token budget for a new subagent: its profile's, else the default, never more than its parent has left (undefined = unlimited parent). */
export function childBudget(profileBudget: number | undefined, limits: SubagentLimits, parentLeft: number | undefined): number {
  const own = profileBudget ?? limits.budget;
  return parentLeft === undefined ? own : Math.max(0, Math.min(own, parentLeft));
}

export interface TurnCheck {
  turns: number;
  maxTurns?: number;
  tokens: number;
  budget: number;
  /** The message ended in a tool call, so the run goes on (a run that is ending needs no cutting). */
  continuing: boolean;
}

/** Whether a running subagent must be cut off, and the note for its parent. */
export function limitBreach(c: TurnCheck): string | undefined {
  if (!c.continuing) {
    return undefined;
  }
  if (c.tokens >= c.budget) {
    return `stopped: it used ${c.tokens} tokens, over its budget of ${c.budget}`;
  }
  if (c.maxTurns !== undefined && c.turns >= c.maxTurns) {
    return `stopped: it reached its limit of ${c.maxTurns} turns`;
  }
  return undefined;
}

export interface WatchdogCheck {
  now: number;
  startedAt: number;
  lastEventAt: number;
  background: boolean;
  idleMs: number;
  maxMs: number;
}

function minutes(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`;
}

/** The spawn-window length as the phrase a refusal uses ("the last hour", "the last 30 minutes", "the last 45 seconds"). */
function windowPhrase(ms: number): string {
  if (ms % 3_600_000 === 0) {
    const hours = ms / 3_600_000;
    return hours === 1 ? "the last hour" : `the last ${hours} hours`;
  }
  if (ms % 60_000 === 0) {
    const mins = ms / 60_000;
    return mins === 1 ? "the last minute" : `the last ${mins} minutes`;
  }
  return `the last ${Math.round(ms / 1000)} seconds`;
}

/**
 * Whether a running subagent must be cut off for being stuck, and the note for its parent. The turn and
 * token limits only fire when an assistant message ends, so a run wedged inside one tool call needs this
 * clock instead. The caller keeps `lastEventAt` fresh while a permission dialog waits for an answer.
 */
export function watchdogBreach(c: WatchdogCheck): string | undefined {
  if (c.maxMs > 0 && c.background && c.now - c.startedAt >= c.maxMs) {
    return `stopped: it ran for ${minutes(c.maxMs)}, the time limit for a background subagent`;
  }
  if (c.idleMs > 0 && c.now - c.lastEventAt >= c.idleMs) {
    return `stopped: it produced nothing for ${minutes(c.idleMs)} (stuck in a tool call?)`;
  }
  return undefined;
}

export interface NoticeCheck {
  now: number;
  lastEventAt: number;
  /** How long the run may be silent before its parent hears about it (0 = no notice). */
  noticeMs: number;
  /** The idle limit the watchdog will stop it at, for the notice's wording. */
  idleMs: number;
  handle: number;
  /** The notice for this silent stretch already went out. */
  noticed: boolean;
}

/**
 * The one early warning a parent gets about a subagent that has gone quiet, and undefined when none is due:
 * the stop is coming, so the parent can stop it, or nudge it, first (ticket 431).
 */
export function noticeBreach(c: NoticeCheck): string | undefined {
  if (c.noticeMs <= 0 || c.idleMs <= 0 || c.noticed || c.now - c.lastEventAt < c.noticeMs) {
    return undefined;
  }
  return `Subagent #${c.handle} has been idle ${minutes(c.now - c.lastEventAt)} with no output - the watchdog stops it after ${minutes(c.idleMs)} of silence; consider toriel_agents stop #${c.handle}.`;
}

/** What a tool shows for one record. */
export function describeRecord(r: SubagentRecord, now = Date.now()): string {
  const secs = Math.round(((r.endedAt ?? now) - r.startedAt) / 1000);
  const note = r.note ? ` - ${r.note}` : "";
  return `#${r.handle} ${r.agent}: ${r.description} [${r.state}${r.background ? ", background" : ""}, ${r.turns}${r.maxTurns !== undefined ? `/${r.maxTurns}` : ""} turn(s), ${r.tokens}/${r.budget} tokens, ${secs}s]${note}`;
}

/** How a profile's `verify` gate went once the daemon has run it (ticket 432). */
export interface VerifyOutcome {
  ok: boolean;
  /** The command's exit code; undefined when it timed out or could not run at all. */
  exit: number | undefined;
  /** True when the 5-minute timeout cut it off; that counts as a failure. */
  timedOut: boolean;
  /** Wall seconds the command ran. */
  seconds: number;
  /** The command's combined stdout and stderr, kept ASCII, capped by verifyReport. */
  out: string;
}

/** How much of the verify command's output tail the parent may see. */
const VERIFY_OUT_CHARS = 3000;

/** The verify block appended to the parent-visible result text (ticket 432): a PASS/FAIL line, and the capped output tail whenever there is any. ASCII only. */
export function verifyReport(v: VerifyOutcome): string {
  const how = v.timedOut ? "timed out" : v.exit === undefined ? "did not run" : `exit ${v.exit}`;
  const head = `verify: ${v.ok ? "PASS" : "FAIL"} (${how}, ${v.seconds}s)`;
  const out = v.out.slice(-VERIFY_OUT_CHARS).trim();
  return out ? `${head}:\n${out}` : head;
}

/** How much of a verify command's output is kept in the daemon while it runs (verifyReport reports the last VERIFY_OUT_CHARS of the end). */
const VERIFY_TAIL_KEEP = 8192;

/** The profile verify gate's time limit (ticket 432). */
const VERIFY_TIMEOUT_MS = 5 * 60_000;

/**
 * Run a profile's `verify` command (with sh, as the schedule checks run theirs) in `cwd` and capture the outcome (ticket 432).
 * Always resolves, never throws: a plain exit code decides PASS/FAIL, the timeout marks "timed out", and anything else (a signal,
 * a spawn failure) reports as "did not run". The child gets its own process group, so the timeout cuts its children down with it
 * (npm holding the pipes would otherwise keep the run going past it), and the output is a rolling tail, so a command that never
 * stops printing cannot grow the daemon's memory.
 */
export function runVerify(cmd: string, cwd: string | undefined, timeoutMs = VERIFY_TIMEOUT_MS): Promise<VerifyOutcome> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let tail = "";
    // printable ASCII only (tabs and newlines are kept): the block the parent sees must not carry stray bytes
    const clean = (text: string): string => text.replace(/[^\t\n\x20-\x7e]/g, "?");
    const take = (chunk: string): void => {
      // trimmed in batches, not on every chunk
      if (tail.length > 2 * VERIFY_TAIL_KEEP) {
        tail = tail.slice(-VERIFY_TAIL_KEEP);
      }
      tail += clean(chunk);
    };
    let child: ChildProcess;
    try {
      child = spawn("sh", ["-c", cmd], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      // a command the shell layer cannot even accept (a NUL byte, E2BIG, ENOMEM) throws out of spawn itself; the
      // contract (always resolves, never throws) holds, and the report says the gate did not run
      resolve({ ok: false, exit: undefined, timedOut: false, seconds: 0, out: clean(errText(err)) });
      return;
    }
    const killGroup = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (!pid) {
        return;
      }
      try {
        // the whole group: sh alone dying would leave the pipes open to its still-running children
        process.kill(-pid, signal);
      } catch {
        // already gone
      }
    };
    const settle = (code: number | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      // best effort, one last cut once the outcome is decided: nothing must be left here holding the pipes
      killGroup("SIGKILL");
      resolve({
        ok: !timedOut && code === 0,
        exit: timedOut ? undefined : code,
        timedOut,
        seconds: Math.round((Date.now() - startedAt) / 1000),
        out: tail.slice(-VERIFY_TAIL_KEEP),
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 2_000).unref();
    }, timeoutMs);
    // whatever is left holding the pipes must not keep the gate open for ever: this resolves it, as a timeout, no matter
    // what "close" would still say
    const deadline = setTimeout(() => {
      timedOut = true;
      settle(undefined);
    }, timeoutMs + 5000);
    deadline.unref();
    // setEncoding decodes across chunk boundaries; a per-chunk toString would corrupt a split multi-byte character.
    // The optional guards are not cosmetic: a spawn failure (ENFILE, EMFILE) leaves no stdio to read, and the sync
    // throw would escape the "always resolves, never throws" contract this gate lives by
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    // a spawn failure (sh itself could not run) resolves with no exit code, and never throws
    child.on("error", () => settle(undefined));
    child.on("close", (code, signal) => {
      // a signal (null otherwise means none) cut the child: by the timeout above -> "timed out", else "did not run"
      settle(signal ? undefined : (code ?? undefined));
    });
  });
}

/** The result text a parent gets: the subagent's words, with the reason when it was cut short and the verify outcome when the gate ran. */
export function resultText(r: SubagentRecord): string {
  const body = r.result?.trim() ? r.result.trim() : "(the subagent produced no text)";
  let text: string;
  switch (r.state) {
    case "running":
      return `#${r.handle} is still running.`;
    case "done":
      text = body;
      break;
    case "failed":
      text = `Subagent #${r.handle} failed${r.note ? `: ${r.note}` : ""}.${r.result ? `\n\nPartial result:\n${body}` : ""}`;
      break;
    default:
      text = `Subagent #${r.handle} ${r.note ?? "was stopped"}.\n\nPartial result:\n${body}`;
      break;
  }
  return r.verifyOutcome ? `${text}\n\n${verifyReport(r.verifyOutcome)}` : text;
}

/** "#3" or "3" as a handle number. */
export function parseHandle(ref: string | undefined): number | undefined {
  const m = /^#?(\d+)$/.exec((ref ?? "").trim());
  return m ? Number(m[1]) : undefined;
}

/** A subagent session as the sweep sees it. */
export interface SweepCandidate {
  uuid: string;
  /** Its session file, when known. */
  file?: string;
  /** Last change to the file (ms), 0 when unknown. */
  mtime: number;
  /** A pi process is running for it (someone reopened it, or it is still working). */
  live: boolean;
  /** A controller is attached to it: someone is looking at it, so deleting it would break their view. */
  attached?: boolean;
  /** The in-memory record, when this daemon run started it. */
  record?: Pick<SubagentRecord, "state" | "endedAt" | "deliveredAt">;
}

/**
 * The subagents whose grace window has ended. The window starts when the parent had the result
 * (background: delivery; foreground: the answered call), or at the last change to the file if that
 * is later, so a subagent someone kept talking to is not swept; with no record (a daemon restart
 * since) the file alone dates it. Anything live, still running or attached to a controller stays;
 * an attached one is swept after the controller leaves, since the window is long past by then.
 */
export function expiredSubagents(cands: readonly SweepCandidate[], now: number, keepMs: number): SweepCandidate[] {
  return cands.filter((c) => {
    if (c.live || c.attached || c.record?.state === "running") {
      return false;
    }
    const settled = c.record ? (c.record.deliveredAt ?? c.record.endedAt ?? 0) : 0;
    const since = Math.max(settled, c.mtime);
    return since > 0 && now - since >= keepMs;
  });
}

/**
 * What one assistant message adds to a subagent's budget: the input it had to process fresh, what it
 * wrote, and cache writes. Cache reads are left out: pi's `totalTokens` counts the whole re-read context
 * of every turn, so a run that only ever held 25k tokens of context would have "used" 150k after seven turns.
 */
export function messageTokens(usage: { input?: number; output?: number; cacheWrite?: number } | undefined): number {
  return (usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.cacheWrite ?? 0);
}

/** How a run that settled on its own ended, when that was not a normal finish: an error or an abort (the user's esc on its view, a provider failure). */
export function abnormalEnd(lastStop: string | undefined, lastError: string | undefined): { state: SubagentState; note: string } | undefined {
  if (lastStop === undefined) {
    return { state: "failed", note: "ended without producing an answer" };
  }
  if (lastStop === "toolUse") {
    return { state: "failed", note: "ended on a tool call, with no final answer" };
  }
  if (lastStop === "aborted") {
    // pi's own error text, when the run died of one, says more than the abort does
    return lastError
      ? { state: "stopped", note: `was aborted: ${lastError}` }
      : { state: "stopped", note: "was aborted mid-run; no stop was requested" };
  }
  if (lastStop === "error") {
    return { state: "failed", note: `ended with an error${lastError ? `: ${lastError}` : ""}` };
  }
  return undefined;
}

/** The custom message types that mark an injection or a background-job exit notice - keep in sync with isInjectType in src/transcript.ts (a drift test pins this). */
export const INJECT_TYPES = new Set(["toriel-inject", "ronpi-inject", "toriel-job", "toriel-local-command", "toriel-command-prompt", "toriel-idle-reminder", "toriel-check", BUDGET_WARNING_TYPE]);

/** The newest `count` non-empty assistant texts in a message list, newest first, plus whether a custom injection or job notice sits between the newest two. */
function assistantTexts(messages: ReadonlyArray<{ role?: string; content?: unknown; customType?: string }>, count: number): { texts: string[]; injectBetween: boolean } {
  const found: string[] = [];
  let injectBetween = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "custom" && typeof m.customType === "string" && INJECT_TYPES.has(m.customType)) {
      // an inject encountered after the newest kept text sits between two kept texts; not the budget warning (ticket 382),
      // which comes before the report on purpose: the text after it is the report, however much longer the narration before
      if (found.length >= 1 && m.customType !== BUDGET_WARNING_TYPE) {
        injectBetween = true;
      }
      continue;
    }
    if (m.role !== "assistant" || !Array.isArray(m.content)) {
      continue;
    }
    const text = (m.content as Array<{ type?: string; text?: string }>)
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text)
      .join("\n")
      .trim();
    if (text) {
      found.push(text);
      if (found.length >= count) {
        break;
      }
    }
  }
  return { texts: found, injectBetween };
}

/** The newest non-empty assistant text in a message list: what a subagent had said before it was cut off. */
export function lastAssistantText(messages: ReadonlyArray<{ role?: string; content?: unknown; customType?: string }>): string | undefined {
  return assistantTexts(messages, 1).texts[0];
}

/**
 * The result text a finished subagent's parent gets: the newest non-empty assistant text - unless a
 * custom injection or job notice sits between it and a previous text at least twice as long. That
 * is the signature of a worker that posted its report and then answered a late notice with a short
 * acknowledgment: the acknowledgment would bury the report, so the report is delivered instead. A
 * notice-triggered reply that is a real answer (not much shorter than what came before) still wins,
 * and without an inject in between the newest text always wins, so plain follow-up answers keep
 * working.
 */
export function subagentResultText(messages: ReadonlyArray<{ role?: string; content?: unknown; customType?: string }>): string | undefined {
  const { texts, injectBetween } = assistantTexts(messages, 2);
  const [last, prev] = texts;
  if (last === undefined) {
    return undefined;
  }
  if (injectBetween && prev !== undefined && prev.length >= 2 * last.length) {
    return prev;
  }
  return last;
}
