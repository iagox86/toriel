// Keeps the machine from suspending while toriel has work: a session with a
// turn running, a scheduled run coming up soon, or a session waiting on a
// dialog inside its grace window (sleepDialogGrace). It holds a logind inhibitor
// lock (systemd-inhibit) in a small child process for as long as that is true
// and lets go otherwise. The child watches the daemon's pid, so a daemon that
// dies without cleaning up does not leave the machine awake forever.
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import type { Schedule } from "./scheduler.ts";
import { errText } from "./util.ts";
import { parseDurationText } from "./when.ts";

/** A scheduled run closer than this keeps the machine awake; a later one does not (a long wait should not hold a laptop open). */
export const AWAKE_BEFORE_FIRE_MS = 30 * 60_000;

/** Ticket 435: how long a session waiting on a dialog keeps the machine awake (the sleepDialogGrace setting's default). */
export const DEFAULT_DIALOG_GRACE_MS = 30 * 60_000;

/** The sleep grace to hold for: the sleepDialogGrace setting, or the default when it is unset (a value the settings layer refused is theirs to report). */
export function dialogGraceMs(text: string | undefined): number {
  const d = text === undefined ? undefined : parseDurationText(text);
  return d?.ok ? d.ms : DEFAULT_DIALOG_GRACE_MS;
}

/** What the sleep logic reads off a session; DaemonSession and the test fixtures satisfy it. */
export interface DialogWaiter {
  /** The session's uuid, what a Schedule fires into. */
  sessionId?: string;
  id?: number;
  streaming: boolean;
  compacting: boolean;
  pendingDialog?: boolean;
  /** When the open dialog arrived, whatever kind it is; undefined keeps holding, defensively. */
  dialogAt?: number;
}

/** A running or still-queued subagent, narrowed to what the sleep logic reads (SubagentRecord and QueuedSpawn map onto it). */
export interface SubagentWait {
  /** The uuid of the session that waits. */
  parent: string;
  /** The daemon session of the child; missing while the spawn still waits for a slot. */
  session?: number;
  /** A background one no longer holds its parent's call: the parent may be working on something else. */
  background: boolean;
  /** "queued", or the SubagentState for a started one. */
  state: string;
}

/** A session whose turn is open and which waits on a dialog that has outstayed the grace. */
function dialogPastGrace(
  s: { streaming: boolean; pendingDialog?: boolean; dialogAt?: number },
  now: number,
  graceMs: number,
): boolean {
  return s.streaming && s.pendingDialog === true && s.dialogAt !== undefined && now - s.dialogAt >= graceMs;
}

/** A session whose turn is open and which waits on a dialog: it holds only while the dialog is young (or of unknown age, defensively). */
export function dialogHoldsAwake(
  sessions: ReadonlyArray<Pick<DialogWaiter, "streaming" | "pendingDialog" | "dialogAt">>,
  now: number,
  graceMs: number = DEFAULT_DIALOG_GRACE_MS,
): boolean {
  return sessions.some((s) => s.streaming && s.pendingDialog === true && !dialogPastGrace(s, now, graceMs));
}

/** Whether a session's dialog has waited past the grace: then it no longer keeps the machine awake (ticket 435). */
export function dialogWaitedPastGrace(
  sessions: ReadonlyArray<Pick<DialogWaiter, "streaming" | "pendingDialog" | "dialogAt">>,
  now: number,
  graceMs: number = DEFAULT_DIALOG_GRACE_MS,
): boolean {
  return sessions.some((s) => dialogPastGrace(s, now, graceMs));
}

/**
 * A parent streaming only because it waits on foreground subagents stops holding when every open foreground wait is a child
 * stuck past the grace (ticket 435): queued spawns keep it holding, and a background subagent counts only through its own turn.
 */
export function parentReleasedByGracedChildren(
  parent: { sessionId?: string },
  sessions: ReadonlyArray<DialogWaiter>,
  waits: ReadonlyArray<SubagentWait>,
  now: number,
  graceMs: number = DEFAULT_DIALOG_GRACE_MS,
): boolean {
  if (parent.sessionId === undefined) {
    return false;
  }
  const open = waits.filter((w) => w.parent === parent.sessionId && !w.background);
  if (open.length === 0 || open.some((w) => w.state === "queued")) {
    return false;
  }
  return open.every((w) => {
    if (w.session === undefined) {
      return false;
    }
    const child = sessions.find((x) => x.id === w.session);
    return child !== undefined && !child.compacting && dialogPastGrace(child, now, graceMs);
  });
}

/** Should the machine stay awake: any session working, an active schedule due within `AWAKE_BEFORE_FIRE_MS`, or a dialog still inside its grace. */
export function needsAwake(
  sessions: ReadonlyArray<DialogWaiter>,
  schedules: readonly Schedule[],
  now: number,
  graceMs: number = DEFAULT_DIALOG_GRACE_MS,
  waits: ReadonlyArray<SubagentWait> = [],
): boolean {
  for (const s of sessions) {
    if (s.compacting) {
      return true;
    }
    if (s.streaming && !s.pendingDialog && !parentReleasedByGracedChildren(s, sessions, waits, now, graceMs)) {
      return true;
    }
  }
  if (dialogHoldsAwake(sessions, now, graceMs)) {
    return true;
  }
  for (const s of schedules) {
    if (s.state !== "active" || s.nextFire === undefined) {
      continue;
    }
    const delta = s.nextFire - now;
    if (delta >= 0 && delta < AWAKE_BEFORE_FIRE_MS) {
      return true;
    }
    if (delta < 0) {
      // the scheduler holds an overdue fire while its session cannot take it; one past the dialog grace may sleep (the fire goes out
      // late, flagged, once the dialog is answered) - so does one that only streams for foreground children whose dialogs graced out
      const held = sessions.find((x) => x.sessionId === s.session);
      const stuck = held !== undefined && !held.compacting && (dialogPastGrace(held, now, graceMs) || (held.streaming && held.pendingDialog !== true && parentReleasedByGracedChildren(held, sessions, waits, now, graceMs)));
      if (!stuck) {
        return true;
      }
    }
  }
  return false;
}

type Child = Pick<ChildProcess, "kill" | "once">;
export type SpawnFn = (command: string, args: string[]) => Child;

export interface InhibitorOptions {
  spawn?: SpawnFn;
  log: (message: string) => void;
  /** Pid the lock child watches; when it is gone the child exits and the lock is released. */
  ownerPid?: number;
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** A child that dies sooner than this after starting is treated as "this does not work here", not retried. */
const TOO_QUICK_MS = 3_000;

export class SleepInhibitor {
  private child: Child | undefined;
  private startedAt = 0;
  private disabled: boolean;
  private readonly spawn: SpawnFn;
  private readonly log: (message: string) => void;
  private readonly ownerPid: number;
  private readonly now: () => number;

  constructor(opts: InhibitorOptions) {
    this.spawn = opts.spawn ?? ((command, args) => nodeSpawn(command, args, { stdio: "ignore" }));
    this.log = opts.log;
    this.ownerPid = opts.ownerPid ?? process.pid;
    this.now = opts.now ?? Date.now;
    // logind is Linux's; elsewhere there is nothing to ask
    this.disabled = (opts.platform ?? process.platform) !== "linux";
  }

  get held(): boolean {
    return this.child !== undefined;
  }

  /** Hold the lock while `awake`, release it otherwise; `why` says in the release line what let go (`dialogWaitedPastGrace`, ticket 435). Cheap to call often. */
  update(awake: boolean, why?: string): void {
    if (this.disabled) {
      return;
    }
    if (awake && !this.child) {
      this.acquire();
    } else if (!awake && this.child) {
      this.release(why ?? "nothing is running or due soon");
    }
  }

  /** Let go of the lock for good (daemon shutdown). */
  stop(): void {
    this.disabled = true;
    this.release("shutting down");
  }

  private acquire(): void {
    const watch = `while kill -0 ${this.ownerPid} 2>/dev/null; do sleep 5; done`;
    let child: Child;
    try {
      child = this.spawn("systemd-inhibit", ["--what=idle:sleep", "--who=toriel", "--why=an agent is working or a scheduled run is due soon", "--mode=block", "sh", "-c", watch]);
    } catch (err) {
      this.giveUp(errText(err));
      return;
    }
    this.child = child;
    this.startedAt = this.now();
    child.once("error", (err) => {
      if (this.child === child) {
        this.child = undefined;
      }
      this.giveUp(err.message);
    });
    child.once("exit", () => {
      if (this.child !== child) {
        return;
      }
      this.child = undefined;
      if (this.now() - this.startedAt < TOO_QUICK_MS) {
        this.giveUp("systemd-inhibit exited right away");
      }
    });
    this.log("sleep inhibited (a session is working or a scheduled run is due soon)");
  }

  private release(why: string): void {
    const child = this.child;
    if (!child) {
      return;
    }
    this.child = undefined;
    child.kill();
    this.log(`sleep allowed again (${why})`);
  }

  private giveUp(reason: string): void {
    if (!this.disabled) {
      this.disabled = true;
      this.log(`cannot inhibit sleep (${reason}); not trying again. Set preventSleep: false in the toriel settings to silence this.`);
    }
  }
}
