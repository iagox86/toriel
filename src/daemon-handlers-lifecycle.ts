// Commands about which sessions exist and who is driving them: prompting,
// spawning, adopting, attaching, deleting, renaming.
import * as fs from "node:fs";
import * as path from "node:path";
import type * as net from "node:net";
import { findAgent, parseAgent, suppliedAgent } from "./agents.ts";
import { PLAN_DIR, TRASH_DIR } from "./config.ts";
import { setPlanOn } from "../pi/extensions/lib/plan-mode.ts";
import { metaProblem } from "./shared.ts";
import type { Cmd, DaemonContext, Responder } from "./daemon-context.ts";
import { historyOf, sendHistory } from "./daemon-history.ts";
import { heldQueueTexts, type DaemonSession } from "./daemon-session.ts";
import { forkSnapshot } from "./fork-snapshot.ts";
import { forkNote, recordFork } from "./lineage.ts";
import { matchModel, modelName, modelProblem } from "./model-match.ts";
import { sessionIdOfFile } from "./session-file.ts";
import { wasHandled } from "./handled-files.ts";
import { profileOfSession } from "./session-agents.ts";
import { log } from "./log.ts";
import { presetLoadSummary } from "./daemon-permissions.ts";
import { presetNameProblem } from "./permission-presets.ts";
import { restoreTrashedSession, trashSessionFile } from "./trash.ts";
import { cleanSource, errText } from "./util.ts";
import { COMMAND_PROMPT_TYPE } from "./daemon-bridge.ts";
import { deliverToSession } from "./daemon-handlers-bridge.ts";

/** A staged context sits in memory and goes out with every sessions broadcast, so it is bounded. */
const MAX_CONTEXT_BYTES = 256 * 1024;

export async function handlePrompt(
  ctx: DaemonContext,
  cmd: Cmd<"prompt">,
  socket: net.Socket,
  res: Responder,
): Promise<void> {
  let s: DaemonSession | undefined;
  if (cleanSource(cmd.source)) {
    log(`prompt from ${cleanSource(cmd.source)}`); // where it came from (ticket 270); the transcript does not say yet
  }
  if (cmd.session !== undefined) {
    s = ctx.registry.get(cmd.session);
    if (!s) {
      throw new Error(`unknown session ${cmd.session}`);
    }
  } else if (cmd.sessionFile) {
    if (!cmd.cwd) {
      throw new Error("prompt for an untracked session requires cwd");
    }
    log(`prompt for file ${cmd.sessionFile} (confirmFork=${cmd.confirmFork ? "yes" : "no"})`);
    if (ctx.presence.has(cmd.sessionFile)) {
      throw new Error("session is live in another pi process - /adopt to fork it into toriel");
    }
    s = ctx.registry.byFile(cmd.sessionFile);
    if (!s && !fs.existsSync(cmd.sessionFile)) {
      // a controller still showing a session that was deleted meanwhile (a finished subagent swept, a /delete elsewhere)
      throw new Error("that session was deleted (its file is gone) - /restore brings it back from the trash");
    }
    if (!s) {
      // A file this daemon has never handled may be open in an external,
      // presence-less pi process - undetectable directly, but a very recent
      // mtime is a strong signal. Continuing would branch the conversation
      // (pi's tree keeps both sides), so ask once before touching the file.
      // Files the daemon has handled before are its own: no confirm, whatever
      // their mtime (a resume makes them look freshly written).
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(cmd.sessionFile).mtimeMs;
      } catch {
        // stat failure: treat as old
      }
      // a file toriel ran before a daemon restart is its own, however fresh its mtime
      if (Date.now() - mtimeMs < 60_000 && !cmd.confirmFork && !wasHandled(cmd.sessionFile)) {
        res(true, undefined, { confirmFork: true, ageMs: Math.round(Date.now() - mtimeMs) });
        return;
      }
      s = ctx.registry.create(cmd.cwd, cmd.sessionFile);
      log(`session ${s.id} registered from file ${cmd.sessionFile}`);
    }
  } else {
    throw new Error("prompt requires session or sessionFile");
  }

  if (s.starting) {
    await s.starting;
  }
  // A hold a caller marked untrusted waits for a person: the desktop and the chat bridge release it with an ordinary
  // prompt, an MCP client does not (it may be the client that made the hold, or another one). The source is what the
  // caller says about itself, so this is intent, not a security boundary.
  if (s.stagedUntrusted === true && cmd.source === "mcp") {
    throw new Error("the session holds an untrusted prompt; a human reviews and sends it");
  }
  // A spawn's staged context (toriel's MCP server) rides along with the first prompt to reach the session: one run, context first.
  // Not with a slash line: pi only reads a command at the very start, so the context waits for the next prompt.
  const context = cmd.message.startsWith("/") ? undefined : s.stagedContext;
  if (context === undefined) {
    await deliverPrompt(ctx, s, cmd, socket, res);
    return;
  }
  // taken before the first await, so a second prompt cannot carry it too; given back when this one does not get through
  const untrusted = s.stagedUntrusted === true;
  s.stagedContext = undefined;
  s.stagedUntrusted = undefined;
  ctx.hub.broadcastSessions();
  try {
    await deliverPrompt(ctx, s, cmd, socket, res, context, untrusted);
    log(`session ${s.id}: staged context sent with the first prompt`);
  } catch (err) {
    s.stagedContext = context;
    // a hold that came back still holds an untrusted prompt, so the marking comes back with it
    s.stagedUntrusted = untrusted ? true : undefined;
    ctx.hub.broadcastSessions();
    throw err;
  }
}

/**
 * The rest of a prompt once its session is known: hold it, or wake the session and send it, `context` ahead of the text.
 * `untrustedHold` says the `context` is a prompt a caller is holding for review, so a hold that outlives this call
 * (a compaction's queue) goes back staged with its marking.
 */
async function deliverPrompt(ctx: DaemonContext, s: DaemonSession, cmd: Cmd<"prompt">, socket: net.Socket, res: Responder, context?: string, untrustedHold?: boolean): Promise<void> {
  const message = context === undefined ? cmd.message : `${context}\n\n${cmd.message}`;
  // checked here, so a prompt typed during a compaction carries the context when it is released
  if (s.held) {
    // a generated prompt held mid-compaction stays one (its images guard is the live path's: command refused with images)
    s.held.push({ text: message, images: cmd.images, ...(cmd.command && !cmd.images?.length ? { command: cmd.command } : {}), ...(context === undefined ? {} : { staged: context, ...(untrustedHold === true ? { stagedUntrusted: true } : {}) }) });
    ctx.hub.announceQueue(s.id, heldQueueTexts(s.held));
    acknowledgeGoal(ctx, s);
    res(true, undefined, { disposition: "queued" });
    return;
  }
  if (s.child && !s.attachedTo) {
    // Free live session: the prompter implicitly takes the input attach.
    s.attachedTo = socket;
    ctx.hub.broadcastSessions();
  }
  if (!s.child) {
    // Inactive or dead: (re)spawn, attach the requester, then prompt.
    if (s.attachedTo && s.attachedTo !== socket) {
      throw new Error("session is attached to another controller");
    }
    if (s.spawning) {
      throw new Error("spawn in progress; retry");
    }
    s.attachedTo = socket;
    // a name for a session that has none: decided here (unique), checked in the background once it is up
    const wanted = cmd.name && !s.sessionName ? ctx.naming.claim(s, cmd.name, { source: "spawn" }) : undefined;
    const target = s;
    const resumed = Boolean(cmd.sessionFile ?? target.sessionFile);
    await startOnce(target, async () => {
      try {
        await ctx.children.start(target, { sessionFile: cmd.sessionFile, name: wanted ?? cmd.name });
      } catch (err) {
        ctx.naming.release(target);
        throw err;
      }
      if (wanted !== undefined) {
        ctx.naming.applyInBackground(target);
      }
      ctx.hub.broadcastSessions();
      await sendHistory(ctx, socket, target);
      if (resumed) {
        // ticket 390: a prompt that beats the MCP connect makes pi drop the tools the transcript had loaded
        await ctx.children.awaitMcpReady(target);
      }
    });
  }
  if (cmd.command && !cmd.images?.length) {
    // a generated prompt (ticket 302): the model reads it, everything else shows the command; deliverToSession starts a turn or
    // waits for the running one's boundary, and falls back to the plain prompt below for a session without the bridge extension
    const via = await deliverToSession(ctx, s, message, { type: COMMAND_PROMPT_TYPE, data: { command: cmd.command }, label: cmd.command });
    acknowledgeGoal(ctx, s);
    // the reply's path is how the chat bridge records the echo waiting for pi's: `legacy` is the plain-prompt fallback,
    // whose echo is a user message; an absent field (an older daemon) reads the same to it
    res(true, undefined, { disposition: "started", legacy: via === "legacy" });
    return;
  }
  // "steer" covers both cases: executes immediately when idle, and is
  // queued as a steering message when a run is already in flight.
  s.promptSentAt = Date.now();
  await s.child!.prompt(message, cmd.images, "steer");
  acknowledgeGoal(ctx, s);
  res(true, undefined, { disposition: "started" });
}

/**
 * A prompt is a person writing to the session (a controller or chat; scheduled runs and session messages never come this way): it
 * answers a goal that needs help (ticket 360), also for a user who was already looking at the session and so never "opened" it.
 * Called at the points the prompt is actually queued or started, and only when the session's id is known: a prompt that starts a
 * sleeping session by file registers it and only learns the id as the child comes up, and a refused prompt (spawn in progress,
 * attached to another controller) must leave the question standing (review of batch 5).
 */
function acknowledgeGoal(ctx: DaemonContext, s: DaemonSession): void {
  if (s.sessionId && ctx.goals.acknowledge(s.sessionId)) {
    log(`session ${s.id}: goal's help request answered by a prompt`);
    ctx.hub.broadcastSessions();
  }
}

/**
 * The provider/id a new session should start on, for what /new -m typed: anything /model takes (an exact
 * provider/id, a bare id, or words that pick one model). Pi's list comes from a running session; with none
 * running only a full provider/id can be passed on, unchecked, and pi's own error applies.
 */
async function modelForSpawn(ctx: DaemonContext, wanted: string): Promise<string> {
  const text = wanted.trim();
  if (text === "") {
    throw new Error("model is empty (use provider/id)");
  }
  const lookup = ctx.registry.all().find((x) => x.child)?.child;
  let models: Array<{ provider: string; id: string }> | undefined;
  try {
    models = await lookup?.getAvailableModels();
  } catch (err) {
    log(`could not check the new session's model ${text}: ${errText(err)}`);
  }
  if (!models) {
    if (!text.includes("/")) {
      throw new Error(`no running session to look "${text}" up in: use the full provider/id`);
    }
    return text;
  }
  const match = matchModel(models, text);
  if (match.kind === "one") {
    return modelName(match.model);
  }
  if (match.kind === "many") {
    const shown = match.matches.slice(0, 8).map(modelName).join(", ");
    throw new Error(`"${text}" matches ${match.matches.length} models: ${shown}${match.matches.length > 8 ? `, +${match.matches.length - 8} more` : ""}`);
  }
  throw new Error(modelProblem(models, text) ?? `no model matches "${text}"`);
}

export async function handleSpawn(
  ctx: DaemonContext,
  cmd: Cmd<"spawn">,
  socket: net.Socket,
  res: Responder,
): Promise<void> {
  const agent = spawnAgent(cmd);
  // a new session only, and checked before anything is created: a bad value leaves no half-started session behind
  const newOnly = cmd.plan === true ? "plan mode" : cmd.meta !== undefined ? "meta" : undefined;
  if (newOnly !== undefined && cmd.sessionFile) {
    throw new Error(`${newOnly} is only taken by a new session (this one resumes a file)`);
  }
  if (cmd.plan !== undefined && typeof cmd.plan !== "boolean") {
    throw new Error("plan must be true or false");
  }
  const metaBad = cmd.meta !== undefined ? metaProblem(cmd.meta) : undefined;
  if (metaBad) {
    throw new Error(metaBad);
  }
  // checked before anything is created: a bad model leaves no half-started session behind
  if (cmd.model !== undefined && cmd.sessionFile) {
    throw new Error("a model can only be chosen for a new session (this one has a file; use /model)");
  }
  const model = cmd.model !== undefined ? await modelForSpawn(ctx, cmd.model) : undefined;
  // ticket 358: a new session can start on a permission preset; checked here too, so an unknown one starts nothing
  if (cmd.preset !== undefined && cmd.sessionFile) {
    throw new Error("a permission preset is chosen for a new session (this one has a file; use /permissions load in it)");
  }
  const presetName = cmd.preset?.trim();
  const badName = presetName !== undefined ? presetNameProblem(presetName) : undefined;
  if (badName) {
    throw new Error(badName);
  }
  if (cmd.context !== undefined && cmd.sessionFile) {
    throw new Error("context is only taken by a new session (this one resumes a file)");
  }
  if (cmd.context !== undefined && Buffer.byteLength(cmd.context) > MAX_CONTEXT_BYTES) {
    throw new Error(`context is too large (limit ${MAX_CONTEXT_BYTES / 1024} KB)`);
  }
  const preset = presetName !== undefined ? presetLoadSummary(ctx, presetName) : undefined;
  const existing = cmd.sessionFile
    ? ctx.registry.byFile(cmd.sessionFile)
    : undefined;
  // typing a command into a sleeping session starts it (ticket 68), but never one another pi may have open
  if (cmd.wake && cmd.sessionFile && !existing?.child) {
    const why = wakeRefusal(ctx, cmd.sessionFile, existing !== undefined);
    if (why) {
      res(true, undefined, { woke: false, reason: why });
      return;
    }
  }
  if (existing?.starting && !existing.child) {
    // a start is already in flight (a prompt, an earlier wake): join it rather than refuse
    if (cmd.ready) {
      await existing.starting;
    }
    res(true, undefined, { sessionId: existing.id, uuid: existing.sessionId, woke: true });
    return;
  }
  const s = existing ?? ctx.registry.create(cmd.cwd, cmd.sessionFile);
  if (s.child && s.attachedTo && s.attachedTo !== socket) {
    throw new Error("session is attached to another controller");
  }
  if (!s.child) {
    if (s.spawning) {
      throw new Error("spawn in progress; retry");
    }
    if (s.attachedTo && s.attachedTo !== socket) {
      throw new Error("session is attached to another controller");
    }
    s.attachedTo = socket;
    // set now, not once the child is up, so a caller that does not wait for `ready` can already match the session by it
    if (cmd.meta !== undefined) {
      s.meta = { ...cmd.meta };
    }
    // the name is decided now, synchronously, so two spawns of one name cannot share it; pi is checked in the background
    const wanted = cmd.name && !s.sessionName ? ctx.naming.claim(s, cmd.name, { source: "spawn" }) : undefined;
    // Respond as soon as the session is registered (startChild has already
    // broadcast it as spawning) so the controller can open it immediately;
    // prompts arriving before the child is up wait on s.starting.
    let presetBound = false;
    const starting = ctx.children.start(s, { sessionFile: cmd.sessionFile, name: wanted ?? cmd.name, agent, model }).then(async () => {
      // bound before s.starting settles, so the first prompt (it waits on starting) already runs with the preset's grants
      if (preset) {
        // the preset was checked before the child started; a reload since then may have removed it
        const uuid = s.sessionId;
        const why = !uuid ? "the new session reported no id" : !ctx.presets.get(preset.name) ? "it was removed while the session started" : undefined;
        if (!uuid || why) {
          log(`session ${s.id}: permission preset ${preset.name} not loaded: ${why}`);
          ctx.hub.broadcast({ type: "notice", session: s.id, text: `permission preset ${preset.name} was not loaded: ${why}`, durable: true });
        } else {
          presetBound = true;
          ctx.grants.presetSet(uuid, preset.name);
          log(`permission preset ${preset.name} loaded in new session ${uuid}`);
        }
      }
      if (wanted !== undefined) {
        ctx.naming.applyInBackground(s);
      }
      // plan mode before the first prompt or the context can reach the agent: the marker is what every tool call checks
      if (cmd.plan === true) {
        try {
          if (!s.sessionId) {
            throw new Error("the new session reported no id");
          }
          setPlanOn(PLAN_DIR, s.sessionId, true);
          s.plan = true;
          log(`session ${s.id}: started in plan mode`);
          ctx.hub.broadcast({ type: "notice", session: s.id, text: "plan mode ON: this session was started to plan first; the agent can only look until a plan is approved", durable: true });
        } catch (err) {
          // a session asked to be read-only must not run without it: stop the child and fail the spawn (the caller's reply, when it waited for ready, is this error)
          const why = errText(err);
          log(`session ${s.id}: plan mode could not be switched on: ${why}`);
          await ctx.children.deactivate(s);
          throw new Error(`plan mode could not be switched on (${why}), so the session was not started`);
        }
      }
      if (cmd.context !== undefined) {
        if (cmd.runContext) {
          // the caller asked for the context to run at once, the way a prompt would. A refused prompt must not fail the whole
          // start: the child is up, so the failure is only about the context, and the session stays (the caller got its reply).
          try {
            s.promptSentAt = Date.now();
            await s.child!.prompt(cmd.context, undefined, "steer");
            log(`session ${s.id}: spawn context sent as its first prompt`);
          } catch (err) {
            log(`session ${s.id}: spawn context prompt failed: ${errText(err)}`);
            ctx.hub.broadcast({ type: "notice", session: s.id, text: `the session's context could not be sent: ${errText(err)}`, durable: true });
          }
        } else {
          s.stagedContext = cmd.context;
          if (cmd.untrustedContext === true) {
            // the caller is holding this text for a human to review: nothing extra runs, the mark only says so where a person looks
            s.stagedUntrusted = true;
          }
          log(`session ${s.id}: spawn context held staged until the first prompt`);
        }
      }
      ctx.hub.broadcastSessions();
      await sendHistory(ctx, socket, s);
    });
    const started: Promise<void> = starting.finally(() => {
      if (s.starting === started) {
        s.starting = undefined;
      }
    });
    s.starting = started;
    s.starting.catch((err: unknown) => {
      log(`session ${s.id} spawn failed: ${errText(err)}`);
      // the reply (with the preset's summary) already went out without `ready`: correct the record when the session never came up
      if (preset && !presetBound) {
        ctx.hub.broadcast({ type: "notice", session: s.id, text: `permission preset ${preset.name} was not loaded: the session failed to start`, durable: true });
      }
      s.attachedTo = undefined;
      ctx.naming.release(s);
      ctx.hub.broadcastSessions();
    });
    if (cmd.ready) {
      await starting;
    }
    res(true, undefined, { sessionId: s.id, uuid: s.sessionId, woke: true, ...(preset ? { preset } : {}) });
    return;
  }
  if (cmd.ready) {
    await s.starting;
  }
  res(true, undefined, { sessionId: s.id });
}

/** The longest supplied agent profile (a file or inline text) the daemon reads. */
const AGENT_PROFILE_MAX_BYTES = 64 * 1024;

/** The profile a spawn starts as: the installed one named by `agent`, or the one the caller supplied (ticket 422), which with `agent` may only narrow it. */
function spawnAgent(cmd: Cmd<"spawn">): ReturnType<typeof findAgent> | undefined {
  const base = cmd.agent ? findAgent(cmd.agent, cmd.cwd) : undefined;
  if (cmd.agentPath !== undefined && cmd.agentProfile !== undefined) {
    throw new Error("give agentPath or agentProfile, not both");
  }
  if (cmd.agentPath === undefined && cmd.agentProfile === undefined) {
    return base;
  }
  if (cmd.sessionFile) {
    throw new Error("a supplied agent profile is only taken by a new session (this one resumes a file)");
  }
  let text = cmd.agentProfile;
  let file = "(supplied inline)";
  if (cmd.agentPath !== undefined) {
    if (!path.isAbsolute(cmd.agentPath)) {
      throw new Error("agentPath must be an absolute path");
    }
    file = cmd.agentPath;
    try {
      // a regular file of sane size only: the read is synchronous, and a FIFO or /dev/zero would stall the whole daemon
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > AGENT_PROFILE_MAX_BYTES) {
        throw new Error(`not a regular file of at most ${AGENT_PROFILE_MAX_BYTES} bytes`);
      }
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      throw new Error(`the agent profile ${file} could not be read: ${errText(err)}`);
    }
    // a parse error quotes the line it stopped at, so for a file the caller only named by path it would hand back the first
    // line of any file that starts with ---: the caller hears that it is not a profile, the daemon log keeps the reason
    try {
      parseAgent(text as string, "supplied", file);
    } catch (err) {
      log(`agent profile ${file} refused: ${errText(err)}`);
      throw new Error(`agent profile ${file} is not a valid agent profile (the reason is in the daemon log; the same text given as agentProfile reports it)`);
    }
  } else if (Buffer.byteLength(text as string) > AGENT_PROFILE_MAX_BYTES) {
    throw new Error(`agentProfile is longer than ${AGENT_PROFILE_MAX_BYTES} bytes`);
  }
  try {
    return suppliedAgent(text as string, file, base);
  } catch (err) {
    throw new Error(`agent profile ${file}: ${errText(err)}`);
  }
}

/** Drop a new session's staged context without sending it (toriel's MCP server). */
export async function handleStageClear(
  ctx: DaemonContext,
  cmd: Cmd<"stage_clear">,
  res: Responder,
): Promise<void> {
  const s = ctx.registry.find(cmd);
  if (!s) {
    throw new Error(`unknown session ${cmd.session}`);
  }
  const had = s.stagedContext !== undefined;
  s.stagedContext = undefined;
  s.stagedUntrusted = undefined;
  if (had) {
    ctx.hub.broadcastSessions();
  }
  res(true, undefined, { cleared: had });
}

/**
 * Delete a session the way /delete does: stop its process, drop its schedules and grants, forget
 * it and move its file to the trash. Returns where the file went (undefined for a session that
 * never had one). Throws for a bare path with nothing behind it.
 */
export async function removeSession(ctx: DaemonContext, s: DaemonSession | undefined, file: string | undefined): Promise<string | undefined> {
  if (s) {
    ctx.goalIdle?.forget(s);
  }
  if (s?.child) {
    await ctx.children.deactivate(s);
  }
  // a deleted session takes its schedules and permission grants with it (a stopped one keeps them and is woken when they fire)
  const uuid = s?.sessionId ?? (file ? /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(file)?.[0] : undefined);
  if (uuid) {
    const gone = ctx.scheduler.removeSession(uuid);
    if (gone.length > 0) {
      log(`removed ${gone.length} schedule(s) of the deleted session ${uuid}`);
    }
    ctx.published.set(uuid, false);
    ctx.goals.remove(uuid);
    const grants = ctx.grants.removeSession(uuid);
    if (grants.length > 0) {
      log(`removed ${grants.length} permission grant(s) of the deleted session ${uuid}`);
    }
  }
  if (s) {
    ctx.registry.delete(s.id);
  }
  // A never-prompted session has no file on disk - dropping the entry is
  // the whole delete. Only a bare path with nothing behind it is an error.
  let trashedTo: string | undefined;
  if (file && fs.existsSync(file)) {
    trashedTo = trashSessionFile(file, TRASH_DIR);
    log(`trashed ${file} -> ${trashedTo}`);
  } else if (!s) {
    throw new Error(`session file does not exist: ${file}`);
  }
  return trashedTo;
}

export async function handleDelete(
  ctx: DaemonContext,
  cmd: Cmd<"delete">,
  res: Responder,
): Promise<void> {
  const s = ctx.registry.find(cmd);
  const file = s?.sessionFile ?? cmd.path;
  if (!file) {
    throw new Error("delete requires a session or path");
  }
  const trashedTo = await removeSession(ctx, s, file);
  ctx.hub.broadcastSessions();
  res(true, undefined, { trashedTo });
}

export async function handleRename(
  ctx: DaemonContext,
  cmd: Cmd<"rename">,
  res: Responder,
): Promise<void> {
  const s = ctx.registry.find(cmd);
  if (s) {
    // a session still starting has no process to ask yet: wait for it rather than writing to a file it does not have
    await s.starting?.catch(() => undefined);
    // the name is decided here, unique across sessions, and checked against what pi reports; the answer says what was applied
    const claimed = ctx.naming.claim(s, cmd.name, { source: "user" });
    if (claimed === undefined) {
      throw new Error("could not name the session");
    }
    const { name, verified } = await ctx.naming.apply(s);
    res(true, undefined, { name, nameVerified: verified });
  } else if (cmd.path) {
    res(true, undefined, { name: ctx.naming.renameFile(cmd.path, cmd.name), nameVerified: true });
  } else {
    throw new Error("rename requires a session or path");
  }
}

/** Replace one controller's view of a live session with its current history. Needs a running child; changes nothing in the session. */
export async function handleResync(ctx: DaemonContext, cmd: Cmd<"resync">, socket: net.Socket, res: Responder): Promise<void> {
  const s = ctx.registry.live(cmd.session);
  const history = await historyOf(s);
  // both counts and what the history is made of, so the cause of a drift can be read off the log (board 181)
  const roles: Record<string, number> = {};
  for (const m of history as Array<{ role?: string; outOfContext?: boolean }>) {
    const key = `${m.role ?? "?"}${m.outOfContext ? "(old)" : ""}`;
    roles[key] = (roles[key] ?? 0) + 1;
  }
  log(`session ${s.id}: controller asked for a resync (its view drifted from pi's message count): view saw ${cmd.seen ?? "?"}, history has ${history.length} ${JSON.stringify(roles)}, pi's own count ${s.messageCount ?? "?"}`);
  ctx.hub.send(socket, { type: "history", session: s.id, messages: history });
  res(true);
}

export async function handleAttach(
  ctx: DaemonContext,
  cmd: Cmd<"attach">,
  socket: net.Socket,
  res: Responder,
): Promise<void> {
  const s = ctx.registry.live(cmd.session);
  if (s.attachedTo === socket) {
    // asked again: the controller may have missed the dialog that is waiting
    if (s.pendingDialog && s.lastDialog) {
      ctx.hub.send(socket, { type: "ui_request", session: s.id, request: s.lastDialog });
    }
    res(true);
    return;
  }
  if (s.attachedTo && !cmd.force) {
    throw new Error("attached to another controller (repeat to take over)");
  }
  s.attachedTo = socket;
  ctx.hub.broadcastSessions();
  if (s.pendingDialog && s.lastDialog) {
    ctx.hub.send(socket, { type: "ui_request", session: s.id, request: s.lastDialog });
  }
  await sendHistory(ctx, socket, s);
  res(true);
}

export function handleDetach(
  ctx: DaemonContext,
  cmd: Cmd<"detach">,
  socket: net.Socket,
  res: Responder,
): void {
  const s = ctx.registry.get(cmd.session);
  if (s?.attachedTo === socket) {
    s.attachedTo = undefined;
    ctx.hub.broadcastSessions();
    // a dialog raised while attached went only here; unattached, anyone may answer it
    if (s.pendingDialog && s.lastDialog) {
      ctx.hub.sendToBystanders({ type: "ui_request", session: s.id, request: s.lastDialog }, socket);
    }
  }
  res(true);
}

export async function handleDeactivate(
  ctx: DaemonContext,
  cmd: Cmd<"deactivate">,
  res: Responder,
): Promise<void> {
  const s = ctx.registry.get(cmd.session);
  if (!s) {
    throw new Error(`unknown session ${cmd.session}`);
  }
  await ctx.children.deactivate(s);
  ctx.hub.broadcastSessions();
  res(true);
}

export function handleExternalRegister(
  ctx: DaemonContext,
  cmd: Cmd<"external_register">,
  res: Responder,
): void {
  const file = cmd.sessionFile;
  if (ctx.registry.all().some((s) => (s.child as { process?: { pid?: number } } | undefined)?.process?.pid === cmd.pid)) {
    // a daemon-owned child loaded the presence extension before the
    // TORIEL_CHILD guard existed - never treat our own children as
    // external
    log(`ignoring self-registration from daemon child (pid ${cmd.pid})`);
    res(true);
    return;
  }
  if (cmd.live) {
    ctx.presence.register(file, { pid: cmd.pid, cwd: cmd.cwd });
    log(`external pi registered: ${file} (pid ${cmd.pid})`);
  } else {
    ctx.presence.deregister(file);
    log(`external pi deregistered: ${file}`);
  }
  ctx.hub.broadcastSessions();
  res(true);
}

/** Fork a session that is live in some other pi process into a toriel-managed one. */
export async function handleAdopt(
  ctx: DaemonContext,
  cmd: Cmd<"adopt">,
  socket: net.Socket,
  res: Responder,
): Promise<void> {
  if (!cmd.path || !fs.existsSync(cmd.path)) {
    throw new Error("adopt: session file not found");
  }
  if (!cmd.cwd) {
    throw new Error("adopt requires cwd");
  }
  if (cmd.name !== undefined && !cmd.name.trim()) {
    throw new Error("name is empty");
  }
  const existing = cmd.fork ? undefined : ctx.registry.byFile(cmd.path);
  if (existing?.child) {
    // already daemon-managed and live: nothing to adopt
    res(true, undefined, { sessionId: existing.id });
    return;
  }
  const s = existing ?? ctx.registry.create(cmd.cwd);
  if (s.attachedTo && s.attachedTo !== socket) {
    throw new Error("session is attached to another controller");
  }
  // the controller's name is a request: the daemon makes it unique now (two forks at once cannot share one) and verifies it below
  const wanted = cmd.name ? ctx.naming.claim(s, cmd.name, { source: cmd.fork ? "fork" : "user" }) : undefined;
  s.attachedTo = socket;
  s.spawning = true;
  ctx.hub.broadcastSessions();
  const parentId = sessionIdOfFile(cmd.path);
  const parentFile = cmd.path;
  const parentName = cmd.parentName ?? "(unnamed)";
  let nameVerified = true;
  // a parent that is mid-run has a file that may end in the middle of a turn: fork from its last settled point
  const snapshot = cmd.fork ? forkSnapshot(cmd.path) : undefined;
  try {
    // the same arguments as any other start (extensions, tools, profile): a fork built by hand
    // loaded none of toriel's extensions, so the inherited toriel_* tools were dropped
    // the fork learns its parent now; its own id is not known until it starts
    // through start(), so a fork comes up the way every other session does (recorded as handled, bridge detected)
    await ctx.children.start(s, {
      forkPath: snapshot?.path ?? cmd.path,
      name: wanted,
      // a fork of a profiled session (a subagent, say) is the same kind of agent: same tools and scope, kept across respawns
      agent: cmd.fork ? profileOfSession(parentId) : undefined,
      appendSystemPrompt: parentId ? forkNote({ id: parentId, name: parentName, file: parentFile }) : undefined,
    });
    if (wanted !== undefined) {
      // not fatal: the fork's file exists already, so a name pi will not take is repaired later, not a reason to orphan it
      nameVerified = (await ctx.naming.apply(s)).verified;
    }
    log(`session ${s.id} adopted (forked from ${cmd.path}${snapshot && snapshot.dropped > 0 ? `, without its last ${snapshot.dropped} unfinished entries` : ""})`);
  } catch (err) {
    // do not leave a half-registered session (attached, no child) behind, or one holding a name it never got
    s.attachedTo = undefined;
    ctx.naming.release(s);
    throw err;
  } finally {
    snapshot?.cleanup();
    s.spawning = false;
    ctx.hub.broadcastSessions();
  }
  if (parentId && s.sessionId && s.sessionFile) {
    recordFork(
      { id: parentId, name: parentName, file: parentFile },
      { id: s.sessionId, name: s.sessionName ?? wanted ?? "(unnamed)", file: s.sessionFile },
    );
  }
  let grantsCopied = 0;
  if (cmd.fork && cmd.keepPermissions && parentId && s.sessionId) {
    grantsCopied = ctx.grants.copySession(parentId, s.sessionId).length;
    if (grantsCopied > 0) {
      log(`session ${s.id} took ${grantsCopied} permission grants from ${parentId}`);
      ctx.hub.broadcastSessions();
    }
  } else if (cmd.fork && parentId && s.sessionId && ctx.grants.copyPreset(parentId, s.sessionId)) {
    // a fork stays on its original's permission preset even without --keep-permissions (ticket 399)
    log(`session ${s.id} works on the preset of ${parentId}`);
    ctx.hub.broadcastSessions();
  }
  if (cmd.fork && parentId && s.sessionId) {
    // the copy keeps the job it was forked from (the goal text, done state included): the rows flag it too
    if (ctx.goals.copy(parentId, s.sessionId)) {
      log(`session ${s.id} took its goal from ${parentId}`);
      ctx.hub.broadcastSessions();
    }
  }
  await sendHistory(ctx, socket, s);
  res(true, undefined, { sessionId: s.id, sessionUuid: s.sessionId, grantsCopied, name: s.sessionName, nameVerified });
}

export function handleRestore(cmd: Cmd<"restore">, res: Responder): void {
  const restored = restoreTrashedSession(cmd.trashedTo, TRASH_DIR);
  log(`restored deleted session ${restored}`);
  res(true, undefined, { path: restored });
}/**
 * Run `start` as the one start of `s` in flight. Anyone who arrives meanwhile (a prompt, a wake from typing,
 * /new) awaits `s.starting` instead of starting a second process (the old "spawn in progress; retry").
 */
export function startOnce(s: DaemonSession, start: () => Promise<void>): Promise<void> {
  const started: Promise<void> = start().finally(() => {
    if (s.starting === started) {
      s.starting = undefined;
    }
  });
  s.starting = started;
  return started;
}

/**
 * Why a session file must not be started because someone typed into it (ticket 68), or undefined when it may be:
 * open in another pi, or fresh enough that one is probably running it (the confirm-fork rule of a prompt).
 */
export function wakeRefusal(ctx: DaemonContext, file: string, known: boolean): string | undefined {
  if (ctx.presence.has(file)) {
    return "it is open in another pi process";
  }
  if (known || wasHandled(file)) {
    return undefined;
  }
  try {
    if (Date.now() - fs.statSync(file).mtimeMs < 60_000) {
      return "its file changed in the last minute, so another pi may be running it";
    }
  } catch {
    return "its file cannot be read";
  }
  return undefined;
}


