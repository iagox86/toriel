// The idle goal reminder (ticket 361), the daemon's side: it hears the settle, run-start, stop and goal-change hooks, keeps
// the timers (goal-idle.ts) and, when one goes off, delivers the reminder only if the session is still idle, live, unparked,
// within its usage budget and holding an open goal - re-checked right before the delivery, since a reminder must never land
// mid-run. A dropped reminder is not retried: whatever made the session busy ended the idle stretch.
import * as fs from "node:fs";
import { deliverToSession } from "./daemon-handlers-bridge.ts";
import type { DaemonContext } from "./daemon-context.ts";
import type { DaemonSession } from "./daemon-session.ts";
import { IDLE_REMINDER_MS, IDLE_REMINDER_TYPE, IdleTimers, idleReminderLabel, idleReminderText, mayArm, PROMPT_IN_FLIGHT_MS, settleStartsStretch, underHourlyCap } from "./goal-idle.ts";
import { stateOf } from "./goals.ts";
import { isParked, loadGroups } from "./groups.ts";
import { errText } from "./util.ts";

export interface GoalIdleOptions {
  delayMs?: number;
  /** Why scheduled runs are held for this session's provider right now (the scheduler's usage-budget hold), or undefined. */
  budget?: (uuid: string) => string | undefined;
  /** Whether the session is parked (default: the groups file and the session file's time). */
  parked?: (s: DaemonSession) => boolean;
  log?: (line: string) => void;
  /** The clock (tests). */
  now?: () => number;
}

function parkedNow(s: DaemonSession): boolean {
  if (!s.sessionId || !s.sessionFile) {
    return false;
  }
  try {
    return isParked(loadGroups(), s.sessionId, fs.statSync(s.sessionFile).mtimeMs);
  } catch {
    return false;
  }
}

/** The reminder delay: TORIEL_GOAL_IDLE_MS (tests), else ten minutes. */
export function goalIdleDelay(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.TORIEL_GOAL_IDLE_MS);
  return Number.isFinite(n) && n > 0 ? n : IDLE_REMINDER_MS;
}

export class GoalIdleReminders {
  private readonly ctx: () => DaemonContext;
  private readonly timers: IdleTimers;
  private readonly delayMs: number;
  private readonly budget: (uuid: string) => string | undefined;
  private readonly parked: (s: DaemonSession) => boolean;
  private readonly log: (line: string) => void;
  /** Sessions whose run's last assistant message stopped on an error: that settle starts no stretch. */
  private readonly errored = new Set<number>();
  private readonly now: () => number;
  /** When reminders were delivered, across sessions, for the hourly cap (ticket 369); only the last hour is kept. */
  private sentAt: number[] = [];

  constructor(ctx: () => DaemonContext, opts: GoalIdleOptions = {}) {
    this.ctx = ctx;
    this.delayMs = opts.delayMs ?? IDLE_REMINDER_MS;
    this.budget = opts.budget ?? (() => undefined);
    this.parked = opts.parked ?? parkedNow;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.timers = new IdleTimers({ delayMs: this.delayMs, fire: (id) => void this.fire(id) });
  }

  /** Is a reminder timer running for the session (tests). */
  armed(session: number): boolean {
    return this.timers.armed(session);
  }

  private facts(s: DaemonSession) {
    const c = this.ctx();
    const goal = c.goals.get(s.sessionId);
    return {
      live: s.child !== undefined && !s.dead,
      subagent: c.subagents.isSubagent(s),
      external: s.sessionFile !== undefined && c.presence.has(s.sessionFile),
      goalOpen: goal !== undefined && stateOf(goal) === "open",
    };
  }

  /** Each finished assistant message: remember whether the run ended on an error. */
  noteAssistant(s: DaemonSession, stopReason: string | undefined): void {
    if (stopReason === "error") {
      this.errored.add(s.id);
    } else if (stopReason !== undefined) {
      this.errored.delete(s.id);
    }
  }

  /** A run settled or a compaction ended: arm when a real run ended on its own with the goal open. */
  onSettled(s: DaemonSession, info: { aborted?: boolean; compaction?: boolean } = {}): void {
    const errored = !info.compaction && this.errored.has(s.id);
    if (!info.compaction) {
      this.errored.delete(s.id);
    }
    if (!settleStartsStretch({ aborted: info.aborted === true, errored, compaction: info.compaction === true })) {
      return;
    }
    if (mayArm(this.facts(s)) && this.timers.arm(s.id)) {
      this.log(`session ${s.id}: goal still open at the end of the run; reminding in ${Math.max(1, Math.round(this.delayMs / 60_000))}m if it stays idle`);
    }
  }

  /** A run starts (any source): the timer goes; whether the stretch is over depends on whose run it is (goal-idle.ts). */
  onRunStart(s: DaemonSession): void {
    this.timers.runStarted(s.id);
  }

  /** The child stopped, crashed or was deactivated, or the session was deleted. */
  forget(s: DaemonSession): void {
    this.timers.forget(s.id);
    this.errored.delete(s.id);
  }

  /**
   * The goal of the session with this UUID changed. A set (or replace) on a live, settled session arms at once; a mark (done,
   * failed, needs help) or a clear only cancels. An acknowledgment of needs help is not a goal change and never comes here:
   * a glance at the row must not buy the agent a wake-up.
   */
  goalChanged(uuid: string, action: "set" | "marked" | "cleared"): void {
    const s = this.ctx().registry.all().find((x) => x.sessionId === uuid);
    if (!s) {
      return;
    }
    this.timers.goalChanged(s.id);
    if (action === "set" && !s.streaming && !s.compacting && mayArm(this.facts(s))) {
      this.timers.arm(s.id);
    }
  }

  private async fire(id: number): Promise<void> {
    const c = this.ctx();
    const s = c.registry.get(id);
    if (!s) {
      return;
    }
    const drop = (why: string): void => {
      this.timers.fired(id, false);
      this.log(`session ${id}: goal reminder dropped (${why})`);
    };
    if (!mayArm(this.facts(s))) {
      drop("no open goal, or the session is not live");
      return;
    }
    if (this.parked(s)) {
      // a reminder turn writes the file, which unparks it, and a run start re-publishes a parked published session
      drop("parked");
      return;
    }
    const held = s.sessionId ? this.budget(s.sessionId) : undefined;
    if (held) {
      drop(held);
      return;
    }
    const now = this.now();
    // deliverToSession would await this; done first, so the busy and cap checks below are the last things before the delivery (ticket 371)
    if (s.sessionBridge === undefined) {
      await c.children.detectBridge(s);
    }
    if (s.streaming) {
      // a run started during the await: its start already ended this stretch (onRunStart), and its settle may arm the next one,
      // so this fire must not mark the new stretch as reminded
      this.log(`session ${id}: goal reminder dropped (a run started)`);
      return;
    }
    // checked right before the delivery, with nothing awaited in between: a reminder must never land mid-run. A prompt sent
    // whose run has not started yet counts too (ticket 371): its agent_start is on the way, and the reminder would join that run.
    // promptSentAt is stamped with Date.now (handlePrompt, deliverToSession), so it is compared on that clock, not this.now
    const inFlight = s.promptSentAt !== undefined && Date.now() - s.promptSentAt < PROMPT_IN_FLIGHT_MS;
    if (!mayArm(this.facts(s)) || s.compacting || s.pendingDialog || s.held || s.spawning || s.starting || inFlight) {
      drop("the session is busy");
      return;
    }
    // checked and reserved here, with nothing awaited in between: concurrent fires cannot all pass the cap (ticket 369). A slot
    // is given back if the delivery fails.
    if (!underHourlyCap(this.sentAt, now)) {
      drop("the hourly cap on idle reminders across sessions is reached");
      return;
    }
    const goal = c.goals.get(s.sessionId);
    const minutes = Math.max(1, Math.round(this.delayMs / 60_000));
    const label = idleReminderLabel(minutes);
    this.timers.fired(id, true);
    this.sentAt = [...this.sentAt.filter((t) => now - t < 60 * 60_000), now];
    try {
      await deliverToSession(c, s, idleReminderText(goal?.text ?? "", minutes), { type: IDLE_REMINDER_TYPE, data: { label }, label });
      this.log(`session ${id}: ${label}`);
    } catch (err) {
      this.timers.fired(id, false);
      const at = this.sentAt.lastIndexOf(now);
      if (at >= 0) {
        this.sentAt.splice(at, 1);
      }
      this.log(`session ${id}: goal reminder failed: ${errText(err)}`);
    }
  }
}
