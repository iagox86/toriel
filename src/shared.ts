// Wire protocol between the daemon and controllers: JSONL over a unix socket.
import type { Todo } from "../pi/extensions/lib/tasks.ts";
import type { GoalState, GoalSummary } from "./goals.ts";
// Framing is LF-only (never readline: U+2028/U+2029 are legal inside JSON strings).
//
// Model: the daemon tracks SESSIONS; a session may have a live child process
// (active: streaming or idle) or not (inactive: file only, lazily respawned).
// A live session's input is exclusively attached to one controller socket;
// every connected controller still sees the full event stream (viewing is
// never exclusive).

/**
 * Bumped by hand when the message set or a message shape changes in a way an
 * older daemon or controller cannot cope with. A mismatch blocks the controller
 * (see version-check.ts); a mere code difference with the same protocol only warns.
 */
/** How the durable notice for a prompt a grant answered begins; a controller attaches such a notice to the tool call it allowed (ticket 205). */
export const GRANT_ANSWERED_NOTICE = "allowed by permission grant";
/**
 * Why pi is asking, as the grants link read it from the package's own policy (ticket 213): `explicit` when a rule the user wrote
 * (or a package safety floor) asks about this, not the catch-all default. Auto mode leaves an explicit ask to the user; an ask
 * with no report at all is left to the user too, so an older link fails closed.
 */
export interface AskRule {
  explicit: boolean;
  /** The pattern of the rule that asks (`git *`), when there is one. */
  pattern?: string;
  /** Which config scope or mechanism contributed it ("global", "project", "agent", "fail-closed", "builtin", ...). */
  origin?: string;
}

/** The same for a prompt auto mode answered (ticket 213). */
export const AUTO_ANSWERED_NOTICE = "allowed by auto mode";
/** The prefix of the durable notice for a prompt the daemon denied because nobody answered it in time (ticket 88). */
export const AUTO_DENIED_NOTICE = "denied automatically";
/** The notice for a question nobody answered in time (deny-after), dismissed as if cancelled. */
export const AUTO_DISMISSED_NOTICE = "dismissed automatically";
/** How the notice for a skill the agent read begins (ticket 317): a controller docks the durable one under the read call. */
export const SKILL_LOADED_NOTICE = "skill loaded(";

/** Limits on a spawn's `meta`, so an external app cannot use it as free daemon-side storage. */
export const META_MAX_KEYS = 16;
export const META_MAX_BYTES = 2048;

/** Why `meta` is not acceptable, or undefined when it is: a plain object of string values within the caps. */
export function metaProblem(meta: unknown): string | undefined {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    return "meta must be an object of string values";
  }
  const entries = Object.entries(meta);
  if (entries.length > META_MAX_KEYS) {
    return `meta has ${entries.length} keys; at most ${META_MAX_KEYS}`;
  }
  let bytes = 0;
  for (const [k, v] of entries) {
    if (k === "" || typeof v !== "string") {
      return "meta keys must be non-empty and its values strings";
    }
    // Meta is echoed into one-line list output; control characters would corrupt the line.
    if (/[\x00-\x1f\x7f]/.test(k + v)) {
      return "meta keys and values must not contain control characters";
    }
    bytes += Buffer.byteLength(k) + Buffer.byteLength(v);
  }
  return bytes > META_MAX_BYTES ? `meta is ${bytes} bytes; at most ${META_MAX_BYTES}` : undefined;
}

export const PROTOCOL = 36; // 36: spawn's optional `untrustedContext` and SessionMeta.stagedUntrusted (a caller marking held context as untrusted, for review); 35: SessionMeta.stagedContext, the held context's text itself, so the transcript view can show it; 34: spawn's optional `plan` (the session starts in plan mode), `meta` (opaque string pairs echoed in SessionMeta.meta), `agentPath`/`agentProfile` (a profile supplied by the caller; with `agent` it narrows that profile), and SessionMeta.settles/lastSettledAt/lastSettleAborted (a cheap completion signal for toriel's MCP server); 33: spawn's optional `context`/`runContext` (a new session created with context, held staged until the first prompt or run at once, toriel's MCP server), the stage_clear command and SessionMeta.staged; 32: permission_preset new's reply names an obviously wide file-path entry it moved in (riskyPaths, ticket 400); 31: the load_profile command and CoveringProfile on a permission dialog (restart a plain session as a profile that covers its MCP ask, ticket 396); 30: PresetLoadSummary.riskyPaths (a preset load names file-path grants that are obviously too wide, ticket 400); 29: spawn's optional `preset` (a new session starts on a permission preset, /new --permissions, ticket 358; its reply carries the preset's summary); 28: permission_revoke's exact `pair` (a revoke pick-list row for a preset grant names its one surface and pattern - a preset pattern usually holds `*`, and a pattern ref would revoke every grant it covers); 27: presets save as you grant (tickets 364-367): permission_add's `preset`, permission_revoke's `fromPreset`, permission_preset's new and unload actions (save and force gone), the dialog's toriel.preset; 26: goal states (tickets 355, 360): the goal command's fail, needs_help and ack actions with `reason` and `at`; GoalRecord/GoalEvent/GoalSummary carry a state instead of done, SessionMeta.goalState/goalAt replace goalDone; 25: the tip command (the next startup tip or /tip, ticket 300); 24: the permission_preset command and SessionMeta.grantPreset (permission presets, ticket 357); 23: the goal command's `history` action (a session's goal events, kept after a clear) and GoalSummary.at, ticket 348; 22: the goal command (SessionMeta.goal/goalDone, the sessions broadcast's `goals` map, and clear answering the removed goal record; ticket 258); 21: notice's optional toolCallId (a skill load note docks under that call by id), ticket 317; 20: SessionMeta.subagent.note (why a subagent ended early, or anything else the parent should know; the switcher shows it on a limit/failed/stopped row, ticket 324); 19: chat_status's optional `problem` and `session`, and SessionMeta.chatProblem (what went wrong in the chat bridge, shown in the status line and as a durable notice, ticket 283); 18: the read_history command (a session's conversation as a digest, for the chat bridge to show a published session's past, ticket 279); 17: observe_dialogs, the ui_resolved message, and the optional `source` of ui_response and prompt (any controller can watch and answer a dialog, the first answer wins, ticket 270); 16: the publish command and SessionMeta.published/chatUp (a session shown in chat, ticket 269); 15: auto_mode/plan_mode's optional `quiet` and the mode_notice command (the shift+tab cycle announces only the mode it settles on, ticket 236); 14: spawn's optional `model` (a new session starts on that model, /new -m, ticket 247); 13: the feedback_snapshot command (the daemon's state for a /feedback bundle, ticket 239); 12: the plan_mode command and SessionMeta.plan/tasks (a read-only session until the user approves a plan, ticket 229; the agent's task list, ticket 228); 11: the deny_after command (deny a permission prompt nobody answers in time, ticket 88); 10: the auto_mode command and SessionMeta.auto/autoUntil (a session that allows its permission prompts except the sketchy ones, ticket 213); 9: watch_add's optional `by` ("agent": a file trigger an agent made through toriel_watch_create, held to the agent limits); 8: permission_check's optional `probe` (answer from the grants without remembering a suggestion for a dialog; the reply says `expiresAt`), for the toriel_permission_check tool; 7: spawn's optional `wake` (start a sleeping session because the user typed a command into it; answers `woke: false` with a reason instead of starting a file another pi may have open); 6: 6: rename and adopt answer with the applied `name` and `nameVerified` (the daemon makes names unique); 5: file-path prompts carry grant rows, and permission_add's `dialog` (4: the watch_add command (file-trigger schedules); 3: agent_spawn's optional cwd; 2: the `cd` command and adopt's `keepPermissions`)
/** Which toriel code a process runs (build-id.ts). */
export interface BuildInfo {
  /** Hash of the source; the only thing compared. */
  fingerprint: string;
  /** For people: git short hash (+dirty), else the fingerprint. */
  label: string;
  /** The checkout the code was loaded from. */
  dir: string;
}

/** One quota window of a provider account, e.g. z.ai's rolling 5h. */
export interface UsageWindow {
  label: string;
  /** Percent of the window used, 0-100. */
  pct: number;
  /** When the window resets (ms since epoch). */
  resetsAt?: number;
  /** Credits used and the window's allowance, when the provider says (z.ai plans are credit-based, AgentGateway budgets their unit). */
  used?: number;
  limit?: number;
  /** The unit of used/limit when they are a dollar budget or a token count (AgentGateway), or absent for credits (z.ai). */
  unit?: "usd" | "tokens";
}

/**
 * An account's usage as reported by whatever can see it (a pi extension for pi
 * providers; a Claude Code adapter later). Backend-neutral on purpose: the
 * daemon keeps the newest report per provider, and the status bar only needs
 * windows and/or a spend figure.
 */
export interface UsageReport {
  v: 1;
  provider: string;
  /** Which adapter produced it ("zai", "litellm", "agentgateway", later "claude-code"). */
  source: string;
  plan?: string;
  windows: UsageWindow[];
  spend?: { used: number; max?: number; resetsAt?: number };
  /** When it was fetched (ms since epoch). */
  at: number;
}

/** Notices the daemon makes out of a bridge's problem start with this; the bridge does not post them back into the channel it already told. */
export const BRIDGE_NOTICE_PREFIX = "chat bridge: ";

/** One turn of a session's conversation as `read_history` reports it: the text only, no tool output. */
export interface HistoryTurn {
  role: "user" | "assistant" | "compaction";
  text: string;
  /** Tool calls the assistant made in this turn. */
  tools?: number;
  /** ms since epoch, when pi recorded one. */
  at?: number;
  stopReason?: string;
  errorMessage?: string;
}

export interface SessionMeta {
  /** Daemon-assigned short id, stable for the daemon's lifetime. */
  id: number;
  cwd: string;
  /** Explicit session name; undefined until the session has been named. */
  sessionName?: string;
  model: string;
  /** Session UUID (from the session file header), when known. */
  sessionId?: string;
  /** Absolute path of the session file, when known. */
  sessionFile?: string;
  messageCount: number;
  streaming: boolean;
  /** A compaction is running (pi's compaction_start/end). */
  compacting: boolean;
  /** Child crashed or exited unexpectedly; session can be respawned. */
  dead: boolean;
  /** False when the child has been deactivated (session is file-only). */
  active: boolean;
  pendingDialog: boolean;
  /** The session is published to chat (ticket 269), and whether the chat bridge is connected right now (set only on a published session). */
  published?: boolean;
  chatUp?: boolean;
  /** What is wrong with the chat bridge, or why it is down, when it said (set only on a published session). */
  chatProblem?: string;
  /** The channel the session has in chat (its name, without the #) and the chat server's host, for `/publish` on a published session. */
  chatChannel?: string;
  chatServer?: string;
  /** The session's goal (ticket 258), where it stands (tickets 355, 360) and its stamp (the last state change, else the set; what an acknowledgment names); from the goal store, undefined when it has none. */
  goal?: string;
  goalState?: GoalState;
  goalAt?: number;
  /** toriel settings-file mtime this child started with (null = no file); undefined when inactive. */
  settingsMtime?: number | null;
  /** Problems the settings file had when this child started. */
  settingsProblem?: string;
  /** The session file is open in an external pi process (presence ext). */
  externallyLive?: boolean;
  /** The child has the session bridge extension (inter-session messages skip pi's steering queue). */
  sessionBridge?: boolean;
  /** Upstream provider id of the current model (e.g. "zai-coding-cn", "litellm"). */
  provider?: string;
  thinkingLevel?: string;
  /** Tokens in the model's context now; null right after a compaction until its next reply. */
  ctxTokens?: number | null;
  ctxMax?: number;
  /** The provider account's latest usage report, shared by every session on that provider. */
  usage?: UsageReport;
  /** Lifetime token/cost rollup tracked by the daemon. */
  tokens?: number;
  cost?: number;
  /** Agent profile the session was started as, when it was. */
  agent?: string;
  /** Active schedules in this session, and the soonest next fire (epoch ms); undefined when it has none. */
  schedules?: number;
  nextFire?: number;
  /** The strip above the editor: a line per active schedule (see scheduleStripLines). */
  scheduleLines?: string[];
  /** The agent's task list (ticket 228), drawn above the editor and listed by /tasks; undefined when it has none. */
  tasks?: Todo[];
  /** While the session works and the list still has open items: when the list last changed or this run began, whichever is later (epoch ms), so a controller can say the list has gone stale (ticket 251). */
  tasksStaleSince?: number;
  /** Plan mode is on (ticket 229): the session can only look. */
  plan?: boolean;
  /** Active permission grants in this session, the soonest expiry among the timed ones (epoch ms), and saved grants waiting for /permissions restore. */
  grants?: number;
  /** Auto mode is on (ticket 213), and when it ends by itself (epoch ms; undefined = it does not). */
  auto?: boolean;
  autoUntil?: number;
  nextGrantExpiry?: number;
  grantsSaved?: number;
  /** The permission preset the session works on (tickets 357, 364-367): the one it last loaded or made with /permissions new, where a prompt's "save it to preset" row writes. */
  grantPreset?: string;
  /** Subagent spawns this session asked for that wait for a free slot (ticket 345): they have no session yet, so the row counts them. */
  spawnsQueued?: number;
  /** A foreground toriel_agent spawn of this session still waiting for a free slot (ticket 436): its place in the line and the line's length; the activity strip says "waiting for a subagent slot" while it holds the call. */
  subagentSlotWait?: { place: number; total: number };
  /** The session's child is being started (a prompt, message or schedule woke it; ticket 352): busy before it is active. */
  starting?: boolean;
  /** A subagent this daemon run started: how it stands, and whether its parent has the result (the row greys out when it ended and was delivered). */
  subagent?: {
    state: string;
    delivered: boolean;
    /** UUID of the session that started it. */
    parent: string;
    /** Budget counted so far and its cap (see subagents.ts), and turns taken against the profile's cap, if it has one. */
    tokens: number;
    budget: number;
    turns: number;
    maxTurns?: number;
    /** Why it ended early, or anything else the parent should know (set only when there is one). */
    note?: string;
  };
  /** Whether the current model takes images; undefined when pi did not say. */
  acceptsImages?: boolean;
  /** True iff THIS receiving controller holds the exclusive input attach. */
  attachedToYou: boolean;
  /** True iff another controller holds the attach. */
  attachedElsewhere: boolean;
  /** The session was created with context that is held, not run: the first prompt to reach it carries it first (toriel's MCP server). */
  staged?: boolean;
  /** Opaque string pairs the creator stamped on the session (spawn's `meta`); daemon memory only, so a daemon restart drops them. */
  meta?: Record<string, string>;
  /** How many runs have settled in this session since the daemon first saw it (memory only); with `lastSettledAt` it tells a poller that an answer exists. */
  settles?: number;
  /** When the latest run settled (epoch ms): one run can settle more than once when an extension continues it, so this is the last one. */
  lastSettledAt?: number;
  /** The latest settle was an abort, not a finished answer. */
  lastSettleAborted?: boolean;
  /** The held text while `staged`. */
  stagedContext?: string;
  /** The staged context holds an untrusted prompt; review before sending. */
  stagedUntrusted?: boolean;
}

// controller -> daemon. Commands with an `id` get a {type:"response", id}.
export type ClientCommand = ClientCommandBody & { id?: string };

export interface PromptImage {
  type: "image";
  data: string;
  mimeType: string;
}

export type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

type ClientCommandBody =
  | {
      type: "prompt";
      id?: string;
      message: string;
      /** Pasted images sent with the message (base64 data, as pi's RPC takes them). */
      images?: PromptImage[];
      /** The kind of client that sent it ("chatto") when it is not a toriel controller; the daemon logs it. */
      source?: string;
      /**
       * The message is a prompt this command generated (`/mcp explore gdb`; ticket 302): the daemon delivers it as a
       * `toriel-command-prompt` custom message, so history, the transcript and chat show the command, not the prompt.
       */
      command?: string;
      /** Live session to prompt. */
      session?: number;
      /** Inactive/dead session to (re)spawn and prompt: resume this file. */
      sessionFile?: string;
      /** Required with sessionFile: working directory for the spawned child. */
      cwd?: string;
      /** Optional display name for a newly spawned child. */
      name?: string;
      /** Continue on a possibly-external branch after the daemon flagged a fork risk. */
      confirmFork?: boolean;
    }
  | { type: "abort"; session: number }
  /** Run a shell command in the session's cwd; pi records it so the model sees it on the next turn. The response is pi's BashResult. */
  | { type: "bash"; session: number; command: string }
  /** Stop a command started with `bash`. */
  | { type: "abort_bash"; session: number }
  /** Move the bash command(s) the agent is waiting for in this session to the background (they become jobs). The child answers with a notice. */
  | { type: "background"; session: number }
  /**
   * Switch auto mode for a session (ticket 213): its permission prompts are answered "Yes" by the daemon, except the ones in the
   * always-ask floor (auto-mode.ts). `on` omitted toggles; `for` (a duration such as "2h") makes it end by itself. Answers `{ on, until }`.
   * Kept in the daemon's memory only: never stored, so a daemon restart ends it.
   */
  | { type: "auto_mode"; session: number; on?: boolean; for?: string; quiet?: boolean }
  | { type: "deny_after"; session: number; after: string }
  /**
   * Plan mode (ticket 229): a session that can only look until the user approves a plan. `on` omitted toggles. The state is a marker
   * file per session (PLAN_DIR), so it outlives the child and the daemon. Answers `{ on }`.
   */
  | { type: "plan_mode"; session: number; on?: boolean; quiet?: boolean }
  /**
   * Say in the transcript which mode the session is in now (ticket 236). The shift+tab cycle sends its flag changes `quiet` (applied at
   * once, nothing said) and asks for this once the keys stop, so a burst of presses leaves one line, for the mode it settled on.
   */
  | { type: "mode_notice"; session: number }
  /** The daemon's side of a /feedback bundle (ticket 239): the state it holds for the session (modes, scope, sandbox, grants, a prompt waiting) and its own build and settings. Answers the snapshot. */
  | { type: "feedback_snapshot"; session?: number }
  /** Drop queued steering/follow-up messages; the response carries their text. */
  | { type: "clear_queue"; session: number }
  /** The text pi's /mcp prints (servers and their states), for listing and completion. */
  | { type: "mcp_status"; session: number }
  /** Deliver a message to another session (UUID, UUID prefix, #number or name). `from` is the sender's UUID, for the label. */
  | { type: "message"; id?: string; to: string; text: string; from?: string }
  /** Start a subagent for the session `from` (its UUID). Answers when the subagent settles, or at once with a handle when `background`. */
  | {
      type: "agent_spawn";
      id?: string;
      from: string;
      agent: string;
      task: string;
      description: string;
      model?: string;
      background?: boolean;
      context?: "fresh" | "fork";
      system?: string;
      /** Optional absolute path; the subagent is launched (and scoped) there instead of the parent's cwd. */
      cwd?: string;
    }
  /** List, inspect, wait for, stop or fetch the result of the subagents the session `from` started. `ref` is a handle number (#2 or 2). */
  | { type: "agents_op"; id?: string; from: string; action: "list" | "status" | "wait" | "stop" | "result"; ref?: string; timeoutMs?: number }
  /** Create a schedule (docs/design.md item 10) in a session, named by daemon number or UUID. `when` is the time spec words (parsed per `mode`); the prompt is `prompt`, or else whatever follows the spec. `dryRun` answers with the next fire times and creates nothing. */
  | {
      type: "schedule_add";
      id?: string;
      session?: number;
      uuid?: string;
      mode: "auto" | "in" | "at" | "every" | "cron" | "loop";
      when: string[];
      prompt?: string;
      name?: string;
      max?: number;
      /** A duration ("3d"), or "never". */
      expires?: string;
      catchup?: "once" | "skip";
      by?: "user" | "agent";
      dryRun?: boolean;
      /** Shell checks run by the daemon before each fire (repeating schedules only). */
      until?: string;
      while?: string;
    }
  /**
   * Create a file-trigger schedule (board 98): `prompt` is delivered into the session when `path`
   * changes. A relative `path` is resolved against the session's directory. `events` "write" (the
   * default) is a create or modify, "any" also a delete or rename away; `cooldown` is the quiet time
   * after the last event ("2s" default); `once` ends it after the first fire; `expires` as for
   * schedule_add. The response is {schedule, echo}. `by: "agent"` (from toriel_watch_create) adds limits: a 30s cooldown floor and default, `once` or an expiry of at most 24h, at most 3 such triggers per session, and the scheduler pauses one that fires 6 times in an hour.
   */
  | {
      type: "watch_add";
      id?: string;
      session?: number;
      uuid?: string;
      path: string;
      prompt: string;
      name?: string;
      events?: "write" | "any";
      cooldown?: string;
      once?: boolean;
      expires?: string;
      /** "agent" for a trigger made by toriel_watch_create (default "user"): the tighter limits of daemon-schedule.ts apply. */
      by?: "user" | "agent";
    }
  /** Schedules of one session, or of all when neither `session` nor `uuid` is given. The response is {schedules: ScheduleView[]}. */
  | { type: "schedule_list"; id?: string; session?: number; uuid?: string }
  /** Act on schedules: `ref` is "#3", "3" or a name (within the session when one is given); `all` takes every schedule in scope. */
  | { type: "schedule_op"; id?: string; op: "pause" | "resume" | "fire" | "cancel"; ref?: string; all?: boolean; session?: number; uuid?: string }
  /** From a child's toriel-grants link (docs/permissions.md): is this ask covered by a grant? `grants` is pi's suggested session grant for it, `value` the command or target asked about. The response is {allow, grants?}; when not covered the daemon remembers the suggestion for the dialog that follows. With `probe` it only looks: nothing is remembered, and a covered answer also carries `expiresAt` (epoch ms of the soonest-ending grant used, null = until revoked) for the toriel_permission_check tool. */
  | { type: "permission_check"; id?: string; uuid: string; grants: PermissionGrantSpec[]; value?: string; probe?: boolean; rule?: AskRule }
  /** Permission grants of one session, or of all when neither `session` nor `uuid` is given. The response is {grants: GrantView[]}. */
  | { type: "permission_list"; id?: string; session?: number; uuid?: string }
  /**
   * Grant a surface/pattern in a session. `for` is a duration ("1h"), or "session"/"never" for no expiry (the default). `dialog` is the id of the
   * file-path prompt being answered: required, and checked against the prompt the daemon holds, for a file-path surface (those grants come only
   * from a prompt). `preset` also writes the grant into that preset (until revoked): it must be the session's current preset, so a prompt shown
   * before a load or an unload cannot write to a preset the session no longer works on.
   */
  | { type: "permission_add"; id?: string; session?: number; uuid?: string; surface: string; pattern: string; for?: string; note?: string; source?: "dialog" | "command"; dialog?: string; preset?: string }
  /**
   * Revoke grants: `ref` is "#3", "3", an exact pattern, or a glob (`*`, `?`) that revokes every grant whose pattern it covers (within the session
   * when one is given); `all` takes every grant in scope; `pair` (the revoke pick list's preset rows) takes exactly the preset grants of that one
   * surface and pattern, any `*` in it literal. `fromPreset` also takes the revoked grants out of the session's current preset.
   */
  | { type: "permission_revoke"; id?: string; session?: number; uuid?: string; ref?: string; all?: boolean; fromPreset?: boolean; pair?: PermissionGrantSpec }
  /** Activate the grants a session had saved before the daemon restarted. */
  | { type: "permission_restore"; id?: string; session?: number; uuid?: string }
  /**
   * Permission presets (tickets 357, 364-367), kept in ~/.config/toriel/permission-presets.yaml and held by the daemon. A session on a preset
   * has its grants by reference, live, on top of its own. `list` answers {presets: PresetView[], current?, problem?}; `new` creates `name`
   * from the session's lasting grants (which move into it; timed and file-path grants stay the session's own) and binds the session; `load`
   * binds the session to a preset; `unload` unbinds it (its own grants stay); `delete` removes one; `reload` reads the file again after an edit
   * outside toriel and answers what changed. Grants reach a preset only through `new`, a prompt's "save to" row, `/permissions add --save`.
   * A user action: only a controller may send it.
   */
  | { type: "permission_preset"; id?: string; action: "list" | "new" | "load" | "unload" | "delete" | "reload"; session?: number; uuid?: string; name?: string }
  /** Find a session from a UUID, UUID prefix, `#number` or name; the response is {uuid, name, file, id?} (id = daemon number when the daemon holds it). */
  | { type: "resolve"; id?: string; query: string }
  /** Show a session in chat (`on` omitted: toggle) or stop showing it; keyed by UUID, so a sleeping session can be published. Answers `{ published }`. */
  | { type: "publish"; id?: string; sessionId: string; on?: boolean; resume?: boolean; unpark?: boolean }
  /**
   * The session's goal (ticket 258), keyed by UUID: `set` (text required, replaces any previous goal), `done` (marks it done, `by` says who: "user" or
   * "agent"), `fail` (it cannot be achieved; `reason` required from the agent; ticket 355), `needs_help` (the agent cannot go on without the user;
   * `reason` required; ticket 360), `ack` (the user has seen a needs-help goal: back to open, only while its stamp is still `at` when `at` is given),
   * `clear` forgets it, `get` only looks, `history` answers the session's goal events (GoalEvent[], oldest first, kept after a clear; ticket 348). A
   * mutation broadcasts a new session list. Every answer carries the goal record: after the change for set/done/fail/needs_help/ack, the one it removed
   * for clear; null when there is none (and for an ack that changed nothing).
   */
  | { type: "goal"; id?: string; action: "set" | "done" | "fail" | "needs_help" | "ack" | "clear" | "get" | "history"; sessionId: string; text?: string; by?: "user" | "agent"; reason?: string; at?: number }
  /** The chat bridge says whether it is connected to the chat server (drives SessionMeta.chatUp). While up, `problem` is the one thing that is wrong right now (a channel it could not make, say; shown in the status line of published sessions), absent when nothing is; `session` (a session number) also leaves a durable notice in that session's transcript. */
  | { type: "chat_status"; id?: string; up: boolean; problem?: string; session?: number }
  /** The next tip (ticket 300): answers `{ text?: string }`, a tip not shown since every other one was. `startup`: the tip a controller shows when it opens, none (no text) when the `tips` setting is off. */
  | { type: "tip"; id?: string; startup?: boolean }
  /** The chat bridge says which channel (by name) each session it shows has right now, by session UUID; the whole map each time. Drives SessionMeta.chatChannel, for what /publish shows. */
  | { type: "chat_channels"; id?: string; channels: Record<string, string> }
  /** pi's slash commands (extensions, skills, prompt templates). Without a
   * live session the daemon answers from the last list any child reported. */
  | { type: "commands"; id?: string; session?: number }
  /** `ready`: answer only once the child is up (for callers about to command it). */
  | { type: "spawn"; id?: string; cwd: string; sessionFile?: string; name?: string; agent?: string; model?: string; ready?: boolean; wake?: boolean; preset?: string; /** Context to give the new session. Held staged (SessionMeta.staged) until the first prompt reaches it, or run at once with `runContext`. New sessions only. */ context?: string; runContext?: boolean; /** Mark the staged context as untrusted (a caller holding a prompt for review); the daemon refuses an mcp-sourced prompt while it holds. */ untrustedContext?: boolean; /** Start the session in plan mode (it can only look until a plan is approved). New sessions only. */ plan?: boolean; /** Opaque string pairs echoed back in SessionMeta.meta; capped (META_MAX_KEYS, META_MAX_BYTES). New sessions only. */ meta?: Record<string, string>; /** A profile file (absolute path) to start as instead of an installed one; with `agent`, that profile is the base it may only narrow. */ agentPath?: string; /** The same as `agentPath`, as the file's text. */ agentProfile?: string }
  | { type: "deactivate"; id?: string; session: number }
  /** Drop a new session's staged context without sending it (toriel's MCP server). Answers `{ cleared: boolean }`. */
  | { type: "stage_clear"; id?: string; session: number }
  /** Deactivate if live, then move the session file to the trash dir. */
  | { type: "delete"; id?: string; session?: number; path?: string }
  /** Cut the session back to before a user message (tail goes to the trash). */
  | { type: "rewind"; id?: string; session?: number; path?: string; entryId: string; /** Also put back the files the agent's write/edit tools changed since that message (ticket 11). */ code?: boolean }
  /** Put back the files the agent's write/edit tools changed since a message, leaving the conversation as it is (ticket 11). */
  | { type: "restore_code"; id?: string; session?: number; path?: string; entryId: string }
  /** Live: setSessionName on the child. Inactive: append session_info to the file. */
  | { type: "rename"; id?: string; session?: number; path?: string; name: string }
  /** Acquire exclusive input attach (force: steal from another controller). */
  | { type: "attach"; id?: string; session: number; force?: boolean }
  | { type: "detach"; session: number }
  /** Answer a dialog. Only the pending dialog can be answered: a second answer (or one for a dialog that went away) is refused with "already answered" and nothing reaches pi. `source` is the kind of client answering ("chatto"), for the decision log and `ui_resolved`. */
  | { type: "ui_response"; session: number; response: Record<string, unknown>; source?: string }
  /** Start (default) or stop receiving every session's dialogs as `ui_request`, attached or not, without taking the attach; the dialogs already open are sent at once. For the chat bridge. */
  | { type: "observe_dialogs"; id?: string; on?: boolean }
  /** The session's conversation as a digest (user and assistant turns, text only), live or asleep, without attaching or waking it: the last `last` turns (default 40) and how many there were. The reply's data is `{ turns: HistoryTurn[]; total: number }`. For the chat bridge. */
  | { type: "read_history"; id?: string; session: number; last?: number }
  /** Orderly daemon shutdown (children stop too). */
  | { type: "shutdown" }
  /** Presence heartbeat from the toriel-presence extension in an external
   * pi process (live=false deregisters on shutdown). */
  | { type: "external_register"; pid: number; sessionFile: string; cwd: string; live: boolean }
  /** Fork an external session file into a new toriel-owned session.
   * `fork` forks even a file a live toriel session already owns (/fork).
   * `name` names the new session; `parentName` is what the parent is called
   * (recorded in the lineage the two sessions are told about).
   * `keepPermissions` (with `fork`) gives the copy the parent's active permission grants. */
  | { type: "adopt"; id?: string; path: string; cwd: string; fork?: boolean; name?: string; parentName?: string; keepPermissions?: boolean }
  /** Without `query`: the current model and the available ones. With it: switch to the match. */
  | { type: "model"; id?: string; session: number; query?: string }
  /** Without `level`: the current thinking level and the ones the model supports. With it: switch to the match. */
  | { type: "think"; id?: string; session: number; level?: string }
  /** Compact the session's context (refused mid-run); can take minutes. */
  | { type: "compact"; id?: string; session: number; instructions?: string }
  /** Wipe the conversation but keep the session (file, name, model); old contents go to the trash dir. Refused mid-run. */
  | { type: "clear"; id?: string; session: number }
  /** Move a deleted session back out of the trash (`trashedTo` is the file in the trash dir). */
  | { type: "restore"; id?: string; trashedTo: string }
  /** Undo the last /clear: put the old contents back (refused mid-run). */
  | { type: "restore_clear"; id?: string; session?: number; path?: string }
  /** Restart a session as an agent profile it was not started with (ticket 396), on the same file; an unfinished run is aborted first. */
  | { type: "load_profile"; id?: string; session: number; profile: string }
  /** Restart the child on the same file so it re-reads extensions, skills and settings. */
  | { type: "reload"; id?: string; session: number }
  /** Move an idle session to another directory: its file's cwd is rewritten and pi restarted on it.
   * `dir` may be relative (to the session's current directory) or start with ~. */
  | { type: "cd"; id?: string; session: number; dir: string }
  /** Controller announce: classifies the connection as a controller (not a
   * presence heartbeat) and requests the current session list. */
  | { type: "list" }
  /** Send this controller the session's current history again (drift cure). */
  | { type: "resync"; id?: string; session: number; /** how many messages the controller's view counted, for the daemon's log (diagnosis only) */ seen?: number };

/** A surface and pattern pair, in the shape of pi-permission-system's `sessionApproval.grants`. */
export interface PermissionGrantSpec {
  surface: string;
  pattern: string;
}

/** An agent profile that covers an MCP ask, as a permission dialog carries it (ticket 396). */
export interface CoveringProfile {
  name: string;
  description: string;
  source: string;
  /** The profile file's modification time (ms), for the order. */
  modified: number;
}

/** What loading a preset grants, and its warnings: permission_preset load's reply, and spawn's `preset` in its reply (ticket 358). */
export interface PresetLoadSummary {
  name: string;
  added: string[];
  skipped: string[];
  denied: string[];
  wildcardWarning?: string;
  /** File-path entries that are obviously too wide (`~/*`, `/*`, a home dot-directory), each with why (ticket 400). */
  riskyPaths?: string[];
}

/** A permission preset as controllers see it (ticket 357). */
export interface PresetView {
  name: string;
  grants: Array<{ surface: string; pattern: string; note?: string }>;
}

/** A permission grant as controllers see it. */
export interface GrantView {
  id: number;
  /** UUID of the session it belongs to. */
  session: string;
  sessionName?: string;
  surface: string;
  pattern: string;
  createdAt: number;
  /** Epoch ms; null = until revoked. */
  expiresAt: number | null;
  source: string;
  note?: string;
  /** Saved before a daemon restart and not active until /permissions restore. */
  dormant: boolean;
  /** A grant the session has through this preset (id 0): revoked only with --from-preset, from the preset itself. */
  preset?: string;
}

/** A schedule as controllers and the agent tool see it. */
export interface ScheduleView {
  id: number;
  /** UUID of the session it fires into. */
  session: string;
  sessionName?: string;
  name?: string;
  prompt: string;
  /** "every 30m", "cron 0 9 * * 1-5", "once, tomorrow 09:00". */
  when: string;
  state: "active" | "paused";
  /** Epoch ms; undefined while a loop's run is in progress or once paused for good. */
  next?: number;
  fired: number;
  max?: number;
  /** Epoch ms; null = never. */
  expiresAt: number | null;
  by: "user" | "agent";
  catchup: "once" | "skip";
  lastFire?: number;
  lastError?: string;
  until?: string;
  while?: string;
  /** Why it is being held back right now (daily limit, usage budget). */
  held?: string;
}

// daemon -> controller
export type DaemonMessage =
  /** First thing a controller hears: which code the daemon runs. A daemon that never sends it predates the version check. */
  | { type: "hello"; protocol: number; build: BuildInfo; pid: number; sock: string; profile?: string }
  /** A goal summary per session UUID (ticket 258), for the sessions whose metas do not carry the goal: the rows of a session with no live meta (after a daemon restart) fall back to it. */
  | { type: "sessions"; sessions: SessionMeta[]; goals?: Record<string, GoalSummary> }
  | { type: "event"; session: number; event: Record<string, unknown> }
  | { type: "history"; session: number; messages: unknown[] }
  | { type: "ui_request"; session: number; request: Record<string, unknown> }
  /** A dialog is over, whoever ended it: `by` is "user" (an answer; `source` names the client kind when it said), "expired" (pi's own timeout), "deny-after" (the daemon's timer) or "dropped" (the session stopped or died). Every controller closes the matching dialog at once. */
  | { type: "ui_resolved"; session: number; id: string; by: string; source?: string }
  | { type: "exited"; session: number; reason?: string }
  /** Something worth saying about a session that is not an event in its transcript (a schedule ended or failed). */
  | { type: "notice"; session: number; text: string; /** Worth reading later (a grant answered a prompt): a row in the transcript, not a four-second flash. */ durable?: boolean; /** The tool call the note docks under when the transcript holds it: a skill's load notice names the read call that read the SKILL.md (ticket 317). Absent: it docks by the older heuristic (a grant's answer) or floats as a row of its own. */ toolCallId?: string }
  /** How many messages pi holds, sent when a run settles; a controller whose count differs asks to resync. */
  | { type: "digest"; session: number; messages: number; streaming: boolean }
  | { type: "response"; id: string; ok: boolean; error?: string; data?: unknown };

export function encodeLine(obj: unknown): string {
  return `${JSON.stringify(obj)}\n`;
}

export class LineSplitter {
  private buf = "";
  /** Where the last scan for a newline stopped, so a long line arriving in many chunks is scanned once, not once per chunk. */
  private scanned = 0;

  push(chunk: string): string[] {
    this.buf += chunk;
    const lines: string[] = [];
    for (let idx = this.buf.indexOf("\n", this.scanned); idx !== -1; idx = this.buf.indexOf("\n", this.scanned)) {
      let line = this.buf.slice(0, idx);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      this.buf = this.buf.slice(idx + 1);
      this.scanned = 0;
      if (line.length > 0) {
        lines.push(line);
      }
    }
    this.scanned = this.buf.length;
    return lines;
  }
}
