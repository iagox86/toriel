// Subagents: real pi sessions the daemon starts on behalf of another session
// (the toriel_agent / toriel_agents tools), nested under it in the switcher.
// A foreground call holds its request open until the subagent settles and
// answers with its final text; a background call answers at once and the
// result arrives later as a message to the parent. Limits live in
// subagents.ts; this file starts, watches and stops the sessions.
import * as fs from "node:fs";
import type * as net from "node:net";
import * as path from "node:path";
import { findAgent, type AgentProfile, projectProfileWidens, withResolvedModel } from "./agents.ts";
import { SEED_GRANTS } from "./seed-grants.ts";
import { validateSubagentCwd } from "./subagent-cwd.ts";
import type { Cmd, DaemonContext, Responder } from "./daemon-context.ts";
import { deliverToSession } from "./daemon-handlers-bridge.ts";
import { removeSession } from "./daemon-handlers-lifecycle.ts";
import { deliverToTarget } from "./daemon-handlers-messages.ts";
import type { DaemonSession } from "./daemon-session.ts";
import { modelProblem } from "./model-match.ts";
import { detachFromParent, loadLineage, parentMap, recordSubagent, subagentDepth } from "./lineage.ts";
import { log } from "./log.ts";
import { loadSettings } from "./settings.ts";
import { formatReceived } from "./received.ts";
import { BUDGET_WARNING_TYPE, budgetWarning } from "./subagent-budget.ts";
import { scrubSecrets, verbLine } from "./subagent-exit.ts";
import {
  childBudget,
  describeQueued,
  describeRecord,
  expiredSubagents,
  abnormalEnd,
  limitBreach,
  noticeBreach,
  watchdogBreach,
  subagentResultText,
  messageTokens,
  parseHandle,
  parseQueuedRef,
  QueuedSpawnCancelled,
  refuseSpawn,
  slotFree,
  resultText,
  runVerify,
  SubagentBook,
  type QueuedSpawn,
  type SubagentLimits,
  type SweepCandidate,
  type SubagentRecord,
  type SubagentState,
} from "./subagents.ts";
import { errText } from "./util.ts";

const NO_UUID = "00000000-0000-0000-0000-000000000000";
const DEFAULT_WAIT_MS = 5 * 60_000;

export class SubagentManager {
  readonly book = new SubagentBook();
  readonly limits: SubagentLimits;
  private readonly ctx: () => DaemonContext;
  /** Resolvers of whoever waits for a record to end, by handle. */
  private readonly ending = new Map<number, Array<() => void>>();
  /** The one settle run per handle (ticket 432): a second finish - a stop racing the gate - joins it instead of running the gate twice. */
  private readonly finishing = new Map<number, Promise<void>>();
  /** Resolvers of the run a subagent was just given, by daemon session number. */
  private readonly settling = new Map<number, () => void>();
  /** Handles being stopped, so two stops (a limit and a cancel) do not both abort. */
  private readonly stopping = new Set<number>();
  /** What lets go of the foreground toriel_agent call waiting for a subagent, by handle (ticket 212). */
  private readonly releasers = new Map<number, () => void>();
  /** Handles whose ctrl-b came while the subagent was still starting, before its call was waiting: released the moment it waits. */
  private readonly early = new Set<number>();
  /** Detach hooks of foreground spawns waiting for a free slot (ticket 436), by #q id: ctrl-b answers their calls through these. The caller drops the hook again in the end (dropDetach), so one never outlives its call. */
  private readonly detachables = new Map<number, () => void>();
  /** The outcome a stop asked for, by handle: it wins over the settle the abort causes. */
  private readonly forced = new Map<number, { state: SubagentState; note: string }>();
  /** Spawns from top-level sessions waiting for a free slot, first come first served (ticket 341). */
  private readonly waiting: Array<{ go: () => void }> = [];
  /** Slots handed to spawns that have not created their record yet: they count as running. */
  private reserved = 0;

  /** How long a finished subagent stays in the switcher. */
  readonly keepMs: number;

  constructor(ctx: () => DaemonContext, limits: SubagentLimits, keepMs: number) {
    this.ctx = ctx;
    this.limits = limits;
    this.keepMs = keepMs;
  }

  /** The parent has the result: the switcher greys the row, and the grace window before deletion starts. */
  markDelivered(rec: SubagentRecord): void {
    rec.deliveredAt ??= Date.now();
    this.ctx().hub.broadcastSessions();
  }

  /**
   * Delete the subagents whose grace window has ended, the way /delete does (the file goes to the
   * trash, so /restore brings it back), and cut their lineage link so a restored one is top-level.
   * Works from lineage.json and file times, so it also catches subagents finished before a restart.
   */
  async sweep(now = Date.now()): Promise<void> {
    const ctx = this.ctx();
    const lineage = loadLineage();
    const mtime = (file: string | undefined): number => {
      try {
        return file ? fs.statSync(file).mtimeMs : 0;
      } catch {
        return 0;
      }
    };
    const cands: SweepCandidate[] = [];
    for (const [uuid, entry] of Object.entries(lineage)) {
      if (entry.kind !== "subagent") {
        continue;
      }
      const s = ctx.registry.all().find((x) => x.sessionId === uuid);
      const file = s?.sessionFile ?? ((entry.parent ? lineage[entry.parent.id]?.forks?.find((f) => f.id === uuid)?.file : undefined) || undefined);
      cands.push({ uuid, file, mtime: mtime(file), live: s?.child !== undefined || s?.spawning === true, attached: s?.attachedTo !== undefined, record: this.book.byChild(uuid) });
    }
    let swept = false;
    for (const c of expiredSubagents(cands, now, this.keepMs)) {
      try {
        await removeSession(ctx, ctx.registry.all().find((x) => x.sessionId === c.uuid), c.file);
        log(`subagent session ${c.uuid} timed out of the switcher; its file is in the trash`);
      } catch (err) {
        // the link stays, so the next sweep tries again instead of stranding the file
        log(`could not delete the finished subagent ${c.uuid}: ${errText(err)}`);
        continue;
      }
      detachFromParent(c.uuid);
      swept = true;
    }
    if (swept) {
      ctx.hub.broadcastSessions();
    }
  }

  /** A foreground call is waiting for `rec`: `release` lets it answer at once (ctrl-b) while the subagent runs on. */
  holdCall(rec: SubagentRecord, release: () => void): void {
    // keyed by handle: one foreground call waits on a record, so a second holder would replace the first's release (not reachable today)
    if (this.early.delete(rec.handle)) {
      release();
      return;
    }
    this.releasers.set(rec.handle, release);
  }

  /** The foreground call is done waiting (answered, or the caller went away). */
  dropCall(rec: SubagentRecord): void {
    this.releasers.delete(rec.handle);
    this.early.delete(rec.handle);
  }

  /**
   * ctrl-b: every foreground subagent `parent` is waiting for becomes a background one (its call answers at once; the result
   * arrives later as a message). They then count toward the background time limit. Returns the ones moved.
   */
  backgroundForeground(parent: string): SubagentRecord[] {
    const moved: SubagentRecord[] = [];
    for (const rec of this.book.ofParent(parent)) {
      if (rec.state === "running" && !rec.background) {
        const release = this.releasers.get(rec.handle);
        rec.background = true;
        this.releasers.delete(rec.handle);
        if (release) {
          release();
        } else {
          this.early.add(rec.handle);
        }
        moved.push(rec);
      }
    }
    if (moved.length > 0) {
      this.ctx().hub.broadcastSessions();
    }
    return moved;
  }

  /** A foreground spawn waits for a free slot (ticket 341): remember the hook that answers its toriel_agent call at once when ctrl-b comes (ticket 436). */
  registerDetach(id: number, detach: () => void): void {
    this.detachables.set(id, detach);
  }

  /** The spawn's call is over (it started, was stopped while queued, or its caller went): the hook's job is done. */
  dropDetach(id: number): void {
    this.detachables.delete(id);
  }

  /** Where a foreground spawn `parent` is still waiting on its call for a free slot (ticket 436): its place in the whole line and the line's length. Spawns ctrl-b already moved hold no call, so they do not count; undefined when none waits. */
  slotWait(parent: string): { place: number; total: number } | undefined {
    const waiting = this.book.queuedFor(parent).find(({ spawn }) => this.detachables.has(spawn.id));
    return waiting === undefined ? undefined : { place: waiting.place, total: this.book.queuedTotal() };
  }

  /**
   * ctrl-b: every foreground spawn `parent` is waiting for a free slot with becomes a background one (ticket 436): its call
   * answers at once with its #q ref, the spawn starts when a slot frees, and its result then arrives as a message. Returns the
   * spawns moved.
   */
  detachQueuedForeground(parent: string): QueuedSpawn[] {
    // only the spawns still queued that still hold a call (an answered, stopped or dropped one had its hook removed) move
    const moved: QueuedSpawn[] = [];
    for (const { spawn } of this.book.queuedFor(parent)) {
      const hook = this.detachables.get(spawn.id);
      if (!hook) {
        continue;
      }
      this.detachables.delete(spawn.id);
      hook();
      moved.push(spawn);
    }
    if (moved.length > 0) {
      this.ctx().hub.broadcastSessions();
    }
    return moved;
  }

  /** Resolves when the record's settle has run (a record keeps its "running" state until after the verify gate, ticket 432). */
  whenEnded(rec: SubagentRecord): Promise<void> {
    const inFlight = this.finishing.get(rec.handle);
    if (inFlight) {
      return inFlight;
    }
    if (rec.state !== "running") {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.ending.set(rec.handle, [...(this.ending.get(rec.handle) ?? []), resolve]);
    });
  }

  /** Is this session a subagent (one a toriel_agent call started)? */
  isSubagent(s: DaemonSession): boolean {
    return this.book.bySession(s.id) !== undefined || (s.sessionId !== undefined && this.book.byChild(s.sessionId) !== undefined) || s.nameSource === "subagent";
  }

  /** A session's run settled (called from the child manager). */
  onSettled(s: DaemonSession): void {
    const settle = this.settling.get(s.id);
    this.settling.delete(s.id);
    settle?.();
  }

  /** Any event arrived from `s`'s process: the idle watchdog's clock, and a new silent stretch for the notice. */
  onActivity(s: DaemonSession): void {
    const rec = this.book.bySession(s.id);
    if (rec?.state === "running") {
      rec.lastEventAt = Date.now();
      rec.idleNoticed = false;
    }
  }

  /**
   * Stop the running subagents that have gone quiet for too long, or (background only) run too long, and warn a run's
   * parent once before that happens so it can stop or nudge the run itself. A subagent waiting on a permission dialog
   * is not stuck: its clock restarts when the dialog is answered.
   */
  checkWatchdog(now = Date.now()): void {
    const ctx = this.ctx();
    for (const rec of this.book.running()) {
      // a record that is settling (its verify gate among it, ticket 432) is over: only its outcome is still
      // unwinding, and a stop here would relabel it, and the idle clock would count the gate's quiet time
      if (this.finishing.has(rec.handle)) {
        continue;
      }
      if (ctx.registry.get(rec.session)?.pendingDialog) {
        rec.lastEventAt = now;
        continue;
      }
      const why = watchdogBreach({ now, startedAt: rec.startedAt, lastEventAt: rec.lastEventAt, background: rec.background, idleMs: this.limits.idleMs, maxMs: this.limits.maxMs });
      if (why) {
        void this.stop(rec, why, "stopped");
        continue;
      }
      // the notice only makes sense while there is still something to act on: not once the stop is already going out
      if (!this.stopping.has(rec.handle)) {
        const notice = noticeBreach({ now, lastEventAt: rec.lastEventAt, handle: rec.handle, noticeMs: this.limits.noticeMs, idleMs: this.limits.idleMs, noticed: rec.idleNoticed === true });
        if (notice !== undefined) {
          rec.idleNoticed = true;
          void this.tellParent(rec.parent, notice);
        }
      }
    }
  }

  /** An assistant message finished in `s`: cut the subagent off when it went over its budget or turns. */
  onMessage(s: DaemonSession, message: { role?: string; stopReason?: string; errorMessage?: string; usage?: { input?: number; output?: number; cacheWrite?: number } } | undefined): void {
    const rec = this.book.bySession(s.id);
    if (rec?.state !== "running" || message?.role !== "assistant") {
      return;
    }
    // the empty message pi ends an aborted or failed run with is not a turn of work
    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      rec.turns++;
    }
    rec.tokens += messageTokens(message.usage);
    rec.lastStop = message.stopReason;
    rec.lastError = message.errorMessage ? scrubSecrets(message.errorMessage) : undefined;
    this.ctx().hub.broadcastSessions(); // the budget figure in the UI moves with each message
    const continuing = message.stopReason === "toolUse";
    const why = limitBreach({ turns: rec.turns, maxTurns: rec.maxTurns, tokens: rec.tokens, budget: rec.budget, continuing });
    if (why) {
      void this.stop(rec, why, "limit");
      return;
    }
    // once per run, and only into a run that goes on (a tool call is pending): the bridge drops it if the run ends first (ticket 382)
    const warning = continuing && !rec.budgetWarned ? budgetWarning({ turns: rec.turns, maxTurns: rec.maxTurns, tokens: rec.tokens, budget: rec.budget }) : undefined;
    if (warning !== undefined) {
      rec.budgetWarned = true;
      deliverToSession(this.ctx(), s, warning, { type: BUDGET_WARNING_TYPE, data: {}, label: "budget warning", rideAlong: true }).catch((err: unknown) => {
        log(`subagent ${rec.handle}: the budget warning could not be delivered: ${errText(err)}`);
      });
    }
  }

  /** A session's process went away: if it was a subagent it is over, and its foreground subagents go with it. */
  onStopped(s: DaemonSession, crash?: string): void {
    const rec = this.book.bySession(s.id);
    if (rec?.state === "running") {
      // a process that died on its own failed, and says how; a deliberate stop is only stopped
      void (crash ? this.finish(rec, "failed", crash) : this.finish(rec, "stopped", "its session was stopped"));
    }
    if (s.sessionId) {
      for (const r of this.book.ofParent(s.sessionId)) {
        if (r.state === "running" && !r.background) {
          void this.stop(r, "its parent session stopped");
        }
      }
    }
  }

  /** End a running subagent early: abort its run, keep what it said so far. */
  async stop(rec: SubagentRecord, note: string, state: SubagentState = "stopped"): Promise<void> {
    if (rec.state !== "running") {
      return;
    }
    if (this.stopping.has(rec.handle)) {
      return this.whenEnded(rec);
    }
    this.stopping.add(rec.handle);
    // said before the abort: the run settles on its own as soon as it is aborted, and that settle must not win as a plain "done"
    this.forced.set(rec.handle, { state, note });
    try {
      await this.ctx().registry.get(rec.session)?.child?.abort();
    } catch (err) {
      log(`subagent #${rec.handle}: abort failed: ${errText(err)}`);
    }
    await this.finish(rec, state, note);
  }

  /** Record the outcome once: take the final text, stop the process, run the profile's verify gate, then settle (the file stays). */
  finish(rec: SubagentRecord, state: SubagentState, note?: string): Promise<void> {
    // one settle per record (ticket 432): a stop racing the settle, or the crash path arriving mid-gate, joins the run instead
    // of early-returning with the record read unfinished, or running the verify gate twice
    const inFlight = this.finishing.get(rec.handle);
    if (inFlight) {
      return inFlight;
    }
    if (rec.state !== "running") {
      return Promise.resolve();
    }
    const run = this.finishRecord(rec, state, note);
    this.finishing.set(rec.handle, run);
    // the marker goes when the settle is done, so a caller that joins late (even one microtask after the waiters were woken)
    // still gets the complete result, and the map holds no stale entry once it is over
    return run.finally(() => this.finishing.delete(rec.handle));
  }

  /**
   * The one settle a record gets (ticket 432): the verify gate runs while the record still reads "running", and the final
   * state, note and endedAt are only assigned after it - so no waiter (or delivery) can resolve on a result without its verify
   * block, however late it came. The gate runs with the child already deactivated, and the outcome a stop asked for is only
   * read after it, so a stop that arrived during the gate still wins.
   */
  private async finishRecord(rec: SubagentRecord, state: SubagentState, note?: string): Promise<void> {
    const ctx = this.ctx();
    const child = ctx.registry.get(rec.session);
    // captured before the child goes down: the gate's directory is the record's own, never the daemon's
    const gateCwd = child?.cwd;
    try {
      if (child?.child) {
        try {
          rec.result = subagentResultText((await child.child.getMessages()) as Array<{ role?: string; content?: unknown }>);
        } catch (err) {
          log(`subagent #${rec.handle}: could not read its last answer: ${errText(err)}`);
        }
      }
      this.settling.delete(rec.session);
      if (child?.child) {
        // the child goes down before the gate, so a slow verify does not keep the subagent's pi process alive
        try {
          await ctx.children.deactivate(child);
        } catch (err) {
          log(`subagent #${rec.handle}: could not stop its process: ${errText(err)}`);
        }
      }
      // the profile's verify gate runs before the waiters are woken, so the outcome is part of the result text the parent is
      // handed (ticket 432); runVerify always resolves, so the settle in the finally cannot be skipped by it
      if (rec.verify) {
        rec.verifyOutcome = gateCwd ? await runVerify(rec.verify, gateCwd) : { ok: false, exit: undefined, timedOut: false, seconds: 0, out: "no working directory" };
      }
    } finally {
      // a stop in progress decides the outcome; otherwise a run that settled on an error or an abort is not a "done". The
      // assignment sits in the finally so the record also reaches its final state when an await above threw: the waiting spawns
      // and the foreground call must not hang on this record in any case (first come first served, ticket 341)
      const forced = this.forced.get(rec.handle);
      const abnormal = state === "done" && !forced ? abnormalEnd(rec.lastStop, rec.lastError) : undefined;
      rec.state = forced?.state ?? abnormal?.state ?? state;
      rec.note = forced?.note ?? abnormal?.note ?? note ?? rec.note;
      rec.endedAt = Date.now();
      this.forced.delete(rec.handle);
      log(`subagent #${rec.handle} (${rec.agent}) ${rec.state}${rec.note ? `: ${rec.note}` : ""}`);
      this.wakeWaiters();
      ctx.hub.broadcastSessions();
      for (const wake of this.ending.get(rec.handle) ?? []) {
        wake();
      }
      this.ending.delete(rec.handle);
    }
  }

  /** How many spawns are waiting for a slot. */
  waitingCount(): number {
    return this.waiting.length;
  }

  /**
   * Resolve when a spawn may start, holding a slot for it until `releaseSlot` (once its record exists, or it gave up): at once when
   * a slot is free and nobody is ahead, otherwise in arrival order as subagents end (ticket 341). Rejects when `signal` aborts first
   * (the caller went away).
   */
  private waitForSlot(signal: AbortSignal | undefined, label: string, queued: Omit<QueuedSpawn, "since" | "id">, onQueued?: (id: number) => void): Promise<void> {
    const cancelled = (): Error => new Error("cancelled while waiting for a free subagent slot");
    // an already-given-up caller takes no slot, fast path included
    if (signal?.aborted) {
      return Promise.reject(cancelled());
    }
    if (this.waiting.length === 0 && slotFree(this.book.running().length, this.reserved, this.limits)) {
      this.reserved++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      // the parent's row and its toriel_agents list show the spawn while it waits (ticket 345); it leaves both when it starts or is dropped
      const leave = (err: Error): void => {
        signal?.removeEventListener("abort", onAbort);
        const i = this.waiting.indexOf(entry);
        if (i >= 0) {
          this.waiting.splice(i, 1);
        }
        unshow();
        reject(err);
      };
      // its parent's toriel_agents stop #qN cancels it (ticket 380)
      const shown = this.book.enqueue({ ...queued, since: Date.now() }, () => leave(new QueuedSpawnCancelled()));
      const unshow = (): void => {
        this.book.dequeue(shown);
        this.ctx().hub.broadcastSessions();
      };
      const entry = {
        go: (): void => {
          signal?.removeEventListener("abort", onAbort);
          this.reserved++;
          unshow();
          resolve();
        },
      };
      const onAbort = (): void => leave(cancelled());
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(entry);
      this.ctx().hub.broadcastSessions();
      // slots held by spawns still starting count too: "0 running" alone hid what blocked it (ticket 353)
      log(`subagent spawn (${label}) waits for a free slot: ${this.book.running().length} running, ${this.reserved} starting, limit ${this.limits.maxConcurrent}, ${this.waiting.length} waiting`);
      onQueued?.(shown.id);
    });
  }

  /** Give back a slot `waitForSlot` held, and hand it on. */
  private releaseSlot(): void {
    this.reserved--;
    this.wakeWaiters();
  }

  /** Hand free slots to the waiting spawns, oldest first. */
  private wakeWaiters(): void {
    while (this.waiting.length > 0 && slotFree(this.book.running().length, this.reserved, this.limits)) {
      this.waiting.shift()?.go();
    }
  }

  /** Throws when `wanted` is not a model pi knows; if pi cannot be asked, the start goes ahead and pi's own error applies. */
  private async checkModel(parent: DaemonSession, wanted: string | undefined): Promise<void> {
    if (wanted === undefined || !parent.child) {
      return;
    }
    let models: Array<{ provider: string; id: string }>;
    try {
      models = await parent.child.getAvailableModels();
    } catch (err) {
      log(`could not check the subagent's model ${wanted}: ${errText(err)}`);
      return;
    }
    const problem = modelProblem(models, wanted);
    if (problem) {
      throw new Error(problem);
    }
  }

  /** Create, launch and prompt a subagent for `parent`; the record is returned running (or already failed). `onQueued` tells the caller its spawn was queued for a slot; `isDetached` answers "did the call already answer at once (a background one, or one ctrl-b moved)", so a record created after the answer is born a background one (ticket 436). */
  async start(parent: DaemonSession, cmd: Cmd<"agent_spawn">, signal?: AbortSignal, onQueued?: (id: number) => void, isDetached?: () => boolean): Promise<SubagentRecord> {
    const ctx = this.ctx();
    const parentUuid = parent.sessionId as string;
    // an explicit model replaces the profile's, so the profile's tier is not resolved (and not reported as unset) then
    const found = findAgent(cmd.agent, parent.cwd);
    const widening = projectProfileWidens(found);
    if (widening !== undefined) {
      throw new Error(widening);
    }
    const base = cmd.model !== undefined ? found : withResolvedModel(found, loadSettings().settings.agentLanes, log);
    if (cmd.model !== undefined && !cmd.model.includes("/")) {
      throw new Error("model must be provider/id");
    }
    if (cmd.context === "fork" && cmd.model !== undefined) {
      throw new Error("model cannot be changed with context: fork (a fork keeps its parent's model)");
    }
    if (cmd.context === "fork" && !parent.sessionFile) {
      throw new Error("this session has no file to fork yet");
    }
    // fail now, with the valid names, rather than after the subagent's process has started and died on it;
    // before the limit check below, which must stay synchronous with creating the record
    await this.checkModel(parent, cmd.context === "fork" ? undefined : (cmd.model ?? base.model));
    const parentDepth = subagentDepth(parentUuid, parentMap(loadLineage()));
    const refuse = (): void => {
      const refusal = refuseSpawn({ limits: this.limits, book: this.book, parent: parentUuid, parentProfile: parent.agent, parentDepth, reserved: this.reserved });
      if (refusal) {
        throw new Error(refusal);
      }
    };
    refuse();
    const parentName = parent.sessionName ?? `session ${parentUuid.slice(0, 8)}`;
    const profile: AgentProfile = {
      ...base,
      model: cmd.model ?? base.model,
      prompt: [
        `You are a subagent of the session "${parentName}" (${parentUuid}), started to do one task. Your final message is returned to it as the result and it sees nothing else you do, so make that message complete and concise. Nobody can answer questions during your run; stay within the task.`,
        base.prompt,
        cmd.system,
      ]
        .filter((p) => p?.trim())
        .join("\n\n"),
    };
    // fail before the record exists rather than leaving the child on a dead directory; a child's scope root is its
    // cwd, so it must be inside the parent's cwd or a linked worktree of the same repo (delegating never widens)
    // resolved once, by the kernel's rules (native: `link/..` is the link target's parent, not the text's), so the
    // directory that is checked here is the one the child runs in
    let childCwd = cmd.cwd;
    if (childCwd !== undefined) {
      if (path.isAbsolute(childCwd)) {
        try {
          childCwd = fs.realpathSync.native(childCwd);
        } catch {
          // left as given: validateSubagentCwd below reports why it cannot be used
        }
      }
      const check = validateSubagentCwd(childCwd, parent.cwd);
      if (!check.ok) {
        throw new Error(check.error);
      }
    }
    // a session the user started waits its turn when every slot is taken (ticket 341); a subagent was refused above instead,
    // since waiting could deadlock with its own parent holding a slot
    const held = parentDepth === 0;
    if (held) {
      await this.waitForSlot(signal, `${base.name}: ${cmd.description}`, { parent: parentUuid, agent: base.name, description: cmd.description }, onQueued);
    }
    let child: DaemonSession;
    let name: string;
    let rec: SubagentRecord;
    try {
      // the caller may have gone away while its spawn held the slot: give the slot back and never start for it
      if (held && signal?.aborted) {
        throw new Error("cancelled while waiting for a free subagent slot");
      }
      // a background spawn waits on after its call returned (ticket 353): a parent that stopped running meanwhile gets none
      if (held && !parent.child) {
        throw new Error("its parent session stopped running while it waited for a free subagent slot");
      }
      // from here on synchronous with the record below, so parallel calls cannot both slip past a limit
      if (held) {
        refuse(); // the per-parent count may have moved while it waited
      }
      const parentRec = this.book.byChild(parentUuid);
      const parentLeft = parentRec ? Math.max(0, parentRec.budget - parentRec.tokens) : undefined;
      const budget = childBudget(base.budget, this.limits, parentLeft);
      child = ctx.registry.create(childCwd ?? parent.cwd);
      // claimed here, synchronously with the record: the book needs the final name, and parallel calls must not share one
      name = ctx.naming.claim(child, `${base.name}: ${cmd.description}`.slice(0, 60), { source: "subagent" }) as string;
      rec = this.book.add({
        parent: parentUuid,
        session: child.id,
        childName: name,
        agent: base.name,
        description: cmd.description,
        background: cmd.background === true || (isDetached?.() ?? false),
        budget,
        maxTurns: base.maxTurns,
        verify: base.verify,
      });
    } finally {
      // the record (if any) now counts as running, so the held slot goes back
      if (held) {
        this.releaseSlot();
      }
    }
    log(`subagent #${rec.handle} (${base.name}) started for ${parentName}: ${cmd.description}`);
    try {
      await ctx.children.start(child, { agent: profile, subagent: true, name, parentCwd: parent.cwd, forkPath: cmd.context === "fork" ? parent.sessionFile : undefined });
      ctx.naming.applyInBackground(child);
      // the record may already be settling while the launch was under way (a stop that ran during the start,
      // or a settle the catch started): the final state is only assigned once the verify gate is over, so the
      // launch must look at the outcome asked for and the settle in flight, not just at the state
      if (rec.state !== "running" || this.forced.has(rec.handle) || this.finishing.has(rec.handle)) {
        // stopped in the launch: the process that just came up has no task and no lineage, so it goes again, and
        // with it the registry entry (pi writes the file on the first prompt, so there is none) - but only once
        // the settle is over, which still holds the session (the verify gate among it, ticket 432)
        await ctx.children.deactivate(child);
        await this.whenEnded(rec);
        ctx.registry.delete(child.id);
        ctx.hub.broadcastSessions();
        return rec;
      }
      rec.childId = child.sessionId;
      if (child.sessionId) {
        // copy the parent's active grants first (copySession keeps expiry and notes), then the seed
        // grants: a seed's add() replaces the same-pattern copy, so the read-only seed wins
        try {
          ctx.grants.copySession(parentUuid, child.sessionId);
        } catch (err) {
          log(`subagent #${rec.handle}: parent grants not inherited: ${errText(err)}`);
        }
        // a failure to seed is logged, never thrown: more prompting, never less
        for (const seed of SEED_GRANTS) {
          try {
            ctx.grants.add({ session: child.sessionId, surface: seed.surface, pattern: seed.pattern, source: "spawn" });
          } catch (err) {
            log(`subagent #${rec.handle}: seed grant ${seed.pattern} not added: ${errText(err)}`);
          }
        }
        recordSubagent({ id: parentUuid, name: parentName, file: parent.sessionFile ?? "" }, { id: child.sessionId, name, file: child.sessionFile ?? "" });
      }
      const settled = new Promise<void>((resolve) => this.settling.set(child.id, resolve));
      await (child.child as NonNullable<DaemonSession["child"]>).prompt(cmd.task);
      void settled.then(() => this.finish(rec, "done"));
    } catch (err) {
      await this.finish(rec, "failed", scrubSecrets(errText(err)));
    }
    ctx.hub.broadcastSessions();
    return rec;
  }

  /** Background results arrive as a message to the parent, which is started if it is idle on disk. */
  async deliver(rec: SubagentRecord): Promise<void> {
    const ctx = this.ctx();
    const parent = ctx.registry.all().find((s) => s.sessionId === rec.parent);
    if (!parent) {
      log(`subagent #${rec.handle}: its parent is gone, result not delivered`);
      this.markDelivered(rec);
      return;
    }
    const verb = verbLine(rec.state, rec.note);
    const body = `Subagent #${rec.handle} (${rec.agent}: ${rec.description}) ${verb}.\n\n${resultText(rec)}`;
    try {
      await deliverToTarget(
        ctx,
        { id: parent.id, uuid: parent.sessionId, name: parent.sessionName, file: parent.sessionFile, cwd: parent.cwd, session: parent },
        formatReceived(rec.childName ?? rec.agent, rec.childId ?? NO_UUID, body),
      );
    } catch (err) {
      log(`subagent #${rec.handle}: could not deliver its result: ${errText(err)}`);
    }
    this.markDelivered(rec);
  }

  /** A message to the session `parentUuid` about a subagent with no record (one that never started); logged when it cannot go. */
  async tellParent(parentUuid: string, text: string): Promise<void> {
    const ctx = this.ctx();
    log(`subagent note for ${parentUuid}: ${text}`);
    // a parent that stopped running is not woken for it: the log line above is the trace
    const parent = ctx.registry.all().find((s) => s.sessionId === parentUuid && s.child);
    if (!parent) {
      return;
    }
    try {
      await deliverToTarget(
        ctx,
        { id: parent.id, uuid: parent.sessionId, name: parent.sessionName, file: parent.sessionFile, cwd: parent.cwd, session: parent },
        formatReceived("subagents", NO_UUID, text),
      );
    } catch (err) {
      log(`could not tell ${parentUuid} about its subagent: ${errText(err)}`);
    }
  }
}

function parentSession(ctx: DaemonContext, from: string): DaemonSession {
  const parent = ctx.registry.all().find((s) => s.sessionId === from && s.child);
  if (!parent) {
    throw new Error("the session asking is not running here");
  }
  return parent;
}

/** `toriel_agent`: start a subagent. Foreground answers with its final text; a cancelled call (the socket closing) stops it. */
export async function handleAgentSpawn(ctx: DaemonContext, cmd: Cmd<"agent_spawn">, socket: net.Socket, res: Responder): Promise<void> {
  const parent = parentSession(ctx, cmd.from);
  // listened for before the start, which takes a while: a caller that gives up meanwhile must still stop the subagent
  let rec: SubagentRecord | undefined;
  let cancelled = false;
  const cancel = (): void => {
    cancelled = true;
    if (rec) {
      void ctx.subagents.stop(rec, "its parent cancelled the call");
    }
  };
  if (!cmd.background) {
    socket.once("close", cancel);
  }
  // a foreground spawn waiting for a free slot (ticket 341) stops waiting when its caller goes away; a background one stops
  // only until it is queued: then the call answers at once and the spawn waits in the daemon, so an interrupted turn cannot
  // lose it (ticket 353)
  const waitAbort = new AbortController();
  const stopWaiting = (): void => waitAbort.abort();
  socket.once("close", stopWaiting);
  if (socket.destroyed) {
    // the call waited behind the peer check (ticket 379) and its caller left meanwhile: "close" has fired already, and nobody
    // was answered, so nothing starts for it
    cancel();
    stopWaiting();
  }
  let detached = false;
  let queuedId: number | undefined;
  /** Answer the still-queued spawn once: its call is done with, and a close from now on must not stop the background spawn. */
  const answerQueued = (id: number, text: string): void => {
    if (detached) {
      return;
    }
    detached = true;
    socket.off("close", cancel);
    socket.off("close", stopWaiting);
    res(true, undefined, { state: "waiting", ref: `#q${id}`, text });
  };
  const onQueued = cmd.background
    ? (id: number): void => {
        answerQueued(
          id,
          `Every subagent slot is taken, so this ${cmd.agent} subagent waits for one as #q${id}; it starts by itself when a running subagent ends (interrupting your turn no longer drops it). toriel_agents list shows it waiting and toriel_agents stop #q${id} cancels it before it starts; its result arrives later as a message.`,
        );
      }
    : (id: number): void => {
        // a foreground call keeps waiting until the user moves it (ticket 436): ctrl-b reaches this hook through the manager
        queuedId = id;
        ctx.subagents.registerDetach(id, () =>
          answerQueued(
            id,
            `The user moved this ${cmd.agent} subagent to the background while it waited for a free slot as #q${id}, so you are not waiting for it. Carry on with other work: it starts when a running subagent ends, its result arrives later as a message, and until then toriel_agents list shows it and toriel_agents stop #q${id} cancels it; once it has started it has a # handle you can wait for.`,
          ),
        );
      };
  try {
    rec = await ctx.subagents.start(parent, cmd, waitAbort.signal, onQueued, () => detached);
  } catch (err) {
    socket.off("close", cancel);
    if (detached) {
      // the parent cancelled it itself (toriel_agents stop #qN) and was answered there
      if (err instanceof QueuedSpawnCancelled) {
        return;
      }
      // the call has been answered: the failure reaches the parent as a message instead
      await ctx.subagents.tellParent(cmd.from, `Subagent ${cmd.agent} (${cmd.description}) did not start: ${errText(err)}.`);
      return;
    }
    throw err;
  } finally {
    socket.off("close", stopWaiting);
    // the call is over whoever ended it (it answered, was stopped by #qN, went away): a hook still registered is done for
    if (queuedId !== undefined) {
      ctx.subagents.dropDetach(queuedId);
    }
  }
  if (detached) {
    // answered while it waited (a background spawn, or a foreground one ctrl-b moved): it is background from its record on
    // (isDetached decided that when the answer came first), so its result reaches the parent as a message
    log(`subagent #${rec.handle} (${rec.agent}) started after waiting for a slot`);
    void ctx.subagents.whenEnded(rec).then(() => ctx.subagents.deliver(rec as SubagentRecord));
    return;
  }
  if (cmd.background) {
    void ctx.subagents.whenEnded(rec).then(() => ctx.subagents.deliver(rec as SubagentRecord));
    res(true, undefined, {
      handle: rec.handle,
      state: rec.state,
      text: `Started subagent #${rec.handle} (${rec.agent}) in the background. Its result arrives later as a message; toriel_agents can list, wait for or stop it.`,
    });
    return;
  }
  if (cancelled) {
    cancel();
  }
  // ctrl-b can let go of this call while the subagent runs on (ticket 212)
  let moved = false;
  const released = new Promise<void>((resolve) =>
    ctx.subagents.holdCall(rec as SubagentRecord, () => {
      moved = true;
      resolve();
    }),
  );
  await Promise.race([ctx.subagents.whenEnded(rec), released]);
  ctx.subagents.dropCall(rec);
  socket.off("close", cancel);
  if (moved) {
    void ctx.subagents.whenEnded(rec).then(() => ctx.subagents.deliver(rec as SubagentRecord));
    res(true, undefined, {
      handle: rec.handle,
      state: rec.state,
      text: `The user moved subagent #${rec.handle} (${rec.agent}) to the background, so you are not waiting for it. Carry on with other work; its result arrives later as a message, and toriel_agents can list, wait for or stop it.`,
    });
    return;
  }
  res(true, undefined, { handle: rec.handle, state: rec.state, text: resultText(rec) });
  ctx.subagents.markDelivered(rec);
}

/** `toriel_agents`: list, status, wait, stop and result for the subagents one session started. */
export async function handleAgentsOp(ctx: DaemonContext, cmd: Cmd<"agents_op">, socket: net.Socket, res: Responder): Promise<void> {
  const mine = ctx.subagents.book.ofParent(cmd.from);
  const pick = (): SubagentRecord => {
    const handle = parseHandle(cmd.ref);
    if (handle === undefined) {
      throw new Error(`${cmd.action} needs an id such as #2`);
    }
    const rec = mine.find((r) => r.handle === handle);
    if (!rec) {
      throw new Error(`you have no subagent #${handle}${mine.length > 0 ? ` (yours: ${mine.map((r) => `#${r.handle}`).join(", ")})` : ""}`);
    }
    return rec;
  };
  // a spawn still waiting for a slot (ticket 380): status and stop take its #qN, the rest need a started subagent
  const queuedId = parseQueuedRef(cmd.ref);
  if (queuedId !== undefined && cmd.action !== "list") {
    const waiting = ctx.subagents.book.queuedFor(cmd.from);
    const hit = waiting.find((q) => q.spawn.id === queuedId);
    if (!hit) {
      const yours = waiting.map((q) => `#q${q.spawn.id}`).join(", ");
      throw new Error(`you have no subagent waiting as #q${queuedId}${yours ? ` (waiting: ${yours})` : ""}; if it started, toriel_agents list shows its #id`);
    }
    if (cmd.action === "status") {
      res(true, undefined, { text: describeQueued(hit.spawn, hit.place) });
      return;
    }
    if (cmd.action !== "stop") {
      throw new Error(`#q${queuedId} has not started yet, so there is nothing to ${cmd.action === "wait" ? "wait for" : "return"}; stop cancels it, status shows its place in line`);
    }
    ctx.subagents.book.cancelQueued(hit.spawn);
    log(`subagent spawn #q${queuedId} (${hit.spawn.agent}: ${hit.spawn.description}) cancelled by its parent while it waited for a slot`);
    res(true, undefined, { state: "cancelled", text: `Cancelled #q${queuedId} (${hit.spawn.agent}: ${hit.spawn.description}) before it started; it will not run.` });
    return;
  }
  switch (cmd.action) {
    case "list": {
      // spawns still waiting for a slot have no handle yet, but the caller should see they are queued, not lost (ticket 345)
      const lines = [...mine.map((r) => describeRecord(r)), ...ctx.subagents.book.queuedFor(cmd.from).map((q) => describeQueued(q.spawn, q.place))];
      res(true, undefined, { text: lines.length === 0 ? "No subagents started by this session." : lines.join("\n") });
      return;
    }
    case "status":
      res(true, undefined, { text: describeRecord(pick()) });
      return;
    case "result": {
      const rec = pick();
      res(true, undefined, { state: rec.state, text: resultText(rec) });
      return;
    }
    case "stop": {
      const rec = pick();
      await ctx.subagents.stop(rec, "stopped by its parent");
      res(true, undefined, { state: rec.state, text: rec.state === "running" ? "Still running." : resultText(rec) });
      return;
    }
    case "wait": {
      const targets = cmd.ref ? [pick()] : mine.filter((r) => r.state === "running");
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), cmd.timeoutMs ?? DEFAULT_WAIT_MS);
      });
      // a caller that went away stops waiting; the subagents keep running
      let onClose = (): void => {};
      const gone = new Promise<"gone">((resolve) => {
        onClose = () => resolve("gone");
        socket.once("close", onClose);
      });
      const outcome = await Promise.race([Promise.all(targets.map((r) => ctx.subagents.whenEnded(r))).then(() => "ended" as const), timeout, gone]);
      clearTimeout(timer);
      socket.off("close", onClose);
      if (outcome === "gone") {
        return;
      }
      const head = outcome === "timeout" ? "Timed out; still running:\n" : "";
      const only = targets.length === 1 ? targets[0] : undefined;
      const body = only && only.state !== "running" ? resultText(only) : targets.map((r) => describeRecord(r)).join("\n") || "Nothing is running.";
      res(true, undefined, { text: `${head}${body}` });
      return;
    }
  }
}
