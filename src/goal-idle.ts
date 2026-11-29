// The idle goal reminder (ticket 361), its pure half: when to arm a one-shot timer for a session that settled with its goal
// still open, when to cancel it, and that it fires at most once per idle stretch. The goal extension reminds a session only
// while it works (pi/extensions/toriel-goal.ts); a session whose run ended with the goal open would otherwise sit idle until
// someone looks. The timers live in memory only: a daemon restart re-arms nothing (a crash must not wake every goal-holding
// session at once ten minutes later). The daemon's side (daemon-goal-idle.ts) supplies the clock, the checks and the delivery.

/** How long a session sits idle with an open goal before it is reminded: short enough that the prompt cache is probably still warm. */
export const IDLE_REMINDER_MS = 10 * 60_000;

/** Ticket 369: at most this many idle reminders are delivered across all sessions in any hour; one past it is dropped. */
export const IDLE_REMINDER_HOURLY_CAP = 6;

/** Ticket 371: a prompt sent this recently whose run has not started yet still counts as busy (its agent_start is on the way). */
export const PROMPT_IN_FLIGHT_MS = 60_000;

/** Whether another reminder fits under the hourly cap, given the times earlier ones were delivered (pure). */
export function underHourlyCap(sentAt: readonly number[], now: number, cap: number = IDLE_REMINDER_HOURLY_CAP): boolean {
  return sentAt.filter((t) => now - t < 60 * 60_000).length < cap;
}

/** The custom message type of the reminder, so the transcript and chat show it as what it is, not as a message the user wrote. */
export const IDLE_REMINDER_TYPE = "toriel-idle-reminder";

/** What a session is, as far as arming goes. */
export interface ArmFacts {
  /** It has a live pi child (not asleep, not dead). */
  live: boolean;
  /** A subagent session: never reminded (its parent drives it). */
  subagent: boolean;
  /** Open in another pi process. */
  external: boolean;
  /** Its goal exists and is open (not done, failed or needing help). */
  goalOpen: boolean;
}

/** May a reminder be armed for this session at all. */
export function mayArm(f: ArmFacts): boolean {
  return f.live && !f.subagent && !f.external && f.goalOpen;
}

/** How a run ended, as the settle hook knows it. */
export interface SettleFacts {
  /** pi's agent_settled said aborted (esc). */
  aborted: boolean;
  /** The run's last assistant message stopped on an error. */
  errored: boolean;
  /** This was a compaction ending, not an agent run settling. */
  compaction: boolean;
}

/** Does this settle start an idle stretch: a real agent run that ended on its own (not an abort, an error, or a compaction). */
export function settleStartsStretch(f: SettleFacts): boolean {
  return !f.compaction && !f.aborted && !f.errored;
}

/** The prompt the reminder delivers: self-contained (after /clear the session keeps its goal but not its conversation), quoting the goal. */
export function idleReminderText(goal: string, minutes: number): string {
  return [
    `Reminder from toriel (not the user): this session has been idle for ${minutes} minutes and its goal is still open: "${goal}".`,
    "If there is a next step you can take, take it. If the goal is achieved, mark it done with toriel_goal.",
    "If you cannot go on without the user, say in your reply what you need, then mark the goal needs_help with toriel_goal; if it cannot be achieved at all, tell the user why, then mark it failed.",
  ].join(" ");
}

/** The one line the transcript and chat show for the reminder. */
export function idleReminderLabel(minutes: number): string {
  return `goal reminder after ${minutes}m idle`;
}

interface Slot {
  timer?: ReturnType<typeof setTimeout>;
  /** Fired (or dropped) in this idle stretch: no re-arm until a real run starts or the goal changes. */
  reminded: boolean;
  /** The reminder was delivered and its run has not started yet: that run is the reminder's own, not fresh activity. */
  inFlight: boolean;
}

export interface IdleTimerOptions {
  delayMs: number;
  /** The timer went off for a session (by daemon session number); the daemon decides whether to deliver. */
  fire: (session: number) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (t: ReturnType<typeof setTimeout>) => void;
}

/** The per-session timers and the once-per-stretch bookkeeping. */
export class IdleTimers {
  private readonly slots = new Map<number, Slot>();
  private readonly o: Required<IdleTimerOptions>;

  constructor(opts: IdleTimerOptions) {
    this.o = {
      setTimer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      },
      clearTimer: (t) => clearTimeout(t),
      ...opts,
    };
  }

  private slot(session: number): Slot {
    let s = this.slots.get(session);
    if (!s) {
      s = { reminded: false, inFlight: false };
      this.slots.set(session, s);
    }
    return s;
  }

  /** Is a timer running for the session (tests). */
  armed(session: number): boolean {
    return this.slots.get(session)?.timer !== undefined;
  }

  /** Start the timer unless one runs or the session was already reminded in this stretch. */
  arm(session: number): boolean {
    const s = this.slot(session);
    if (s.timer !== undefined || s.reminded) {
      return false;
    }
    s.timer = this.o.setTimer(() => {
      s.timer = undefined;
      this.o.fire(session);
    }, this.o.delayMs);
    return true;
  }

  /** Stop the session's timer, if any; the stretch's bookkeeping stays. */
  cancel(session: number): void {
    const s = this.slots.get(session);
    if (s?.timer !== undefined) {
      this.o.clearTimer(s.timer);
      s.timer = undefined;
    }
  }

  /** The fire went out (delivered: its run is the reminder's own) or was dropped (nothing to deliver): either way this stretch is over. */
  fired(session: number, delivered: boolean): void {
    const s = this.slot(session);
    s.reminded = true;
    s.inFlight = delivered;
  }

  /**
   * A run starts. The reminder's own run (in flight) keeps the stretch reminded, so its settle cannot arm a second reminder;
   * any other run (a user prompt, a schedule, a message, a subagent result) ends the stretch, and the next settle may arm again.
   */
  runStarted(session: number): void {
    this.cancel(session);
    const s = this.slots.get(session);
    if (!s) {
      return;
    }
    if (s.inFlight) {
      s.inFlight = false;
      return;
    }
    s.reminded = false;
  }

  /** The goal was set, replaced, marked or cleared: the old stretch is moot (a new goal may be reminded of afresh). */
  goalChanged(session: number): void {
    this.cancel(session);
    const s = this.slots.get(session);
    if (s) {
      s.reminded = false;
      s.inFlight = false;
    }
  }

  /** The session's child stopped, crashed or the session was deleted: forget it. */
  forget(session: number): void {
    this.cancel(session);
    this.slots.delete(session);
  }
}
