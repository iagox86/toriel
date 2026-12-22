# toriel

A daemon-backed controller that hosts multiple live pi sessions in one
terminal. Pick a session from a grouped switcher, keep agents running in the
background, switch between them without aborting anything, and never lose work
to a crashed UI. Think "tmux for pi sessions": the daemon owns the pi
processes, controllers (the terminal UI) come and go.

pi runs one agent per process, and switching sessions inside one pi aborts
the run in flight. toriel keeps each session's pi process in a daemon, so
closing or crashing the UI never touches a running agent.

## Install

Requirements:

- Node 22.18.0 or newer (the code is TypeScript run directly by node, which
  needs unflagged type stripping; the `.nvmrc` pins the floor). With nvm:
  `nvm install 22.18.0`. The `toriel` launcher (below) finds a node even when
  your default is older.
- pi installed globally under that node (`npm install -g @earendil-works/pi-coding-agent`)
  and logged in to at least one provider
- A truecolor terminal; one with the kitty keyboard protocol (kitty, ghostty, wezterm, ...) gives the best key handling.
  Under tmux, Shift+Enter inserts a newline only with `set -g extended-keys on` in `~/.tmux.conf` (Alt+Enter always does), and in kitty only with
  `map shift+enter send_text all \x1b[13;2u` in `kitty.conf` (kitty sends a plain Enter for it otherwise); `toriel doctor` checks both
- Optional, for clipboard and image paste: `wl-clipboard` (Wayland) or `xclip` (X11).
  toriel checks at startup and says so in the switcher if they are missing.

```fish
git clone <this repo> ~/projects/toriel
cd ~/projects/toriel
npm install
```

There is no install step for pi: the daemon loads toriel's extensions and skill
into every session it starts, by path from this checkout (`-e` / `--skill`
flags), so moving or updating the repo needs nothing else. toriel never writes
into `~/.pi/agent`; your pi settings, models, MCP servers and packages there
are used as they are. `npm install` also brings the third-party pi packages toriel carries, so a new
machine needs nothing else: `@juicesharp/rpiv-ask-user-question` (agents can ask you a question),
`pi-web-access` (web search and fetch; set up a search provider for it in `~/.pi/agent/web-search.json`),
[`@gotgenes/pi-permission-system`](https://www.npmjs.com/package/@gotgenes/pi-permission-system)
(the permission gate: it asks before the tools your rules mark `ask`, and toriel shows those prompts;
its rules stay in `~/.pi/agent/extensions/pi-permission-system/config.json`, and every session gets it,
whatever its agent profile) and `pi-hermes-memory` (persistent memory). One you installed yourself in
pi's `packages` wins over toriel's copy, and `bundledPackagesOff` in the toriel settings turns any of
them off (switching the permission gate off leaves nothing to ask before tools: the notice line warns,
and `warnNoPermissionSystem: false` turns that warning off). `toriel update` says when they are behind.

At startup toriel checks its setup and says what is wrong instead of failing
later: node too old, `npm install` not run, no `XDG_RUNTIME_DIR`, pi never set
up or a `settings.json` pi cannot read, files missing from the checkout, old
toriel links in `~/.pi/agent`. `toriel doctor` (or `/doctor` inside toriel) prints
the whole checklist, graded: what toriel cannot work without, what is
recommended (the permission package and its config), optional features
(permission grants, the sleep lock, clipboard tools, a truecolor terminal) and hardening, each with its fix;
`toriel doctor --fix` applies the safe ones (edits to the permission package's
`config.json` and one-key edits to toriel's `mcp.yaml`, after showing what will
change, keeping a backup). The notice line only shows what matters most and counts the
rest.

Macros: `~/.config/toriel/macros.yaml` defines commands of your own that expand into one of toriel's, so a recurring setup is one short command (`/review --focus security "the auth flow"` starting a review agent with a briefing). `/macros` lists them and what is wrong with the file; they tab-complete and have `--help` like any command. Format and an example: [docs/reference.md](docs/reference.md) "Macros".

Agent profiles (`/agents`, `/new --agent explore`) are described in [agents/README.md](agents/README.md). `/new -m provider/id` starts a session on a given model (the same ids and words as `/model`; it replaces a profile's model; with no session running it needs the full provider/id).

## Run

```fish
ln -s ~/projects/toriel/bin/toriel ~/.local/bin/toriel   # once, so `toriel` works from anywhere
toriel              # starts the daemon if needed, opens the switcher
toriel doctor       # check the setup, say how to fix what is wrong (--fix applies the safe fixes)
toriel kill-server  # stop the daemon and every session it owns
toriel update       # what is behind (pi, the bundled packages, your own); `toriel update all` bumps toriel's own, then runs the tests
toriel feedback list #  the /feedback bundles on disk; `prune --older-than 30d` clears old ones, `export <id>` packs one up
toriel --isolated   # a separate instance (own daemon, socket, data, log) for trying out a branch
```

`bin/toriel` finds the node version in `.nvmrc` even when your default node is
older (it looks in `~/.nvm`), and starts new sessions in the directory you ran
it from. Without the link, `node toriel.ts` in the checkout does the same.

Quitting toriel (`/exit`) leaves the daemon and all running sessions alone;
starting it again reattaches to everything.

## Using it

The switcher lists every pi session, live or not, in groups. Start typing to
begin a new session, or use the keys below. A new session (typed text,
ctrl-n, /new, /init) joins the group of the highlighted row - a group
header's group, or a session's group; on "(ungrouped)" or an ungrouped
session it stays ungrouped.

| Key | Where | Does |
| --- | --- | --- |
| up / down, enter or right | switcher | select, open |
| shift+up / shift+down | switcher | move a session or group (crossing a header changes group) |
| ctrl-n | switcher | new session |
| ctrl-k | switcher | stop the session's process (file kept) |
| ctrl-x, then ctrl-x again within 4s | switcher | delete (to trash, recoverable with `/restore`); any other key cancels |
| ctrl-r or f2 | switcher | rename |
| ctrl-g, ctrl-f | switcher | group, filter |
| left / right / enter on a group | switcher | fold or unfold |
| left / right on a parent session | switcher | fold / unfold its subagents (left on a subagent jumps up to the parent) |
| left on an empty editor | session | back to the switcher |
| esc | session | abort the running agent; on an idle session with text in the box, clear the box (ctrl+z brings it back). Within 3 seconds of sending a message, esc (or up in an empty box) takes it back instead, as if it was never sent |
| ctrl+z | session | undo in the chat box: typing, a clear, a large paste |
| (a large paste) | session | shows as `[paste #1 +37 lines]` with a one-line tl;dr of it above the box (`Loading...` until the model answers; `pasteTldr` setting); the message keeps the whole paste |
| shift+tab | session | the mode key: normal, then auto mode (`/auto`: permission prompts are allowed without asking, except credentials, destructive commands, pushes and the like), then plan mode (`/plan`: the agent can only look until you approve its plan), then back to normal. Auto and plan are exclusive here |
| ctrl-b | session | while the agent waits for a subagent (running, or still queued for a free slot) or a shell command: move it to the background (`/background`) |
| esc esc | session | rewind to an earlier message |
| ctrl-o, ctrl-t | session | expand tool output, show thinking |
| ctrl-r | session | search prompt history |
| ctrl-f | session | search the whole transcript (enter or up: older match, down: newer, esc: stay, ctrl-g: go back) |
| ctrl-v, middle click | both | paste clipboard (text or image), paste selection |

Type `/` for commands; tab completes them and their arguments, `/help` lists them, and
`/<command> --help` explains one (what it does, every option, examples). Commands toriel handles itself:

- Switcher: `/new [-n name] [-m model] [-C dir] [-a agent] [--permissions preset] [--goal text] [prompt...]` (trailing text is sent as the new session's first message; options go before it, so a dash word inside it is text, and `--` goes before one that starts with `-`; `--permissions` starts it on a permission preset, so its grants apply from the first prompt; `--goal` sets the new session's goal at once, like `/goal` in it), `/init`, `/agents`, `/macros` (your own commands from macros.yaml), `/permissions` (every session's permission grants), `/doctor`, `/cd <dir>` (where `/new`, `/init` and a typed first message start, for this window), `/detach`, `/stop`, `/delete [-y]`, `/rename`, `/group`, `/ungroup`, `/park [-u]` (mark parked - oldest colour until you use it again, stops it when idle, files a top-level session at the bottom of the Archive group, created if missing (the `archiveGroup` setting renames it); a session spawned with that group highlighted is left ungrouped, never born there; -u only unparks),
  `/filter [-r]`, `/external [show|hide]` (sessions toriel never ran - plain pi, other instances - are hidden unless grouped; this shows them), `/comment [-c] [text]`, `/summarize`, `/restore`, `/adopt <file>`, `/feedback`, `/mouse [on|off|toggle]`, `/tip`, `/schedules` (every session's timed prompts), `/cancel /pause /resume <id|name>` and `/fire <schedule>` (manage a timed prompt), `/kill-daemon`, `/help`, `/exit`
- In a session: `/help`, `/name` (show or rename; same as `/rename`), `/in`, `/at`, `/every`, `/loop`, `/cron` (timed prompts), `/watch <path> <prompt>` (a prompt when a file or directory changes; `/schedules` lists them, `/cancel /pause /resume <id|name>` and `/fire <schedule>` manage one), `/permissions` (list, add and revoke "allow for 1 hour" grants; `add` refuses a surface typed in a tool's place (`mcp__...`) and points at `mcp`; presets in `~/.config/toriel/permission-presets.yaml` are shared permission sets: `/permissions new NAME` makes one from the session's grants, `load` puts another session on it, and every session on a preset has its grants live, plus its own; while a session works on a preset its prompts offer "save it to preset NAME", which every session on it then has; `unload` stops, `revoke` takes a glob and `--from-preset`, and after a daemon restart `/permissions restore` turns a session's saved and preset grants back on; a preset can hold directory grants too, saved from the file-path prompt, which flags an obviously wide one such as `~/*`, and a prompt for an MCP tool in a session with no agent profile offers `Restart this session as profile X` for each profile that already covers it), `/doctor`, `/btw`, `/performance`, `/tip` (another tip about what toriel can do; one shows at startup, `tips: false` turns that off), `/macros` (list your own commands from macros.yaml, see "Macros" below), `/info` (a copy/pasteable card of the session: file, ids, model, context, settings, MCP names), `/comment`, `/goal` (this session's goal), `/tasks` (the agent's task list for this session), `/publish` and `/unpublish` (show the session in a chat channel, or close it; see "Chat" below), `/model`, `/think`, `/provider [list|add|remove]` (the model providers in pi's `models.json`: add an OpenAI-compatible endpoint, its key asked for and its models fetched), `/login <provider>` (set a provider's API key in a masked prompt; never shown or logged), `/compact`, `/clear`, `/fork [-n name] [--keep-permissions]` (works while the session is running; the copy gets everything up to its last finished step, stays on the original's permission preset, and takes its own grants only with `--keep-permissions`), `/cd <dir>` (move this session to another directory), `/park` (park it: oldest colour until you use it again, stopped if idle, filed under the park group if top-level - the `archiveGroup` setting renames it - then back to the list), `/rename`, `/reload`,  `/mcp` (`list`, `status`, `explore`, `add`, `remove`, `reconnect`, `login`, `logout`), `/init`, `/why`, `/abort`, `/background`, `/deny-after` (deny a permission prompt nobody answers in time; off by default), `/auto` (auto mode, shift+tab),
  `/feedback`, `/parent` (jump to the agent that started this subagent), `/detach` (cut that link), `/continue [text]` (carry on after an accidental esc), `/mouse [on|off|toggle]`, `/quit` (back to the switcher), `/exit`

`/comment <text>` keeps a longer note to yourself about a session (why it exists, where it stands). It is not drawn in the list, but `/filter` and `ctrl-f` search it. With no text the switcher puts the current comment in the box to edit; `-c` removes it.

`/mcp explore <server>` asks the session's agent to introspect one MCP server and write a skill for it. Bare `/mcp explore` does the same for every configured, connected server whose skill has gone stale, all at once: its server's tools changed after the explore that wrote the skill, or the last explore was 30 or more days ago (a skill from before toriel kept explore records goes by its file's date). Servers that are not connected are skipped with a `/mcp reconnect` hint, and servers switched off in mcp.yaml (`enabled: false`) are left alone either way, as the doctor's `mcp-skill-stale` check also does when it reports stale skills from a terminal.

`/goal <text>` sets what a session is working towards, in one short line: the switcher row flags it (` goal: <text>`, cut to fit, dimmed once it is done). `/goal done` marks it done as the user - the note saying so appears in the transcript view of your toriel controller, and the agent picks up the updated goal state at its next session start -, `/goal clear` forgets it, and plain `/goal` shows it. `/goal done`, `/goal clear` and `/goal get` act as that action only as the one whole word; anything else ("done with refactor") sets that as the goal text. Goals survive restarts, a `/fork` copy carries the goal it was made from, and deleting the session deletes its goal. Every change leaves a dim line in the session's transcript where it happened (`goal set: ...`, `goal done: ...`, `goal cleared: ...`), live and when the session is replayed later. A done goal is cleared when you next open the session from the switcher: opening it is the acknowledgment. The agent sees the goal too: it gets a `toriel_goal` tool to mark the goal done once it is achieved (the line then says it was the agent), and while it works it is reminded of an open goal every few tool calls and once more before a run ends with the goal still open. An agent that cannot go on without you marks the goal as needing help, with what it needs: the row shows an amber `?`, and opening the session or writing to it puts the goal back to open. One that finds the goal cannot be achieved marks it failed, with why: a red `x` on the row, cleared like a done goal when you open the session. `/goal failed` gives a goal up yourself. When a run ends with the goal still open, the session is reminded once, about 10 minutes later, if it stays idle (a line in its transcript and chat says so); `/goal <text>` on an idle running session starts that wait at once (the reminder costs a turn). A sleeping, parked or busy session is left alone, and subagents, sessions open in another pi and runs that ended in an abort or an error are never reminded.

`/btw <question>` asks a copy of the session (it has read the whole conversation, but has no tools) a side question in the background while you keep working. The answer opens in a panel: `c` copies it, `s` saves it to `~/.local/share/toriel/btw/`, any other key closes. The session never sees the question or the answer.

`/info` shows this session as a markdown card you can hand to another agent working on it: the session file's path, toriel's session id, the pi session UUID, the name and first message, model, provider, thinking level, context usage, directory, agent profile, plan and auto mode, permission grants, and the MCP server names (names only - never their tokens or headers). In the panel `c` copies it and `s` saves it to `~/.local/share/toriel/info/`. It does not wake a sleeping session: it reads the daemon's session list and mcp.yaml only, and the card says the values are the last known state and may be stale.

`/performance` runs the same throwaway analysis pass as a built review: a toolless copy of the transcript is asked what is bloating context, where to compact, which skills/agents/MCP servers or scripts are missing, which shell commands repeat, which of your corrections are worth remembering, whether the model fits the work, and which permission prompts a grant would remove. The prompt is preceded by a compact block of mechanical stats (per-model tokens and cost, per-tool calls, errors and durations, repeated files and commands, biggest outputs and gaps) computed over the whole transcript, so the review works from measured numbers instead of just the raw text. The copy pi reads is cut to the session header plus the most recent whole lines within 256 KiB (a huge single entry is clipped with a `...[N characters cut]` marker), an omission note says how many earlier entries were dropped, and the report is told to judge only what is there. The report is auto-saved to `~/.local/share/toriel/performance/`. It also opens as a review session you can work in: a session named `performance review <date>` opens in the same directory at command time (you are switched to it immediately, so it never switches on you mid-work), and the report is delivered into it as a message when the analysis completes - the session wakes on it, digests the findings instead of re-running them, and is prompted to propose a plan from them, waiting for your authorization before it changes anything. It uses the session's model (override with `-m`), takes up to 5 minutes, and the session never sees it.

Clicking the transcript only toggles a thinking block or tool output on a double click (a single click is just for focusing or dropping a text selection); `TORIEL_CLICK=single` brings back one-click toggling.

A line starting with `/` that is not a toriel command goes to pi if pi has such a command (its skills, prompt templates and extension commands); an unknown one is refused with a "did you mean" and nothing is sent. A path such as `/tmp/x` is ordinary text.

`!command` in a session (the chat box border turns yellow while you type it) runs a shell command in the session's directory and shows the output. The agent gets the command and output immediately, as a message wrapped in `<local-command>` tags with a note that you ran it yourself, so it reacts right away (or queues it behind its current turn). `esc` stops a running command; a command is stopped after 10 minutes; very long output is cut to its start and end. It needs a running session, and it sees the session's environment (`TORIEL_SESSION_ID`, `PI_SESSION_ID`, ...) like the agent's own shell. `!!` is not supported.

When the agent reads a skill's `SKILL.md` (a `read` of `.../skills/<name>/SKILL.md`) and the read succeeds, toriel says so once per skill per session: a note `skill loaded(<name>)` under the tool calls in the normal flow of the transcript (also on a replayed session), and a flash of the same line while you are watching that session. `/clear` resets it, so the skill is announced again in the fresh conversation; a failed or denied read says nothing.

Sessions can message each other: ask an agent to "tell the session called Mealie that the schema changed" and it uses the `toriel_message` tool (loaded into every session by toriel, along with a short `messaging` skill). The text arrives in the other session labelled `[from <name> (<id>)]` and shown as "from <name>" in the transcript; an idle session is started to read it. Delivered messages ride toriel's session bridge when the receiving session has it (see `docs/reference.md`), so they cannot strand in pi's steering queue; otherwise they fall back to plain steering. Agents are told to do this only when you ask. If the daemon goes away the controller keeps its screen and your typed text, reconnects on its own and redraws every session from the daemon; the notice line warns if toriel's own files are missing from the checkout or old toriel links are left in `~/.pi/agent`. `/name` with no argument shows the session's name and id.

Sessions opened in plain pi appear in the list too. To have them marked as live
in pi, add `/path/to/toriel/pi/extensions/toriel-presence.ts` to the `extensions`
list in pi's own `settings.json` (toriel does not load it itself: it is only for
pi processes toriel did not start); continuing one in toriel forks it.

### MCP servers

toriel owns the MCP config: every server is in `~/.config/toriel/mcp.yaml` (pi's own
`mcp.json` is not used), and `/mcp add`, `/mcp remove` and `/mcp list` edit and show it. A
server's tools are deferred by default: the agent finds them with `tool_search` when it needs
them and calls them directly, so the system prompt stays the same size whatever you connect.
`exposure: direct` declares a server's tools up front (agent profiles' servers always are),
and pi's codemode tool is off unless the `codemode` setting turns it on. A resumed
session's first prompt holds until its MCP servers have finished connecting (up to 75s:
pi drops the tools the transcript had loaded if the run starts while a server is still
connecting, and they stay gone). `/mcp explore`
writes a skill per server (above) and the doctor says when one has gone stale.
`toriel-git-mcp` and `toriel-claude-mcp` come with toriel (`npm install`), and
`toriel doctor --fix` adds the `git` entry for you. Details:
[docs/mcp.md](docs/mcp.md) "Part 1: MCP servers your sessions use".

### toriel as an MCP server

External apps can drive toriel over MCP: an MCP client runs `bin/toriel-mcp` as a stdio
subprocess and gets tools that talk to the daemon - `toriel_list_sessions`,
`toriel_create_session` (with `context` to pre-populate a session, a "send to Toriel" button:
by default the context is held staged and delivered with the first prompt the session gets,
`run: true` starts on it at once, and `untrustedPrompt: true` holds a prompt it does not vouch for
for your review instead of running it (an MCP prompt cannot release the hold - you send it) -
plus `name`, `group`, `agent`, `model` and `preset`;
`plan: true` starts the session in plan mode, `meta` stamps opaque pairs on it, and
`agent_path` / `agent_profile` supply the agent profile),
`toriel_session_status` (its `settles` and `lastSettledAt` say when a run has finished), `toriel_send_prompt`, `toriel_read_history`, `toriel_abort`,
by default the context is held staged, shown in the session, and delivered with the first prompt
it gets; `prompt` sends a question along with it and starts at once, `run: true` starts on the
context alone - plus `name`, `group`, `agent`, `model` and `preset`),
`toriel_session_status`, `toriel_send_prompt`, `toriel_read_history`, `toriel_abort`,
`toriel_stop_session`, `toriel_clear_staged_context` and `toriel_list_groups`. The server is a
daemon client like the chat bridge: no auth beyond the socket, so anything on your machine that
can run it controls toriel. Details: [docs/mcp.md](docs/mcp.md)
"Part 2: toriel as an MCP server".

### Checks after edits

List commands in `~/.config/toriel/checks.yaml` per project directory (a typecheck, a linter, the tests), and toriel runs
the ones a change wants after the agent's turn and tells the agent what failed, so a broken edit or a lint warning is
fixed in the next turn instead of noticed later. Format and details: "Checks after edits" in
[docs/reference.md](docs/reference.md).

### Seeing what a session changed

`/diff` (in a session, or on the highlighted one in the switcher) shows what the agent changed: the file list with lines
added and removed, then each file's hunks. `/diff --turn` shows only the newest turn that changed files (`--turn 2` the
one before), and `/diff --git` shows git's view of the working tree, untracked files included, for changes made through
bash. Details: "Seeing what a session changed" in [docs/reference.md](docs/reference.md).

### Background commands

An agent can start a long shell command with `run_in_background` and carry on; it is told
when the command exits. `toriel_job` lists, reads, stops and waits for those jobs, and a wait
is one call that blocks until the job ends, so an agent never pays to poll. A foreground
command that only sleeps (`sleep 90`) is refused with a pointer to `wait`. `ctrl-b` moves the
command the agent is waiting on to the background. Limits and details: "Background commands"
in [docs/reference.md](docs/reference.md).

### Chat

With the optional Chatto bridge set up (the `chatto:` setting; `toriel doctor` checks it and
asks the chat server), `/publish` gives a session a channel of its own: its replies follow
there, its permission prompts and questions can be answered there, and what you write there
is a prompt to it (a sleeping session is woken). Writing in the inbox channel, or in a new
channel in the bridge's room group, starts a session. `!help` in chat lists what chat can do
(`!list`, `!status`, `!model`, `!!command` runs a shell command like `!command` in a session, ...).
`/unpublish` closes the channel again, and nothing is published unless you ask. Setup and
behaviour: "Chat bridge" in [docs/reference.md](docs/reference.md).

## Settings

`~/.config/toriel/settings.yaml` (all keys optional). The first time the daemon starts it writes
this file with every setting shown commented out at its default, a comment above each saying what it does,
so open it to see what you can change (remove the `#` to change one; one you leave alone follows
toriel's defaults as they improve): models (`provider`, `model`, `thinking`, `summaryModel`), session behaviour
(`steeringMode`, `autoName`, `pasteTldr`, `preventSleep`, `showExternalSessions`, `trashRetentionDays`), summaries, scheduled
prompts, subagent limits, permissions, the command sandbox and an optional Chatto chat bridge (`chatto:`;
`/publish` shows a session in a channel there, so you can follow it and answer from a phone). Edits apply to sessions started
afterwards. Environment variables (`TORIEL_*`) override it. A `settings.json` from an earlier
version is still read; `toriel doctor --fix` converts it. `theme` picks the colors: the name of a theme
file in the checkout's `pi/themes/` (default `solarized-dark`); restart toriel and its daemon
(`toriel kill-server`) after changing it. Full list and semantics:
[docs/reference.md](docs/reference.md).

### Sandboxing agent commands (optional)

`sandbox: bwrap` runs every bash command of a directory-scoped session (any agent-profile
session) in a [bubblewrap](https://github.com/containers/bubblewrap) sandbox: the filesystem is
read-only except the session's working directory, a few cache directories and the shared
directory `~/.local/share/toriel/shared`, so a program an agent runs cannot write elsewhere
even where the permission system would have let the write through. It needs `bwrap` installed
and working (`toriel doctor` runs it once to check). It is on by default (set
`sandbox: off` to turn it off) and applies to
sessions started after you set it. Details and limits: "Command sandbox" in
[docs/reference.md](docs/reference.md).

## Upgrading from ronpi

toriel was called ronpi until 2026-10-30. To move over: stop the old daemon,
update, remove the old links the installer made in pi's agent dir (the notice
line prints the exact `rm` command; `ronpi-*`, `toriel-*` and `messaging`
entries under `~/.pi/agent/extensions` and `skills`), start `toriel`, and `/reload` running sessions. On first start the
`~/.config/ronpi` and `~/.local/share/ronpi` directories are renamed to
`toriel` (nothing is merged; if both exist you get a warning). Every `RONPI_*`
environment variable is now `TORIEL_*` with the same suffix, with no fallback
to the old names. The daemon log moved to `~/.local/state/toriel/daemon.log`.
The agent tools are `toriel_message`, `toriel_agent`/`toriel_agents` (delegate a task to a subagent session, in the foreground or background, limited in depth, number and tokens; an optional `cwd` runs the subagent in another directory - a worktree - scoped to it so writes inside are silent and outside denied (a non-worktree cwd gets ask mode, and the daemon only accepts a cwd inside the parent's directory or a worktree of the same repo); see `docs/reference.md` "Subagents"; a finished subagent greys out in the switcher and is deleted to the trash 30 minutes later, and a permission question it asks appears in its parent's view), `toriel_usage` and `toriel_job` (with `bash`'s new `run_in_background`, an agent can start a long command and be told when it exits);
sessions recorded before the rename still display their injected messages.

## Development

```fish
npm run check       # typecheck, lint and all tests, with a summary
npm test            # unit and daemon tests (no network, no model; uses a fake pi)
npm run typecheck   # tsc --noEmit
npm run lint        # biome
```

Layout:

- `toriel.ts` - entry point (runs the startup checks, then loads everything else); `bin/toriel` - the launcher
- `src/` - daemon and controller source (see "Code layout" in docs/reference.md)
- `test/` - tests and the fake-pi fixture
- `pi/` - what toriel loads into the pi sessions it starts (extensions: the session bridge, the messaging, subagent, schedule, goal, task-list, plan-mode, background-job and usage tools, MCP and cache-warning helpers, file tools, permission grants; the messaging skill) plus the theme and the opt-in presence extension; "Code layout" in docs/reference.md lists each file
- `docs/` - `reference.md` (keys, semantics, env), `design.md` (architecture, findings, backlog),
  `updates.md` (updating pi and its packages), `permissions.md` (grants and presets),
  `requirements.md`, `permission-dialogs.md`
- `AGENTS.md` - instructions for coding agents working in this repo
