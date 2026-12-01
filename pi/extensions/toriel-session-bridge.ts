// toriel session bridge: takes injection requests from the toriel daemon as the
// extension command `/toriel-inject {"id","text"}` (sent over the child's own RPC
// pipe, handled at once even mid-run, never entering the user history) and
// delivers each as a `toriel-inject` custom message: at the next turn boundary
// while the agent is working, or by starting a turn when it is idle. pi's own
// text-matched steering queue is never used (see docs/design.md, "Session
// bridge"). Runs only in children the toriel daemon starts (TORIEL_CHILD).
//
// Delivery is confirmed from the transcript: a message counts as delivered once
// its id is in the session branch. The daemon sees the same append as a
// message_start event; this file also reports failures and anything handed to pi
// that never reached the transcript (an abort between the hook and the append),
// which it puts back in the queue.

interface Ctx {
  sessionManager: { getBranch(): Array<{ type?: string; customType?: string; details?: { id?: string } }> };
  ui: { setStatus(key: string, text: string | undefined): void };
}
interface Pi {
  on(event: string, handler: (event: unknown, ctx: Ctx) => unknown): unknown;
  registerCommand(name: string, options: { description?: string; handler: (args: string, ctx: Ctx) => Promise<void> }): void;
  sendMessage(message: { customType: string; content: string; display: boolean; details: unknown }, options?: { triggerTurn?: boolean }): Promise<void>;
}

export const INJECT_COMMAND = "toriel-inject";
export const CUSTOM_TYPE = "toriel-inject";
export const STATUS_KEY = "toriel-bridge";
/** The `!command` result message: `details` carries the command, output and exit status, so nothing has to parse `content`. */
export const LOCAL_COMMAND_TYPE = "toriel-local-command";
/** The custom message types a request may ask for (the daemon is trusted, but a typo should fail loudly, not invent a type). */
/** A prompt a toriel command generated (/init, /continue, /mcp explore; ticket 302): `details.command` is what the user typed. */
export const COMMAND_PROMPT_TYPE = "toriel-command-prompt";
/** The idle goal reminder (ticket 361): the model reads the prompt, the transcript and chat show `details.label`. */
export const IDLE_REMINDER_TYPE = "toriel-idle-reminder";
/** A check report (ticket 314): the model reads the failures, the transcript and chat show `details.label`. */
export const CHECK_TYPE = "toriel-check";
/** A subagent's "your budget is nearly spent, write your report" (ticket 382). */
export const BUDGET_TYPE = "toriel-budget";
export const REQUEST_TYPES: ReadonlySet<string> = new Set([CUSTOM_TYPE, LOCAL_COMMAND_TYPE, COMMAND_PROMPT_TYPE, IDLE_REMINDER_TYPE, CHECK_TYPE, BUDGET_TYPE]);
/**
 * Types that only ride along a run that goes on by itself: at a boundary where the run would end they are dropped, not
 * appended with a continue, and an idle session never gets a turn started for one. A budget warning that arrived as the
 * subagent was finishing must not buy it another turn, or its last message, the one the parent receives, would be a reply
 * to the warning instead of its report.
 */
export const RIDE_ALONG_TYPES: ReadonlySet<string> = new Set([BUDGET_TYPE]);
const ridesAlong = (p: { type?: string }): boolean => p.type !== undefined && RIDE_ALONG_TYPES.has(p.type);

interface Pending {
  id: string;
  text: string;
  /** The custom message type (default `toriel-inject`) and the structured fields that go in `details` beside the id. */
  type?: string;
  data?: Record<string, unknown>;
}

/** Parse the argument of `/toriel-inject`; undefined when it is not a well-formed request. */
export function parseInject(args: string): Pending | undefined {
  try {
    const v = JSON.parse(args) as { id?: unknown; text?: unknown; type?: unknown; data?: unknown };
    if (typeof v.id === "string" && v.id && typeof v.text === "string") {
      if (v.type !== undefined && (typeof v.type !== "string" || !REQUEST_TYPES.has(v.type))) {
        return undefined;
      }
      const data = typeof v.data === "object" && v.data !== null && !Array.isArray(v.data) ? (v.data as Record<string, unknown>) : undefined;
      return { id: v.id, text: v.text, ...(v.type ? { type: v.type } : {}), ...(data ? { data } : {}) };
    }
  } catch {
    // fall through
  }
  return undefined;
}

/** The custom_message draft pi appends at a boundary. */
export function entryFor(p: Pending) {
  return { type: "custom_message" as const, customType: p.type ?? CUSTOM_TYPE, content: p.text, display: true, details: { ...p.data, id: p.id } };
}

/**
 * The injection queue, apart from pi's API so it can be tested: `pending` waits for
 * a delivery chance, `inflight` was handed to pi and is not yet seen in the transcript.
 */
export class InjectQueue {
  readonly pending: Pending[] = [];
  readonly inflight = new Map<string, Pending>();

  add(p: Pending): void {
    this.pending.push(p);
  }

  /** Everything pending moves to inflight and is returned as entries for pi to append. */
  takeAll(): Pending[] {
    const taken = this.pending.splice(0);
    for (const p of taken) {
      this.inflight.set(p.id, p);
    }
    return taken;
  }

  /** The oldest pending one, moved to inflight (for an idle send). */
  takeOne(): Pending | undefined {
    const p = this.pending.shift();
    if (p) {
      this.inflight.set(p.id, p);
    }
    return p;
  }

  /**
   * Compare inflight with the ids found in the transcript: those present are confirmed
   * (returned). Those missing are put back at the front of the queue in their order when
   * `requeueMissing` (only safe once the run is over; mid-run the append may just be late).
   */
  settle(seen: ReadonlySet<string>, requeueMissing: boolean): { confirmed: string[]; requeued: string[] } {
    const confirmed: string[] = [];
    const back: Pending[] = [];
    for (const [id, p] of this.inflight) {
      if (seen.has(id)) {
        confirmed.push(id);
        this.inflight.delete(id);
      } else if (requeueMissing) {
        back.push(p);
        this.inflight.delete(id);
      }
    }
    this.pending.unshift(...back);
    return { confirmed, requeued: back.map((p) => p.id) };
  }

  /** A send that threw: it is not inflight any more. */
  drop(id: string): void {
    this.inflight.delete(id);
  }

  /** Take the pending ride-along messages out (the run they were for is ending); returns them. */
  dropRideAlong(): Pending[] {
    const gone = this.pending.filter(ridesAlong);
    const kept = this.pending.filter((p) => !ridesAlong(p));
    this.pending.splice(0, this.pending.length, ...kept);
    return gone;
  }
}

export default function (pi: Pi) {
  if (!process.env.TORIEL_CHILD) {
    return;
  }
  const queue = new InjectQueue();
  let ui: Ctx["ui"] | undefined;
  let busy = false;
  let pumping = false;

  const report = (r: Record<string, unknown>): void => {
    ui?.setStatus(STATUS_KEY, JSON.stringify({ v: 1, ...r }));
  };

  const idsInTranscript = (ctx: Ctx): Set<string> => {
    const ids = new Set<string>();
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type === "custom_message" && e.customType !== undefined && REQUEST_TYPES.has(e.customType) && typeof e.details?.id === "string") {
        ids.add(e.details.id);
      }
    }
    return ids;
  };

  /** Check what was handed to pi against the transcript: confirm what landed, requeue what did not. */
  const settle = (ctx: Ctx, requeueMissing: boolean): void => {
    if (queue.inflight.size === 0) {
      return;
    }
    const { confirmed, requeued } = queue.settle(idsInTranscript(ctx), requeueMissing);
    for (const id of confirmed) {
      report({ kind: "injected", id });
    }
    if (requeued.length > 0) {
      report({ kind: "requeued", ids: requeued });
    }
  };

  /** Deliver pending messages one at a time while the session is idle. */
  const pump = async (): Promise<void> => {
    if (pumping || busy) {
      return;
    }
    pumping = true;
    try {
      while (!busy) {
        // an idle session starts no turn for a ride-along message: the run it was for is over (checked every round, so a
        // warning cannot sneak into a turn this pump itself started after an earlier one was dropped)
        for (const p of queue.dropRideAlong()) {
          report({ kind: "dropped", id: p.id, why: "the run ended before it could be delivered" });
        }
        const p = queue.takeOne();
        if (!p) {
          break;
        }
        try {
          await pi.sendMessage({ customType: p.type ?? CUSTOM_TYPE, content: p.text, display: true, details: { ...p.data, id: p.id } }, { triggerTurn: true });
        } catch (err) {
          queue.drop(p.id);
          report({ kind: "failed", id: p.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    } finally {
      pumping = false;
    }
  };

  type Boundary = { outcome?: string; continue?: boolean; message?: { stopReason?: string } };
  const atBoundary = (state: Boundary, kind: "turn" | "settle") => {
    if (state.outcome === "aborted" || queue.pending.length === 0) {
      return undefined;
    }
    // Whether the run goes on without us. pi's `continue` only says an earlier extension asked for another turn (it starts
    // false at every boundary); after a tool-call turn the agent loop runs the next turn for the tool results by itself, and
    // tells no handler so. (A tool batch that terminates the run also ends in toolUse: a warning delivered there extends a
    // run that was ending - rare, and it costs one turn.)
    const goesOn = state.continue === true || (kind === "turn" && state.message?.stopReason === "toolUse");
    if (!goesOn && !queue.pending.some((p) => !ridesAlong(p))) {
      // only ride-along messages, and the run would end here: they must not keep it going
      for (const p of queue.dropRideAlong()) {
        report({ kind: "dropped", id: p.id, why: "the run ended before it could be delivered" });
      }
      return undefined;
    }
    // the run goes on (by itself, or for an ordinary message that continues it): everything pending rides with it
    return { entries: queue.takeAll().map(entryFor), continue: true };
  };

  pi.registerCommand(INJECT_COMMAND, {
    description: "toriel internal: deliver a message from another session (JSON {id, text})",
    handler: async (args, ctx) => {
      ui = ctx.ui;
      const p = parseInject(args);
      if (!p) {
        report({ kind: "failed", id: "", error: "malformed /toriel-inject request" });
        return;
      }
      queue.add(p);
      void pump();
    },
  });

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.ui;
  });
  pi.on("agent_start", () => {
    busy = true;
  });
  pi.on("turn_end", (event) => atBoundary(event as Boundary, "turn"));
  pi.on("agent_before_settle", (event) => atBoundary(event as Boundary, "settle"));
  pi.on("turn_start", (_event, ctx) => {
    settle(ctx, false);
  });
  pi.on("agent_settled", (_event, ctx) => {
    busy = false;
    settle(ctx, true);
    void pump();
  });
  pi.on("session_shutdown", () => {
    // whatever is still queued dies with this process; the daemon sees the child go and says so
    queue.pending.length = 0;
    queue.inflight.clear();
    busy = false;
    pumping = false;
    ui = undefined;
  });
}
