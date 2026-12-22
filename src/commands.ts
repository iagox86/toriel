// Command registries: the one place a /command is declared. A command is a
// name, a description and (optionally) a `build` that declares its options and
// arguments on a commander Command (see cli.ts); parsing, -h/--help and
// autocomplete hints all derive from that. A handler table keyed by name
// (`Record<SwitcherCommandName, ...>` in switcher-actions.ts, likewise in
// session-commands.ts) makes the compiler insist that every command here has
// a handler, so adding one is: an entry here, plus a function there.
// A session command that talks to a running pi child must also wake a sleeping
// session first (`liveMeta()` in session-commands.ts; see AGENTS.md).
import { dirCompletions } from "./dir-completion.ts";
import type { Command } from "commander";
import type { CommandSpec } from "./cli.ts";
import { agentCompletions } from "./agents-completion.ts";
import { flagValueAt, inOptions, matching, modelFlagCompletions } from "./completion.ts";
import { mcpCompletions } from "./mcp.ts";
import { permissionCompletions } from "./permission-commands.ts";

export type { CommandSpec };

const nameArgument = (verb: string) => (cmd: Command) => {
  cmd.argument("[name...]", `new name (leave out to ${verb})`);
};

/** The flags every schedule-creating command shares. `max` is left off for one-shots. */
const scheduleFlags = (opts: { max: boolean }) => (cmd: Command) => {
  cmd.option("-n, --name <name>", "a name to cancel it by (unique in the session)");
  if (opts.max) {
    cmd.option("--max <n>", "stop after this many runs");
  }
  if (opts.max) {
    cmd
      .option("--until <command>", "before each run, run this shell command (no model); it succeeding (exit 0) sends the prompt one last time and ends the schedule")
      .option("--while <command>", "before each run, run this shell command (no model); it failing ends the schedule quietly");
  }
  cmd
    .option("--expires <after>", 'end after this long, e.g. 3d or 12h, or "never" (default for repeating schedules: 7d)')
    .option("--catchup <mode>", '"once" (default) runs one late fire after the daemon was down, "skip" just carries on')
    .option("--dry-run", "show when it would run, create nothing");
};

const SCHEDULE_NOTE = "\nA scheduled prompt waits until the session is idle (it never interrupts a turn or a permission prompt), wakes a stopped session, and shows in the transcript as scheduled. Recurring schedules end after 7 days unless --expires says otherwise. Options go anywhere; put -- before text that itself starts with a dash. /schedules lists them, /cancel removes one.";

/** The /schedules and /cancel family act on a schedule named like this. */
const refArgument = (verb: string) => (cmd: Command) => {
  cmd.argument("[schedule]", `id (3 or #3) or name of the schedule to ${verb} (leave out to pick from a list)`).option("-a, --all", `${verb} every schedule (in this session; in the switcher, all of them)`);
};

/** /permissions is the same command in a session and in the switcher; only its scope differs (this session, or all of them). */
const permissionsSpec = (scope: "session" | "all") =>
  ({
    name: "permissions",
    description: scope === "session" ? "list, add and revoke this session's permission grants, and keep them in presets" : "list and revoke every session's permission grants, and list or delete presets",
    help: `Permission grants let something run without a prompt: the toriel daemon keeps them (they survive /reload and daemon restarts) and pi-permission-system consults them before it asks. They belong to one session and optionally expire. Pick "allow for 1 hour" or "for this session" in a permission prompt to make one, or add one here.

Actions:
  list                       show the grants (the default)
  add <surface> <pattern>    grant something; surfaces: bash, mcp, tool, skill. The pattern is what pi's prompt offers, e.g. bash "git status"; a glob, so * widens it. MCP tools are named mcp__<server>__<tool> (github:* never matches). --save also keeps it in the session's preset
  revoke [id|pattern|glob]   take grants away: an id, an exact pattern, or a glob that takes every grant it covers (* is all of them); with no argument, pick from a list. --from-preset also takes them out of the session's preset
  restore                    turn on what was saved before the daemon restarted, the session's own grants and its preset's (they stay off until you do), and list it
  new NAME                   make a preset from this session's lasting grants (they move into it; timed grants, and file-path grants no prompt answer made, stay the session's own) and work on it
  load [NAME]                work on a preset: its grants apply to this session, live (no NAME: pick from a list)
  unload                     stop working on the session's preset: its grants no longer apply, the session's own stay
  presets [reload]           list the presets; reload reads the file again after you edited it by hand
  preset delete [NAME]       delete a preset (sessions on it lose its grants)

A session on a preset has the preset's grants as a baseline, live: what any session saves into the preset, every session on it has at once. On top of that a session has its own grants, from the "1 hour" and "this session" rows and add. A grant goes into a preset only when you say so: /permissions new, the "save it to preset NAME" row a permission prompt offers while the session works on a preset, or add --save. A preset grant cannot be revoked from one session alone: revoke --from-preset takes it out of the preset, unload drops the preset.

Presets live in ~/.config/toriel/permission-presets.yaml (yours to edit; agents are always asked before reading or writing it). toriel reads it when the daemon starts and on /permissions presets reload, never behind your back, and will not write over an edit it has not read. After a daemon restart a session's preset grants stay off until /permissions restore, which lists them. The status line shows the session's preset.

Grants cannot cover file-path requests (pi does not allow it) and are never made by an agent.

Examples:
  /permissions
  /permissions add bash "git status" --for 1h
  /permissions add mcp "mcp__github__*" --session
  /permissions add mcp "mcp__github__add_issue_comment" --save
  /permissions revoke 3
  /permissions revoke "mcp__github__*"
  /permissions revoke "git *" --from-preset
  /permissions revoke --all
  /permissions new github-review
  /permissions load github-review
  /permissions unload
  /permissions presets reload
  /permissions preset delete old-review

To make agents' attempts to read or edit the grants and presets files ask first, add a path rule for them (toriel doctor --fix does).`,
    build: (cmd: Command) => {
      cmd.argument("[action]", "list (default), add, revoke, restore, new, load, unload, presets or preset").argument("[words...]", "for add: the surface and pattern; for revoke: an id (3 or #3), an exact pattern or a glob; for new and load: a preset name; for presets: reload; for preset: delete and a name");
      cmd.option("-a, --all", scope === "session" ? "list every session's grants; with revoke, remove every grant in this session" : "revoke: remove every grant in every session");
      if (scope === "session") {
        cmd
          .option("--for <time>", "add: how long the grant lasts, e.g. 30m, 1h, 8h (default: until revoked)")
          .option("--session", "add: until revoked or the session is deleted (the default)")
          .option("--note <text>", "add: a reminder of why")
          .option("--save", "add: also keep the grant in the session's preset (until revoked)")
          .option("--from-preset", "revoke: also take the grants out of the session's preset");
      }
    },
    // the preset list is fetched only after an action that takes a preset name (completion asks on every keystroke)
    complete: async (typed, src) => permissionCompletions(typed, /^(load|preset)\s/i.test(typed.trimStart()) && src.presets ? await src.presets() : undefined),
  }) satisfies CommandSpec;

/** /goal is the same command in a session and in the switcher; only its scope differs (this session, or the highlighted one). */
const goalSpec = (scope: "session" | "switcher") =>
  ({
    name: "goal",
    description: scope === "session" ? "set, show, mark done or clear this session's goal" : "set, show, mark done or clear the highlighted session's goal",
    textAfter: 1,
    needsSession: scope === "switcher",
    help: `A goal is one short line saying what a session is working towards: the switcher row flags it (dimmed once it is done or failed), and the agent can read or mark it through its toriel_goal tool: done, failed (it cannot be achieved, with why: a red x on the row) or needs help (it cannot go on without you, with what it needs: an amber ? on the row, back to open once you open the session or write to it). It is kept across restarts, deleted with the session, and a fork copies it.

Actions (typed after /goal; done, failed, clear and get act as the action only as the one whole word):
  <text>       set it (replaces an earlier goal)
  set <text>   the same, for a goal that starts with an action word ("set done" sets the word)
  done         mark it done as the user (an agent picks up the goal state at its next session start)
  failed       give it up as the user (the row shows a red x until you open the session)
  clear        forget it
  get          show it (the default; plain /goal does this too)

Anything else is the goal text, so "done with refactor" or "clear the cache before deploy" set that as one, word for word.

Examples:
  /goal fix the flaky build
  /goal
  /goal set done                (a goal whose text is the word "done")
  /goal done
  /goal done with the refactor  (a goal whose text is that sentence, not a mark-done)
  /goal clear`,
    build: (cmd: Command) => {
      cmd.argument("[action]", "done, failed, clear or get, as the one whole word, marks, gives up, forgets or shows; anything else (and text after it) is the goal to set (leave all out to show it)").argument("[text...]", "rest of the goal text after the first word");
    },
    complete: async (typed: string) => (typed.trim().includes(" ") ? [] : matching(["set", "done", "failed", "clear", "get"], typed)),
  }) satisfies CommandSpec;

/** /diff in both views (ticket 313): what a session changed, from its file history or from git. */
const diffSpec = (scope: "session" | "switcher") =>
  ({
    name: "diff",
    description: scope === "session" ? "show what this session changed: its files, per turn, or git's view" : "show what the highlighted session changed: its files, per turn, or git's view",
    needsSession: scope === "switcher",
    help: `Shows the changes in a scrollable panel: the file list with lines added and removed first, then each file's hunks.

Sources:
  (default)     the file history: what the agent's write and edit tools changed this session, from the file before its first edit to the file as it is now. A file something else changed after the agent's last edit says so. A change made through bash (sed -i, a formatter, git) is not in it; when git shows more changed files, the panel says so
  --turn [N]    the same, for one turn: the newest turn that changed files, or N such turns back (2 = the one before). A turn is a message that started a run; its diff ends where the next turn begins, so later edits do not blur it
  --git         git's view: the working tree against HEAD in the session's directory, untracked files included, whoever made the changes

Only reads files and runs git: a sleeping session is not woken. Long diffs are cut (the file list stays complete up to 500 files); binary and very large files are listed without lines.

Examples:
  /diff
  /diff --turn
  /diff --turn 2
  /diff --git`,
    build: (cmd: Command) => {
      cmd.option("-t, --turn [n]", "only one turn: the newest that changed files, or N such turns back").option("-g, --git", "git's view of the working tree instead of the file history");
    },
  }) satisfies CommandSpec;

/** /doctor is the same command in a session and in the switcher. */
const doctorSpec = {
  name: "doctor",
  description: "check the setup and say how to fix what is wrong (--fix applies the safe fixes)",
  help: "Lists what toriel needs, by how much it matters: required (toriel does not work without it), recommended (the permission package and its config), optional features (permission grants, the sleep lock) and hardening. Each problem says how to fix it by hand. --fix applies the ones that are safe to automate, which are edits to pi-permission-system's config.json: it shows the diff, asks, and keeps the original as config.json.bak-<time>. It never installs packages and never writes a policy of its own. The same report is `toriel doctor` in a shell (exit 1 when something required is wrong). Toriel also checks at start-up: required and recommended problems show in the notice line, with a count of the rest.\n\nExamples:\n  /doctor\n  /doctor --fix",
  build: (cmd: Command) => {
    cmd.option("--fix", "apply the safe fixes (shows a diff and asks first)");
  },
} satisfies CommandSpec;

/** /macros is the same command in a session and in the switcher: it lists the user's macros (ticket 405). */
const macrosSpec = {
  name: "macros",
  description: "list your macros (commands defined in macros.yaml) and any problems with the file",
  help: "A macro is a command of your own that expands into one of toriel's: a name, the command it runs with its options, params that become flags, and a prompt template. They live in ~/.config/toriel/macros.yaml (TORIEL_MACROS overrides the path), are read again when the file changes, and tab-complete like any command. A broken entry is listed under Problems and the others still load. <macro> --help shows what one runs. Format and examples: docs/reference.md \"Macros\".\n\nExample:\n  /macros",
} satisfies CommandSpec;

/** Switcher command box. SwitcherActions must handle every name listed here. */
export const SWITCHER_COMMANDS = [
  {
    name: "new",
    description: "start a new session (with a prompt: it is sent as the first message)",
    textAfter: 0,
    help: "Starts a session and opens it. With a prompt the new session starts working on it at once: the trailing text is sent as its first message. It runs in the directory toriel was started from (or the one /cd set) unless -C says otherwise.\n\nExamples:\n  /new\n  /new -n \"Mealie import\" -C ~/projects/mealie\n  /new -a explore          (a read-only agent profile; see /agents)\n  /new -m litellm/z-ai/glm-5.3-flash   (start on that model; same ids as /model, which also takes words)\n  /new -a code-review --permissions github-review   (a reviewer that has its preset's grants from the start)\n  /new --goal \"import the mealie recipes\" get going   (starts with that goal already set, like /goal in it)\n  /new -n \"Fix the import\" finish the mealie import\n  /new rename the -C option   (options come before the prompt: a dash word inside it is prompt text)\n  /new -- -v is a flag, not an option   (put -- before a prompt that starts with -)",
    build: (cmd) => {
      cmd
        // options only before the prompt (ticket 328): a dash word inside the prompt is prompt text
        .passThroughOptions()
        .option("-n, --name <name>", "name for the new session")
        .option("-m, --model <model>", "start it on this model, provider/id (tab completes after -m; replaces an agent profile's model)")
        .option("-C, --cwd <dir>", "working directory for the new session (default: where toriel was started, or the /cd directory)")
        .option("-a, --agent <name>", "start it as an agent profile (see /agents; tab completes the name after -a)")
        .option("--permissions <preset>", "start it on a permission preset: the preset's grants apply from its first prompt (see /permissions presets; tab completes the name)")
        .option("--goal <text>", "set this as the new session's goal, like /goal <text> in it (shows on the switcher row and in the transcript, and the idle goal reminder sees it)")
        .argument("[prompt...]", "first message for the new session, after any options (a dash word inside it is text); put -- before one that starts with -");
    },
    // flags are not completed in general; these values are worth it
    complete: async (typed, src) => {
      // past the first prompt word a flag is prompt text (passThroughOptions above), so there is no value to complete
      if (!inOptions(typed, ["-n", "--name", "-m", "--model", "-C", "--cwd", "-a", "--agent", "--permissions"])) {
        return [];
      }
      const agents = agentCompletions(typed, src.agents());
      if (agents.length > 0) {
        return agents;
      }
      // --permissions has no short form: the "short" pattern is the long one again
      const presetAt = flagValueAt(typed, "-permissions", "permissions");
      if (presetAt && src.presets) {
        const { presets } = await src.presets();
        return presets.filter((p) => p.name.toLowerCase().startsWith(presetAt.prefix.toLowerCase())).map((p) => `${presetAt.head}${p.name}`);
      }
      return modelFlagCompletions(typed, await src.models());
    },
  },
  {
    name: "init",
    description: "start a new session that surveys the project and writes an AGENTS.md",
    help: "Starts a new session and opens it with the /init prompt already sent: the agent surveys the project and writes AGENTS.md (or updates the one that exists, folding in CLAUDE.md and other agent-instruction files). It runs in the directory toriel was started from unless -C says otherwise. Inside a session, /init sends the same prompt to that session instead.\n\nExamples:\n  /init\n  /init -C ~/projects/mealie",
    build: (cmd) => {
      cmd
        .option("-n, --name <name>", "name for the new session (default: init <directory>)")
        .option("-C, --cwd <dir>", "directory to initialize (default: where toriel was started)");
    },
  },
  { name: "agents", description: "list the agent profiles (/new --agent <name> starts one) and any problems loading them",
    help: "Agent profiles are markdown files (agents/ in the toriel repo, ~/.config/toriel/agents/, <project>/.toriel/agents/). A broken file is listed under Problems and the rest still load. Format: agents/README.md." },
  {
    name: "schedules",
    description: "list every scheduled prompt in every session, with its next run",
    help: "Shows all schedules (id, session, what it does, next real run, runs so far, expiry, prompt). Paused ones and delivery failures are marked. Inside a session the same command lists just that session's, and /in /at /every /loop /cron create them there.\nManage with /cancel, /pause and /resume (any id; a name works when it is unique).",
  },
  { name: "cancel", description: "remove a scheduled prompt by id or name, or all of them (--all)",
    help: "Removes a schedule by id (see /schedules). A name works when only one schedule has it. --all removes every schedule in every session.\n\nExamples:\n  /cancel 3\n  /cancel --all", build: refArgument("cancel") },
  { name: "pause", description: "pause a scheduled prompt without removing it",
    help: "A paused schedule keeps its settings but does not run; /resume picks up from the next slot.\n\nExample: /pause 3", build: refArgument("pause") },
  { name: "resume", description: "resume a paused scheduled prompt",
    help: "Resumes a paused schedule at its next slot. Also clears one that paused itself after failing to deliver.\n\nExample: /resume 3", build: refArgument("resume") },
  permissionsSpec("all"),
  goalSpec("switcher"),
  macrosSpec,
  doctorSpec,
  diffSpec("switcher"),
  { name: "stop", needsSession: true, description: "stop the highlighted session's process (file kept; respawns on next prompt)",
    help: "Stops the highlighted session's pi process but keeps its file; the next message (or /reload, /model, !command) starts it again. Use it to free memory or MCP servers." },
  {
    name: "delete", needsSession: true,
    description: "move the highlighted session to trash (asks twice; stops it if running)",
    help: "Moves the session file to toriel's trash; /restore brings it back. Without -y you press ctrl-x (or enter the command) a second time to confirm. A running session is stopped first. Sessions nested under it stay.",
    build: (cmd) => {
      cmd.option("-y, --yes", "skip the confirmation");
    },
  },
  {
    name: "cd",
    description: "change the directory new sessions start in",
    help: "With no argument shows the directory /new, /init and a typed message start sessions in. With one, sets it for as long as this toriel window is open (a session started with -C ignores it). It does not touch any existing session: open one and use /cd there to move that session.\n\nExamples:\n  /cd\n  /cd ~/projects/mealie",
    complete: (typed) => dirCompletions(typed),
    build: (cmd) => {
      cmd.argument("[dir...]", "directory (relative to the current default; ~ is your home)");
    },
  },
  { name: "rename", needsSession: true, description: "rename the highlighted session",
    help: "Names the highlighted session. Names are kept unique: a taken name gets ' #2'. With no name the current one is put in the box to edit.", build: nameArgument("edit the current name") },
  {
    name: "group", needsSession: true,
    description: "move the highlighted session to a group",
    help: "Groups are the headers in the list. The group is created if it does not exist; with no name the current group is put in the box. Tab completes existing groups. shift+up/down also moves a session between groups.",
    complete: (typed, src) => matching(src.groups(), typed),
    build: (cmd) => {
      cmd.argument("[group...]", "group name, created if new (leave out to edit)");
    },
  },
  {
    name: "park", needsSession: true,
    description: "park the highlighted session: oldest colour until reused, idle one stopped, top-level filed under the park group (the archiveGroup setting; \"Archive\" by default)",
    help: "Parking is a marker, not a state: the session is drawn in the oldest colour until you use it again, and using it again unparks it (the session stays in the park group). Parking also stops an idle session and moves a top-level session to the bottom of the park group (the archiveGroup setting names it, \"Archive\" by default; created if missing); a parked subagent stays hidden under its parent (/filter shows it) and keeps its group. -u only clears the marker.",
    build: (cmd) => {
      cmd.option("-u, --undo", "unpark it");
    },
  },
  { name: "detach", needsSession: true, description: "cut the highlighted subagent loose from the agent that started it (it becomes a top-level session)",
    help: "Removes the parent link of a session an agent started, in both directions, so it becomes an ordinary top-level session. Does nothing for sessions without such a link (copies made with /fork or /adopt are never nested)." },
  { name: "ungroup", needsSession: true, description: "take the highlighted session out of its group",
    help: "Takes the session out of its group (it goes to the ungrouped list at the top)." },
  {
    name: "summarize",
    description: "write a one-line summary of the highlighted session into the Summary column",
    help: "Asks a small model for a one-line summary of the transcript and stores it for the Summary column. The model defaults to summaryModel in the toriel settings, else litellm/local-model. toriel also refreshes summaries by itself while it is open.\n\nExamples:\n  /summarize\n  /summarize --all -c 1500 -m litellm/local-model",
    build: (cmd) => {
      cmd
        .option("-m, --model <model>", "model to summarize with, provider/id (default: summaryModel in settings, else litellm/local-model)")
        .option("-c, --chars <n>", "most transcript characters to send (default 2500; smaller suits small models)", Number)
        .option("--all", "summarize every session that has no summary or a stale one, one after another");
    },
  },
  {
    name: "comment", needsSession: true,
    textAfter: 0,
    description: "keep a note to yourself about the highlighted session (hidden, but found by the filter)",
    help: "Stores a longer note about why the session exists and where it stands. It is not drawn in the list; /filter and ctrl-f search it. With no text the current comment is put in the box to edit; /comment -c removes it.\n\nExamples:\n  /comment waiting on the vendor, retry the import after friday\n  /comment -c",
    build: (cmd) => {
      cmd.option("-c, --clear", "remove the comment").argument("[text...]", "the note (leave out to edit the current one)");
    },
  },
  {
    name: "filter",
    description: "show only matching sessions until cleared (no text clears; ctrl-f filters as you type)",
    help: "Narrows the list until cleared; folds are ignored while a filter is on, and parked subagents show again. Run /filter with no text, or press esc, to clear.\n\nExamples:\n  /filter mealie\n  /filter -r \"mealie|freecad\"",
    build: (cmd) => {
      cmd
        .option("-r, --regex", "treat the text as one case-insensitive regular expression")
        .argument("[text...]", "every word must appear in the name, summary, group, model or directory");
    },
  },
  {
    name: "external",
    description: "show or hide sessions toriel never ran (plain pi, other instances)",
    help: "The list hides session files toriel has never run a child on (sessions from plain pi or another toriel instance), unless they are in a group or open right now. /external show lists them; /external hide hides them again; with no word it flips the current state. The change lasts until toriel exits; set showExternalSessions in the settings file to change the default. /adopt on a visible one makes it an ordinary session.\n\nExamples:\n  /external show\n  /external hide",
    build: (cmd) => {
      cmd.argument("[show|hide]", "show or hide them (leave out to flip)");
    },
  },
  {
    name: "feedback",
    textAfter: 0,
    description: "record a note about a harness or extension problem, with a bundle (session copy, logs, state) for later investigation",
    help: "Saves a note to toriel's feedback log, with a bundle folder next to it: a full copy of this session, the logs around the note, the permission rules and decisions, the doctor report and the state of the session (auto mode, scope, sandbox, grants). Nothing leaves this machine. -l lists recent notes and their bundles.\n\nExample: /feedback -c tool-quirk the grep tool ignored my path",
    build: (cmd) => {
      cmd
        .option("-c, --category <name>", "short tag, e.g. tool-quirk, ui, extension")
        .option("-l, --list", "show the recent notes instead of adding one")
        .argument("[text...]", "what went wrong");
    },
  },
  { name: "adopt", needsSession: true, description: "fork an external session into toriel",
    help: "Forks a session that is open in a plain pi process into toriel (pi keeps its own copy). The fork is an ordinary session. Needs the session to have been saved by pi at least once." },
  {
    name: "restore",
    description: "bring back a deleted session from the trash (pick from a list)",
    help: "Lists sessions in the trash (name, age, size, directory). Type words to narrow the list; if one matches it is restored directly, with its group and summary.",
    build: (cmd) => {
      cmd.argument("[query...]", "words that narrow the list; a single match is restored straight away");
    },
  },
  { name: "kill-daemon", description: "stop the daemon and every session it owns",
    help: "Stops the daemon and every pi session it runs, ending any work in progress. Sessions can be resumed afterwards: their files are kept. Use /exit to leave toriel without stopping anything." },
  {
    name: "mouse",
    description: "show or set toriel's mouse handling: on, off or toggle (off: the terminal does select, copy and middle-click paste)",
    help: "With no argument says whether toriel has the mouse. Off hands the mouse back to the terminal: native select, copy and middle-click paste (also over ssh, where toriel cannot read your clipboard), at the cost of toriel's clicks (switcher rows, double-click on blocks), its own selection highlight and, in some terminals, wheel scrolling. On restores it. Not remembered across restarts. For one click only, hold shift instead.\n\nExamples:\n  /mouse\n  /mouse off\n  /mouse on\n  /mouse toggle",
    complete: (typed) => ["on", "off", "toggle"].filter((w) => w.startsWith(typed.trim().toLowerCase())),
    build: (cmd) => {
      cmd.argument("[state]", "on, off or toggle; leave out to show the current state");
    },
  },
  {
    name: "tip",
    description: "show a tip about something toriel can do",
    help: "Shows one tip on the status line: a command, an option, a key, a setting or an agent profile you may have forgotten. Tips do not repeat until every one has been shown. One also appears when toriel starts (the `tips` setting turns that off). The tips come from toriel's own command list, settings and README, plus a batch the cheap lane (agentLanes.cheap) writes now and then in the background; a model tip that names a command toriel does not have is dropped.\n\nExample: /tip",
  },
  { name: "help", description: "list commands",
    help: "Lists toriel's own commands. <command> --help describes one. Anything else typed with a leading / goes to pi (skills, prompt templates, extension commands)." },
  { name: "exit", description: "leave toriel (sessions keep running)",
    help: "Closes toriel only. The daemon and every running session keep going; start toriel again to reattach." },
  { name: "quit", description: "leave toriel (sessions keep running)",
    help: "Same as /exit: closes toriel only; the daemon and every running session keep going." },
] as const satisfies readonly CommandSpec[];

export type SwitcherCommandName = (typeof SWITCHER_COMMANDS)[number]["name"];

/** Handled by toriel inside a session; everything else goes to pi. */
export const SESSION_COMMANDS = [
  {
    name: "btw",
    textAfter: 0,
    description: "ask a side question about this session; the answer pops up and the session never sees it",
    help: "Asks a copy of this session (it has read the whole conversation but has no tools) one question in the background, so you can keep working. The answer opens in a panel: c copies it, s saves it to a file, any other key closes. Nothing is added to the session and its own model is not interrupted. Uses the session's model unless -m is given.\n\nExamples:\n  /btw why did you choose sqlite over a json file?\n  /btw -m litellm/local-model what is left to do?",
    build: (cmd) => {
      cmd
        .option("-m, --model <model>", "model to ask, provider/id (default: this session's model)")
        .argument("<question...>", "the question");
    },
  },
  {
    name: "performance",
    description: "one-off analysis of this session's transcript: what is bloating it and how to run it cheaper",
    help: "Runs a throwaway analysis over a copy of this session's transcript (no tools; the session never sees it and a sleeping session stays asleep) and reports concrete suggestions: what is bloating context and where it grew, compaction timing, missed skill/agent/MCP opportunities, repetitive shell commands (skill or script candidates), user corrections (memory candidates), model fit (a big model doing small work) and permission-prompt friction. The whole transcript is profiled mechanically first (tool calls, token use, repeats, gaps), and that stats block joins the prompt; only a 262144-byte tail excerpt of the most recent whole lines (huge entries clipped with a marker) is sent as raw context, and the prompt is told what was omitted. The report opens in a panel: c copies it, s saves it to a file under ~/.local/share/toriel/performance/, any other key closes. Uses the session's model unless -m is given. Takes up to 5 minutes, then it is killed and the failure is reported.\n\nExamples:\n  /performance\n  /performance -m anthropic/claude-opus-4-1",
    build: (cmd) => {
      cmd.option("-m, --model <model>", "model to analyze with, provider/id (default: this session's model)");
    },
  },
  {
    name: "comment",
    textAfter: 0,
    description: "keep a note to yourself about this session (hidden, but found by the switcher filter)",
    help: "Stores a longer note about why the session exists and where it stands. It is not drawn in the list; the switcher's /filter and ctrl-f search it. With no text the current comment is shown; /comment -c removes it.\n\nExamples:\n  /comment waiting on the vendor, retry the import after friday\n  /comment -c",
    build: (cmd) => {
      cmd.option("-c, --clear", "remove the comment").argument("[text...]", "the note (leave out to show the current one)");
    },
  },
  macrosSpec,
  {
    name: "info",
    description: "print this session as a copy/pasteable markdown card: file, ids, model, context, settings, MCP server names",
    help: "Shows what toriel knows about this session as a markdown block you can hand to another agent working on it: the session file's path, toriel's session id, the pi session UUID, the name and first message, model, provider, thinking level, context usage, directory, agent profile, plan and auto mode, permission grants, and the MCP server names (names only - never their tokens or headers). It only reads the daemon's session list and mcp.yaml, so a sleeping session stays asleep; the card says the values are the last known state and may be stale. In the panel: c copies it, s saves it to a file under ~/.local/share/toriel/info/.\n\nExample:\n  /info",
  },
  {
    name: "mouse",
    description: "show or set toriel's mouse handling: on, off or toggle (off: the terminal does select, copy and middle-click paste)",
    help: "With no argument says whether toriel has the mouse. Off hands the mouse back to the terminal: native select, copy and middle-click paste (also over ssh, where toriel cannot read your clipboard), at the cost of toriel's clicks (switcher rows, double-click on blocks), its own selection highlight and, in some terminals, wheel scrolling. On restores it. Not remembered across restarts. For one click only, hold shift instead.\n\nExamples:\n  /mouse\n  /mouse off\n  /mouse on\n  /mouse toggle",
    complete: (typed) => ["on", "off", "toggle"].filter((w) => w.startsWith(typed.trim().toLowerCase())),
    build: (cmd) => {
      cmd.argument("[state]", "on, off or toggle; leave out to show the current state");
    },
  },
  { name: "exit", description: "leave toriel (sessions keep running)",
    help: "Closes toriel only. The daemon and every running session keep going; start toriel again to reattach." },
  { name: "quit", description: "back to the session list",
    help: "Goes back to the list without stopping this session (use /park to also stop it)." },
  {
    name: "publish",
    description: "show this session in chat (a channel of its own); on a published session, show where it is",
    help: "Publishes the session to the chat bridge: it gets a channel, the transcript follows there, and you can answer its questions and reply from chat. Nothing is published unless you ask, and chat cannot publish. On a session that is already published it publishes nothing and reports where it shows: the chat server, the channel, and whether the bridge is connected or what is wrong. /unpublish closes the channel and stops, and it stays off until you run /publish again; /delete stops it for good; /park closes the channel too, but a session that was published when parked is published again when it is used again (or by /park -u). Only sets a flag: a sleeping session is not woken. Takes effect once the chat bridge is configured and running.\n\nExamples:\n  /publish",
  },
  {
    name: "unpublish",
    description: "stop showing this session in chat (its channel is closed)",
    help: "Stops publishing the session: the bridge closes its channel (the messages stay in the archived channel) and the session stays unpublished until you run /publish again. A session that was not published is left as it is. Only sets a flag: a sleeping session is not woken.\n\nExamples:\n  /unpublish",
  },
  {
    name: "park",
    description: "park this session (oldest colour in the switcher until used again), stop it if idle, file it under the park group, and go back to the list",
    help: "Marks the session parked (oldest colour in the list; hidden if it is a subagent), stops it if it is idle, and goes back to the list. A top-level session also moves to the bottom of the park group (the archiveGroup setting names it, \"Archive\" by default; created if missing) and stays there; a subagent only hides under its parent. Using it again unparks it.",
  },
  {
    name: "tip",
    description: "show a tip about something toriel can do",
    help: "Shows one tip on the status line: a command, an option, a key, a setting or an agent profile you may have forgotten. Tips do not repeat until every one has been shown. One also appears when toriel starts (the `tips` setting turns that off). The tips come from toriel's own command list, settings and README, plus a batch the cheap lane (agentLanes.cheap) writes now and then in the background; a model tip that names a command toriel does not have is dropped.\n\nExample: /tip",
  },
  {
    name: "help",
    description: "list toriel's commands for a session",
    help: "<command> --help describes one. A /name that is not a toriel command goes to pi when pi has such a command (skills, prompt templates, extension commands); an unknown one is refused with a suggestion, and nothing is sent. A line that starts with a path (/tmp/x) is ordinary text.",
  },
  {
    name: "in",
    description: "send a prompt to this session once, after a delay (/in 90m check the build)",
    help: `Runs the prompt once, after the delay: 90m, 2h, 1h30m, "45 minutes".\n\nExamples:\n  /in 90m check whether the migration finished\n  /in 10m --name nudge remind me to push${SCHEDULE_NOTE}`,
    build: (cmd) => {
      scheduleFlags({ max: false })(cmd);
      cmd.argument("<delay>", "how long to wait, e.g. 90m").argument("<prompt...>", "what to send");
    },
  },
  {
    name: "at",
    description: "send a prompt to this session once, at a clock time (/at 14:30 ..., /at tomorrow 9am ...)",
    help: `Runs the prompt once at a local clock time: 14:30, 9am, noon, midnight, optionally with a day (today, tomorrow, mon..sun, or 2026-12-25). A time that already passed today means tomorrow, and it says so. A bare "5" is refused as ambiguous: write 5pm or 17:00.\n\nExamples:\n  /at 17:00 summarize what changed today\n  /at tomorrow 9am look at the failing CI run\n  /at fri 16:30 --name wrapup write the weekly notes${SCHEDULE_NOTE}`,
    build: (cmd) => {
      scheduleFlags({ max: false })(cmd);
      cmd.argument("<time>", "clock time, optionally after a day: 14:30, tomorrow 9am").argument("<prompt...>", "what to send");
    },
  },
  {
    name: "every",
    description: "send a prompt to this session repeatedly (/every 30m ..., /every weekday 9am ...)",
    help: `Repeats the prompt on a fixed cadence counted from now: every 30m, 2h, hour. Or at a time of day: day, weekday, weekend or a weekday name, then a time. The first run is one period away (use /fire to run it now). A run that cannot start because the session is busy is skipped, never stacked. For cron syntax use /cron.\n\nExamples:\n  /every 30m check whether the build is green\n  /every weekday 9am summarize overnight changes\n  /every 2h --max 6 --name poll see if the deploy finished\n  /every 5m --until "test -f dist/app.js" the build exists, run the smoke tests (checks cost no tokens)${SCHEDULE_NOTE}`,
    build: (cmd) => {
      scheduleFlags({ max: true })(cmd);
      cmd.argument("<interval>", "30m, 2h, hour, or a day and time: weekday 9am").argument("<prompt...>", "what to send");
    },
  },
  {
    name: "loop",
    description: "run a prompt now and again after each run finishes (/loop 5m ...)",
    help: `Runs the prompt right away, then again once the gap has passed after each run finishes, so runs never overlap. With no gap the agent paces itself: after each run it decides when to look again (it is told how to schedule the next one with toriel_schedule_create, and the loop ends when it does not). --until/--while need a gap.\n\nExamples:\n  /loop 5m check the deploy and report when it is done\n  /loop keep fixing the failing tests; tell me when they pass${SCHEDULE_NOTE}`,
    build: (cmd) => {
      scheduleFlags({ max: true })(cmd);
      cmd.argument("[gap-and-prompt...]", "an optional pause between runs (5m), then what to run; with no gap the agent chooses");
    },
  },
  {
    name: "cron",
    description: "send a prompt on a cron schedule (/cron \"0 9 * * 1-5\" ...)",
    help: `Five fields (minute hour day-of-month month day-of-week) in local time, quoted or not. The next run time it prints is the real one.\n\nExamples:\n  /cron "*/15 * * * *" check the queue\n  /cron 0 9 * * 1-5 morning summary${SCHEDULE_NOTE}`,
    build: (cmd) => {
      scheduleFlags({ max: true })(cmd);
      cmd.argument("<expression>", 'five cron fields, quoted: "0 9 * * 1-5"').argument("<prompt...>", "what to send");
    },
  },
  {
    name: "watch",
    textAfter: 1,
    description: "send a prompt to this session when a file or directory changes (/watch notes/review.md ...)",
    help: `Runs the prompt when the file is created or written, or when anything directly inside the directory changes (not its subdirectories). It is a schedule whose trigger is a file change instead of a time, so everything under /schedules applies: it waits until the session is idle and never interrupts a turn or a permission prompt, wakes a stopped session, counts against the daily run limit, and ends after 7 days unless --expires says otherwise. /schedules lists it, /pause, /resume and /cancel work on it.\n\nA relative path is relative to the session's directory; ~ works; the file need not exist yet but its directory must. One save is one prompt: it fires after --cooldown (default 2s) of quiet, and only once a minute even for a file that never stops changing. The prompt arrives with a first line naming the file; the file's content is not included, the agent reads it.\n\nLive only: changes while the machine sleeps or the daemon is down are not replayed. Anyone who can write the file can steer the session with what it says, as with anything the agent reads; watch paths you trust.\n\nExamples:\n  /watch /tmp/permissions.review.md read the review and apply the fixes\n  /watch --once build/report.txt summarize the report\n  /watch --on any notes/ tell me what changed in notes\n  /watch --cooldown 10s --name logs logs/app.log look for new errors${SCHEDULE_NOTE.replace("Recurring schedules end after 7 days unless --expires says otherwise. ", "")}`,
    build: (cmd) => {
      cmd
        .argument("<path>", "the file or directory to watch (relative to the session's directory, or ~/..)")
        .argument("<prompt...>", "what to send when it changes")
        .option("-n, --name <name>", "a name to cancel it by (unique in the session)")
        .option("--once", "stop after the first time it fires")
        .option("--on <events>", '"write" (default): created or modified; "any": also deleted or renamed away')
        .option("--cooldown <time>", "wait this long after the last change before firing, e.g. 5s (default 2s; between 1s and 10m)")
        .option("--expires <after>", 'end after this long, e.g. 3d or 12h, or "never" (default: 7d)');
    },
  },
  {
    name: "tasks",
    description: "show the agent's task list for this session",
    help: "Lists the tasks the agent is keeping for what it is working on (it also shows above the editor, the task under way in the accent colour). Nothing here can change the list: the agent owns it, and it follows the conversation, so a rewind or a fork shows the list as it was then.\n\nExample: /tasks",
  },
  {
    name: "schedules",
    description: "list this session's scheduled prompts with their next run",
    help: "Shows each schedule: id, what it does, the next real run time, how many runs so far, when it expires, and the prompt. Paused ones and failures are marked. In the switcher it lists every session's schedules.\n\nExamples:\n  /schedules\n  /schedules --all       (every session's)\nManage them with /cancel, /pause, /resume and /fire.",
    build: (cmd) => {
      cmd.option("-a, --all", "every session's schedules, not just this one's");
    },
  },
  { name: "cancel", description: "remove a scheduled prompt (/cancel 3, /cancel nightly, /cancel --all)",
    help: "Removes a schedule by id or name. --all removes every schedule of this session. Deleting a session removes its schedules too.\n\nExamples:\n  /cancel 3\n  /cancel poll\n  /cancel --all", build: refArgument("cancel") },
  { name: "pause", description: "pause a scheduled prompt without removing it",
    help: "A paused schedule keeps its settings but does not run; /resume picks up from the next slot.\n\nExample: /pause 3", build: refArgument("pause") },
  { name: "resume", description: "resume a paused scheduled prompt",
    help: "Resumes a paused schedule at its next slot (a one-shot whose time passed while paused runs now). Also clears a schedule that paused itself after failing to deliver.\n\nExample: /resume 3", build: refArgument("resume") },
  {
    name: "fire",
    description: "run a scheduled prompt now, without changing its schedule",
    help: "Sends the schedule's prompt immediately and counts it as a run; the next scheduled run is unchanged. Refused while the session is busy.\n\nExample: /fire 3",
    build: (cmd) => {
      cmd.argument("<schedule>", "id (3 or #3) or name");
    },
  },
  permissionsSpec("session"),
  goalSpec("session"),
  doctorSpec,
  diffSpec("session"),
  { name: "abort", description: "interrupt the running agent",
    help: "Interrupts the agent's current turn, like esc. Messages still queued come back into the box." },
  { name: "background", description: "move the command the agent is waiting for to the background",
    help: "Moves the subagent(s) the agent is waiting for to the background, or when there are none the bash command(s) it is running right now, like ctrl-b while the agent works. A subagent keeps running and its result arrives as a message; the first press moves subagents, the next one commands. A subagent still waiting for a free slot moves too: its toriel_agent call answers at once with its #q ref, and the spawn starts when a slot frees, its result arriving as a message. The agent gets the output so far, carries on, and is told when the job exits; ask the agent to list, read or stop it (its toriel_job tool). Says so when nothing is running. A ! command of yours cannot be moved (esc stops it)." },
  {
    name: "auto",
    description: "auto mode: allow this session's permission prompts without asking, except the sketchy ones (shift+tab cycles normal, auto, plan)",
    help: "Switches auto mode for this session. While it is on, permission prompts (bash, edits, MCP calls, ...) are answered \"Yes\" for you, so a long stretch of agent work does not stop at every step; each answer is noted under the tool call it allowed. Grants you made still win first, and so do your own `ask` rules (a rule with a specific pattern in your permission config keeps asking; only the catch-all default is answered), and `deny` rules stay denied.\n\nSome prompts ALWAYS ask: the permission grants file and pi's own configuration, credential and secret files (ssh keys, .env, auth.json, ...), writes outside the session's directory, destructive commands (rm outside the tree, dd, mkfs, ...), pushes and publishes (git push, gh release, npm publish, ...), privilege escalation (sudo) and code piped from the network. The check reads the text of the command, so it is a convenience and not a boundary: a command can hide what it does. Directory-scoped sessions with the sandbox on are the real boundary.\n\nNothing is stored: a daemon restart ends it. The status line shows AUTO MODE while it is on.\n\nWith no argument it toggles. shift+tab is the mode key: it cycles normal, auto, plan and back to normal (plan mode switches auto mode off, and the other way round). A duration makes it end by itself (at most 24h).\n\nExamples:\n  /auto            toggle\n  /auto on 2h      on for two hours\n  /auto off        off\n  /auto status     say whether it is on",
    complete: async (typed) => matching(["on", "off", "status"], typed),
    build: (cmd) => {
      cmd.argument("[on|off|status|duration...]", "on, off or status, optionally followed by how long it lasts (2h)");
    },
  },
  {
    name: "plan",
    description: "plan mode: the agent can only look until you approve its plan",
    help: "Switches plan mode for this session. While it is on the agent can read, search and run read-only commands, but it cannot write or edit files, and any tool that might change something is refused; commands run with the whole filesystem read-only (needs bubblewrap, which the sandbox uses). It explores, then shows you a plan: you approve it (plan mode ends and it starts), ask for changes, or reject it. The agent may also ask for plan mode itself before a large change.\n\nIt is a guardrail for an agent that follows instructions, not a boundary against one that does not: your permission rules and the sandbox are the boundaries. MCP tools are refused unless the server is marked `readOnly: true` in mcp.yaml. The status line shows PLAN MODE while it is on, and it survives a restart.\n\nWith no argument it toggles.\n\nExamples:\n  /plan            toggle\n  /plan on         look and plan first\n  /plan off        end it without a plan\n  /plan status     say whether it is on",
    complete: async (typed) => matching(["on", "off", "status"], typed),
    build: (cmd) => {
      cmd.argument("[on|off|status]", "on, off or status; nothing toggles");
    },
  },
  {
    name: "deny-after",
    description: "deny a permission prompt nobody answers within a time (off by default)",
    help: "Makes this session deny a permission prompt that has waited that long with no answer, instead of waiting for ever. The agent is told the action was refused, and a note under the tool call says it was automatic and how long it waited. Meant for sessions nobody is watching (a long run you walk away from, scheduled prompts); it is off unless you set it, so a prompt you are slow to answer is never lost by default.\n\nThe permissionDenyAfter setting turns it on for every session; this command overrides it for one (the answer is kept until the daemon restarts). Between 10 seconds and 24 hours.\n\nExamples:\n  /deny-after 10m   deny prompts that wait 10 minutes\n  /deny-after off   wait for ever, whatever the setting says\n  /deny-after default   follow the setting again\n  /deny-after status",
    complete: async (typed) => matching(["off", "default", "status"], typed),
    build: (cmd) => {
      cmd.argument("<10m|off|default|status>", "how long a prompt may wait (10m), off, default or status");
    },
  },
  { name: "detach", description: "cut this subagent loose from the agent that started it (no more banner or nesting)",
    help: "Removes the parent link of this session when an agent started it, so it stops being nested and the banner goes. Does nothing for copies made with /fork or /adopt, which are never nested." },
  { name: "parent", description: "jump to the agent that started this subagent",
    help: "Opens the agent that started this subagent. Says so when this session was not started by an agent." },
  { name: "name", description: "rename this session",
    help: "Shows the session's name and id when called with no name; with a name it renames the session (kept unique: a taken name gets ' #2').\n\nExample: /name Mealie import", build: nameArgument("show the current name") },
  { name: "rename", description: "rename this session (same as /name)",
    help: "Same as /name: renames this session (kept unique: a taken name gets ' #2'); with no name it shows the current name and id.", build: nameArgument("show the current name") },
  {
    name: "cd",
    description: "move this session to another directory",
    help: "With no argument shows the session's directory. With one, moves the session there: pi is restarted on the same conversation in the new directory, so tools, !commands, relative paths and project files (AGENTS.md, skills, settings) all come from it from the next message on. The conversation so far is kept as it is, and the agent is not told; say so in your next message if it matters. Refused while the agent is working (abort it first), and for a session with no messages yet (start it in the right place with /new -C instead).\n\nExamples:\n  /cd\n  /cd ~/projects/mealie\n  /cd ../other-repo",
    complete: (typed) => dirCompletions(typed),
    build: (cmd) => {
      cmd.argument("[dir...]", "directory (relative to the session's current one; ~ is your home)");
    },
  },
  { name: "reload", description: "restart pi on this session to pick up new extensions and settings",
    help: "Restarts pi on this session's file so new extensions, skills, prompt templates and settings are read. Refused while the agent is working (abort it first). A sleeping session is simply started (which loads everything fresh)." },
  {
    name: "model",
    description: "pick a model from a list, or switch to the one matching the words given",
    help: "With no words opens a picker; with words switches to the one model whose provider/id contains all of them (an error lists the candidates if several do). The session's own model is kept across restarts.\n\nExamples:\n  /model\n  /model -l\n  /model glm flash",
    complete: async (typed, src) => matching(await src.models(), typed),
    build: (cmd) => {
      cmd.option("-l, --list", "just show every available model, without the picker").argument("[query...]", "words that must all appear in provider/model (leave out to pick from a list)");
    },
  },
  {
    name: "think",
    description: "pick the model's thinking level from a list, or set the one given (tab completes)",
    help: "With no level opens a picker of the levels this model supports; with a level switches to it - an unambiguous prefix works (an error lists the candidates if several match). Levels come from pi over RPC, so they follow the session's model.\n\nExamples:\n  /think\n  /think -l\n  /think high",
    complete: async (typed, src) => matching(await src.thinkingLevels(), typed),
    build: (cmd) => {
      cmd.option("-l, --list", "just show the current level and the available ones, without the picker").argument("[level]", "thinking level to set; leave out to pick from a list");
    },
  },
  {
    name: "mcp",
    description: "list the MCP servers and their states, troubleshoot, add or remove one, or reconnect / sign in to / sign out of one, or have the agent write a skill for one (tab completes names)",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: ${VAR} is pi's own syntax for a header value
    help: "Actions:\n  list                  every MCP server with its state and its skill on one line (the skill is a skills/ dir or SKILL.md naming the server in the pi agent dir; \"no matching skill (/mcp explore <server>)\" otherwise)\n  status [server]       troubleshoot: each server's state and error text, how it is configured (secrets hidden), whether its command is installed or its URL answers, and what to try. Checks every server that is not connected, or the one named\n  explore [server]      with a name: the agent introspects that server (every tool with its full parameter schema, resources) and writes a short pi-format skill for it (what the server is for, the common tasks, gotchas, and the one tool_search call that loads the usual tools; ticket 306): SKILL.md in a subdirectory of the pi agent dir's skills/ (updates one if it already exists); says so instead when the server is not a configured mcp.yaml server, or is not connected (then it suggests /mcp reconnect). Bare: re-explores the stale skills of all configured, connected servers at once - a skill is stale when the server's tools changed after the explore that wrote it, or the last explore is 30 days or more old; servers that are not connected are skipped with a /mcp reconnect hint\n  add <name> <target>   write a server into toriel's mcp.yaml and reload; <target> is a URL or a command with its arguments. For a URL server that wants a bearer token: --token asks for it (typed or pasted, shown as dots, kept in mcp.yaml, which only you can read), --bearer-env VAR sends Authorization: Bearer <VAR>, and --header NAME=VALUE sets any header (the value may be ${VAR} or !command)\n  token <server>        set the bearer token of a URL server in mcp.yaml: asks for it, or with --bearer-env VAR reads it from that environment variable when a session starts. Servers with an Authorization header skip OAuth sign-in\n  remove <server>       take a server out of toriel's mcp.yaml and reload (its saved sign-in is kept; other open sessions keep it until reloaded)\n  reconnect [server]    reconnect a server (tab completes names; leave out to pick)\n  login / logout [server]   OAuth sign in or out\nAll enabled servers connect when a session starts; a new server needs this session reloaded (add does that).\n\nExamples:\n  /mcp\n  /mcp add docs https://example.com/mcp\n  /mcp add mealie -- podman run -i --rm ghcr.io/example/mealie-mcp\n  /mcp add work-docs https://docs.example.com/mcp --token\n  /mcp add work-docs https://docs.example.com/mcp --bearer-env DOCS_TOKEN\n  /mcp token work-docs\n  /mcp status\n  /mcp status freecad\n  /mcp explore freecad\n  /mcp explore\n  /mcp remove docs\n  /mcp reconnect freecad",
    complete: async (typed, src) => mcpCompletions(typed, await src.mcpServers()),
    build: (cmd) => {
      cmd
        .argument("[action]", "list (default), status, explore, add, remove, token, reconnect, login or logout")
        .argument("[server]", "which server (for add, the name to give it); leave out to be asked for reconnect / login / logout (status: all); remove needs it (explore without one re-explores every stale skill at once)")
        .argument("[target...]", "for add: a URL, or a command and its arguments; put -- before arguments that start with -")
        .option("--token", "add / token: ask for a bearer token (typed or pasted, shown as dots) and keep it in mcp.yaml")
        .option("--bearer-env <var>", "add / token: send Authorization: Bearer <that environment variable> (read when a session starts; the secret is not written to mcp.yaml)")
        // biome-ignore lint/suspicious/noTemplateCurlyInString: ${VAR} is pi's own syntax for a header value
        .option("--header <name=value>", "add: an HTTP header for a URL server; the value may be ${VAR} or !command (repeat for several)", (v: string, prev: string[] = []) => [...prev, v]);
    },
  },
  {
    name: "provider",
    description: "list the model providers pi knows, add an OpenAI-compatible endpoint (asks for its key, fetches its models), or remove one",
    help: "Providers are pi's: the `providers` of ~/.pi/agent/models.json. This edits that file for you (the original is kept as models.json.bak-<time>, and it stays owner-only), then reloads this session so its /model list shows the change. Other open sessions pick it up when reloaded.\n\nActions:\n  list                       every provider in models.json with its URL, how its key is held (typed in, environment variable or command) and how many models it has. The keys themselves are never shown\n  add <name> <base-url>      add an endpoint. Asks for its API key (typed or pasted, shown as dots, kept in models.json), then asks the endpoint what it serves (GET <base-url>/models) and writes those models. --key-env VAR reads the key from an environment variable instead (written as $VAR, so the secret is not in the file; the variable has to be in the environment the daemon was started from, so `toriel kill-server` after exporting it), --no-key is for an endpoint that takes none, --no-models skips asking, --api picks the API (default openai-completions)\n  remove <name>              take a provider out of models.json (asks first)\n\nA name containing litellm or bifrost marks the endpoint as that kind of gateway, and /doctor then compares its model numbers (context window, output limit, cost) with what the gateway says.\n\nExamples:\n  /provider list\n  /provider add home-ollama http://server2:11434/v1 --no-key\n  /provider add my-litellm https://litellm.example.com/v1\n  /provider add work-bifrost https://bifrost.example.com/openai --key-env BIFROST_KEY\n  /provider remove home-ollama",
    build: (cmd) => {
      cmd
        .argument("[action]", "list (default), add or remove")
        .argument("[name]", "the provider's name (add: the name to give it)")
        .argument("[base-url]", "add: the endpoint's base URL, e.g. https://host/v1")
        .option("--key-env <var>", "add: read the API key from this environment variable instead of asking")
        .option("--no-key", "add: the endpoint takes no key")
        .option("--no-models", "add: do not ask the endpoint for its models")
        .option("--api <api>", "add: openai-completions (default), openai-responses, anthropic-messages or google-generative-ai");
    },
  },
  {
    name: "login",
    description: "set the API key of a model provider (asks for it, shown as dots)",
    help: "Stores an API key for a provider in pi's models.json (the original is kept as models.json.bak-<time>) and reloads this session. The key is typed or pasted into a masked prompt: it is not shown, and it does not go into the history, the transcript or the daemon's log. A provider that is not in models.json yet is created as just that key, which is how a built-in provider (anthropic, openai, openrouter, ...) gets one; /provider add adds a whole endpoint. --key-env VAR reads the key from an environment variable instead (the secret then stays out of the file).\n\nThis is for API keys. A provider that signs in with OAuth is not set up here: pi's own login for it is not reachable from toriel.\n\nExamples:\n  /login openrouter\n  /login my-litellm\n  /login openai --key-env OPENAI_API_KEY",
    build: (cmd) => {
      cmd.argument("[provider]", "the provider's name (see /provider list); leave out to list them").option("--key-env <var>", "read the key from this environment variable instead of asking");
    },
  },
  {
    name: "fork",
    description: "continue in a copy of this session, listed right below it",
    textAfter: 0,
    help: "Makes a copy of this session's file and continues in the copy; the original is untouched. The copy knows it is a fork, but is an ordinary session in the list (not nested). With a prompt the copy starts working on it at once.\n\nA session that is busy can be forked too: the copy has everything up to the last finished step (a tool call still running is left out), and the original carries on untouched. The copy stays on the same permission preset as the original (if it works on one) and starts with none of the original's own grants unless you pass --keep-permissions, which copies the ones that are active now (with their expiry times).\n\nExamples:\n  /fork\n  /fork --keep-permissions\n  /fork -n \"Try the other approach\" --no-switch\n  /fork -- -v is the flag I meant",
    build: (cmd) => {
      cmd
        // options only before the prompt (ticket 328), as for /new
        .passThroughOptions()
        .option("-n, --name <name>", "name for the copy (default: a fork mark plus this session's name)")
        .option("--no-switch", "stay in this session instead of entering the copy")
        .option("--keep-permissions", "give the copy this session's active permission grants")
        .argument("[prompt...]", "first message for the copy; put -- before one that starts with -");
    },
  },
  {
    name: "feedback",
    textAfter: 0,
    description: "record a note about a harness or extension problem, with a bundle (session copy, logs, state) for later investigation",
    help: "Saves a note to toriel's feedback log, with a bundle folder next to it: a full copy of this session, the logs around the note, the permission rules and decisions, the doctor report and the state of the session. Nothing leaves this machine. -l lists recent notes and their bundles.\n\nExample: /feedback -c ui the popup covers the input",
    build: (cmd) => {
      cmd
        .option("-c, --category <name>", "short tag, e.g. tool-quirk, ui, extension")
        .option("-l, --list", "show the recent notes instead of adding one")
        .argument("[text...]", "what went wrong");
    },
  },
  {
    name: "why",
    description: "explain the last thinking block in a sentence or two, using the cheap summary model (the session's model is not involved)",
    help: "Asks the cheap summary model (not this session's) to explain the last thinking block in a sentence or two; nothing is added to the conversation.",
    build: (cmd) => {
      cmd.option("-m, --model <model>", "model to explain with (default: the summary model)");
    },
  },
  {
    name: "init",
    description: "have the agent survey the project and write an AGENTS.md (what it is, layout, conventions); updates one that exists and folds in CLAUDE.md and other agent-instruction files",
    help: "Sends the agent a prompt to survey the project and write AGENTS.md, or update the one that exists, folding in CLAUDE.md and other agent-instruction files. The agent does the scanning with its normal tools.",
  },
  {
    name: "continue",
    textAfter: 0,
    description: "carry on after an accidental esc: tells the agent the interruption was a mistake (optional extra instruction)",
    help: "Sends the agent \"That interruption was accidental, please continue where you left off.\" as an ordinary prompt, so it also wakes a stopped session. Any text after the command is added as extra instruction.\n\nExamples:\n  /continue\n  /continue and focus on the tests",
    build: (cmd) => {
      cmd.argument("[instruction...]", "extra instruction added after the standard sentence");
    },
  },
  { name: "clear", description: "wipe this session's conversation and start over (same name and model; old contents go to trash)",
    help: "Empties the conversation but keeps the session, its name and model. The old contents go to trash; esc esc offers to undo it." },
  {
    name: "compact",
    textAfter: 0,
    description: "summarize older context to free up the window",
    help: "Summarizes older context to free up the window. Messages you send meanwhile are held and delivered after. The focus text tells the summary what to keep.\n\nExample: /compact keep the schema decisions and the open questions",
    build: (cmd) => {
      cmd.argument("[focus...]", "what the summary should keep");
    },
  },
] as const satisfies readonly CommandSpec[];

export type SessionCommandName = (typeof SESSION_COMMANDS)[number]["name"];
