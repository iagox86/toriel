// Per-session goals (ticket 258): one short text per session, kept across restarts, keyed by session UUID.
// Set with /goal, marked done by the user or the agent (the toriel_goal tool), cleared by the user or the
// session's delete; a fork copies the goal it was made from. A goal is in one of four states (tickets 355, 360):
// open; needs help (the agent cannot go on without the user; not terminal, the user's next prompt or opening the
// session puts it back to open); done (achieved); failed (the agent says it cannot be achieved, with a reason).
import * as fs from "node:fs";
import * as path from "node:path";
import type { ClientCommand, DistributiveOmit } from "./shared.ts";
import { errText, readJsonOr, writeJsonAtomic } from "./util.ts";

/** Where a goal stands (tickets 355, 360). Done and failed are terminal; needs help waits on the user. */
export type GoalState = "open" | "needs-help" | "done" | "failed";

/** The states the agent or the user can mark (open comes from a set, or from the user acknowledging needs help). */
export type MarkedState = Exclude<GoalState, "open">;

/** One session's goal: what it is working towards, when it was set, and where it stands. */
export interface GoalRecord {
  text: string;
  /** When the goal was set (ms since epoch). */
  setAt: number;
  /** Absent = open. */
  state?: GoalState;
  /** When the state last changed (ms since epoch); absent while it never has. A stale acknowledgment is told apart by it. */
  stateAt?: number;
  /** Who marked the state ("user" via /goal, "agent" via the toriel_goal tool). */
  stateBy?: "user" | "agent";
  /** Why it failed or what help it needs (failed and needs help). */
  reason?: string;
}

/** One change to a session's goal, kept after the goal itself is gone, so a replayed transcript can still say it happened (ticket 348). */
export interface GoalEvent {
  kind: "set" | "cleared" | MarkedState;
  /** The goal's text at the time. */
  text: string;
  /** When it happened (ms since epoch). */
  at: number;
  /** Who marked it (done, failed, needs help). */
  by?: "user" | "agent";
  /** Why (failed, needs help). */
  reason?: string;
}

const EVENT_KINDS: readonly string[] = ["set", "cleared", "done", "failed", "needs-help"];

/** A goal's state, reading an old goals.json record (`done: true`, before ticket 355) as done. */
export function stateOf(record: Pick<GoalRecord, "state"> | undefined): GoalState {
  return record?.state ?? "open";
}

/** A record from disk in today's shape: an old `done`/`doneAt`/`doneBy` record becomes state done, and the old fields go. */
function upgradeRecord(raw: GoalRecord & { done?: boolean; doneAt?: number; doneBy?: "user" | "agent" }): GoalRecord {
  const { done, doneAt, doneBy, ...rest } = raw;
  if (done === true && rest.state === undefined) {
    return { ...rest, state: "done", ...(doneAt !== undefined ? { stateAt: doneAt } : {}), ...(doneBy !== undefined ? { stateBy: doneBy } : {}) };
  }
  return rest;
}

/** Events kept per session; older ones drop off (a transcript line about a goal from long ago is not worth an unbounded file). */
export const GOAL_LOG_MAX = 50;

interface GoalsFile {
  goals: Record<string, GoalRecord>;
  log?: Record<string, GoalEvent[]>;
}

export type GoalAction = "set" | "done" | "failed" | "clear" | "get";

/**
 * The action a typed /goal line asks for (ticket 258): exactly single-word done, failed, clear or get (and bare /goal, which shows), is that
 * action; anything else is the goal text - so "/goal fix the build" sets it, "/goal done" marks it done, and "/goal done with refactor"
 * sets a goal whose text is "done with refactor". `set <text>` spells a set whose text is an action word.
 */
export function goalAction(words: string): { action: GoalAction; text: string } | { error: string } {
  const parts = words.trim().split(/\s+/).filter(Boolean);
  const head = parts[0]?.toLowerCase();
  if (head === undefined) {
    return { action: "get", text: "" };
  }
  if (parts.length === 1 && (head === "done" || head === "failed" || head === "clear" || head === "get")) {
    return { action: head, text: "" };
  }
  const text = (head === "set" ? parts.slice(1) : parts).join(" ");
  if (!text) {
    return { error: "no text given - /goal <text> sets one (/goal shows the current goal)" };
  }
  return { action: "set", text };
}

/** One goal as the sessions broadcast carries it: enough for the switcher rows (text and state), plus when it last changed (ticket 258). */
export interface GoalSummary {
  text: string;
  state: GoalState;
  /** When the goal was last set or changed state: a changed stamp is a goal change even when text and state are the same (ticket 348), and what an acknowledgment of needs help names (ticket 360). */
  at: number;
}

/** The stamp a summary and a session row carry: the last state change, else the set. */
export function goalStamp(record: GoalRecord): number {
  return record.stateAt ?? record.setAt;
}

/** What /goal says once the daemon has answered: for clear, the record it removed (null when the session had none), else the record after the change (null when none results). */
export function goalNote(action: GoalAction, rec: GoalRecord | null): string {
  if (action === "clear") {
    return rec ? "goal cleared" : "no goal to clear";
  }
  if (!rec) {
    return action === "done" || action === "failed" ? `no goal to mark ${action}` : "no goal - /goal <text> to set one";
  }
  if (action === "done" || action === "failed") {
    return `goal marked ${action}: ${rec.text}`;
  }
  if (action === "set") {
    return `goal set: ${rec.text}`;
  }
  const state = stateOf(rec);
  if (state === "open") {
    return `goal: ${rec.text}`;
  }
  const word = state === "needs-help" ? "needs help" : state;
  const who = rec.stateBy === "agent" ? ", by the agent" : "";
  return `goal: ${rec.text} (${word}${who}${rec.reason ? `: ${rec.reason}` : ""})`;
}

export class GoalStore {
  private goals = new Map<string, GoalRecord>();
  private log = new Map<string, GoalEvent[]>();
  private readonly file: string;
  private readonly now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
  }

  load(): void {
    const data = readJsonOr<Partial<GoalsFile>>(this.file, {});
    this.goals = new Map(
      Object.entries(data.goals ?? {})
        .filter(([, g]) => typeof g?.text === "string" && typeof g?.setAt === "number")
        .map(([id, g]): [string, GoalRecord] => [id, upgradeRecord(g)]),
    );
    this.log = new Map(
      Object.entries(data.log ?? {})
        .map(([id, events]): [string, GoalEvent[]] => [id, Array.isArray(events) ? events.filter((e) => typeof e?.text === "string" && typeof e?.at === "number" && EVENT_KINDS.includes(e?.kind)) : []])
        .filter(([, events]) => events.length > 0),
    );
  }

  /** The session's goal changes, oldest first (ticket 348): kept after a clear, gone with the session. */
  history(sessionId: string): GoalEvent[] {
    return [...(this.log.get(sessionId) ?? [])];
  }

  private record(sessionId: string, event: GoalEvent): void {
    this.log.set(sessionId, [...(this.log.get(sessionId) ?? []), event].slice(-GOAL_LOG_MAX));
  }

  get(sessionId: string | undefined): GoalRecord | undefined {
    return sessionId === undefined ? undefined : this.goals.get(sessionId);
  }

  /**
   * The stamp for the next change of a session's goal: now, but always past the goal's current stamp (ticket 373). An ack names the
   * state it saw by its stamp, so two changes in one millisecond must not share one, or an ack of the older could open the newer.
   */
  private nextStamp(sessionId: string): number {
    const had = this.goals.get(sessionId);
    return had ? Math.max(this.now(), goalStamp(had) + 1) : this.now();
  }

  /** Set or replace a session's goal (a new goal is not done); returns the record. */
  set(sessionId: string, text: string): GoalRecord {
    const record: GoalRecord = { text, setAt: this.nextStamp(sessionId) };
    this.goals.set(sessionId, record);
    this.record(sessionId, { kind: "set", text, at: record.setAt });
    this.save();
    return record;
  }

  /** Mark the session's goal done; returns the record, or undefined when there is none to mark. */
  done(sessionId: string, by: "user" | "agent"): GoalRecord | undefined {
    return this.mark(sessionId, "done", by);
  }

  /**
   * Put the session's goal in a marked state (done, failed, needs help); returns the record, or undefined when there is none.
   * A change of state (or of reason) is an event and a new stamp; marking the state it is already in, with the same reason,
   * changes nothing, so a repeated call posts no second line.
   */
  mark(sessionId: string, state: MarkedState, by: "user" | "agent", reason?: string): GoalRecord | undefined {
    const record = this.goals.get(sessionId);
    if (!record) {
      return undefined;
    }
    if (stateOf(record) === state && (record.reason ?? "") === (reason ?? "")) {
      return record;
    }
    record.state = state;
    record.stateAt = this.nextStamp(sessionId);
    record.stateBy = by;
    if (reason) {
      record.reason = reason;
    } else {
      delete record.reason;
    }
    this.record(sessionId, { kind: state, text: record.text, at: record.stateAt, by, ...(reason ? { reason } : {}) });
    this.save();
    return record;
  }

  /**
   * The user has seen a needs-help goal (opened the session, or prompted it): back to open, with no event (it is not a goal
   * change worth a line, and must not look like one). `at`, when given, is the stamp the caller saw: a goal marked again since
   * (a stale row, another controller) is left alone. Returns the record when it changed.
   */
  acknowledge(sessionId: string, at?: number): GoalRecord | undefined {
    const record = this.goals.get(sessionId);
    if (!record || stateOf(record) !== "needs-help" || (at !== undefined && goalStamp(record) !== at)) {
      return undefined;
    }
    record.state = "open";
    record.stateAt = this.nextStamp(sessionId);
    delete record.stateBy;
    delete record.reason;
    this.save();
    return record;
  }

  /** Forget the goal (its history stays); returns the one it had, or undefined when there was none. */
  clear(sessionId: string): GoalRecord | undefined {
    const record = this.goals.get(sessionId);
    if (record && this.goals.delete(sessionId)) {
      this.record(sessionId, { kind: "cleared", text: record.text, at: this.now() });
      this.save();
    }
    return record;
  }

  /** The session is gone: drop its goal and its history. */
  remove(sessionId: string): void {
    const had = this.goals.delete(sessionId);
    if (this.log.delete(sessionId) || had) {
      this.save();
    }
  }

  /** Every goal, by session UUID, as a summary: what the sessions broadcast carries, so rows without a live meta (after a daemon restart) still show the goal. */
  summary(): Record<string, GoalSummary> {
    const out: Record<string, GoalSummary> = {};
    for (const [id, record] of this.goals) {
      out[id] = { text: record.text, state: stateOf(record), at: goalStamp(record) };
    }
    return out;
  }

  /**
   * Give `to` its own copy of `from`'s goal, state and history included (a /fork copy keeps the job it was made from, and its
   * transcript the lines about it). A needs-help goal arrives open: the question may already be answered in the original.
   */
  copy(from: string, to: string): boolean {
    const record = this.goals.get(from);
    const log = this.log.get(from);
    if (log) {
      this.log.set(to, [...log]);
    }
    if (record) {
      const copy: GoalRecord = { ...record };
      if (stateOf(copy) === "needs-help") {
        copy.state = "open";
        delete copy.stateBy;
        delete copy.reason;
      }
      this.goals.set(to, copy);
    }
    if (record || log) {
      this.save();
    }
    return record !== undefined;
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, { goals: Object.fromEntries(this.goals), log: Object.fromEntries(this.log) } satisfies GoalsFile);
  }
}

/** Send one goal command to the daemon and say what it answered, as a /goal note: the request-and-error mapping both /goal handlers share (ticket 258). */
export async function requestGoal(
  h: { request(cmd: DistributiveOmit<ClientCommand, "id">, timeoutMs?: number): Promise<unknown> },
  sessionId: string,
  action: GoalAction,
  text?: string,
): Promise<string> {
  try {
    const rec = (await h.request(
      { type: "goal", action: action === "failed" ? "fail" : action, sessionId, ...(action === "set" ? { text } : {}), ...(action === "done" || action === "failed" ? { by: "user" as const } : {}) },
      5000,
    )) as GoalRecord | null;
    return goalNote(action, rec);
  } catch (err) {
    const stale = err instanceof Error && /timed out/.test(err.message);
    if (stale) {
      return "goal: no answer from the daemon (is it older than this toriel? restart it: toriel kill-server)";
    }
    return `goal failed: ${errText(err)}`;
  }
}
