// What the viewed session is doing right now ("thinking", "running bash", ...)
// and which messages are queued but not yet processed. The reducer folds pi's
// events into two fields on the view; ActivityLine renders them.
import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { queued, spinner, dim } from "./theme.ts";
import { stripControls } from "./util.ts";

export interface Activity {
  /** What the agent is doing, e.g. "thinking". */
  label: string;
  /** When the current run started (ms), for the elapsed timer. */
  since: number;
  /** Time spent blocked on a dialog (ms), left out of the elapsed timer. */
  pausedMs?: number;
  /** When the current dialog block began; set and cleared while rendering. */
  pausedAt?: number;
  /**
   * The open provider request: an assistant message_start with no message_end
   * yet. `last` is when it last produced anything (start or a streamed delta).
   * Tool and MCP time sits between messages, so it is never inside a span.
   */
  inference?: { last: number };
}

/** Silence inside an inference span before the strip says the provider is slow. */
export const SLOW_AFTER_MS = 30_000;

export interface ActivityState {
  activity?: Activity;
  /** Messages sent while a run was in flight, in delivery order. */
  queue: string[];
  /** A pending dialog: the agent is waiting on the user, not working. */
  dialog?: unknown;
}

/** Update `state` from one live pi event; `now` is injected for tests. */
export function reduceActivity(state: ActivityState, ev: Record<string, unknown>, now: number): void {
  const set = (label: string) => {
    state.activity = { since: now, ...state.activity, label };
  };
  const isAssistant = (ev.message as { role?: string } | undefined)?.role === "assistant";
  switch (ev.type as string) {
    case "agent_start":
      // pi emits agent_start again for every continued turn in one run (a task reminder's, a queued message's, a retry's);
      // the elapsed timer keeps the busy period's original start and only a run that starts from idle opens a fresh one
      if (!state.activity) {
        set("working");
      }
      break;
    case "agent_settled":
      state.activity = undefined;
      break;
    case "message_start":
      if (state.activity && isAssistant) {
        state.activity.inference = { last: now };
      }
      break;
    case "message_end":
      // any role: a non-assistant message_end mid-run would disarm the hint until the next assistant
      // message_start, which errs on the quiet side
      if (state.activity) {
        state.activity.inference = undefined;
      }
      break;
    case "message_update": {
      if (state.activity?.inference) {
        state.activity.inference.last = now;
      }
      const kind = String((ev.assistantMessageEvent as { type?: string } | undefined)?.type ?? "");
      if (kind.startsWith("thinking")) {
        set("thinking");
      } else if (kind.startsWith("text")) {
        set("writing");
      } else if (kind.startsWith("toolcall")) {
        set("calling a tool");
      }
      break;
    }
    case "tool_execution_start":
      set(`running ${String(ev.toolName ?? "tool")}`);
      break;
    case "tool_execution_end":
    case "auto_retry_end":
      set("working");
      break;
    case "compaction_end":
      // a manual compaction runs outside any agent run, so no agent_settled follows to clear it
      if (ev.reason === "manual") {
        state.activity = undefined;
      } else {
        set("working");
      }
      break;
    case "compaction_start":
      if (state.activity) {
        state.activity.inference = undefined;
      }
      set("compacting context");
      break;
    case "auto_retry_start":
      set(`retrying (${ev.attempt}/${ev.maxAttempts}) in ${Math.round(Number(ev.delayMs ?? 0) / 1000)}s`);
      break;
    case "queue_update":
      state.queue = [...((ev.steering as string[]) ?? []), ...((ev.followUp as string[]) ?? [])];
      break;
  }
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinnerFrame(now: number): string {
  return FRAMES[Math.floor(now / 100) % FRAMES.length] as string;
}

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  if (s < 60) {
    return `${s}s`;
  }
  if (s < 3600) {
    return `${Math.floor(s / 60)}m${two(s % 60)}s`;
  }
  const hours = Math.floor(s / 3600);
  const rest = `${two(Math.floor((s % 3600) / 60))}m${two(s % 60)}s`;
  return hours < 24 ? `${hours}h${rest}` : `${Math.floor(hours / 24)}d${two(hours % 24)}h${rest}`;
}

/** Elapsed run time with dialog waits taken out; frozen while a dialog is up. */
function runElapsed(state: ActivityState, a: Activity, now: number): { ms: number; waiting: boolean } {
  const waiting = state.dialog !== undefined;
  if (waiting && a.pausedAt === undefined) {
    a.pausedAt = now;
  } else if (!waiting && a.pausedAt !== undefined) {
    a.pausedMs = (a.pausedMs ?? 0) + (now - a.pausedAt);
    a.pausedAt = undefined;
  }
  const paused = (a.pausedMs ?? 0) + (a.pausedAt === undefined ? 0 : now - a.pausedAt);
  return { ms: now - a.since - paused, waiting };
}

/**
 * The daemon's word as a floor under the events (ticket 352): when a session's run begins (`streaming` turns on) and its view shows
 * no activity, it is working, whatever the events said - a view rebuilt after a reconnect, or a run whose start the view missed,
 * would otherwise sit still until its first thinking, text or tool event, which with thinking off can be a long wait. Only the
 * rising edge sets one: the flag lags behind agent_settled, so trusting its level there would bring a finished run's spinner back.
 * The falling edge clears instead: a run that ended without the view seeing an agent_settled (a crash mid-run, a settle lost with
 * the connection) would leave its spinner hanging on a session that settled long ago. The queue is untouched either way.
 */
export function floorActivity(state: ActivityState | undefined, meta: { streaming?: boolean }, wasStreaming: boolean, now: number): void {
  if (meta.streaming && !wasStreaming) {
    if (state && !state.activity) {
      state.activity = { label: "working", since: now };
    }
    return;
  }
  if (!meta.streaming && wasStreaming && state?.activity) {
    state.activity = undefined;
  }
}

/** The label prefix the queued-subagent override writes; the ctrl-b hint keys on it too (ticket 436). */
export const QUEUED_ACTIVITY_PREFIX = "waiting for a subagent slot";

/**
 * The queued-subagent wording (ticket 436): while a foreground toriel_agent call waits in the daemon's slot queue, nothing is
 * running, so when the daemon says the spawn still queues (`meta.subagentSlotWait`), "running toriel_agent" becomes "waiting for
 * a subagent slot (position N of M)", with the numbers refreshed as the line moves. The field's absence restores "running
 * toriel_agent" (the spawn started or ctrl-b moved it). Any other label is left alone, and so is a view without activity.
 * Like floorActivity: never throws, and the elapsed timer's `since` survives the rewrite.
 */
export function queuedActivity(state: ActivityState | undefined, meta: { subagentSlotWait?: { place: number; total: number } }): void {
  if (!state?.activity) {
    return;
  }
  const wait = meta.subagentSlotWait;
  const queued = state.activity.label.startsWith(QUEUED_ACTIVITY_PREFIX);
  if (wait && (state.activity.label === "running toriel_agent" || queued)) {
    state.activity = { ...state.activity, label: `${QUEUED_ACTIVITY_PREFIX} (position ${wait.place} of ${wait.total})` };
  } else if (!wait && queued) {
    state.activity = { ...state.activity, label: "running toriel_agent" };
  }
}

const MAX_QUEUED_LINES = 3;

/** Lines for the strip under the transcript: queued messages, then the spinner. */
export function activityLines(state: ActivityState, width: number, now: number): string[] {
  const lines: string[] = [];
  const shown = state.queue.slice(0, MAX_QUEUED_LINES);
  for (const text of shown) {
    lines.push(truncateToWidth(queued(`  queued: ${stripControls(text).replace(/\s+/g, " ")}`), width));
  }
  if (state.queue.length > shown.length) {
    lines.push(queued(`  queued: +${state.queue.length - shown.length} more`));
  }
  if (state.queue.length > 0) {
    // ticket 222: without this they arrive at the next step; the key stops the running one and sends them now
    lines.push(truncateToWidth(dim("  ctrl-s: send now (stops the running step)"), width));
  }
  if (state.activity) {
    const { ms, waiting } = runElapsed(state, state.activity, now);
    const label = waiting ? "waiting on you" : state.activity.label;
    // a shell command or a subagent the agent waits for can be moved to the background: say how
    const moveable = state.activity.label === "running bash" || state.activity.label === "running toriel_agent" || state.activity.label.startsWith(QUEUED_ACTIVITY_PREFIX);
    let hint = !waiting && moveable ? dim("  ctrl-b: run in background") : "";
    const silent = state.activity.inference ? now - state.activity.inference.last : 0;
    if (!waiting && silent >= SLOW_AFTER_MS) {
      hint = dim(`  slower than usual - ${formatElapsed(silent)}`);
    }
    lines.push(truncateToWidth(` ${spinner(spinnerFrame(now))} ${label} ${dim(formatElapsed(ms))}${hint}`, width));
  }
  return lines;
}

export class ActivityLine implements Component {
  state: ActivityState = { queue: [] };

  render(width: number): string[] {
    // One blank line always separates the transcript from what follows: the
    // strip when something is running, the input box's rule when idle.
    return ["", ...activityLines(this.state, width, Date.now())];
  }

  invalidate(): void {}
}
