// Starting, stopping and listening to the pi child processes behind sessions.
import * as fs from "node:fs";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { type ChildExtras, childEnv, sandboxWritableRoots } from "./child-env.ts";
import { mcpYamlFile } from "./config-dir.ts";
import { scopeForSession } from "./scope-root.ts";
import { DIALOG_METHODS, FILE_HISTORY_DIR, MCP_EXPLORE_RECORDS_FILE, MCP_SUMMARIES_FILE, PLAN_DIR, SANDBOX_TMP_DIR, SHARED_DIR, SOCK } from "./config.ts";
import { answerablePrompt, exemptPaths, hiddenFromSandbox, protectedPaths, touchesProtected } from "./daemon-permissions.ts";
import { type GrantStore, ruleFor, withSuggestion } from "./permissions.ts";
import { type BridgeTracker, INJECT_COMMAND, injectedId, mergedQueueTexts, parseBridgeReport } from "./daemon-bridge.ts";
import type { ClientHub } from "./daemon-hub.ts";
import { autoOn, heldQueueTexts, type DaemonSession } from "./daemon-session.ts";
import { McpQueries } from "./mcp-query.ts";
import { randomUUID } from "node:crypto";
import { type AgentProfile, loadAgents, mcpServersOf, profileArgs, profileHasMcp, withResolvedModel } from "./agents.ts";
import { recordHandled } from "./handled-files.ts";
import { brief, type DecisionBase, recordDecision } from "./decision-log.ts";
import { exitNote, stderrTail } from "./subagent-exit.ts";
import { historyLength } from "./daemon-history.ts";
import { bundledArgs, bundledTools } from "./bundled-packages.ts";
import { piAgentDir } from "./pi-dir.ts";
import { resourceArgs, SESSION_TOOLS, SPAWN_TOOLS, TOOL_SEARCH, TORIEL_TOOLS } from "./resources.ts";
import { lineageArgs, loadLineage, parentMap, subagentDepth } from "./lineage.ts";
import { sessionIdOfFile } from "./session-file.ts";
import { readTrustStore, trustArgs } from "./subagent-cwd.ts";
import { mayDelegate, type SubagentLimits } from "./subagents.ts";
import { profileOfSession, saveSessionAgent } from "./session-agents.ts";
import { coveringProfiles } from "./profile-suggest.ts";
import { log } from "./log.ts";
import { getTiming } from "./timing.ts";

const timing = getTiming("daemon");
import { type AskRule, AUTO_ANSWERED_NOTICE, AUTO_DENIED_NOTICE, AUTO_DISMISSED_NOTICE, type CoveringProfile, encodeLine, GRANT_ANSWERED_NOTICE, SKILL_LOADED_NOTICE, type UsageReport } from "./shared.ts";
import { floorReason, isPermissionPrompt, promptSubject } from "./auto-mode.ts";
import { type ChildConfig, loadSettings, resolveChildConfig, settingsMtime } from "./settings.ts";
import { fmtDuration, parseDurationText } from "./when.ts";
import { errText } from "./util.ts";
import { skillNameFromPath } from "./skill-notice.ts";
import { parseReport as parseTasksReport, STATUS_KEY as TASKS_KEY } from "../pi/extensions/lib/tasks.ts";
import { STATUS_KEY as PLAN_KEY } from "../pi/extensions/lib/plan-mode.ts";
import { MCP_PENDING_COMMAND, MCP_PENDING_MARK } from "../pi/extensions/lib/mcp-config.ts";

/** How long pi's own /mcp gets before the servers are listed as connecting instead (ticket 346). */
export const MCP_STATUS_GRACE_MS = 3_000;
/** How long an /mcp question waits at all: past pi's 60s connect timeout, so a stuck connect has failed by then. */
export const MCP_STATUS_CAP_MS = 75_000;
/** How long the first prompt to a resumed session waits for its MCP servers to connect (ticket 390): the /mcp question's bound, so pi's
 *  answer is never beaten and a late one never leaks past a given-up tap. pi answers an /mcp within its per-server connect timeout
 *  (60s): the extension holds the answer on `Promise.all` of every server's connect attempt, which settles connected or failed,
 *  failures swallowed at `getClient` (pi's dist/extensions/mcp/index.js:999 and :495), so the answer lands by about 60s. */
export const MCP_READY_CAP_MS = MCP_STATUS_CAP_MS;

export interface SlashCommand {
  name: string;
  description?: string;
  source: string;
}

/**
 * The MCP variables for a session's child, by what its profile allows: mcp.yaml and the remembered summaries
 * only when the profile has MCP support, and the explore records only for a session without an agent profile
 * -- a profile's --tools allowlist makes pi.getAllTools() there report only the allowlisted subset, and that
 * child would stamp the subset as the last tool sighting, so every such subagent run would ring "tools
 * changed" (ticket 308).
 */
export function mcpChildEnvOf(agent: AgentProfile | undefined): Pick<ChildExtras, "mcpFile" | "mcpDirect" | "mcpSummaries" | "mcpRecords"> {
  const hasMcp = profileHasMcp(agent);
  return {
    mcpFile: hasMcp ? mcpYamlFile() : undefined,
    mcpDirect: mcpServersOf(agent?.tools ?? []),
    mcpSummaries: hasMcp ? MCP_SUMMARIES_FILE : undefined,
    mcpRecords: agent === undefined ? MCP_EXPLORE_RECORDS_FILE : undefined,
  };
}

export interface StartOptions {
  sessionFile?: string;
  forkPath?: string;
  name?: string;
  /** Text for pi's `--append-system-prompt` (a fork's note about its parent). */
  appendSystemPrompt?: string;
  /** Launch a new session as this agent profile (a respawn finds its profile on its own). */
  agent?: AgentProfile;
  /** provider/id the user chose for a new session (/new -m); wins over the profile's model and the settings' default. A resumed session keeps its file's. */
  model?: string;
  /** Started by another session's toriel_agent call: its lineage is recorded only after it is up, so the start says so (ticket 232). */
  subagent?: boolean;
  /** The cwd of the session that started this subagent, when there is one: a child in that checkout root or a verified
   * linked worktree of it may start project-trusted (pi's --approve, ticket 430; the conditions are on `trustArgs`). */
  parentCwd?: string;
}


/** The environment the toriel_agent tool reads in a delegating child: the pair the extension registers the tools on. The single source of truth for the delegation variables: test/child-env.test.ts derives the tested set from this output. */
export function delegateEnv(types: string): Record<string, string> {
  return { TORIEL_CAN_SPAWN: "1", TORIEL_AGENT_TYPES: types };
}

export class ChildManager {
  private readonly hub: ClientHub;
  /** Newest usage report per provider (all sessions on a provider share one account). */
  private readonly usage: Map<string, UsageReport>;
  /** Newest slash-command list any child reported; serves sessions with no child. */
  private lastCommands: SlashCommand[] = [];
  /** The /mcp questions of the sessions, with the taps that swallow their answers (see mcpStatus). */
  private readonly mcp = new McpQueries({
    prompt: async (child, text) => {
      await child.prompt(text);
    },
    // the pending command may only go to a child whose command list has it: pi without the toriel-mcp extension would
    // hear the slash text as a message instead (and the list the child reports is cached for sessions with no child)
    hasPendingCommand: async (child) => {
      try {
        const commands = await child.getCommands();
        this.lastCommands = commands;
        return commands.some((c) => c.name === MCP_PENDING_COMMAND);
      } catch (err) {
        log(`could not ask a child's commands while waiting for /mcp: ${errText(err)}`);
        return false;
      }
    },
    capError: "no answer from /mcp yet: the MCP servers may still be connecting (pi waits up to 60s for each); try again shortly",
    dropError: "the session stopped before /mcp was answered",
  });
  /** Injects handed to session bridges and not yet seen in a transcript, so strip re-syncs keep them visible. */
  private readonly bridges: BridgeTracker;
  /** Called when a session's run settles (`aborted` from pi's agent_settled) or its compaction ends (`compaction`); the daemon uses it to wake waiting schedules. */
  onSettled?: (s: DaemonSession, info?: { aborted?: boolean; compaction?: boolean }) => void;
  /** Called with the name pi reports for a session that has a wanted name, on every refresh (the naming authority re-asserts it when they differ). */
  onNameObserved?: (s: DaemonSession, observed: string | undefined) => void;
  /** Processes that have been spawned but whose start has not finished: not on any session yet, so a shutdown must find them here. */
  private readonly launching = new Set<RpcClient>();
  /** Called with each finished assistant message (the subagent manager counts turns and tokens with it). */
  onAssistantMessage?: (s: DaemonSession, message: { role?: string; stopReason?: string; errorMessage?: string; usage?: { input?: number; output?: number; cacheWrite?: number } } | undefined) => void;
  /** Called for every event a session's process emits (the subagent watchdog's clock). */
  onActivity?: (s: DaemonSession) => void;
  /** A run starts from idle: the session is being used (an unparked session publishes itself again, ticket 269). */
  onRunStart?: (s: DaemonSession) => void;
  /** Every tool_execution_start/end event of a session (the post-turn checks note the files write and edit touch; ticket 314). */
  onToolEvent?: (s: DaemonSession, event: Record<string, unknown>) => void;
  /** The limits that decide which sessions get the toriel_agent tools: the same object the subagent manager enforces. */
  private readonly subagentLimits: SubagentLimits;
  /** Called when a session's process is stopped or found dead (subagents end with their session; foreground ones with their parent). */
  /** A session's process went away; `crash` says why when nobody asked it to stop. */
  onStopped?: (s: DaemonSession, crash?: string) => void;

  /** The grant store, which answers file-path prompts it covers (see `answerCovered`). */
  private readonly grants: GrantStore | undefined;

  constructor(hub: ClientHub, usage: Map<string, UsageReport>, bridges: BridgeTracker, subagentLimits: SubagentLimits, grants?: GrantStore) {
    this.grants = grants;
    this.subagentLimits = subagentLimits;
    this.hub = hub;
    this.usage = usage;
    this.bridges = bridges;
  }

  /**
   * Settings for a child about to start, read fresh so edits apply to new and
   * respawned sessions. Records the file's mtime and any problems on the session
   * so the switcher can say which running sessions are behind.
   */
  configFor(s: DaemonSession): ChildConfig {
    const mtime = settingsMtime();
    const { settings, problems } = loadSettings();
    s.settingsMtime = mtime;
    s.settingsProblem = problems.length > 0 ? problems.join("; ") : undefined;
    if (problems.length > 0) {
      log(`settings problems: ${s.settingsProblem}`);
    }
    return resolveChildConfig(settings);
  }

  /** Whether `s` gets the toriel_agent tools: its profile allows spawning and it is not already too deep. */
  mayDelegate(s: DaemonSession): boolean {
    return mayDelegate(s.agent, subagentDepth(s.sessionId, parentMap(loadLineage())), this.subagentLimits);
  }

  /** The environment the toriel_agent tool reads: whether to register, and the agent types its description lists. */
  private delegationEnv(s: DaemonSession): Record<string, string> {
    if (!this.mayDelegate(s)) {
      return {};
    }
    const types = loadAgents(s.cwd).agents.map((a) => `- ${a.name}: ${a.description}`).join("\n");
    return delegateEnv(types);
  }

  /**
   * Start a pi process for `s` with `args` and wire its events in, applying
   * toriel's queue preference: messages sent while a run is in flight are all
   * delivered together at the next turn boundary (pi's own default is one per
   * turn). Set steeringMode in the toriel settings to change.
   */
  async launch(s: DaemonSession, args: string[], cfg: ChildConfig): Promise<RpcClient> {
    // spawn reports a missing cwd as "spawn node ENOENT", which points at the wrong thing
    if (!fs.existsSync(s.cwd)) {
      throw new Error(`working directory no longer exists: ${s.cwd} (moved or deleted; recreate it or symlink it to the new location)`);
    }
    const scope = scopeForSession(s.cwd, s.agent !== undefined && s.agent.scope !== "none");
    s.scope = scope;
    if (scope !== undefined) {
      log(`scope for ${s.sessionId ?? s.id}: ${scope.root} (mode ${scope.mode})`);
    }
    // the per-command bash sandbox (board 190): only for a scoped session, on unless the setting says "off"; read now, so a change applies to sessions started after it
    const settings = loadSettings().settings;
    const sandbox = scope !== undefined && settings.sandbox !== "off" ? sandboxWritableRoots(settings, process.env.HOME ?? "") : undefined;
    if (sandbox !== undefined) {
      log(`sandbox for ${s.sessionId ?? s.id}: bwrap, writable ${[scope?.root, SHARED_DIR, ...sandbox].join(", ")}`);
    }
    const client = new RpcClient({
      cliPath: cfg.piCli,
      cwd: s.cwd,
      args,
      env: { ...childEnv(s, SOCK, process.env, scope, { sharedDir: SHARED_DIR, tmpDir: SANDBOX_TMP_DIR, sandboxWritable: sandbox, sandboxHide: hiddenFromSandbox(), ...mcpChildEnvOf(s.agent), fileHistoryDir: FILE_HISTORY_DIR, planDir: PLAN_DIR, freshness: settings.fileFreshness }), ...this.delegationEnv(s) },
    });
    client.onEvent((event) => this.onEvent(s, event as Record<string, unknown>));
    this.launching.add(client);
    try {
      await client.start();
    } finally {
      this.launching.delete(client);
    }
    // A crash is told by the process exiting, not found by polling it. A deliberate stop clears s.child first (deactivate), so only a child nobody stopped lands here.
    (client as unknown as { process?: { once(ev: "exit", cb: (code: number | null, signal: string | null) => void): void } }).process?.once("exit", (code, signal) => {
      if (s.child === client && !s.dead) {
        const note = exitNote(code, signal, client.getStderr());
        log(`session ${s.id} child exited unexpectedly: ${exitNote(code, signal)}; stderr tail: ${stderrTail(client.getStderr()) || "(none)"}`);
        this.markDead(s, "the session's process exited", note);
        this.hub.broadcastSessions();
      }
    });
    try {
      await client.setSteeringMode(cfg.steeringMode);
    } catch (err) {
      log(`setSteeringMode(${cfg.steeringMode}) failed: ${errText(err)}`);
    }
    return client;
  }

  /**
   * The pi arguments for starting `s` from a file, a fork source or fresh. Also settles
   * the session's id and profile, which the child's environment and later respawns need.
   */
  startArgs(s: DaemonSession, opts: StartOptions): { args: string[]; cfg: ChildConfig } {
    // a file that is gone (deleted, swept) is not resumed: pi refuses --session with --session-id, so it counts as a fresh session
    const wanted = opts.forkPath ? undefined : (opts.sessionFile ?? s.sessionFile);
    const useFile = wanted && fs.existsSync(wanted) ? wanted : undefined;
    const args: string[] = [];
    if (opts.parentCwd !== undefined) {
      try {
        args.push(...trustArgs(s.cwd, opts.parentCwd, readTrustStore(piAgentDir())));
      } catch (err) {
        log(`no --approve for the subagent in ${s.cwd}: ${errText(err)}`);
      }
    }
    if (opts.forkPath) {
      args.push("--fork", opts.forkPath);
    } else if (useFile) {
      args.push("--session", useFile);
    }
    if (opts.name) {
      args.push("--name", opts.name);
    }
    if (opts.appendSystemPrompt) {
      args.push("--append-system-prompt", opts.appendSystemPrompt);
    }
    const fileId = useFile ? sessionIdOfFile(useFile) : undefined; // read once: the header is what every use below needs
    args.push(...lineageArgs(fileId));
    const cfg = this.configFor(s);
    // The toriel settings' provider/model/thinking are defaults for NEW sessions.
    // A session that already has a file resumes with its own (pi restores them
    // from the file), so a restart, /reload or /clear must not reset them.
    const isNew = !opts.forkPath && !(useFile && fs.existsSync(useFile));
    // The profile a session was started with is saved by UUID, so lazy respawns, /reload and /clear keep its loadout.
    // Known before pi starts, so the child's tools can say who it is: a new session
    // gets an id chosen here (pi takes --session-id), a resumed one has it in its file.
    if (isNew) {
      s.sessionId = randomUUID();
      args.push("--session-id", s.sessionId);
    } else if (useFile) {
      s.sessionId = fileId ?? s.sessionId;
    }
    const agent = opts.agent ?? profileOfSession(fileId) ?? s.agent;
    s.agent = agent;
    // a model tier (model: cheap) becomes a provider/id here, from the settings as they are now; only a new session takes the model, a resumed one keeps what its file says
    const resolved = agent && isNew && !opts.model ? withResolvedModel(agent, loadSettings().settings.agentLanes, log) : agent;
    // the user's own choice replaces the profile's (a tier is then not resolved, nor reported as unset)
    const chosen = isNew ? opts.model : undefined;
    const launched = resolved && chosen ? { ...resolved, model: chosen } : resolved;
    if (launched) {
      // a session the user drives (no parent) keeps the task list and plan mode whatever its profile lists (ticket 232)
      const driven = !opts.subagent && subagentDepth(s.sessionId, parentMap(loadLineage())) === 0;
      args.push(...profileArgs(launched, { isNew, extraTools: driven ? SESSION_TOOLS : [] }));
    }
    args.push(...resourceArgs({ skills: !agent?.minimal }));
    // the third-party pi packages toriel carries (ticket 230), unless the user has installed one themselves or switched it off
    const bundle = { agentDir: piAgentDir(), cwd: s.cwd, off: loadSettings().settings.bundledPackagesOff };
    args.push(...bundledArgs(agent, bundle));
    // A resume restores the tool list recorded in the transcript, so tools of extensions
    // installed since never reach the model. +name entries join them to that loadout. A
    // profile that lists tools owns the loadout (pi forbids mixing the two forms).
    if (!agent?.tools) {
      const mayDelegate = this.mayDelegate(s); // reads lineage.json: once per start, not once per tool
      args.push("--tools", [...TORIEL_TOOLS.filter((t) => mayDelegate || !SPAWN_TOOLS.includes(t.slice(1))), ...bundledTools(agent, bundle), `+${TOOL_SEARCH}`].join(","));
      // MCP tools are found with tool_search and called directly; codemode only when the settings ask for it (ticket 298)
      if (!loadSettings().settings.codemode) {
        args.push("--exclude-tools", "codemode");
      }
    }
    if (isNew && cfg.thinking && !agent?.thinking) {
      args.push("--thinking", cfg.thinking);
    }
    if (chosen && !launched) {
      args.push("--model", chosen);
    }
    if (isNew && cfg.model && !launched?.model && !chosen) {
      args.push("--model", cfg.model);
    }
    if (isNew && cfg.provider && !launched?.model && !chosen) {
      args.push("--provider", cfg.provider);
    }
    return { args, cfg };
  }

  /** Bring an inactive session's child up (from its file, a fork source, or fresh). */
  async start(s: DaemonSession, opts: StartOptions = {}): Promise<void> {
    if (s.child) {
      return;
    }
    s.spawning = true;
    this.hub.broadcastSessions();
    try {
      const { args, cfg } = this.startArgs(s, opts);
      s.sessionBridge = undefined;
      s.child = await timing.timeAsync("daemon_launch", { session: s.id }, () => this.launch(s, args, cfg));
      s.dead = false;
      // launch() hooks the exit event, but s.child is only set now: a process that died in between (during the steering-mode call) was missed
      const proc = (s.child as unknown as { process?: { exitCode?: number | null; signalCode?: string | null } }).process;
      if (typeof proc?.exitCode === "number" || typeof proc?.signalCode === "string") {
        this.markDead(s, "the session's process exited", exitNote(proc.exitCode, proc.signalCode, s.child.getStderr()));
        this.hub.broadcastSessions();
      }
      await timing.timeAsync("daemon_first_meta", { session: s.id }, () => this.refreshMeta(s));
      await this.detectBridge(s);
      if (opts.agent && s.sessionId) {
        saveSessionAgent(s.sessionId, opts.agent);
      }
      if (s.sessionFile) {
        try {
          recordHandled(s.sessionFile);
        } catch (err) {
          log(`could not record ${s.sessionFile} as handled: ${errText(err)}`);
        }
      }
      log(`session ${s.id} child started (file=${s.sessionFile ?? "new"})`);
    } finally {
      s.spawning = false;
      this.hub.broadcastSessions();
    }
  }

  /**
   * Signal every pi process: those of live sessions, and those still starting (a subagent spawned a moment
   * before shutdown has no `child` yet). Sends SIGTERM at once and does not wait, for the daemon is exiting.
   */
  stopAll(sessions: Iterable<DaemonSession>): void {
    for (const s of sessions) {
      if (s.child) {
        void s.child.stop().catch(() => {});
      }
    }
    for (const client of this.launching) {
      void client.stop().catch(() => {});
    }
  }

  async deactivate(s: DaemonSession): Promise<void> {
    const child = s.child;
    if (!child) {
      return;
    }
    s.child = undefined;
    s.attachedTo = undefined;
    this.clearDialog(s); // was a bare pendingDialog = false, which left a deny-after timer armed on the stopped session
    s.streaming = false;
    s.compacting = false;
    this.dropMcpQuery(s); // the query's tap outlives nothing: a replaced child keeps its own notices
    this.dropBridge(s, "the session was stopped");
    try {
      await child.stop();
    } catch {
      // best effort; the process is going away regardless
    }
    this.onStopped?.(s);
    log(`session ${s.id} deactivated`);
  }

  /** Restart an idle session's child on the same file, keeping its input attach. */
  async restart(s: DaemonSession): Promise<void> {
    await this.restartAround(s);
  }

  /**
   * Stop a live session's child, let `mutate` change its file while no process holds it, and start the
   * child again on that file, keeping the input attach. With `keepModel`, the model and thinking level in
   * use are put back afterwards: pi restores them only from a file that has messages, so a cleared (or
   * just-restored) file would otherwise start on the defaults.
   */
  async restartAround(s: DaemonSession, mutate?: () => void, opts: { keepModel?: boolean; file?: string } = {}): Promise<void> {
    const file = opts.file ?? s.sessionFile;
    const before = opts.keepModel && s.child ? await s.child.getState() : undefined;
    const attached = s.attachedTo;
    await this.deactivate(s);
    mutate?.();
    s.attachedTo = attached;
    await this.start(s, { sessionFile: file });
    if (before && s.child) {
      if (before.model) {
        await s.child.setModel(before.model.provider, before.model.id);
      }
      await s.child.setThinkingLevel(before.thinkingLevel);
      await this.refreshMeta(s);
    }
  }

  async refreshMeta(s: DaemonSession): Promise<void> {
    if (!s.child) {
      return;
    }
    try {
      const state = await s.child.getState();
      s.model = state.model ? `${state.model.provider}/${state.model.id}` : "default";
      s.sessionId = state.sessionId;
      s.sessionFile = state.sessionFile ?? s.sessionFile;
      s.messageCount = state.messageCount;
      s.streaming = state.isStreaming;
      // the registry shows the name toriel decided, not whatever pi resolves (a fork starts out reporting its parent's)
      s.sessionName = s.wantedName ?? state.sessionName;
      if (s.wantedName !== undefined) {
        this.onNameObserved?.(s, state.sessionName);
      }
      s.provider = state.model?.provider;
      s.thinkingLevel = state.thinkingLevel;
      s.ctxMax = state.model?.contextWindow;
      s.acceptsImages = state.model?.input ? state.model.input.includes("image") : undefined;
      s.dead = false;
      // pi's queue_update is the only source of strip state and is not replayed, so
      // one lost event would leave a controller showing "queued" lines forever (the
      // #47 symptom). When pi says nothing is pending, any strip entries beyond our
      // own (compaction-held and bridge-pending) are stale by definition.
      if (state.pendingMessageCount === 0) {
        this.hub.announceQueue(
          s.id,
          [
            ...heldQueueTexts(s.held ?? []),
            ...this.bridges.texts(s.id),
          ],
        );
      }
      try {
        // whole-session figures from pi, so they survive a daemon restart (our own running sums would not)
        const stats = await s.child.getSessionStats();
        s.totalTokens = stats.tokens.total;
        s.totalCost = stats.cost;
        s.ctxTokens = stats.contextUsage?.tokens;
        s.ctxMax = stats.contextUsage?.contextWindow ?? s.ctxMax;
      } catch (err) {
        log(`session ${s.id} stats failed: ${err}`);
      }
    } catch (err) {
      this.markDead(s, "the session's process stopped answering");
      log(`session ${s.id} refreshMeta failed: ${err}`);
    }
  }

  private markDead(s: DaemonSession, reason: string, crash: string = reason): void {
    s.dead = true;
    s.streaming = false;
    s.compacting = false;
    this.clearDialog(s); // a dead child cannot answer its open prompt, and the deny-after timer must not fire on it (review of batch 7)
    this.dropMcpQuery(s);
    this.dropBridge(s, reason);
    this.onStopped?.(s, crash);
  }

  /** Whether the child has the session bridge extension: it lists the inject command. Remembered on the session. */
  async detectBridge(s: DaemonSession): Promise<boolean> {
    if (!s.child) {
      return false;
    }
    try {
      const commands = await s.child.getCommands();
      s.sessionBridge = commands.some((c) => c.name === INJECT_COMMAND);
    } catch (err) {
      log(`session ${s.id}: could not look for the session bridge: ${errText(err)}`);
      s.sessionBridge = false;
    }
    return s.sessionBridge === true;
  }

  /** The strip: compaction-held messages first (a command's prompt shows its command), then injects the bridge has not confirmed yet. */
  private announceQueue(s: DaemonSession): void {
    this.hub.announceQueue(s.id, mergedQueueTexts(heldQueueTexts(s.held ?? []), this.bridges.texts(s.id)));
  }

  /** Injects that never reached a transcript are gone with the process: say so rather than let the sender believe they landed. */
  private dropBridge(s: DaemonSession, why: string): void {
    const lost = this.bridges.clear(s.id);
    s.sessionBridge = undefined;
    if (lost.length === 0) {
      return;
    }
    const reason = `${lost.length} message${lost.length === 1 ? "" : "s"} from other sessions did not arrive (${why}): ${lost.map((p) => JSON.stringify(p.text.replace(/^\[from [^\]]*\]:\s*/, "").slice(0, 60))).join(", ")}`;
    log(`session ${s.id}: ${reason}`);
    this.hub.broadcast({ type: "exited", session: s.id, reason });
    this.announceQueue(s);
  }

  /** Act on a status record from the bridge extension; true if it was one. */
  private takeBridgeReport(s: DaemonSession, event: Record<string, unknown>): boolean {
    const report = parseBridgeReport(event);
    if (!report) {
      return false;
    }
    switch (report.kind) {
      case "injected":
        this.bridges.ack(s.id, report.id);
        this.announceQueue(s);
        break;
      case "failed": {
        const lost = this.bridges.fail(s.id, report.id);
        log(`session ${s.id}: bridge could not deliver ${report.id || "a request"}: ${report.error}`);
        this.announceQueue(s);
        if (lost && s.child) {
          // it never entered the transcript: hand it to pi's own queue so it is not lost
          s.child.prompt(lost.text, undefined, "steer").catch((err: unknown) => log(`session ${s.id}: steering fallback failed: ${errText(err)}`));
        }
        break;
      }
      case "dropped":
        // settled without a steer fallback: delivering it now would start a turn it was never meant to
        this.bridges.ack(s.id, report.id);
        log(`session ${s.id}: bridge dropped ${report.id}: ${report.why}`);
        this.announceQueue(s);
        break;
      case "requeued":
        log(`session ${s.id}: bridge put ${report.ids.join(", ")} back in its queue (not in the transcript yet)`);
        break;
    }
    return true;
  }

  /** The slash commands the session's child offers; falls back to the newest list seen. */
  async slashCommands(s: DaemonSession | undefined): Promise<SlashCommand[]> {
    if (s?.child) {
      try {
        this.lastCommands = await s.child.getCommands();
      } catch (err) {
        log(`get_commands failed: ${errText(err)}`);
      }
    }
    return this.lastCommands;
  }

  /**
   * The server list pi's /mcp prints. pi shows it as a notice, which we catch
   * here instead of passing on, so asking does not flash it at every controller.
   */
  async mcpStatus(s: DaemonSession, graceMs = MCP_STATUS_GRACE_MS, capMs = MCP_STATUS_CAP_MS): Promise<string> {
    const child = s.child;
    if (!child) {
      throw new Error("session is not active");
    }
    return this.mcp.ask(s.id, child, graceMs, capMs);
  }

  /**
   * Wait (bounded) until a freshly started child has finished connecting its MCP servers (ticket 390). pi restores the tools a
   * resumed transcript had loaded with `tool_search` only for servers that have registered; a prompt that starts a run before
   * that drops the rest for good (a toolsRemoved entry), and the model then calls tools that no longer exist and gets empty turns.
   * Asking pi's own /mcp holds until every server has connected or failed, and skips toriel's early "still connecting" answer
   * (the grace is set past the cap). Never throws: a child without /mcp, a stuck server or a timeout just lets the prompt go.
   *
   * Who may call this: only the start path itself (handlePrompt's startOnce), while no /mcp question can be in flight for this
   * child yet - mcpStatus needs a live child, and this child went live inside this very start, so no other asker exists and a
   * pending-list answer can never settle this ask early (only the asker's own grace sends the pending command, and this
   * asker's grace is past its cap). A future caller that violates that would need its own suppression first.
   */
  async awaitMcpReady(s: DaemonSession, capMs = MCP_READY_CAP_MS): Promise<void> {
    const child = s.child;
    if (!child) {
      return;
    }
    const began = Date.now();
    try {
      const commands = await child.getCommands();
      if (!commands.some((c) => c.name === "mcp")) {
        return;
      }
      await this.mcp.ask(s.id, child, capMs + 1, capMs);
      log(`session ${s.id}: MCP servers ready ${Date.now() - began}ms after start`);
    } catch (err) {
      log(`session ${s.id}: not waiting on MCP servers any longer (${Date.now() - began}ms): ${errText(err)}`);
    }
  }

  /** The /mcp question and its swallow tap of a stopped or dead child are gone with it: a new ask meets the new child (and keeps its notices), an asker in flight reads why. */
  private dropMcpQuery(s: DaemonSession): void {
    this.mcp.drop(s.id);
  }

  /** Keep a "toriel-usage" status record from a child's usage extension; true if it was one. */
  private takeUsageReport(event: Record<string, unknown>): boolean {
    if (event.method !== "setStatus" || event.statusKey !== "toriel-usage") {
      return false;
    }
    try {
      const report = JSON.parse(String(event.statusText)) as UsageReport;
      if (report?.v === 1 && typeof report.provider === "string" && Array.isArray(report.windows)) {
        this.usage.set(report.provider, report);
        this.hub.broadcastSessions();
      }
    } catch {
      log("ignored a malformed toriel-usage record");
    }
    return true;
  }

  /** Keep the agent's task list from a "toriel-tasks" status record (ticket 228); true if it was one. */
  private takeTasksReport(s: DaemonSession, event: Record<string, unknown>): boolean {
    if (event.method !== "setStatus" || event.statusKey !== TASKS_KEY) {
      return false;
    }
    const todos = parseTasksReport(event.statusText);
    if (todos === undefined) {
      log(`session ${s.id}: ignored a malformed toriel-tasks record`);
    } else {
      s.tasks = todos.length > 0 ? todos : undefined;
      s.tasksAt = Date.now();
      this.hub.broadcastSessions();
    }
    return true;
  }

  /** Keep plan mode's state from a "toriel-plan" status record (ticket 229): the agent entered or left it, or a session started; true if it was one. */
  private takePlanReport(s: DaemonSession, event: Record<string, unknown>): boolean {
    if (event.method !== "setStatus" || event.statusKey !== PLAN_KEY) {
      return false;
    }
    try {
      const report = JSON.parse(String(event.statusText)) as { v?: number; on?: unknown };
      if (report?.v === 1 && typeof report.on === "boolean") {
        // a session that never was in plan mode has no state (undefined) and is off: only a real flip is announced (ticket 231)
        if ((s.plan ?? false) !== report.on) {
          s.plan = report.on || undefined;
          this.hub.broadcast({ type: "notice", session: s.id, text: report.on ? "plan mode ON: the agent asked to plan first; it can only look until you approve its plan" : "plan mode OFF: you approved the plan, the agent can change things again", durable: true });
        }
        this.hub.broadcastSessions();
      }
    } catch {
      log(`session ${s.id}: ignored a malformed toriel-plan record`);
    }
    return true;
  }

  /**
   * A skill the agent read (ticket 317): the first successful read of `.../skills/<name>/SKILL.md` in the session announces it once -
   * one durable notice carrying the read's toolCallId, which a controller docks under the read call and flashes for a viewed session.
   * pi reports a tool call's start before its path is checked and before a permission gate has answered it, so the start only remembers
   * the call in `pendingSkillReads` (its end removes that), and a non-error end is what announces and occupies the slot: a failed or
   * denied read announces nothing and never burns it, and an end that does not say `isError: false` stays silent too. A call whose
   * start was seen but that never ends leaves one stale pending entry (bounded: one per pending read). Not a read of a skill, an
   * unparseable event, a re-read: a silent no-op, never a reason to fail the event it rides in.
   */
  private takeSkillLoad(s: DaemonSession, event: Record<string, unknown>): void {
    if (event.type === "tool_execution_start") {
      if (event.toolName !== "read" || typeof event.toolCallId !== "string") {
        return;
      }
      const path = (event.args as { path?: unknown } | undefined)?.path;
      const name = skillNameFromPath(path);
      if (name === undefined || s.loadedSkills?.has(name)) {
        return;
      }
      s.pendingSkillReads = s.pendingSkillReads ?? new Map();
      s.pendingSkillReads.set(event.toolCallId, name);
      return;
    }
    if (event.type !== "tool_execution_end") {
      return;
    }
    const id = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    const name = id === undefined ? undefined : s.pendingSkillReads?.get(id);
    // every end event for the id is consumed, so a re-sent or late end cannot announce twice
    if (id !== undefined) {
      s.pendingSkillReads?.delete(id);
    }
    if (name === undefined || event.isError !== false) {
      return;
    }
    s.loadedSkills = s.loadedSkills ?? new Set();
    if (s.loadedSkills.has(name)) {
      return;
    }
    s.loadedSkills.add(name);
    this.hub.broadcast({ type: "notice", session: s.id, text: `${SKILL_LOADED_NOTICE}${name})`, durable: true, toolCallId: id });
  }

  /** pi settles a dialog with a `timeout` by itself and says nothing, so the record is dropped then too. */
  private expireDialog(s: DaemonSession, dialog: Record<string, unknown>): void {
    const timeout = Number(dialog.timeout);
    if (!(timeout > 0)) {
      return;
    }
    setTimeout(() => {
      if (s.lastDialog === dialog) {
        this.clearDialog(s, "expired");
      }
    }, timeout + 1000).unref();
  }

  /**
   * A file-path prompt a grant the user made from an earlier prompt covers is answered "Yes" here, before any controller sees
   * it: pi's chain will not let a grant allow a path ask, so the daemon, which sees every dialog first, does it. Says so in
   * the log and in a notice. False when the prompt is not covered (or not a file-path prompt) and must be shown.
   */
  private answerCovered(s: DaemonSession, request: Record<string, unknown>, value: string | undefined, rule?: AskRule): boolean {
    const covering = this.grants ? answerablePrompt(this.grants, s.sessionId, request, value) : undefined;
    const stdin = (s.child as unknown as { process?: { stdin?: { write(text: string): void } } } | undefined)?.process?.stdin;
    if (!covering || !stdin || typeof request.id !== "string") {
      return false;
    }
    stdin.write(encodeLine({ type: "extension_ui_response", id: request.id, value: "Yes" }));
    // one grant covers a compound command's several specs, so it comes back once per spec: name each grant once
    const ids = [...new Set(covering.map((g) => `#${g.id}`))].join(", ");
    log(`file-path prompt answered by ${ids} for session ${s.sessionId}: ${String(value ?? "")}`);
    recordDecision({ ...this.decisionBase(s, request, value, rule), by: "grant", answer: "yes" });
    this.hub.broadcast({ type: "notice", session: s.id, text: `${GRANT_ANSWERED_NOTICE} ${ids}: ${String(value ?? "a file path")}`, durable: true });
    return true;
  }

  /**
   * Auto mode (ticket 213): a permission prompt in a session with auto mode on is answered "Yes" here, before any controller sees
   * it, unless it is in the always-ask floor (auto-mode.ts), which is shown as usual with a flash saying why. Runs after
   * `answerCovered`, so a grant wins first. Says so in the log and in a notice that reads under the tool call it allowed.
   * "answered" when it did; otherwise the prompt must be shown, with the floor's reason when auto mode was on and stood aside.
   */
  private answerAuto(s: DaemonSession, request: Record<string, unknown>, value: string | undefined, rule: AskRule | undefined): "answered" | { floor?: string } {
    if (!autoOn(s) || !isPermissionPrompt(request)) {
      return {};
    }
    const title = typeof request.title === "string" ? request.title : "";
    const surfaces = (request.toriel as { grants?: Array<{ surface: string }> } | undefined)?.grants;
    const why = floorReason({ title, value, surfaces, rule });
    if (why) {
      log(`auto mode asks about a prompt for session ${s.sessionId}: ${why}`);
      this.hub.broadcast({ type: "notice", session: s.id, text: `auto mode still asks about this one: ${why}` });
      return { floor: why };
    }
    const stdin = (s.child as unknown as { process?: { stdin?: { write(text: string): void } } } | undefined)?.process?.stdin;
    if (!stdin) {
      return {};
    }
    stdin.write(encodeLine({ type: "extension_ui_response", id: request.id, value: "Yes" }));
    const what = promptSubject(title, value).slice(0, 160) || "a prompt";
    log(`prompt answered by auto mode for session ${s.sessionId}: ${what}`);
    this.hub.broadcast({ type: "notice", session: s.id, text: `${AUTO_ANSWERED_NOTICE}: ${what}`, durable: true });
    recordDecision({ ...this.decisionBase(s, request, value, rule), by: "auto", answer: "yes" });
    return "answered";
  }

  /** What the decision log says about a permission prompt before anyone has answered it (ticket 239). */
  private decisionBase(s: DaemonSession, request: Record<string, unknown>, value: string | undefined, rule?: AskRule, floor?: string): DecisionBase {
    const grants = (request.toriel as { grants?: Array<{ surface: string }> } | undefined)?.grants ?? [];
    const title = typeof request.title === "string" ? request.title : "";
    return {
      session: s.id,
      sessionId: s.sessionId,
      agent: s.agent?.name ?? null,
      title: brief(title.split("\n")[0], 100),
      surfaces: [...new Set(grants.map((g) => g.surface))],
      value: brief(value),
      ...(rule ? { rule: { explicit: rule.explicit, pattern: rule.pattern, origin: rule.origin } } : {}),
      auto: autoOn(s),
      ...(floor ? { floor } : {}),
      attended: s.attachedTo !== undefined,
      ...(s.scope ? { scope: s.scope.mode } : {}),
    };
  }

  /** How long a permission prompt or question of this session may wait before it is denied or dismissed (ticket 88): its own setting, else the global one; undefined = for ever. */
  denyAfterMs(s: DaemonSession): number | undefined {
    if (s.denyAfter !== undefined) {
      return s.denyAfter === null ? undefined : s.denyAfter;
    }
    const text = loadSettings().settings.permissionDenyAfter;
    const d = text === undefined ? undefined : parseDurationText(text);
    return d?.ok ? d.ms : undefined;
  }

  /**
   * Ticket 88: opt-in, never the default. A permission prompt still unanswered after the session's deny-after is answered "No" here,
   * the same way a user's No is, and a durable notice says it was automatic (and why), so a session nobody watches fails the action
   * instead of waiting for ever. A question an agent put to the user (the ask-the-user tool's dialogs, any other extension's picker)
   * is dismissed the same way, as if the user had cancelled it, so a run nobody watches goes on without an answer.
   */
  private armDeny(s: DaemonSession, request: Record<string, unknown>, value: string | undefined, ms: number | undefined): void {
    clearTimeout(s.denyTimer);
    if (ms === undefined) {
      return;
    }
    s.denyTimer = setTimeout(() => {
      s.denyTimer = undefined;
      const stdin = (s.child as unknown as { process?: { stdin?: { write(text: string): void } } } | undefined)?.process?.stdin;
      if (!s.pendingDialog || s.lastDialog !== request || !stdin || typeof request.id !== "string") {
        return;
      }
      const permission = isPermissionPrompt(request);
      stdin.write(encodeLine(permission ? { type: "extension_ui_response", id: request.id, value: "No" } : { type: "extension_ui_response", id: request.id, cancelled: true }));
      const title = typeof request.title === "string" ? request.title : "";
      const what = (permission ? promptSubject(title, value) : (title.split("\n")[0] ?? "")).slice(0, 160) || (permission ? "a prompt" : "a question");
      log(`${permission ? "prompt denied" : "question dismissed"} after ${fmtDuration(ms)} without an answer for session ${s.sessionId}: ${what}`);
      if (s.dialogInfo) {
        recordDecision({ ...s.dialogInfo.base, by: "deny-after", answer: permission ? "no" : "cancelled", waitMs: Date.now() - s.dialogInfo.at });
        s.dialogInfo = undefined;
      }
      this.clearDialog(s, "deny-after");
      this.hub.broadcast({ type: "notice", session: s.id, text: `${permission ? AUTO_DENIED_NOTICE : AUTO_DISMISSED_NOTICE}: nobody answered in ${fmtDuration(ms)}: ${what}`, durable: true });
    }, ms);
    s.denyTimer.unref();
  }

  /** Close the session's open dialog without an answer from a person; `by` is what `ui_resolved` tells every controller (ticket 270). */
  private clearDialog(s: DaemonSession, by: "expired" | "deny-after" | "dropped" = "dropped"): void {
    clearTimeout(s.denyTimer);
    s.denyTimer = undefined;
    if (s.dialogInfo) {
      recordDecision({ ...s.dialogInfo.base, by: "dropped", waitMs: Date.now() - s.dialogInfo.at });
      s.dialogInfo = undefined;
    }
    if (s.pendingDialog) {
      const id = s.lastDialog?.id;
      s.pendingDialog = false;
      s.lastDialog = undefined;
      s.dialogAt = undefined;
      if (typeof id === "string") {
        this.hub.broadcast({ type: "ui_resolved", session: s.id, id, by });
      }
      this.hub.broadcastSessions();
    }
  }

  private onEvent(s: DaemonSession, event: Record<string, unknown>): void {
    const type = event.type as string;
    this.onActivity?.(s);
    if (type === "extension_ui_request") {
      if (this.takeUsageReport(event) || this.takeBridgeReport(s, event) || this.takeTasksReport(s, event) || this.takePlanReport(s, event)) {
        return; // for the daemon, not for controllers
      }
      const tapText = event.method === "notify" ? String(event.message ?? "") : "";
      if (this.mcp.accept(s.id, s.child, tapText)) {
        return;
      }
      // the pending list can also arrive when no tap for this child holds it (the wait already answered, or the child was
      // stopped): it is toriel's own plumbing, never a controller's text
      if (event.method === "notify" && tapText.startsWith(MCP_PENDING_MARK)) {
        return;
      }
      // a select dialog may carry the grant the toriel-grants link saw for it
      const asked = s.suggestion?.value;
      const suggested = DIALOG_METHODS.has(event.method as string) ? withSuggestion(event, s.suggestion, Date.now()) : event;
      // an ask about the grants file, a configuration file or a dot-entry of the home is always asked: say so instead of offering rows that could only be refused.
      // the ticket 246 carve-out (the agent-maintained memory subtrees) applies only when the dialog's surfaces are known and
      // non-bash: without surface info stay strict, since if this disagrees with the grant gates the dialog offers rows that get refused - the bug it exists to prevent
      const surfaces = ((suggested.toriel as { grants?: Array<{ surface: string }> } | undefined)?.grants ?? []).map((g) => g.surface);
      const exempt = surfaces.length > 0 && !surfaces.includes("bash") ? exemptPaths() : [];
      const guarded = event.method === "select" && touchesProtected(typeof event.title === "string" ? event.title : "", protectedPaths(), exempt) ? { ...suggested, toriel: { protectedAsk: true } } : suggested;
      const request = this.withProfiles(s, this.withPreset(s, guarded));
      let shown: Record<string, unknown> = request;
      if (DIALOG_METHODS.has(event.method as string)) {
        // the reason for the ask (ticket 213) is read before the suggestion is used up below: most asks carry a grant to suggest, so it is cleared for them
        const rule = ruleFor(event, s.suggestion, Date.now());
        // only the dialog that took the suggestion uses it up: an unrelated one arriving first must not lose it
        if (suggested !== event || rule !== undefined) {
          s.suggestion = undefined;
        }
        if (this.answerCovered(s, request, asked, rule)) {
          return; // answered from a grant: nobody is asked
        }
        const auto = this.answerAuto(s, request, asked, rule);
        if (auto === "answered") {
          return; // answered by auto mode
        }
        const at = Date.now();
        // the decision log says who answers this one when somebody does (handleUiResponse, the deny-after timer, clearDialog)
        s.dialogInfo = isPermissionPrompt(request) ? { at, base: this.decisionBase(s, request, asked, rule, auto.floor) } : undefined;
        // ticket 220: the dialog says when it will be denied, so the wait is not silent; the same request is kept as lastDialog (a reattach sends it again)
        const denyMs = this.denyAfterMs(s);
        shown = denyMs === undefined ? request : { ...request, toriel: { ...(request.toriel as object | undefined), denyAt: Date.now() + denyMs } };
        // every dialog carries its own arrival time, so the sleep grace ages any kind of wait for the user (ticket 435)
        s.dialogAt = at;
        s.pendingDialog = true;
        s.lastDialog = shown;
        this.hub.broadcastSessions();
        this.expireDialog(s, shown);
        this.armDeny(s, shown, asked, denyMs);
      }
      // Dialogs go to the attached controller; fire-and-forget records and
      // unattached dialogs broadcast so somebody can pick them up.
      const message = { type: "ui_request" as const, session: s.id, request: shown };
      if (s.attachedTo) {
        this.hub.send(s.attachedTo, message);
        // observers (the chat bridge) see it without holding the attach (ticket 270)
        if (DIALOG_METHODS.has(event.method as string)) {
          this.hub.sendToObservers(message, s.attachedTo);
        }
      } else {
        this.hub.broadcast(message);
      }
      return;
    }
    this.hub.broadcast({ type: "event", session: s.id, event });
    this.takeSkillLoad(s, event);
    if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      this.onToolEvent?.(s, event);
    }
    // the append itself: the transcript, not an inference, says an inject landed
    const injected = injectedId(event);
    if (injected !== undefined) {
      this.bridges.ack(s.id, injected);
      this.announceQueue(s);
    }
    if (type === "message_end") {
      const usage = (event.message as { usage?: { totalTokens?: number; cost?: { total?: number } } } | undefined)?.usage;
      if (usage) {
        s.totalTokens += usage.totalTokens ?? 0;
        s.totalCost += usage.cost?.total ?? 0;
      }
      this.onAssistantMessage?.(s, event.message as Parameters<NonNullable<ChildManager["onAssistantMessage"]>>[1]);
    }
    if (type === "message_start" || type === "message_end" || type === "agent_start" || type === "agent_settled") {
      log(
        `session ${s.id} event: ${type}${type === "message_end" ? ` stop=${(event.message as { stopReason?: string })?.stopReason}` : ""}`,
      );
    }
    if (type === "queue_update") {
      // queue events were invisible here, which is exactly where a stuck strip hides
      const steering = (event.steering as string[] | undefined) ?? [];
      log(`session ${s.id} event: queue_update steering=${steering.length}`);
    }
    if (type === "agent_start") {
      // a continued turn (the one a task reminder buys, a queued message, a retry) re-emits agent_start mid-run: it is the
      // same busy period, so the stale-list clock (and meta, which nothing here changes) keeps the run's original start (ticket 251)
      if (!s.streaming) {
        this.onRunStart?.(s);
        s.streaming = true;
        s.runSince = Date.now();
        this.hub.broadcastSessions();
      }
    } else if (type === "agent_settled") {
      s.streaming = false;
      s.runSince = undefined;
      s.settles = (s.settles ?? 0) + 1;
      s.lastSettledAt = Date.now();
      s.lastSettleAborted = event.aborted === true;
      this.onSettled?.(s, { aborted: event.aborted === true });
      // no tool can still be asking once the turn is over
      this.clearDialog(s);
      // the settle and the streaming flag land together: a list picked up beside the settle's events must not flag a run
      // that just ended (it was the case that kept a reconnect replay from seeing the truth)
      this.hub.broadcastSessions();
      void this.refreshMeta(s).then(() => this.hub.broadcastSessions());
      void this.announceDigest(s);
    } else if (type === "compaction_start") {
      s.compacting = true;
      this.hub.broadcastSessions();
    } else if (type === "compaction_end") {
      // a manual compaction runs outside any agent run, so agent_settled would not clear it
      s.compacting = false;
      this.hub.broadcastSessions();
      this.onSettled?.(s, { compaction: true });
      // compaction can move the active branch off the name entry, so pi reports an older name: look now, not at the next settle
      if (s.wantedName !== undefined) {
        void this.refreshMeta(s).then(() => this.hub.broadcastSessions());
      }
    }
  }

  /**
   * A prompt whose suggested grants could go into the session's current permission preset carries its name, so the prompt offers
   * "save it to preset P" (tickets 364-367): not for a protected file (no row at all). A file-path grant gets the row too (ticket 400):
   * the save is the user's own click on this prompt, and a preset's file-path entry then covers later asks like a prompt answer does.
   */
  private withPreset(s: DaemonSession, request: Record<string, unknown>): Record<string, unknown> {
    const toriel = request.toriel as { grants?: Array<{ surface: string }>; protectedAsk?: boolean } | undefined;
    const grants = toriel?.grants ?? [];
    const preset = s.sessionId ? this.grants?.preset(s.sessionId)?.name : undefined;
    if (!preset || toriel?.protectedAsk || grants.length === 0) {
      return request;
    }
    return { ...request, toriel: { ...toriel, preset } };
  }

  /**
   * A prompt for an MCP tool in a plain session carries the profiles that already cover it (ticket 396), so the prompt can offer
   * "restart this session as profile X". Only a session with no profile (one with a profile gets "save to profile" instead, a
   * separate ticket) and a file to restart on, and never for a protected ask: those carry no grant rows at all.
   */
  private withProfiles(s: DaemonSession, request: Record<string, unknown>): Record<string, unknown> {
    const toriel = request.toriel as { grants?: Array<{ surface: string; pattern: string }>; protectedAsk?: boolean } | undefined;
    const grants = toriel?.grants ?? [];
    // cheap checks first: this runs for every permission prompt, and reading the agent files is only worth it for an MCP-only ask
    if (toriel?.protectedAsk || grants.length === 0 || !grants.every((g) => g.surface === "mcp") || s.agent || profileOfSession(s.sessionId) || !s.sessionFile || !fs.existsSync(s.sessionFile)) {
      return request;
    }
    let profiles: CoveringProfile[];
    try {
      profiles = coveringProfiles(loadAgents(s.cwd).agents, grants, (file) => {
        try {
          return fs.statSync(file).mtimeMs;
        } catch {
          return 0;
        }
      });
    } catch (err) {
      log(`session ${s.id}: could not look for profiles covering a prompt: ${errText(err)}`);
      return request;
    }
    return profiles.length === 0 ? request : { ...request, toriel: { ...toriel, profiles } };
  }

  /** Tell controllers how many messages pi holds so one that drifted can ask for a resync. */
  private async announceDigest(s: DaemonSession): Promise<void> {
    try {
      // counted the way a history replay is built, so a resync always lands on the same number
      const messages = s.child ? await historyLength(s) : undefined;
      if (messages !== undefined) {
        this.hub.broadcast({ type: "digest", session: s.id, messages, streaming: s.streaming });
      }
    } catch (err) {
      log(`session ${s.id}: digest failed: ${errText(err)}`);
    }
  }
}
