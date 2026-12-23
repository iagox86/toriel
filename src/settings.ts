// toriel's own settings file (~/.config/toriel/settings.yaml; a settings.json left
// from before the YAML switch is still read until `toriel doctor --fix` converts
// it). Layers, lowest first: built-in defaults, this file, TORIEL_* environment variables (which
// tests and smoke runs use to isolate a daemon). The daemon reads it each time
// it starts a child, so a change applies to new and respawned sessions without
// a restart; its mtime tells the switcher which running sessions are behind.
import * as fs from "node:fs";
import * as path from "node:path";
import { parseDocument } from "yaml";
import { type AgentLanes, isModelTier, MODEL_TIERS } from "./agents.ts";
import { BUNDLED_NAMES } from "./bundled-packages.ts";
import { DEFAULT_PI_CLI } from "./config.ts";
import { configDir, yamlSettingsFile } from "./config-dir.ts";
import { errText } from "./util.ts";
import { parseDurationText } from "./when.ts";

export type SteeringMode = "all" | "one-at-a-time";

/** The chat bridge's settings (ticket 271): the `chatto:` mapping. The token is never here, only where to read it from. */
export interface ChattoSettings {
  /** Server URL, e.g. https://chat.example.com. */
  url: string;
  /** File holding the bot token (mode 0600), `~/` allowed. Exactly one of tokenFile and tokenEnv. */
  tokenFile?: string;
  /** Name of an environment variable (in the daemon's environment) holding the token. */
  tokenEnv?: string;
  /** Room group the session channels live in, name or id. Required: there is no default, because a guess that stops matching (the group was renamed) only shows at the next restart. An id survives a rename. */
  group: string;
  /** The channel for announcements and for starting sessions (default "inbox"). */
  inboxChannel: string;
  /** The chat users whose messages, reactions and new channels are acted on (user ids); nobody else is. From `allowedUsers`, or the single `allowedUser`. */
  allowedUsers: string[];
  /** Working directory of a session started from chat. */
  defaultCwd?: string;
  /** Model of a session started from chat, provider/id. */
  defaultModel?: string;
  /** Chat users the bridge adds to every channel it creates (user ids). Default: the allowed users; [] adds nobody. */
  addUsers: string[];
}

const CHATTO_KEYS = ["url", "tokenFile", "tokenEnv", "group", "inboxChannel", "allowedUser", "allowedUsers", "defaultCwd", "defaultModel", "addUsers"] as const;
const CHATTO_LISTS: readonly string[] = ["addUsers", "allowedUsers"];

/** Validate the `chatto:` mapping; the problem text when it is unusable. */
export function validChatto(value: unknown): { ok: true; chatto: ChattoSettings } | { ok: false; problem: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, problem: "chatto must be a mapping (url, tokenFile or tokenEnv, allowedUser, ...)" };
  }
  const o = value as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!(CHATTO_KEYS as readonly string[]).includes(k)) {
      return { ok: false, problem: `unknown chatto setting "${k}"` };
    }
    if (CHATTO_LISTS.includes(k)) {
      if (!Array.isArray(o[k]) || !(o[k] as unknown[]).every((u) => typeof u === "string" && u.length > 0)) {
        return { ok: false, problem: `chatto.${k} must be a list of user ids${k === "addUsers" ? " (or [] to add nobody)" : ""}` };
      }
    } else if (typeof o[k] !== "string" || (o[k] as string).length === 0) {
      return { ok: false, problem: `chatto.${k} must be a non-empty string` };
    }
  }
  const s = o as Record<Exclude<(typeof CHATTO_KEYS)[number], "addUsers" | "allowedUsers">, string | undefined>;
  const allowedUsers = [...new Set([...((o.allowedUsers as string[] | undefined) ?? []), ...(s.allowedUser ? [s.allowedUser] : [])])];
  const addUsers = (o.addUsers as string[] | undefined) ?? allowedUsers;
  if (!s.url || !/^https?:\/\/\S+$/.test(s.url)) {
    return { ok: false, problem: "chatto.url must be the server's http(s) URL" };
  }
  if (!s.tokenFile === !s.tokenEnv) {
    return { ok: false, problem: "chatto needs exactly one of tokenFile and tokenEnv (the token itself never goes in this file)" };
  }
  if (allowedUsers.length === 0) {
    return { ok: false, problem: "chatto.allowedUsers (a list of chat user ids; allowedUser takes one) is required: only those users' messages are acted on" };
  }
  if (s.defaultModel && !/^[^/\s]+\/\S+$/.test(s.defaultModel)) {
    return { ok: false, problem: "chatto.defaultModel must be provider/id" };
  }
  if (!s.group) {
    return { ok: false, problem: "chatto.group is required: the name or id of the room group the bot makes session channels in (an id survives renaming the group)" };
  }
  return { ok: true, chatto: { url: s.url, tokenFile: s.tokenFile, tokenEnv: s.tokenEnv, group: s.group, inboxChannel: s.inboxChannel ?? "inbox", allowedUsers, defaultCwd: s.defaultCwd, defaultModel: s.defaultModel, addUsers } };
}

export interface TorielSettings {
  /** The chat bridge (ticket 271); absent = no bridge. Read when the daemon starts. */
  chatto?: ChattoSettings;
  /** How messages sent mid-run are delivered (default "all"). */
  steeringMode?: SteeringMode;
  /** Default provider / model / thinking level for sessions toriel starts. */
  provider?: string;
  model?: string;
  thinking?: string;
  /** The model each tier of agent profile (`model: cheap`) stands for, provider/id; a tier left out means the default model. */
  agentLanes?: AgentLanes;
  /** Path of pi's cli.js. */
  piCli?: string;
  /** Model /summarize uses (provider/id); default litellm/local-model. */
  summaryModel?: string;
  /** The group /park files sessions under, and that a new session is never spawned into (default "Archive"; TORIEL_ARCHIVEGROUP overrides). */
  archiveGroup?: string;
  /** The controller's theme (ticket 413): the name of a theme file in the checkout's pi/themes/, which every color of the switcher and the session view comes from (default "solarized-dark"; theme-name.ts). */
  theme?: string;
  /** Name an unnamed session from its first message with the summary model once its first turn ends (default true; a failure leaves it unnamed). */
  autoName?: boolean;
  /** Show a one-line tl;dr, from the summary model, under the chat box for each large paste in it (default true; ticket 394). */
  pasteTldr?: boolean;
  /** Re-summarize changed sessions this often while toriel is open (default 60; 0 = never). */
  summaryIntervalMinutes?: number;
  /** A summary is refreshed once its session has this many new messages (default 6). */
  summaryMinNewMessages?: number;
  /** Scheduled runs pause while a usage window of the session's provider is at or above this percent (default 95; 0 = never pause). */
  scheduleUsagePause?: number;
  /** Most scheduled runs per 24 hours across all sessions (default 200; read when the daemon starts). */
  scheduleDailyLimit?: number;
  /** Keep the machine from sleeping while a session is working or a scheduled run is near (default true; needs systemd-inhibit). */
  preventSleep?: boolean;
  /** How long a session stuck on an unanswered dialog still keeps the machine awake (a duration such as "30m"; default "30m"; any dialog kind; ticket 435). */
  sleepDialogGrace?: string;
  /** List sessions toriel has never run (plain pi, other instances) in the switcher (default false; /external toggles it for one run). */
  showExternalSessions?: boolean;
  /** Refuse an edit or write of a file the session has not read or that changed since it did (default true; read when a session starts). */
  fileFreshness?: boolean;
  /** Most permission grants one session may hold (default 100; read when the daemon starts). */
  permissionGrantLimit?: number;
  /** Lifetimes the permission dialog offers as "allow for ..." rows: durations, or "session" for until revoked (default ["1h", "session"]; [] = none). */
  permissionGrantDurations?: string[];
  /** Deny a permission prompt nobody answers within this long (a duration such as "10m"; unset = wait forever, the default). A session's /deny-after overrides it. */
  permissionDenyAfter?: string;
  /** Send a desktop notification (notify-send) when a permission prompt or plan approval waits in a session that is not on screen (default true; a failed send is only logged). */
  permissionNotifications?: boolean;
  /** Make those notifications critical urgency, which most desktops keep on screen until dismissed (default false). */
  permissionNotificationsCritical?: boolean;
  /** Config allows the scope-guard doctor check treats as deliberate and does not flag: {surface, pattern} entries (surface "external_directory_write", "external_directory" or "*"; pattern a config glob). */
  scopeGuardAcceptedAllows?: Array<{ surface: string; pattern: string }>;
  /** Warn when pi-permission-system is not installed or has no usable config (default true). */
  warnNoPermissionSystem?: boolean;
  /** "bwrap" runs each bash command of a directory-scoped session in a bubblewrap sandbox whose only writable places are the scope root and a few others (default "bwrap": sandboxed unless set to "off"; read when a session starts). */
  sandbox?: "off" | "bwrap";
  /** Extra places a sandboxed command may write, absolute or ~/ paths, mainly package caches (default ~/.npm and ~/.cache; [] = none). */
  sandboxWritable?: string[];
  /** Give sessions pi's `codemode` tool (MCP tools called from JavaScript) besides `tool_search` (default false: ticket 298; read when a session starts). */
  codemode?: boolean;
  /** A tip at startup, and the background refill that has the cheap lane (agentLanes.cheap) write more of them (default true; false = no startup tip and no model calls for tips, /tip still shows the built-in ones; ticket 300). */
  tips?: boolean;
  /** Bundled third-party pi packages (ticket 230, src/bundled-packages.ts) to leave out of every session; a package the user installed in pi's settings.json always wins over toriel's copy. Default: none are off. */
  bundledPackagesOff?: string[];
  /** Deleted sessions (and rewind/clear backups) stay in the trash this many days (default 90; 0 = keep forever; read daily by the daemon). */
  trashRetentionDays?: number;
  /** Subagents running at once, daemon-wide (default 3; read when the daemon starts). */
  subagentMaxConcurrent?: number;
  /** How many subagent links may sit above a session that spawns (default 1: only your own sessions spawn; at most 2; read when the daemon starts). */
  subagentMaxDepth?: number;
  /** Subagents one session may start within a rolling window (default 10; the window is subagentSpawnWindowMinutes; read when the daemon starts). */
  subagentMaxSpawns?: number;
  /** The rolling window, in minutes, that subagentMaxSpawns counts over (default 60; read when the daemon starts). */
  subagentSpawnWindowMinutes?: number;
  /** Token budget of one subagent whose profile sets none (default 150000; read when the daemon starts). */
  subagentBudgetTokens?: number;
  /** A finished subagent stays in the switcher this many minutes before it is deleted to the trash (default 30; 0 = at once; read when the daemon starts; TORIEL_SUBAGENT_KEEP_MS wins). */
  subagentKeepMinutes?: number;
  /** A running subagent silent this many minutes (no event at all) is stopped as stuck (default 15, 0 = never; read when the daemon starts; TORIEL_SUBAGENT_IDLE_MS wins). */
  subagentIdleMinutes?: number;
  /** A running subagent silent this many minutes gets its parent one notice before the watchdog stops it (default half of subagentIdleMinutes, at least 1; 0 = no notice; read when the daemon starts; TORIEL_SUBAGENT_IDLE_NOTICE_MS wins). */
  subagentIdleNoticeMinutes?: number;
  /** A background subagent still running after this many minutes is stopped (default 0 = no cap; read when the daemon starts; TORIEL_SUBAGENT_MAX_MS wins). */
  subagentMaxMinutes?: number;
}

/** How long the trash keeps a deleted session unless the settings say otherwise. */
export const DEFAULT_TRASH_RETENTION_DAYS = 90;

/** The caches sandboxed commands may write when the settings do not say. */
export const DEFAULT_SANDBOX_WRITABLE: readonly string[] = ["~/.npm", "~/.cache"];

export interface LoadedSettings {
  settings: TorielSettings;
  /** Problems found (unreadable JSON, wrong types, unknown keys); the rest still applies. */
  problems: string[];
}

export { yamlSettingsFile };

/** The settings.json of before the YAML switch; undefined when TORIEL_SETTINGS names the file (nothing to convert). */
export function legacySettingsFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.TORIEL_SETTINGS ? undefined : path.join(configDir(env), "settings.json");
}

/** The file settings are read from: settings.yaml, or a not-yet-converted settings.json when that is all there is. */
export function settingsFile(env: NodeJS.ProcessEnv = process.env): string {
  const yaml = yamlSettingsFile(env);
  const legacy = legacySettingsFile(env);
  return legacy !== undefined && !fs.existsSync(yaml) && fs.existsSync(legacy) ? legacy : yaml;
}

/** Modification time of the settings file; null when it does not exist. */
export function settingsMtime(file: string = settingsFile()): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

const NUMBER_KEYS = ["summaryIntervalMinutes", "summaryMinNewMessages", "scheduleUsagePause", "scheduleDailyLimit", "permissionGrantLimit", "trashRetentionDays", "subagentMaxConcurrent", "subagentMaxDepth", "subagentMaxSpawns", "subagentSpawnWindowMinutes", "subagentBudgetTokens", "subagentKeepMinutes", "subagentIdleMinutes", "subagentIdleNoticeMinutes", "subagentMaxMinutes"] as const;
const BOOLEAN_KEYS = ["warnNoPermissionSystem", "preventSleep", "showExternalSessions", "autoName", "pasteTldr", "fileFreshness", "permissionNotifications", "permissionNotificationsCritical", "codemode", "tips"] as const;
/** Number settings where 0 is a meaningful "off". */
const ZERO_OK: readonly string[] = ["summaryIntervalMinutes", "scheduleUsagePause", "trashRetentionDays", "subagentKeepMinutes", "subagentIdleMinutes", "subagentIdleNoticeMinutes", "subagentMaxMinutes"];
/** The shortest and longest a prompt may wait before it is denied for nobody answering it (ticket 88). */
export const minDenyMs = (): number => Number(process.env.TORIEL_DENY_MIN_MS) || 10_000; // the env var is for tests
export const MAX_DENY_MS = 24 * 3_600_000;

/** The shortest and longest the sleep grace a dialog may hold the machine awake for (ticket 435). */
const MIN_DIALOG_GRACE_MS = 10_000;
const MAX_DIALOG_GRACE_MS = 24 * 3_600_000;

const STRING_KEYS = ["provider", "model", "thinking", "piCli", "summaryModel", "archiveGroup", "theme"] as const;
/** Every key the file may hold; the commented template (settings-file.ts) must cover all of them. */
export const SETTING_KEYS: readonly string[] = ["steeringMode", "chatto", "permissionGrantDurations", "permissionDenyAfter", "sleepDialogGrace", "sandbox", "sandboxWritable", "bundledPackagesOff", "scopeGuardAcceptedAllows", "agentLanes", ...BOOLEAN_KEYS, ...STRING_KEYS, ...NUMBER_KEYS];
/** The surfaces a scopeGuardAcceptedAllows entry may name ("*" is the config fallback). */
const SCOPE_GUARD_SURFACES = ["external_directory_write", "external_directory", "*"] as const;

/** Valid when it is a list of at most 20 objects, each with a known surface and a non-empty pattern. */
function validAcceptedAllows(value: unknown): value is Array<{ surface: string; pattern: string }> {
  return (
    Array.isArray(value) &&
    value.length <= 20 &&
    value.every((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        return false;
      }
      const { surface, pattern } = entry as { surface?: unknown; pattern?: unknown };
      return typeof surface === "string" && (SCOPE_GUARD_SURFACES as readonly string[]).includes(surface) && typeof pattern === "string" && pattern.length > 0;
    })
  );
}

/** A mapping of known tier names to provider/id strings; undefined when it is anything else. */
function validAgentLanes(value: unknown): AgentLanes | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const out: AgentLanes = {};
  for (const [tier, model] of Object.entries(value)) {
    if (!isModelTier(tier) || typeof model !== "string" || !/^[^/\s]+\/\S+$/.test(model)) {
      return undefined;
    }
    out[tier] = model;
  }
  return out;
}

const loadCache = new Map<string, { stamp: string; loaded: LoadedSettings }>();

/** Read and validate the settings file. The daemon asks every few seconds, so an unchanged file (same mtime and size) is served from a cache; callers get their own copy. */
export function loadSettings(file: string = settingsFile()): LoadedSettings {
  let stamp = "";
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    loadCache.delete(file);
    return { settings: {}, problems: [] };
  }
  const hit = loadCache.get(file);
  if (hit?.stamp === stamp) {
    return structuredClone(hit.loaded);
  }
  const loaded = parseSettingsFile(file);
  loadCache.set(file, { stamp, loaded });
  return structuredClone(loaded);
}

function parseSettingsFile(file: string): LoadedSettings {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { settings: {}, problems: [] }; // no file is normal
  }
  // YAML, of which JSON is a subset, so a settings.json (or a TORIEL_SETTINGS file written as JSON) still reads
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) {
    return { settings: {}, problems: [`${file}: ${errText(doc.errors[0])}`] };
  }
  const json: unknown = doc.toJS();
  if (json === null || json === undefined) {
    return { settings: {}, problems: [] }; // an empty file, or one that is all comments
  }
  if (typeof json !== "object" || Array.isArray(json)) {
    return { settings: {}, problems: [`${file}: expected a mapping of setting names to values`] };
  }
  const obj = json as Record<string, unknown>;
  const settings: TorielSettings = {};
  const problems: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (key === "steeringMode") {
      if (value === "all" || value === "one-at-a-time") {
        settings.steeringMode = value;
      } else {
        problems.push(`steeringMode must be "all" or "one-at-a-time"`);
      }
    } else if (key === "permissionGrantDurations") {
      if (Array.isArray(value) && value.length <= 5 && value.every((d) => typeof d === "string" && (d === "session" || parseDurationText(d).ok))) {
        settings.permissionGrantDurations = value as string[];
      } else {
        problems.push(`permissionGrantDurations must be a list of at most 5 durations such as ["1h", "8h", "session"]`);
      }
    } else if (key === "permissionDenyAfter") {
      const d = typeof value === "string" ? parseDurationText(value) : undefined;
      if (d?.ok && d.ms >= minDenyMs() && d.ms <= MAX_DENY_MS) {
        settings.permissionDenyAfter = value as string;
      } else {
        problems.push(`permissionDenyAfter must be a duration between 10 seconds and 24 hours, such as "10m"`);
      }
    } else if (key === "sleepDialogGrace") {
      const d = typeof value === "string" ? parseDurationText(value) : undefined;
      if (d?.ok && d.ms >= MIN_DIALOG_GRACE_MS && d.ms <= MAX_DIALOG_GRACE_MS) {
        settings.sleepDialogGrace = value as string;
      } else {
        problems.push(`sleepDialogGrace must be a duration between 10 seconds and 24 hours, such as "30m"`);
      }
    } else if (key === "sandbox") {
      if (value === "off" || value === "bwrap") {
        settings.sandbox = value;
      } else {
        problems.push(`sandbox must be "off" or "bwrap"`);
      }
    } else if (key === "sandboxWritable") {
      if (Array.isArray(value) && value.length <= 20 && value.every((p) => typeof p === "string" && (p.startsWith("/") || p.startsWith("~/")) && p.length > 2)) {
        settings.sandboxWritable = value as string[];
      } else {
        problems.push(`sandboxWritable must be a list of at most 20 absolute or ~/ paths such as ["~/.npm", "~/.cache"]`);
      }
    } else if (key === "bundledPackagesOff") {
      if (Array.isArray(value) && value.every((n) => typeof n === "string" && BUNDLED_NAMES.includes(n))) {
        settings.bundledPackagesOff = value as string[];
      } else {
        problems.push(`bundledPackagesOff must be a list of bundled package names (${BUNDLED_NAMES.join(", ")}), or [] for none`);
      }
    } else if (key === "chatto") {
      const c = validChatto(value);
      if (c.ok) {
        settings.chatto = c.chatto;
      } else {
        problems.push(c.problem);
      }
    } else if (key === "agentLanes") {
      const lanes = validAgentLanes(value);
      if (lanes !== undefined) {
        settings.agentLanes = lanes;
      } else {
        problems.push(`agentLanes must map ${MODEL_TIERS.join(", ")} to a provider/id, such as { cheap: litellm/local-model }`);
      }
    } else if (key === "scopeGuardAcceptedAllows") {
      if (validAcceptedAllows(value)) {
        settings.scopeGuardAcceptedAllows = value;
      } else {
        problems.push(`scopeGuardAcceptedAllows must be a list of {surface, pattern} entries (surface: "external_directory_write", "external_directory" or "*")`);
      }
    } else if ((BOOLEAN_KEYS as readonly string[]).includes(key)) {
      if (typeof value === "boolean") {
        settings[key as (typeof BOOLEAN_KEYS)[number]] = value;
      } else {
        problems.push(`${key} must be true or false`);
      }
    } else if (key === "theme" && typeof value === "string" && /[/\\]/.test(value)) {
      problems.push(`theme must be a bare theme name such as "solarized-dark", without / or \\`);
    } else if ((STRING_KEYS as readonly string[]).includes(key)) {
      if (typeof value === "string" && value.length > 0) {
        settings[key as (typeof STRING_KEYS)[number]] = value;
      } else {
        problems.push(`${key} must be a non-empty string`);
      }
    } else if ((NUMBER_KEYS as readonly string[]).includes(key)) {
      // some may be 0 (off); the other counts must be positive
      const min = ZERO_OK.includes(key) ? 0 : 1;
      if (typeof value === "number" && Number.isFinite(value) && value >= min) {
        settings[key as (typeof NUMBER_KEYS)[number]] = value;
      } else {
        problems.push(`${key} must be a number${min === 0 ? " (0 turns it off)" : " of at least 1"}`);
      }
    } else {
      problems.push(`unknown setting "${key}"`);
    }
  }
  return { settings, problems };
}

export interface ChildConfig {
  steeringMode: SteeringMode;
  provider?: string;
  model?: string;
  thinking?: string;
  piCli: string;
}

/** Defaults < file < environment. */
export function resolveChildConfig(s: TorielSettings, env: NodeJS.ProcessEnv = process.env): ChildConfig {
  const mode = env.TORIEL_STEERING_MODE ?? s.steeringMode;
  return {
    steeringMode: mode === "one-at-a-time" ? "one-at-a-time" : "all",
    provider: env.TORIEL_PROVIDER ?? s.provider,
    model: env.TORIEL_MODEL ?? s.model,
    thinking: env.TORIEL_THINKING ?? s.thinking,
    piCli: env.TORIEL_PI_CLI ?? s.piCli ?? DEFAULT_PI_CLI,
  };
}
