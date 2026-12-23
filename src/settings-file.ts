// The toriel settings file as a document people read and edit: the commented template written on first
// run, the conversion of an old settings.json, and the one way to change a key without losing the
// comments around it. Reading and validating lives in settings.ts; this is the writing side.
import * as fs from "node:fs";
import * as path from "node:path";
import { Document, isScalar, isSeq, parseDocument } from "yaml";
import { DEFAULT_PI_CLI } from "./config.ts";
import { legacySettingsFile, SETTING_KEYS, yamlSettingsFile } from "./settings.ts";
import { DEFAULT_THEME_NAME } from "./theme-name.ts";
import { writeFileAtomic } from "./util.ts";

interface Entry {
  key: string;
  /** The value in effect when the key is absent; undefined = no fixed default. Either way the line is written commented: absent means whatever the code's default is today. */
  value?: unknown;
  /** For a key with no default: the example line's value. */
  example?: string;
  /** What the key does, in the voice of the TorielSettings comments. One comment line per element. */
  comment: string[];
}

interface Group {
  heading: string;
  entries: Entry[];
}

/** Every key the settings file accepts, with its default and a comment. test/settings-file.test.ts keeps the defaults equal to the code's and the list equal to what settings.ts accepts. */
export const SETTINGS_TEMPLATE: readonly Group[] = [
  {
    heading: "Models",
    entries: [
      { key: "provider", example: "anthropic", comment: ["Provider of the model new sessions use. Unset = pi's own default."] },
      { key: "model", example: "claude-sonnet-5-5", comment: ["Model new sessions use, and agent profiles inherit unless their frontmatter pins one. Unset = pi's own default."] },
      { key: "thinking", example: "medium", comment: ["Thinking level for new sessions (off, minimal, low, medium, high, xhigh; what a model offers varies)."] },
      { key: "summaryModel", value: "litellm/local-model", comment: ["The cheap model /summarize, /why and the switcher's automatic summaries use (provider/id).", "Its default is a local litellm route: change it to a model you have."] },
      { key: "agentLanes", example: "{ cheap: litellm/local-model, medium: anthropic/claude-sonnet-5-5 }", comment: ["Which model each tier of agent profile uses. A profile says `model: cheap`, `medium` or `expensive`;", "a tier left out here means the session's default model. Models are provider/id. The shipped cheap-lane agents", "(explore, summarize, triage, test-runner, implement) ask for `cheap`, so set it to a model you have."] },
      { key: "piCli", example: DEFAULT_PI_CLI, comment: ["Path of pi's cli.js, when it is not where toriel expects it."] },
    ],
  },
  {
    heading: "Look",
    entries: [
      { key: "theme", value: DEFAULT_THEME_NAME, comment: ["The controller's theme: the name of a theme file in the toriel checkout's pi/themes/ directory", "(themes/<name>.json). Every color of the switcher and of the session view comes from it, and pi's own", "components draw with the same one. Put a theme you wrote there and name it here; toriel doctor checks it.", "A change takes effect after restarting toriel and its daemon (toriel kill-server)."] },
    ],
  },
  {
    heading: "Sessions",
    entries: [
      { key: "steeringMode", value: "all", comment: ["How messages sent while the agent is working are delivered:", '"all" = together at the next turn boundary, "one-at-a-time" = pi\'s own default of one per turn.'] },
      { key: "autoName", value: true, comment: ["Name a session nobody named from its first message, with the summary model, when its first turn ends.", "A failure only leaves the session unnamed. Names you set yourself are never replaced."] },
      { key: "archiveGroup", value: "Archive", comment: ["The group /park files a session under, which a new session is never spawned into (one spawned with it highlighted stays ungrouped).", "Matched without regard to case. Changing it moves nothing: an existing group of the old name stays until you rename or delete it."] },
      { key: "pasteTldr", value: true, comment: ["Show a one-line tl;dr under the chat box for each large paste in it, from the summary model (the message keeps the whole paste).", "A failure shows nothing. false = no model call for pastes. A paste is sent to the summary model as soon as it lands, even if you never send the message: keep summaryModel local for sensitive text."] },
      { key: "preventSleep", value: true, comment: ["Keep the machine from sleeping while a session is working or a scheduled run is near (needs systemd-inhibit).", "A dialog it shows you stops holding the machine awake after sleepDialogGrace; a parent waiting on a foreground subagent stops when the child's dialog has."] },
      { key: "sleepDialogGrace", value: "30m", comment: ["How long a session waiting for you to answer a dialog still keeps the machine awake (10s to 24h, default 30m): permission prompts,", "plan approvals and questions an agent asked all age the same way."] },
      { key: "showExternalSessions", value: false, comment: ["List sessions toriel never ran (plain pi, other instances) in the switcher. /external flips it for one run."] },
      { key: "fileFreshness", value: true, comment: ["Refuse an edit or write of a file the agent has not read, or that changed since it did (read when a session starts). false = pi's own behavior."] },
      { key: "permissionNotifications", value: true, comment: ["Send a desktop notification (notify-send) when a permission prompt or a plan approval waits in a session that is not on screen.", "A failed send is only logged."] },
      { key: "permissionNotificationsCritical", value: false, comment: ["Send those notifications as critical urgency, which most desktops keep on screen until dismissed."] },
      { key: "trashRetentionDays", value: 90, comment: ["Deleted sessions, and rewind and clear backups, stay in the trash this many days. 0 = keep forever."] },
      { key: "tips", value: true, comment: ["Show a tip about toriel at startup (/tip shows another). The cheap lane (agentLanes.cheap) writes more tips from the README", "now and then, in the background. false = no startup tip and no model calls for tips; /tip still shows the built-in ones."] },
    ],
  },
  {
    heading: "Summaries",
    entries: [
      { key: "summaryIntervalMinutes", value: 60, comment: ["Re-summarize changed sessions this often while toriel is open. 0 = never."] },
      { key: "summaryMinNewMessages", value: 6, comment: ["A summary is refreshed once its session has this many new messages."] },
    ],
  },
  {
    heading: "Scheduled prompts (/in, /every, /watch, ...)",
    entries: [
      { key: "scheduleUsagePause", value: 95, comment: ["Scheduled runs wait while a usage window of the session's provider is at or above this percent. 0 = never wait."] },
      { key: "scheduleDailyLimit", value: 200, comment: ["Most scheduled runs per 24 hours across all sessions. Read when the daemon starts."] },
    ],
  },
  {
    heading: "Subagents",
    entries: [
      { key: "subagentMaxConcurrent", value: 3, comment: ["Subagents running at once, across all sessions. Read when the daemon starts."] },
      { key: "subagentMaxDepth", value: 1, comment: ["How many subagent links may sit above a session that spawns: 1 = only your own sessions start subagents, 2 = they may start one more level. At most 2."] },
      { key: "subagentMaxSpawns", value: 10, comment: ["Subagents one session may start within the rolling window subagentSpawnWindowMinutes sets."] },
      { key: "subagentSpawnWindowMinutes", value: 60, comment: ["The rolling window, in minutes, that subagentMaxSpawns counts over."] },
      { key: "subagentBudgetTokens", value: 150000, comment: ["Token budget of one subagent whose agent profile sets none."] },
      { key: "subagentIdleMinutes", value: 15, comment: ["Stop a running subagent that has produced no event at all for this many minutes (a run wedged inside one tool call).", "A permission prompt waiting for you does not count. 0 = never. TORIEL_SUBAGENT_IDLE_MS, if set, wins."] },
      { key: "subagentIdleNoticeMinutes", example: "8", comment: ["Send the parent one notice about a running subagent this long silent, so it can stop or nudge the run before the watchdog does.", "Unset = half of subagentIdleMinutes, never less than a minute. 0 = no notice. TORIEL_SUBAGENT_IDLE_NOTICE_MS, if set, wins."] },
      { key: "subagentMaxMinutes", value: 0, comment: ["Stop a background subagent still running after this many minutes, however busy. 0 = no cap.", "TORIEL_SUBAGENT_MAX_MS, if set, wins."] },
      { key: "subagentKeepMinutes", value: 30, comment: ["A finished subagent stays in the switcher this many minutes, then goes to the trash (/restore brings it back). 0 = at once.", "TORIEL_SUBAGENT_KEEP_MS, if set, wins."] },
    ],
  },
  {
    heading: "Permissions",
    entries: [
      { key: "warnNoPermissionSystem", value: true, comment: ["Warn when pi-permission-system is not installed or has no usable config."] },
      { key: "permissionGrantLimit", value: 100, comment: ["Most permission grants one session may hold. Read when the daemon starts."] },
      { key: "permissionGrantDurations", value: ["1h", "session"], comment: ['The "allow for ..." rows a permission prompt offers: up to 5 durations such as 30m, 1h, 8h,', 'or "session" for until revoked. [] = none.'] },
      { key: "permissionDenyAfter", example: "10m", comment: ["Deny a permission prompt (or dismiss a question an agent asked) nobody has answered after this long (10s to 24h), so an", "unattended session fails the action instead of waiting for ever. Unset = wait for ever (the default). /deny-after sets it for one session."] },
      { key: "scopeGuardAcceptedAllows", example: '[{ surface: external_directory_write, pattern: "/tmp/*" }]', comment: ["Config allows the scope-guard doctor check treats as deliberate and does not flag.", 'surface is external_directory_write, external_directory or "*"; pattern is matched exactly.'] },
    ],
  },
  {
    heading: "Bundled pi packages",
    entries: [
      { key: "codemode", value: false, comment: ["Also give sessions pi's codemode tool, which calls MCP tools from a JavaScript script. Off: agents find an MCP server's", "tools with tool_search and call them directly, so a broken server shows up as a tool error. Read when a session starts."] },
      { key: "bundledPackagesOff", example: "[pi-hermes-memory]", comment: ["Third-party pi packages toriel carries and loads into every session (ask_user_question, web search, memory) that you do not want. A package you installed yourself in pi's settings.json always wins over toriel's copy. Unset = all on."] },
    ],
  },
  {
    heading: "Command sandbox",
    entries: [
      { key: "sandbox", value: "bwrap", comment: ['"bwrap" (the default; "off" turns it off) runs each bash command of a directory-scoped session in a bubblewrap sandbox whose only writable places are', "the scope root and the ones below (needs bwrap; toriel doctor checks it). Read when a session starts."] },
      { key: "sandboxWritable", value: ["~/.npm", "~/.cache"], comment: ["Extra places a sandboxed command may write: absolute or ~/ paths, mostly package caches. [] = none."] },
    ],
  },
  {
    heading: "Chat bridge (Chatto)",
    entries: [
      {
        key: "chatto",
        example: "{ url: https://chat.example.com, tokenFile: ~/.config/toriel/chatto.token, group: <room group name or id>, allowedUsers: [<your chat user id>] }",
        comment: [
          "Show published sessions (/publish) in a Chatto server, one channel each, and take your answers and messages from there. Read when the daemon starts.",
          "url, allowedUsers (a list of user ids, or allowedUser for one: the only people whose messages are acted on) and exactly one of tokenFile (a 0600 file, ~/ allowed) or tokenEnv (an environment variable)",
          "and group (the room group's name or id; an id survives a rename) are required; the token itself never goes in this file. Optional: inboxChannel (default inbox;",
          "room names are unique on a chat server, so a second toriel on the same server needs its own, e.g. inbox-2),",
          "defaultCwd and defaultModel (provider/id) for a session started from chat, and addUsers (a list of user ids added to every channel",
          "the bridge creates; default: the allowed users, so your own account joins each channel at once). Not started by `toriel --isolated`.",
        ],
      },
    ],
  },
];

const HEADER = [
  "# toriel settings. Every setting is shown below with its default, commented out: remove the # to change one.",
  "# A setting left out (or commented) uses toriel's current default, so an upgrade can improve the defaults.",
  "# Environment variables (TORIEL_MODEL, TORIEL_SUMMARY_MODEL, ...) override this file.",
  "# The daemon re-reads it each time it starts a session, so an edit applies to new and restarted sessions;",
  "# the keys marked \"read when the daemon starts\" need a daemon restart.",
];

/** `key: value` as one YAML line (lists of plain values stay on one line); block form for a list of mappings. */
function entryText(key: string, value: unknown): string {
  const doc = new Document({ [key]: value });
  const node = doc.get(key, true);
  if (isSeq(node) && node.items.every((item) => isScalar(item))) {
    node.flow = true;
  }
  // quoted strings: unquoted `off` and `no` are booleans to the YAML 1.1 parsers other tools use
  return doc.toString({ lineWidth: 0, defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN", flowCollectionPadding: false }).trimEnd();
}

/** The settings the template shows with a fixed default: what the code uses when the file says nothing. */
export function templateDefaults(): Record<string, unknown> {
  return Object.fromEntries(SETTINGS_TEMPLATE.flatMap((g) => g.entries).flatMap((e) => (e.value === undefined ? [] : [[e.key, e.value] as const])));
}

/**
 * The settings file as text: every key, with a comment, commented out at its default. `values` are the
 * settings a person actually set (the conversion of an old settings.json passes its contents): those lines
 * are active, everything else stays a commented default. A key the template does not know is kept at the
 * end, so nothing a person wrote is lost.
 */
export function renderSettings(values: Record<string, unknown> = {}): string {
  const lines = [...HEADER];
  for (const group of SETTINGS_TEMPLATE) {
    lines.push("", `# ${group.heading}`);
    for (const entry of group.entries) {
      lines.push("", ...entry.comment.map((c) => `# ${c}`));
      if (Object.hasOwn(values, entry.key)) {
        lines.push(entryText(entry.key, values[entry.key]));
      } else if (entry.value !== undefined) {
        lines.push(`# ${entryText(entry.key, entry.value)}`);
      } else {
        lines.push(`# ${entry.key}: ${entry.example}`);
      }
    }
  }
  const extra = Object.keys(values).filter((k) => !SETTING_KEYS.includes(k));
  if (extra.length > 0) {
    lines.push("", "# Kept from the old settings file; toriel does not recognise these (doctor reports them)");
    for (const key of extra) {
      lines.push(entryText(key, values[key]));
    }
  }
  return `${lines.join("\n")}\n`;
}

/** The new file's text for an old settings.json: its values, in the commented template. Throws when the text is not a JSON (or YAML) mapping. */
export function convertLegacySettings(text: string): string {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new Error(doc.errors[0]?.message ?? "not readable");
  }
  const values: unknown = doc.toJS();
  if (values === null || values === undefined) {
    return renderSettings();
  }
  if (typeof values !== "object" || Array.isArray(values)) {
    throw new Error("not a JSON object");
  }
  return renderSettings(values as Record<string, unknown>);
}

/** Whether the person has a settings file of either vintage. */
export function hasSettingsFile(env: NodeJS.ProcessEnv = process.env): boolean {
  const legacy = legacySettingsFile(env);
  return fs.existsSync(yamlSettingsFile(env)) || (legacy !== undefined && fs.existsSync(legacy));
}

/**
 * Write the commented defaults when there is no settings file at all: the file is how a new install
 * finds out which knobs exist, and nothing in it is in effect until someone uncomments it. Never touches an existing file (either vintage). Returns the path it
 * created, or undefined when there was nothing to do.
 */
export function ensureSettingsFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (hasSettingsFile(env)) {
    return undefined;
  }
  const file = yamlSettingsFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, renderSettings(), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return undefined;
    }
    throw err;
  }
  return file;
}

/**
 * Set (or, with undefined, remove) keys in a settings file, keeping every comment and the order of what
 * is there. The one way code should write the file: a plain parse-and-stringify would drop the comments.
 */
export function updateSettings(file: string, patch: Record<string, unknown>): void {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new Error(`${file}: ${doc.errors[0]?.message}`);
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      doc.delete(key);
    } else {
      doc.set(key, value);
    }
  }
  writeFileAtomic(file, doc.toString({ lineWidth: 0 }), fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : undefined);
}
