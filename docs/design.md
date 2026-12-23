# toriel - design notes

## Status

**M1 COMPLETE and verified** (2026-10-20; M0 same day). Code in `src/`:
daemon.ts (session-centric: states, exclusive attach, trash, lazy spawn),
controller.ts, switcher.ts (overlay UI), groups.ts (shared groups JSON),
shared.ts (protocol v2), test/. See docs/reference.md for keys/semantics.
Verified end-to-end in tmux incl. csi-u keys: switcher listing/groups,
ctrl-n/ctrl-x deactivate/ctrl-x-x2 trash confirm, rename, group (shared
file), lazy respawn from file replay, /abort, permission dialog forward +
y-answer with tool actually executing, two-controller exclusivity +
take-over + view-only refusal. (The pi-side groundwork once lived in the
user's dotfiles; none of it is used any more: toriel's own pi resources are in
`pi/` and are loaded by flag, see "Packaging" below.)

**Current state (2026-10-23):** the session UX project is DONE except
per-item expand (parked: not useful without mouse selection). Built since M1:
Controller split (host.ts, switcher-actions.ts, session-actions.ts), solarized
theme as one JSON file driving pi components and the switcher (theme.ts,
pi/themes/), painted background (OSC 11), real tool renderers + collapsed tool
runs (ctrl-o), thinking toggle (ctrl-t), working indicator + queued-message
strip + switcher-row spinner, Esc restores queued messages then aborts,
rewind (esc esc), history seeded from the session file plus a slash-command
log, wheel scroll acceleration, scroll position held while output streams,
steeringMode "all", the toriel settings file (settings.ts), resources.ts for
pi/ resources. Everything is tested against a fake pi (test/fixtures/fake-pi
.mjs, incl. FAKE_PI_SLOW=1); real-model runs are the remaining verification.
Also built 2026-10-22 (night): ctrl-r history search (switcher rename moved to f2), /command autocomplete (registries in commands.ts; pi commands via daemon `commands`), plain text in the switcher starts a session.

Findings below were validated against pi's shipped code (pi 1.3.x era). The ones that matter for the pi 1.4.0 bump (the steering/queue paths, RpcClient `send()` corrupting dialog replies) have not been systematically re-run; node_modules now holds 1.4.0 and the daemon tests pass on it.
M0/M1 corrections to earlier assumptions are in "M0 findings".

## Refactor round (2026-10-22)

controller.ts (1700 lines) and daemon.ts were split along existing seams into
pure modules (see docs/reference.md "Code layout"), with unit tests for each and
an integration suite that runs the real daemon against a fake pi. Findings:
- `tsc --noEmit` (strict) is now part of the checks: node strips types without
  checking them, which hid dead code (switcher callbacks never declared) and a
  protocol mismatch (controller read `sessionName`, daemon sent `name`).
- Presence invariants: an externally-live session is reported tagged by the
  daemon's FIRST list to a controller, even before pi writes its file; the
  controller hides it until the file is visible locally, so a row can never
  appear without its [pi] tag. Registrations are dropped by pid liveness
  (3s tick), not only by the extension's deregister (lost when pi exits).
- spawn replies as soon as the session is registered; the child starts in the
  background and prompts arriving meanwhile wait on `starting`.
- The Controller class was split afterwards (2026-10-22/23): switcher actions
  (switcher-actions.ts) and session actions (session-actions.ts) behind the
  Host interface in host.ts; controller.ts keeps state and routing (2026-10-31: the
  daemon connection, clipboard, completion lookups and layouts moved out to
  daemon-link.ts, clipboard-actions.ts, completion-sources.ts and layout.ts; the
  switcher filter, summaries and trash restore out of switcher-actions.ts).

## Session UX project (scoped 2026-10-22; DONE 2026-10-23 except per-item expand)

Roadmap items 7 and 8 combined; goal: toriel sessions should look and feel
alive. Built; the per-step notes below record what shipped. Decision (Ron): ONE solarized palette drives both the
session view and the switcher chrome. Keyboard-only: no mouse (reporting would
break terminal select/copy, and click hit-testing against ScrollView offsets is
real work).

Packaging (decided 2026-10-22, revised 2026-10-31): toriel owns its pi-side
resources in the repo (`pi/extensions/`, `pi/skills/`, `pi/themes/`). First
version symlinked them into $PI_CODING_AGENT_DIR with `node src/install.ts`;
that landed files in the user's dotfiles (~/.pi/agent/extensions was a symlink
there), went stale when the repo moved, and left sessions silently without an
extension. Now the daemon passes each resource to every child it starts as
`-e <file>` / `--skill <dir>` (src/resources.ts; validated: with an empty agent
dir the bridge extension and skill load, and explicit paths still load under
--no-extensions), so nothing is installed and a child always matches the
daemon. pi's own config dir is the user's; toriel reads it and never writes to
it. The presence extension is the exception: it is for plain pi processes
toriel did not start, so it is not loaded by flag; plain pi opts in with its
`extensions` setting. The controller's own process loads the
theme straight from the repo: pi-theme.ts points PI_CODING_AGENT_DIR at the
repo's pi/ dir (it has themes/) for the duration of initTheme(), so it needs
no install step. test/theme.test.ts fails if pi silently falls back. Drop the
hack when pi exports setThemeInstance / loadThemeFromPath (upstream ask).

Steps, each independently shippable, in order:

1. Theme-loading spike (~10 min, gates everything). pi themes are JSON files;
   `initTheme(themeName)` takes a name, and pi's bundled dark.json/light.json
   (dist/modes/interactive/theme/) list the tokens. Check where initTheme looks
   (probably only ~/.pi/agent/themes/) and whether a path/object can be
   passed; if only that dir, ship the file there or via PI_CODING_AGENT_DIR.
   If neither works, upstream ask (see roadmap #7).
2. Solarized palette: one source file (JSON) -> pi theme (solarized-dark, plus
   light) AND theme.ts (switcher chrome, currently hardcoded 256-color
   approximations) derived from it. Covers markdown, code highlighting, tool
   backgrounds and diff colors, since pi components read the theme. Verify
   edit/write diffs render with a real session: our replay/live paths must pass
   tool args + result `details` to ToolExecutionComponent.
3. Working/thinking indicator (biggest usability win). Spinner line under the
   transcript with a label from the latest event ("thinking", "running
   bash", "writing"), elapsed time, tokens if cheap; spinner glyph on
   streaming rows in the switcher. Needs a ~100ms render timer that runs only
   while the viewed session streams (flicker risk on alt-screen full redraws).
   Check whether pi-tui's Loader is importable, else a ~30-line spinner.
   Events already flow (message_update/thinking deltas, tool_execution_*).
   Queued (not yet processed) messages (Ron, 2026-10-22): steering is always
   what we send (no follow-up, no queue-mode commands; settings.json modes
   apply to children as-is). Pi emits `queue_update {steering[], followUp[]}`
   with the COMPLETE queue on every change, so render the latest queue as
   pending user items at the very bottom of the transcript (below the last
   item, above the spinner line), dimmed with a "queued" marker; the real
   user item appears in place when message_start arrives and the queue entry
   drops. Esc-abort should `clear_queue` first and put the returned text back
   in the editor (pi's own behavior; rpc-commands.md "clear_queue"). Visual
   vocabulary (queued vs tool vs thinking vs error) will be tuned by eye;
   keep every style a theme token so it is one-file tweaking. To verify: does
   the daemon/controller already echo a user message at submit time (VERIFIED
   with fake-pi slow mode: no, a queued message shows only via queue_update),
   and does abort leave the queue intact (rpc says abort continues queued
   messages; still open, plus the clear_queue-on-Esc flow).
   STATUS 2026-10-22: indicator + queued strip BUILT (activity.ts, the strip
   docked under the transcript, 100ms timer only while working); daemon sets
   steeringMode "all" on every child (TORIEL_STEERING_MODE=one-at-a-time
   restores pi's default). Fake pi: FAKE_PI_SLOW=1 scripts thinking/tool/text/
   error and queues mid-run prompts. DONE 2026-10-23: switcher-row spinner (same
   timer, runs while the switcher is open and any session streams); Esc on a
   working session clear_queue's, restores queued text above the editor draft
   (pi's behavior), then aborts - verified an abort alone would deliver them.
   TICKET #47 (2026-10-28): the strip kept showing steered messages after the
   agent processed them (messaging-test incident, session 8). Post-mortem:
   repeated repros against real pi 1.3.0 (labeled + plain steers, mid-tool and
   mid-stream timing, full daemon, real controller TUI) all clear correctly -
   pi's exact-match removal at message_start is sound and toriel's relay is
   faithful, so the incident's one-shot loss was never reproduced. The defect
   that made it permanent is real, though: queue_update is fire-and-forget with
   no replay and pi exposes no read-only way to get the queued texts back, so a
   single lost update stuck the strip forever. FIX: refreshMeta (every agent_settled and
   child start) reads pi's pendingMessageCount and re-announces an empty queue
   when it is zero (held compaction messages are the daemon's own and keep
   their announce). Fake pi: FAKE_PI_DROP_QUEUE_REMOVAL=1 withholds the
   removal update to regression-test the reconcile. Daemon log now records
   queue_update counts. Still open / parked: what dropped the event in the
   incident (watch for it recurring - the log line above will show it); pi's
   exit race where a steer arriving between the run's final queue drain and
   _isAgentRunActive=false is stranded until the next prompt (pi-side, benign:
   the strip is honest and the next run delivers it). OPEN: toriel pins
   pi-coding-agent 1.4.0 and node_modules now holds it too, but the queue
   paths have not been re-verified on 1.4.0 against a real model.
4. (BUILT 2026-10-22; per-item expand PARKED - not useful without mouse selection: tool-run.ts groups consecutive tool
   calls into one collapsed summary line, ctrl-o toggles all sessions; ctrl-t
   toggles thinking, starting from pi's hideThinkingBlock setting. Step 5: pi's
   own assistant component already draws errors, so ours only adds a row for
   error messages that contain tool calls.) Collapse/expand: global `expanded` flag toggled by ctrl-o (pi's own key),
   applied with ToolExecutionComponent.setExpanded on every tool item; a second
   toggle (ctrl-t?) calls AssistantMessageComponent.setHideThinkingBlock
   (currently always hidden). All-or-nothing like pi; per-item expand would
   need a selected-item cursor in the ScrollView - later. Status-line hint.
5. Error rendering: stopReason/message.error as an attention-colored block
   (AssistantMessageComponent may already do this; verify with the fake pi).

Testing: grow test/fixtures/fake-pi.mjs a slow-streaming mode (thinking, tool
events, an error) so the indicator and toggles can be smoke-tested in tmux
without a model.
Risk: Loader/diff components are interactive-mode internals, not all exported
(see the caveat under "Building blocks"); use the shim-module plan there.

## Switcher backlog

- Group folding: BUILT 2026-10-25 (left/right/enter on a header; persisted as
  `collapsed` in session-groups.json; a folded group shows a one-line summary;
  dragging a session into a folded group unfolds it).
- Command completion beyond positional arguments (PARKED 2026-10-25, Ron: it
  would keep needing per-option work and add complexity). Audited candidates:
  flag-name completion for every command (from the option declarations),
  option VALUES (`-m <model>` for /summarize and /why, `-C <dir>` for /new,
  `-c <category>` for /feedback), `/help [command]`, `/restore` from trash
  names, a toriel `/group` inside sessions. Done so far: models (/model),
  groups (/group in the switcher), MCP servers (/mcp). pi's own extension
  commands cannot be completed through RPC (no completion API); only worth
  doing one by one, the way /mcp was, or upstream in pi.
- Known issue, no repro yet (tracked 2026-10-25): `right` on a normal session
  row sometimes does not open it. Ruled out: terminal key timeouts (kitty
  protocol sends whole sequences) and key-release events. Fixed as a
  contributing cause: `right` on a group header used to do nothing silently.
  If it recurs, run with TORIEL_KEYS=1 (writes logs/key-debug.log: every key
  and every selection change) and capture the tail right after a failure.

## M0 findings (corrections to earlier assumptions)

- **Fullscreen layout is the right model, not main-screen.**
  TuiMainScreen renders children straight into scrollback (no transcript
  viewport; pi's regular mode doesn't use ScrollView at all). The
  ScrollView + VStack flex layout only works on TuiAltScreen via
  setLayoutRoot - mirror pi's createChatViewport
  (dist/modes/interactive/chat-viewport.js): VStack([transcript
  {basis:0,grow:1}, dock{basis:"auto"}]) with the editor at minSize 3.
- **pi's theme instance is NOT exported** from the package index (only the
  Theme class + getMarkdownTheme/getSelectListTheme getters). M0 chrome
  uses raw ANSI (dim/accent helpers); real theming needs an upstream
  export request or theme access via the getters only.
- truncateToWidth, Editor, VStack, ScrollView, TuiAltScreen are pi-tui
  exports; AssistantMessageComponent/UserMessageComponent/
  ToolExecutionComponent/initTheme/getMarkdownTheme are pi exports. Easy
  to mix up; check both indexes.
- Node type stripping is erasable-only: parameter properties
  (`constructor(readonly x)`) throw ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX. No
  enums/namespaces either. Run files directly with node (>= 22.18; .nvmrc
  pins the floor; nvm default alias is v20, which will NOT run this).
- RpcClient: extension_ui_request records fall through to onEvent
  listeners. Do NOT answer them with `client.send(...)` (it corrupts the
  reply, see "RpcClient.send() corrupts extension_ui_response" below); write
  the reply raw to the child's stdin (`handleUiResponse`). cliPath defaults to cwd-relative "dist/cli.js" - always pass
  the absolute path. RpcClient spawns `node` from PATH: daemon must be
  launched with a node >= 22.18 first in PATH (bin/toriel does this).
- message_update deltas: text_end/thinking_end carry authoritative
  `content`; replace on end and on message_end.message. toolcall_* deltas
  can be skipped - tools render from tool_execution_* events (args +
  partial results) via ToolExecutionComponent (side-map toolCallId ->
  item; the component doesn't expose its id).
- **Keys must go through matchesKey/Key, never raw bytes.** Through tmux
  extended-keys + csi-u, ctrl+letters arrive as `CSI 116;5u` (codepoint;mods),
  not legacy `\x14`. matchesKey(data, Key.ctrl("t")) decodes legacy, kitty,
  and csi-u uniformly; filter isKeyRelease first. Verified working via
  tmux's own key encoding. Known quirk: a CSI-u ctrl-chord pressed in the
  first moments after start (before kitty/DA1 negotiation settles) can be
  swallowed by pi-tui's keyboard-negotiation reader; presses after ~1s are
  reliable.
- **RpcClient.send() corrupts extension_ui_response**: it overwrites the
  record's id with its own req_N correlation id (dialog replies never
  match) and then waits 30s for an ack the protocol never sends. Dialog
  replies must be written RAW to child stdin. Worth an upstream issue.
- get_state returns model as {provider, id} -> "provider/id" for the
  status line; sessionName falls back to cwd basename.

## Stack

TypeScript on Node.js, effectively fixed by three Node-only imports the
design depends on: pi-tui (Editor/components), RpcClient, and (pending M0
verification) pi's exported markdown/message components. The daemon socket
protocol and session files are plain JSONL, so either half remains
rewritable elsewhere later without touching the other.

## Architecture

```
daemon                                                    controllers (N)
  owns child lifetimes                            view/switch/prompt TUIs
  event fan-out to attached controllers   <--->   unix socket, JSONL
  dialog routing (badge-and-block)                built on @earendil-works/pi-tui
  group/state storage (~/.local/share/toriel/)
   |
   +-- pi --mode rpc child <-> RpcClient (JSONL stdio)
   +-- pi --mode rpc child <-> RpcClient
   +-- (inactive sessions: files only, no process)
```

- Daemon: child lifecycle (spawn on demand, deactivate, respawn), event
  multiplexing, permission-dialog routing to the driving controller,
  exclusive per-child attach bookkeeping.
- Controller renders everything; children render nothing (no TUI in rpc
  mode). Controllers are stateless views: crash one and nothing is lost.
- Daemon crash kills children (accepted; see requirements Q2 for
  supervision options). One process to make reliable instead of N.
- pi-tui is a standalone published package: Editor (multiline, history,
  undo, autocomplete hooks), containers, borders, overlays, mouse events.
- `RpcClient` is exported from the pi package: spawn, id correlation,
  typed commands, event listeners.
- Controller<->daemon protocol: JSONL over a unix socket
  ($XDG_RUNTIME_DIR/toriel.sock), same framing rules as pi rpc.
- Spawn requests carry cwd; the daemon spawns children with it (RpcClient /
  child_process cwd option). Never rely on inherited cwd - the daemon's
  cwd is meaningless. Session storage is cwd-derived per pi's layout, and
  session listing spans all directories (SessionManager.listAll), so the
  switcher shows sessions from every project regardless of the controller's
  current directory.
- Usage accounting lives in the daemon: message events carry usage
  (input/output/cache/cost); accumulate per-child totals and a global total;
  get_session_stats reconciles on attach. Persist rollups under
  ~/.local/share/toriel/ if a budget window beyond daemon lifetime is
  wanted. The MCP server is built (ticket 3, "toriel's MCP server" in docs/mcp.md): `bin/toriel-mcp`, a daemon client over stdio MCP. A future web GUI is the same pattern again (bridge client); pi's export_html command is a rendering reference for HTML transcripts.

## Session states

- active/processing, active/idle: child exists; agent_settled vs streaming
  events distinguish.
- inactive: file only. Transcript replay parses the session file directly
  (documented JSONL format, session-format.md). Lazy spawn on first prompt.
- Transcript model must accept BOTH live event streams and file replays
  through one renderer, or the two views drift apart. Build the unified
  event-log abstraction first.

## UI paradigm (M1): the switcher, not tabs

M0's tab bar was a placeholder. The shipped UI (after one iteration: the
first overlay was a cramped popup, then a name-grid - Ron picked Claude
Code's agent-list shape) mirrors Claude Code's agent list:

- **Left-arrow on empty editor** opens the session overlay. Interception
  happens in the editor subclass before super.handleInput (same pattern as
  session-groups.ts); left arrives as `\x1b[D`, `\x1bOD`, or kitty/csi-u
  `CSI 1;<mods> D` - reuse the lock-bit-tolerant match, ignoring numlock
  (128) and caps (64) bits.
- **Switcher contents**: group headers from
  ~/.local/share/toriel/session-groups.json (shared with the stock pi
  extension), each session under its group with name + state marker
  (color: streaming/idle/inactive/dead), plus an (ungrouped) section.
  Sessions come from two sources merged: daemon tabs (live) and
  SessionManager.listAll() read directly by the controller (session files
  are the interface; inactive sessions spawn lazily on first prompt).
- **Keys in switcher**: up/down move, enter or right enters, esc closes;
  management on the highlighted entry: ctrl-n new, ctrl-x kill
  (context-sensitive: deactivate if active, trash+confirm if inactive),
  f2 rename (ctrl-r is history search), ctrl-g group. A command box at the bottom of the
  switcher offers typed equivalents (/new, /kill, /rename <name>,
  /group <name>, /exit, /help; /restore later) - every hotkey has a
  command form.
- **Session view keys**: left-arrow on empty editor opens the switcher;
  typed /abort and /exit are intercepted controller-side (never
  forwarded to the child - /abort maps to the daemon abort command,
  /exit quits the controller; child exit is deactivate's job). No
  ctrl-c anywhere (feels like hard-kill).
- **pi-tui machinery**: tui.showOverlay/hideOverlay with focus management,
  SelectList for the list. Build on these, not a custom grid.
- **Hotkeys** (act on current session; decoded via matchesKey/Key):
  ctrl-n new (daemon spawn with controller cwd), ctrl-x deactivate child
  (daemon command; file stays; lazy respawn on next prompt), ctrl-r
  rename (set_session_name via daemon; inline prompt), ctrl-g group
  (write shared groups JSON; switcher list of existing groups or type name),
  ctrl-c abort/quit. The old ctrl-t tab-cycle is dropped.
- **Lifecycle**: the controller auto-starts the daemon detached on cold
  start (same node binary via process.execPath; double-checked to narrow
  simultaneous-start races) and `controller.ts kill-server` SIGTERMs it via
  the pidfile (with a /proc cmdline identity check); shutdown is orderly -
  children stop, socket and pidfile are removed. The pidfile doubles as the
  single-instance lock (src/daemon-lock.ts, `daemon.pid` in the data dir, created
  O_EXCL; a dead holder's lock is replaced). It lives in the state directory, not
  beside the socket, because the old per-socket guard let a daemon on a renamed
  socket run next to the old one, and a second daemon on the same socket used to
  delete the first one's socket file and rebind it.
- **Manual ordering (implemented)**: session-groups.json carries an `order`
  array of session UUIDs (both writers preserve it; extension updated).
  Display: ordered ids first, unordered after (bottom). Shift+arrows move
  the highlighted row; crossing headers reassigns groups (down = first of
  the next section, up = last of the previous); headers reorder the groups
  array; selection follows the moved item. Group headers are selectable
  rows (that is the grab point), and enter on a header opens its first
  session.
- **Palette**: theme.ts, solarized-dark via 256-color approximations (bg
  234, dim 245, accent cyan 37, streaming yellow 136, attention orange
  166). Chrome styles use scoped resets (22/39) so they compose with the
  switcher's tinted background. Solarized-light = swap one file.
- **Budget rollups**: the daemon accumulates lifetime tokens/cost per
  session from message_end usage and exposes them in session meta; the
  switcher header shows fleet totals, the status line shows the viewed
  session's.
- **Steering**: daemon prompts always use streamingBehavior "steer" - the
  same call executes when idle and queues as steering when streaming. Never
  call prompt() bare during a run (pi rejects it).
- **Trash**: delete never unlinks - the daemon moves the session file to
  ~/.local/share/toriel/trash/ with a manifest (original path + timestamp)
  and drops its in-memory entry. The group assignment is deliberately KEPT
  so /restore brings the session back already grouped (orphan assignments
  are harmless - they attach to nothing until a session id matches).
  pi session files have no registry that can regenerate them; unlink
  would be permanent.
- **Status line** carries current session identity + ambient counts
  (N running, M waiting on permission); no permanent tab bar.

## What the pi side provides for free

RPC commands: prompt / steer / follow_up / abort / clear_queue;
new_session / switch_session / fork / clone / set_session_name;
get_state / get_messages / get_entries / get_tree / get_session_stats;
set_model / cycle_model / get_available_models; set_thinking_level /
cycle_thinking_level; compact / set_auto_compaction; bash / abort_bash;
export_html; get_commands.

- pi 1.4.0's `RpcClient` also has `fork(entryId)`, `clone()`, `getTree()`, `getEntries(since)` and
  `getForkMessages()`, and pi exports `parseSessionEntries`/`loadEntriesFromFile`/`migrateSessionEntries`.
  toriel still rewrites session files by hand for /rewind, /clear and the fork snapshot, and nine modules
  parse the session JSONL themselves. That predates these RPCs and has NOT been decided against them;
  it is tracked as Vikunja 183 (unify on pi's parser first, then evaluate the RPCs). Do not treat the
  hand-rolled code as a deliberate choice.
- Extension commands execute via `prompt` server-side (disposition
  "handled"), even mid-stream: `/group foo`, `/skill:...`, templates.
- Extension UI forwarding: select / confirm / input dialogs arrive as
  extension_ui_request records and are answered with records. NOT custom
  components: the /sessions switcher UI and status-bar footer do not cross
  the boundary. The switcher becomes controller chrome; the status bar is
  rebuilt client-side.
- Events: message start/update/end, tool execution updates, agent_end /
  agent_settled, queue events. `agent_settled` is the "tab went idle"
  signal.
- Markdown: pi's own TUI renders assistant messages as markdown; check in
  M0 whether its interactive components (AssistantMessageComponent etc.,
  exported from the package) can be reused for the transcript view. If
  yes, requirement 9 is cheap; if no, pick a TUI-markdown renderer.

## Consequences for existing extensions (dotfiles)

Historical (2026-10-23): `permissions.ts` was replaced by the pi-permission-system
package (see `permission-dialogs.md`) and `session-groups.ts` and `status-bar.ts`
were dropped from the user's dotfiles on 2026-10-31; what follows describes the
state when the daemon was first built.

- permissions.ts: unchanged, runs in each child; dialogs forwarded through
  daemon to the driving controller.
- session-groups.ts: the /group command keeps working (dialog-based); the
  switcher half is superseded by controller chrome; left-arrow hook is
  TUI-only (reborn as a controller binding). Path moves to
  ~/.local/share/toriel/session-groups.json (shared with stock pi; migrate
  once, update the extension).
- status-bar.ts: superseded; spec reimplemented controller-side, extended
  with the session-state indicator.

## Protocol gotchas

- JSONL framing everywhere: split on LF only (Node readline also splits on
  U+2028/U+2029, which are legal inside JSON strings).
- Read streams continuously; honor backpressure both directions.
- During streaming, prompt requires streamingBehavior (steer | followUp).
- Subscribe listeners before prompting to avoid missing fast completions;
  RpcClient.promptAndWait() does this internally.
- Nested terminal context: controller inside tmux needs extended-keys
  (already configured). Kitty keyboard protocol passthrough to verify.
- Session names are not a pi write you can trust once: pi resolves the name by walking the session file
  from the active leaf for the latest `session_info`, and a fork's file starts as a COPY of its parent's, so
  until the fork's own entry lands pi reports the PARENT's name. A write that was never read back is how
  forks ended up with the parent's name (156). All names go through `DaemonNaming` (see "Naming" below).
- Subagent project trust (ticket 430) lasts one process: only the `agent_spawn` path threads `parentCwd`, so
  `/clear`, `/reload`, wake and parked respawn start the subagent without `--approve`. Parked deliberately;
  revisit if it bites.
- Known limit (ticket 430): the absence of `.pi` is checked at spawn, and pi reads `.pi` later. When the
  child's directory is one another process can write (the parent's checkout, or a linked worktree shared
  with a sibling subagent), a process running in parallel can create `.pi/extensions` in between and the
  `--approve` child loads it. Not closed.
- Mouse: with mouse reporting on, middle-click arrives as a TuiMouseEvent;
  primary selection must be fetched via xclip (X11) / wl-paste (Wayland).
  Highlight-copy: implement selection like pi does (copy-on-select /
  OSC 52).

## Milestones

- M0 spike: **DONE, verified 2026-10-20**.
- M1 usable: **DONE, verified 2026-10-20** - switcher overlay with groups,
  session states + lazy spawn, exclusive attach + take-over, permission
  forwarding (badge-and-block, re-sent on attach), trash-based delete,
  rename, shared groups JSON in XDG data dir.
- Trial phase (current): Ron runs real work through toriel; friction list
  drives fixes. Presence/adopt work landed 2026-10-21 (toriel-presence
  extension, /adopt, live-in-pi markers, prompt-fork confirm, ghost
  pruning, controller announce).
- M2: the UX batch (see "M2+ roadmap" below) - quick wins first.
- Session UX project (solarized, indicator, collapse, rewind, history,
  settings): DONE 2026-10-23; see the section of that name above. The
  Controller-class split is also done.
- Done: ctrl-r history search, /command autocomplete, text-starts-session.

## toriel settings file (built 2026-10-23)

~/.config/toriel/settings.yaml (settings.ts, settings-file.ts): steeringMode, provider, model,
thinking, piCli; defaults < file < TORIEL_* env. Read by the daemon at EVERY
child spawn (not at daemon start), so changes need no restart; each child
records the file's mtime it started with (SessionMeta.settingsMtime) and the
switcher status line warns how many running sessions are behind (mtime, not
content hash: a touch is a harmless false alarm, create/delete counts as a
change). Parse/type problems are reported the same way and logged. Not in the
file yet: socket/log/trash/history paths (env only, read at import), UI
options (rendering ones still come from pi's settings.json), idle-exit
(decided against), search backend (future).

## Next session (medium priority, added 2026-10-23): history search, custom tools

Handoff for the next session (findings checked 2026-10-23):

- /command autocomplete. pi-tui's Editor has `setAutocompleteProvider(p)` and
  `setAutocompleteMaxVisible(n)`; pass `autocompleteMaxVisible` from pi's
  settings (default 5). `AutocompleteProvider` = getSuggestions(lines, line,
  col, {signal, force}) + applyCompletion(...); `force` is the likely Tab hook.
  `CombinedAutocompleteProvider(commands: SlashCommand[], basePath, fdPath)`
  gives slash commands (name, description, argumentHint,
  getArgumentCompletions) AND @file path completion for free - useful in the
  session editor. Two providers: (a) switcher box: toriel's own commands from
  commands.ts (needs descriptions/arg hints, and the session editor's /exit
  /quit /abort); (b) session editor: the child's `get_commands` list via a new
  daemon passthrough, plus (a)'s session-level commands. Open: inactive
  sessions have no child to ask (cache the last list per session, or ask a
  daemon-wide child); Tab-Tab listing vs popup-as-you-type (the decided
  preference is readline-style; verify what `force` does before building).
- ctrl-r. The Editor has no default ctrl-r binding (checked), and
  InputEditor.onKey already intercepts keys first, so a docked search line
  (like rewind-picker.ts) fits: type to filter, ctrl-r again = next older
  match, enter accepts into the editor, esc cancels. Search over the same
  merged list syncHistory() builds (prompts + commands). Session view only:
  ctrl-r means rename in the switcher. Consider exposing the merged list from
  the controller so the picker and the editor share one source.

- ctrl-r backward search over the session's input history (shell-style:
  type to filter, ctrl-r again for the next older match, enter accepts,
  esc cancels). NOTE ctrl-r is already "rename" in the switcher, so search
  would be session-view only. History already seeds from the session file; this is the
  search UI on top (a docked line like the rewind picker).
- Web search: NOT NEEDED - an off-the-shelf pi extension covers it (Ron,
  2026-10-23), installed outside this repo. Custom tools of our own remain
  possible via pi extension tools (`pi.registerTool()`) in pi/extensions/;
  candidates, roughly by value: toriel-aware tools via the daemon socket
  (spawn a named agent, message another session; see "Agent definitions"), a
  notify tool (push when a long run finishes or needs input), docs lookup
  (pi's own docs dir). If we ever write a fetch-style tool: block loopback,
  link-local and private ranges (re-check after redirects) and treat fetched
  content as untrusted model input. Tool declarations cost context for small
  models, so agent profiles should list tools explicitly; pi's tool_search /
  codemode built-ins (defaultTools "+codemode" today) already reduce that.
  Note for the parked file-restore: pi's `tool_call` event can mutate or block
  a call before it runs, so a pre-edit snapshot extension looks feasible.

## M2+ roadmap (tracked 2026-10-22, Ron's list)

Near-term (post-budget-reset), rough order = dependency + value:

1. Switcher quick-prompt: typing a non-command line in the switcher box +
   enter spawns a new session and delivers the text as its first prompt
   (pieces exist: spawn flow + pendingPrompt).
2. Slash autocomplete: pi-tui ships AutocompleteProvider /
   CombinedAutocompleteProvider (SlashCommand with description +
   argumentHint) - free for BOTH the switcher command box (toriel's own
   commands) and the session editor. Ron prefers readline semantics:
   tab completes, tab-tab lists options (the provider's force flag looks
   like the hook); use the popup if it comes free. Session-side needs the
   child's command list over RPC: CHECKED 2026-10-23 - `get_commands` exists
   (name, description, source extension/prompt/skill; run via `prompt` with
   a leading `/`). See "Next session" for the plan.
3. Status bar parity: adopt the dotfiles status-bar.ts segments verbatim
   ([session-name] dir | git:(branch) | model | ctx: used/max | thinking:
   level | $cost | prov: id, green->yellow->red "badness" gradient) in
   BOTH switcher and session views. Daemon must expose ctxUsed/ctxMax
   (from message usage + model context window), thinkingLevel
   (thinking_level_change events), and provider in SessionMeta; git branch
   is controller-side (git -C <session cwd>).
4. Paste: first test whether pi-tui's editor already handles bracketed
   paste (zero-code path); fallback = Ctrl-V / middle-click -> wl-paste
   insert (Wayland assumed, decided).
5. Session input history: **DONE 2026-10-22 for the core** - the Editor
   already had history (addToHistory + internal up/down with draft
   restore); wired addToHistory on successful submit and bound
   tui.editor.historyPrevious/Next to up/down (defaults are empty).
   Verified: recall, draft stash/restore, switcher navigation unaffected.
   Seeding DONE 2026-10-23: entering a session replaces the editor history
   with that session's own user messages (from the file, so it survives
   restarts and includes messages sent from standalone pi); a rewind reseeds.
   Slash commands (session editor AND switcher box) are logged to
   ~/.local/share/toriel/history.jsonl (TORIEL_HISTORY; trimmed to 500 at
   startup; history.ts) and merged by time with the session's prompts; the
   switcher's up-arrow shows commands only. Not built: a global cross-session
   history of prompts. ctrl-r backward search is wanted (see "Next
   session").
6. Rewind + /fork (related, different semantics). REWIND BUILT 2026-10-23
   (rewind.ts, daemon `rewind` command, rewind-picker.ts; esc esc on an idle
   session with an empty editor): conversation only, tail -> trash with a
   manifest, text returns to the editor, child stops and lazily respawns.
   Limits: cuts by file position, so a session branched in place via pi's
   /tree is only rewound correctly if the chosen message's parent is the
   entry right before it. /restore (undo) is not built; the trash manifest
   has what it needs. REWIND WITH CODE BUILT 2026-11-15 (ticket 11), the
   (a) option below: replaying edits backwards is not viable (write loses
   the old content, bash is opaque), so an extension snapshots files before
   edit/write (the tool_call event fires before execution, and tool_result
   after, for nested calls from codemode too); a shadow git repo (b) would
   cover bash but costs disk and time and was not chosen. See "File history"
   below.
   - esc esc = REMOVE: pi ships a user-message-selector component (the
     same popup as its escape-escape) - reuse it, but wire selection to
     truncate the session file back to before the chosen message and
     respawn, stashing the trimmed tail in trash first (rewind stays
     reversible like delete). Not a fork.
   - /fork = explicit fork command for a LIVE session: daemon already has
     the mechanics (adopt's --fork path); generalize so any daemon-owned
     session can be forked into a sibling. Forks the file as last
     flushed; in-flight child state stays with the original.
7. In-session solarized (SCOPED, see "NEXT BIG PROJECT: session UX"): ONE theme definition living in the dotfiles
   extensions (or a shared module), consumed by the controller - in RPC
   mode the child renders nothing, so the controller does all session
   rendering; the shared definition keeps toriel and any future pi-side
   use on one palette. Blocker to check: pi exports only
   getMarkdownTheme/getSelectListTheme/initTheme - read docs/themes.md and
   see whether initTheme accepts a custom theme object; if not, that is an
   upstream ask.
8. Rich output (SCOPED, same section): animated working/thinking indicator, show/hide thinking
   toggle, proper error rendering (message.error), better code-block
   colors (rides on 7).
9. Multiple agents / subagents (ADDED 2026-10-23; deliberately DEFERRED,
   BUT the project was started 2026-10-27 - read this status first, the notes
   below are the earlier evaluation). DESIGN (decided): subagents are real pi
   sessions owned by the daemon, started by a toriel_agent tool, shown nested
   under the parent, agent types as markdown files (Claude-style), limits
   enforced by the daemon; pi-subagents is NOT used. Full proposal and the
   decisions are in the job board ticket "Big feature - subagents" (Ron's
   notes folder, Issues/). BUILT so far (tickets 1-7 of 7, ticket 7 in part): agent profiles
   (`agents/`, `/new -a`, `/agents`; profile saved per session UUID), session
   identity (UUIDs chosen at spawn via --session-id, `resolve`, unique names),
   the parent/child tree for agent-started sessions (`kind: "subagent"` in
   lineage.json: nesting, folds, banner, /parent, /detach), session
   messaging (`toriel_message` tool, daemon `message`), the spawn tool with
   limits (`toriel_agent`/`toriel_agents`, `agent_spawn`/`agents_op`; see
   docs/reference.md "Subagents"), and the lifecycle around it: finished
   subagents dim then auto-delete (#108, #109) and their permission dialogs
   show in the parent (ticket 6). The delegation skill and the first wave of
   shipped types (ticket 7: explore, summarize, code-review, plan,
   git-archaeology, test-runner), wave B (research-web, edit-writing,
   docs-writer, triage; ticket 7b) and wave C (debug, crash-analysis, binary-diff, advisory-diff, re-explain, re-find,
   re-trace, vuln-hunt, design; ticket 7c) are built, with hand trials still to
   do; the Ghidra types need a Ghidra MCP server (IDA or Binary Ninja servers
   could follow, as further `mcp__<server>__*` profiles). `research-code` was dropped (explore covers it). Spawn decisions: records live in
   daemon memory only (a restart loses handles and spawn counts and ends
   running subagents; lineage and files stay); limits are the constants in
   `subagents.ts`, not settings yet; a spawn from a session the user started
   waits for a free slot instead of meeting the concurrency cap, first come
   first served and woken as subagents end (ticket 341), while a spawn from a
   subagent is still refused outright when every slot is taken - its parent
   holds one of those slots, so waiting could deadlock; the foreground call is
   one long request on the daemon socket (cancel = connection drop), not
   polling; `maxDepth`
   gates tool registration, so the hard cap 2 is only reachable by raising it;
   tokens come from the child's `message_end` usage (fresh input + output + cache writes, not cache reads), not provider quota windows. Findings that matter: `--tools` does not remove
   extension tools (use --no-extensions); pi cannot select MCP servers per run
   (every enabled server connects; only --no-mcp or a project override
   changes that); pi's `--fork` ignores --session-id. Older evaluation:
   not installed): goal is CC-Task-style lightweight subagents living
   INSIDE a toriel-affiliated session - in-process, not switcher rows,
   results streaming into the conversation - plus an optional tree-view
   under the parent's switcher row. Two paths, decide when picked up:
   - pi-subagents (npm, nicopreme): foreground children run as in-process
     sessions (exactly the CC-Task model, works under RPC children);
     background children run in a DETACHED RUNNER process the daemon
     cannot see - a blind spot for the activation cap and budget
     tracking, and TORIEL_CHILD=1 env inheritance currently keeps them out
     of toriel-presence (decide then whether runners must register with
     the daemon instead). Ships the guards we would want anyway
     (maxSubagentSpawnsPerSession/PerRun, concurrency, depth caps) and
     writes machine-readable run artifacts + an extension API that an
     external viewer could consume for the tree-view. Its TUI surfaces
     (FleetView, /subagents-fleet) never render in RPC children - the
     artifacts are the integration surface. Its researcher/
     evidence-auditor agents want pi-web-access in the child (installed
     2026-10-23, searxngBaseUrl -> search.shiverthorn.com).
   - Own minimal Task-style tool (a toriel extensions/ entry spawning
     in-process child sessions via the pi SDK): we own the event stream,
     so the switcher tree-view is direct and the daemon sees everything;
     we lose pi-subagents' preset agent ecosystem (scout/reviewer/
     oracle, workflows, missions).
   Controller prerequisite either way: proper extension_ui_request
   handling (fire-and-forget setStatus/notify per rpc-extension-ui.md) -
   already forced by pi-usage status events and hermes-memory notifies.
   PARENT/CHILD COMMUNICATION (parked 2026-10-23, goes with this item):
   /fork sessions already know their parent (id, name, file) via an
   appended system prompt, and the daemon records both directions in
   lineage.json. The reverse - TELLING THE PARENT ABOUT ITS CHILD - is
   not built: a running pi child's system prompt is fixed at start and
   RPC only accepts user messages, and restarting the parent just to
   update its prompt was rejected as too hacky. Do it when
   parent/child messaging exists: likely a pi extension in the child
   that can receive daemon-delivered messages (check for a first-class
   delivery mechanism first). Until then parents are unaware of forks.
   USAGE AWARENESS FOR AGENTS (parked 2026-10-25, goes with this item):
   the toriel_usage tool exists (quota/budget windows, credits left, resets),
   but nothing tells an agent WHEN to use it. Design that with agent
   management: guidance in the agent instructions ("check usage before big
   tasks, save headroom in the long window"), and/or an extension that warns
   an agent when a window passes a threshold, and budget-aware spawning of
   subagents (a coordinator pacing work across a multi-week job).

10. Time-based commands (DESIGNED 2026-10-31, tickets #5 and #9; implementation in slices, see the end):
   pi has no scheduling, so toriel adds a suite that fires prompts into
   sessions on a timer, e.g. "check a process hourly until it exists".
   Decisions (Ron, 2026-10-31): hand-rolled time parser plus the cron-parser
   package for cron expressions only (no chrono-node); schedules respawn an
   inactive session; recurring schedules expire after 7 days by default,
   configurable per schedule, `--expires never` allowed; schedules are
   session-scoped only (a session spawns subagents or forks if it needs more,
   so no global schedules); no permission-dialog policy in v1 (a fire that hits
   a dialog blocks with the badge, as today; auto-deny after a timeout is a
   separate ticket); killing a session (ctrl-x ctrl-x, /delete) removes its
   schedules.

   One primitive. Every command normalises to a stored record:
     Schedule { id, name?, session (uuid), prompt,
       trigger: once{at} | cron{expr} | every{ms, anchor} | loop{gapMs?},
       until?, while? (shell commands), max?, fired, expiresAt|null,
       catchup: "once"|"skip", by: "user"|"agent", state: active|paused,
       nextFire, lastFire? }
   `loop` re-runs after the previous run FINISHES (never overlaps); `loop`
   with no interval means the model self-paces (below). `once` is a stored
   timestamp, not a cron pinned to a date, so DST cannot move it.

   Commands (one registry in commands.ts, each with --help and examples):
   - `/in 90m <prompt>`, `/at 14:30 <prompt>` (once); `/every 30m <prompt>`;
     `/loop [5m] <prompt>`; `/cron "*/15 * * * *" <prompt>`.
   - `/schedules` lists (id, when, next fire, fired/max, expiry); with no
     arguments it opens a picker whose choices are pause / resume / fire now /
     cancel. `/cancel <id|name|--all>`, `/pause`, `/resume`, `/fire <id>`.
   - Both scopes: inside a session the commands act on THAT session's
     schedules; in the switcher `/schedules` lists ALL schedules grouped by
     session and /cancel takes any id. Creating schedules is session-only.
   - Flags: `--until/--while "<shell>"`, `--max N`, `--expires 3d|never`,
     `--name`, `--catchup skip`, `--dry-run` (print the next 3 fire times, create
     nothing).

   Friendly time parsing (src/when.ts, pure, injectable now and timezone):
   durations (90m, 1h30m, "2 hours", "in 2h"), clock times (14:30, 9am,
   "tomorrow 9am", "mon 09:00"), cadences ("every weekday 9am"), and raw
   5-field cron detected by shape. The friendliness is in the feedback: the
   command echoes its reading with the real time ("every 30m, first run 14:05
   (in 12m), expires in 7d, max 20"); an ambiguous input fails with a concrete
   suggestion ('"at 5" is ambiguous - try "at 17:00" or "at 5am"'); tab
   completion offers examples; a past clock time rolls to the next occurrence
   and says so, a past one-shot is an error.

   Daemon (src/scheduler.ts + daemon-handlers-schedule.ts):
   - The DAEMON owns the clock. One timer aimed at the nearest nextFire (no
     polling tick), injectable clock for tests. Persisted in `schedules.json`
     (writeJsonAtomic), keyed by session UUID like lineage.json.
   - Firing = deliverToSession, the path the message tool uses, with the text
     labelled `[scheduled "name" #3, run 4/20]` (received.ts style) so a fired
     prompt is not mistaken for a typed one. An inactive session is respawned.
   - A fire never interrupts: it waits while the session is streaming,
     compacting (`held`) or showing a permission dialog. At most one fire per
     schedule is pending, so a slow session coalesces instead of piling up.
   - After daemon downtime the default is `catchup: once` (one fire, flagged
     late); `skip` is opt-in; a once-schedule always fires late.
   - `--until/--while` are shell commands the daemon runs (with a timeout, no
     model): `until` succeeding completes the schedule with one final fire of
     the prompt; `while` failing ends it quietly. This is what makes "poll
     hourly" cost nothing.
   - Guards: default 7 day expiry on recurring schedules (shown), 1 minute
     minimum interval for model-run schedules, a per-session cap (20), tighter
     caps for agent-created ones, a global per-day fire cap; later, pause when
     the toriel_usage window is nearly spent. Deleting/trashing a session, or
     killing it, removes its schedules.

   Visibility: a clock marker and next-fire time on the switcher row (#9); a
   status-line segment ("sched 2, next 14:05"); a strip above the editor like
   the queued-message strip ("every 30m 'check build' - next 14:05"); a notice on every expiry, completion, cancel, hold and delivery failure, so a schedule
   never disappears silently (fires are visible in the session itself and in the daemon log); the
   picker above. One `schedules` broadcast feeds all of them.

   Agents self-configure: a pi extension (toriel-schedule.ts, built like
   toriel-agents.ts, reusing its `ask()`) registers three tools named after the
   Claude Code ones the models know: `toriel_schedule_create({when, prompt,
   until?, max?, name?})` (`when` is the same string the /in /at /every /cron
   parser takes, so there is one grammar; it returns the interpreted time and
   next fire so the model can check itself), `toriel_schedule_list`,
   `toriel_schedule_cancel({id})`. Scope is the caller's own session. A skill
   (pi/skills/scheduling) says when to use them: prefer `until` with a shell
   test over re-prompting, prefer long delays, cancel when done, tell the user
   what was scheduled. Self-paced `/loop`: the daemon appends a footer to each
   fired loop prompt telling the model to call toriel_schedule_create for the
   next run, or stop to end the loop.

   Prior art (Claude Code, from its tool descriptions): CronCreate/List/Delete,
   5-field local-time cron, `recurring: false` one-shots, fires only while idle
   (our wait-for-idle rule), session-only memory and 7 day auto-expiry (ours is
   durable but keeps the expiry), per-job jitter (not needed against our own
   daemon, but display the real next fire), a Monitor tool for event wakeups
   (our --until/--while is the token-free middle). Searching pi packages for an
   existing scheduling extension is still to do before building slice 5.

   Built so far (2026-10-31, branch scheduler): when.ts, scheduler.ts, the
   daemon wiring and commands, switcher/status markers and end notices, the
   agent tools (inside toriel-agents.ts rather than a separate extension) and
   the scheduling skill, --until/--while, self-paced loop footer. Deliberate:
   the agent tools take no --until/--while (a shell command would bypass the
   permission dialogs). Also built: usage-budget guard (pause at 95% of a
   provider window), per-day global fire cap (200), the strip above the editor,
   sleep inhibition (#21: systemd-inhibit idle:sleep while a turn runs or a
   run is due within 30 min; setting preventSleep). Ticket 435 (sleep and a
   dialog): a session whose turn is still streaming but which waits on an
   unanswered dialog holds the lock only for sleepDialogGrace (default
   30 min); past it the lock goes while that session is still streaming, a
   dialog of unknown age keeps holding (the daemon defends against missing
   timestamps), a session that only streams for foreground subagents holds
   until their children's dialogs grace out (a queued spawn keeps it
   holding; a background one counts only through its own turn), and an
   overdue schedule a graced session holds back stops holding too. Parked: the daemon tracks one dialog per session, so a
   replaced one's answer can re-enable holding; and a parent streaming for
   other work beside its graced-out foreground wait releases with it -
   accepted, the grace bounds the damage. Left: a /schedules picker
   with row actions.

   Slices: 1 when.ts parser + tests. 2 scheduler core + persistence (fake
   clock). 3 daemon handlers, protocol, /in /every /cron /loop /schedules
   /cancel. 4 switcher marker, strip, status (#9). 5 agent extension + skill.
   6 self-paced /loop, --until/--while, catchup, guards. 7 sleep inhibition
   while jobs are pending (#21).

## Usage and quota in the status bar (built 2026-10-24)

Goal: show how much of the account's quota is used (z.ai 5h / weekly, LiteLLM
budget, later Bifrost and Claude Code) next to context and cost, colored 0%
green to 100% red.

Decisions:

- **The key never leaves pi (trust boundary).** toriel does not read
  `~/.pi/agent/auth.json` or `models.json`. A small pi extension
  (`pi/extensions/toriel-usage.ts`, loaded into each child by flag) runs in
  toriel-spawned children only (`TORIEL_CHILD`), fetches the quota through pi's
  own model registry (`ctx.modelRegistry.getApiKeyForProvider`), and reports
  only percentages back as a `setStatus` record under the key `toriel-usage`.
  The daemon consumes that record itself (controllers never see it).
- **Normalized, producer-neutral report** (`UsageReport` in `src/shared.ts`):
  provider, source, plan, `windows[{label, pct, resetsAt}]`, optional `spend`,
  fetch time. The daemon keeps the newest report per PROVIDER (every session on
  that account shares it) and attaches it to each session's meta; the status bar
  only renders windows/spend and hides a report older than 30 minutes.
- **Adapters live in the extension, chosen by the model's provider/base URL.**
  Adding a provider = one adapter + one parse function (both unit-tested).
- **Cost of the approach:** each live child polls on its own (session start,
  model change, after each turn, at most once a minute per child), so N live
  sessions on one provider make N small requests. Accepted; revisit by letting
  the daemon say "someone just fetched" if it ever matters.

Adapters and their sources (verified from docs/community code on 2026-10-24,
NOT yet run against a live account - first run is the real test):

- **z.ai** (hosts `api.z.ai` and `open.bigmodel.cn`; pi's `zai-coding-cn` uses
  the latter): `GET <origin>/api/monitor/usage/quota/limit`. Undocumented by
  z.ai; taken from its own glm-plan-usage plugin and community tools (opencode-
  glm-quota, pi-glm-usage). Response `{code:200, data:{level, limits:[{type,
  unit, percentage, nextResetTime}]}}`; `unit` 3 = rolling 5h, 6 = weekly,
  5 = monthly (ignored). Pick windows by `unit`, never by position. Auth: docs
  disagree on a `Bearer ` prefix, so the adapter tries Bearer, then the bare key
  on a 401. May change without notice.
- **LiteLLM**: `GET <origin>/key/info` with the key as Bearer; reads
  `info.spend`, `info.max_budget`, `info.budget_reset_at`. UNVERIFIED: the docs
  only show this endpoint called with the master key and a `key=` parameter;
  whether a key may read its own info this way depends on the proxy version and
  settings. The adapter hides itself on any non-200. Fallbacks if it does not
  work: a user-supplied URL/headers setting, or reading spend from the daemon's
  own message_end usage totals.
- **AgentGateway** (ticket 442): `GET <ui-origin>/api/budgets/status` with the
  virtual key as Bearer, decimals arriving as strings (camelCase):
  `{budgets: [{apiKeyName, name, limit: {unit: "USD"|"Tokens", amount}, usage:
  {used, remaining, exceeded}, window: {start, end, durationMs, expired},
  onBudgetExceeded}]}` (from `crates/agentgateway/src/http/budget/status.rs`;
  documented as the UI/analytics API the `agctl standalone budgets` command
  calls). Every budget of the gateway becomes a window (`usd-24h` -> label
  `24h`, `window.end` the reset, expired counters report zero use, and one API
  key's name leads its labels when the gateway holds several keys - budgets of
  other keys can hit the schedule pause too, so this assumes the one-key
  setup a home gateway has); the USD budget furthest along also carries the
  $spend figure, token budgets are windows only (an `onBudgetExceeded: Audit`
  budget still shows its real usage, and can still pause scheduled runs,
  although the gateway would not have blocked it). The endpoint is served by the UI/admin API on the gateway's
  own traffic origin (same origin as `/v1`; the loopback admin port 15000 keeps
  another copy, unauthenticated but localhost-only), so a secured gateway shows
  it only to a `ui.policies` that accepts the key as bearer (an apiKey policy
  holding the same value along a login policy); a redirect to the UI login, a
  401, or an agentgateway without this API yields no report, like litellm's
  hides-itself-on-non-200. UNVERIFIED against a live gateway: tried against
  stand-in servers only; whether Ron's UI policies can be made to accept the
  virtual key on the API path is his config call (an oidc `sessionOrBearer`
  takes ID tokens from the IdP, not virtual keys).
  Follow-up: the `/api/costs/catalog` pricing endpoint could someday power a
  doctor cost check; agentgateway's model resources carry no `contextWindow`,
  so the model-metadata drift check stays litellm/bifrost-only.
- **Bifrost**: NO documented read endpoint for a virtual key's usage (the UI's
  key info sheet shows it; create/update endpoints return `current_usage`
  fields under `/api/governance/virtual-keys`). Not implemented. Candidates to
  try: `GET /api/governance/virtual-keys` (probably admin-scoped), or reading
  the `current_usage` from a key lookup once we have a real instance to test
  against.
- **Providers with nothing to report** (ollama, plain OpenAI-compatible hosts)
  show no usage segment.

### Claude Code as a session type: what this must stay compatible with

Recorded so the usage and status-bar work does not close the door (see also
"Bigger goals" below):

- The status bar and daemon speak `UsageReport`, not z.ai/pi concepts. A Claude
  Code backend produces the same report itself: its subscription limits are
  the 5h / 7d windows (`rate_limits.five_hour.used_percentage` /
  `seven_day.used_percentage` in the status-line JSON Claude Code feeds
  its `statusLine` command - see the `statusline-command.sh` Ron already has);
  whether headless/stream-json mode exposes them is UNCHECKED. If it does not,
  a tiny statusLine command can write them to a file the daemon reads.
- `SessionMeta` fields added for the bar (provider, thinkingLevel, ctxTokens,
  ctxMax, usage, cost) must be producible by any backend: a backend fills what
  it can and the bar omits the rest (it already hides absent segments).
- Context/cost come from the backend's own stats call (pi:
  `get_session_stats`; Claude Code: the `result` messages' usage and total cost
  in stream-json). The daemon should not sum events itself except as a bridge.
- Backend candidates seen for pi/Claude interplay (all third-party, review
  before use): `pi-claude-cli` (a pi provider that shells out to `claude -p`),
  `pi-claude-bridge` (pi provider over the Agent SDK, with session resume),
  `claude-code-tmux` (drives the interactive CLI in tmux), `pi-claude-code-auth`
  (reuses the Claude Code OAuth login - its README warns it imitates
  subscription traffic; avoid). These make Claude models usable INSIDE a pi
  session. A native "Claude Code session type" instead means a second backend
  next to the pi RPC child (see below); the two are different goals, and the
  provider extensions are the cheaper first step if all that is wanted is
  Claude models in toriel.
- Sessions-as-files: Claude Code stores transcripts under `~/.claude/projects/`
  (JSONL, different schema from pi's). `itemsFromFile` / compaction display /
  rewind / clear all assume pi's entry format today; a Claude backend needs its
  own reader behind the same functions, and rewind/clear/fork would need
  backend-specific semantics (or be disabled for it).
- Slash commands: the CLI-style parser and registries are toriel-side and
  backend-neutral; a backend can contribute its own commands the way pi's
  `get_commands` does.

## Building blocks already shipped (audit 2026-10-22)

Things pi/pi-tui give us for essentially free (* = wire-up only), found
while scoping M2:

- *Input history: our InputEditor extends pi-tui's Editor, which already
  has prompt history (addHistory + internal up/down with draft restore),
  an emacs kill ring, an undo stack, word navigation, and bracketed-paste
  handling with paste markers - we just never called addHistory. Roadmap
  #5 shrinks to "call addHistory on send"; #4's text paste is mostly
  handled by the editor itself.
- *Clipboard: pi-tui exports getNativeClipboard -> getText/getImage/
  getFilePaths (Linux via command-line tools, i.e. wl-paste/wl-copy).
  Ctrl-V text paste is nearly free; image paste = clipboard.getImage()
  plus the RPC image-content-parts check.
- Image display: pi-tui Image component renders images in the terminal
  (kitty protocol + PNG transcoder). Pairs with image paste: transcripts
  could show what was pasted.
- *Per-session /model and /thinking: the RPC protocol already has
  setModel and set_thinking_level; pi ships model-selector and
  thinking-selector popup components. Daemon passthrough + popup = new
  per-session commands.
- Rewind popup: pi's user-message-selector component (its escape-escape
  popup) - noted in roadmap #6.
- Search: alt-screen-search (search the transcript), fuzzyFilter/fuzzyMatch
  (ctrl-r, fuzzy pickers), session-selector-search (searchable session
  list - borrowable for the switcher).
- Rich output: Markdown/MarkdownTheme components, pi's diff and
  bash-execution components (proper tool-call rendering), Loader/
  CancellableLoader (animated working indicator), renderLatex (!).
- Mouse: pi-tui MouseRegion - clickable switcher rows are possible.
  ON THE ROADMAP, LOW PRIORITY (Ron, 2026-10-22).
- Terminal integration: formatProgramStatus emits OSC 7501 program status
  (idle/working/blocked + reason) - the terminal tab title could show
  "toriel: 1 working, 1 blocked on permission" without focusing toriel.
- KeybindingsManager: centralized keybinding config - user-configurable
  keys later.
- Colors toolkit: parseColor/okhsl/styleText - utilities for the
  solarized theme work.
- Core: buildSessionProjection (leaf projection of branched session
  files - the fix for interleaved-branch replay, currently deferred).

Caveat: the interactive-mode components (user-message-selector,
model-selector, diff, ...) are NOT exported from the package index -
importing by internal path works but is fragile across pi updates. Ron
flagged this as a concern (2026-10-22): when we first use one of these,
evaluate the best mechanism before committing to raw paths. Candidate
plan, in preference order: (1) one upstream ask exporting the interactive
components AND the theme (bundle both); (2) a single local shim module
(e.g. src/pi-internal.ts) that re-exports every internal path we use,
so a pi update breaks exactly one file with obvious fixes; (3)
version-pin + smoke-test on pi upgrades. Decide at first use, not before.

Bigger goals - design-arounds, not scheduled:

- Claude Code as a session type (compatibility constraints for current work
  are collected under "Usage and quota in the status bar" above): keep the daemon protocol agent-neutral
  (prompt/abort/history/session-meta are already generic); the session
  abstraction needs to grow a backend interface (spawn args, event
  mapping) with pi as the first implementation. Claude's headless
  stream-json mode is the counterpart; its project session files map onto
  the session=file model.
- Agent definitions (purpose-built agents; NOT a priority, recorded so we do
  not close it off - discussed 2026-10-22). A named record the daemon spawns
  from: model/provider/thinking, system prompt (inline or file), tool
  allowlist, mcp/extensions/skills/context-file switches, optional default
  cwd and first prompt. The motivating case is a tiny-model session where
  pi's default prompt + tool/MCP list overwhelms the model; pi already has the
  flags (--system-prompt, --no-tools/--tools, --no-mcp, --no-extensions,
  --no-skills, --no-prompt-templates, --no-context-files), so a "minimal"
  agent is only extra spawn args. Constraints to preserve:
  - The daemon SNAPSHOTS the resolved definition into a per-session sidecar
    (next to session-groups.json, keyed by session file) at spawn. Lazy
    respawn (`--session <file>`) must reapply it, or a deactivated tiny
    session comes back with the full tool list. Editing a definition only
    affects new sessions.
  - Keep launch config backend-neutral: pi flags live under a `pi: {...}` key
    so Claude Code as a session type (above) is not shut out.
  - Agent-spawned agents (later) name a definition; they never pass raw args
    (an arbitrary-args spawn command is command injection by a model).
  - Sidecar can record `agent` and `parent` for switcher tags ([tiny]) and
    grouping; forks/adopt inherit the agent.
  - Open: definition location (user file vs per-project .toriel/agents vs
    both), keeping some pi extensions while dropping others (-e with
    --no-extensions, unverified). Cheapest first cut: a hardcoded `minimal`
    profile + `/new <name>` + sidecar + tag. Not planned: inheritance,
    templates, per-agent permission policy, an editor UI.
- Agent inter-communication by name (forks included): the daemon becomes
  a message broker. Needs stable session names (rename exists; make names
  first-class + unique), an addressing scheme (@name), and a
  pi-extension-provided tool that talks to the daemon socket (the
  presence extension already proves the socket path). Forks should
  inherit reachability.
- Sub-agent spawning: same tool path as inter-comm - an extension tool
  asking the daemon to spawn a child agent and return a handle/name;
  composes with budget (below).
- Budget tracking: per-controller (later per-agent) token budgets. The
  daemon already sums tokens/cost per session; add budget config, a
  daemon-side stop/refuse condition, and propagation into spawned
  sub-agents (needs the spawn tool).
- Web interface: the daemon protocol is transport-agnostic JSON
  (LineSplitter over unix socket today); a web UI is a WebSocket bridge
  plus a re-implementation of the controller's rendering. Keep daemon
  state terminal-free so this stays possible.
- Image paste into sessions (BUILT 2026-10-25 as ctrl-v with an [image #N]
  marker in the chat box; still open: show the image in the transcript, and
  downscale big ones; X11 path (xclip) written but never run). Original notes
  (Ron 2026-10-24): wl-paste ->
  controller -> daemon -> child. Verified 2026-10-24: pi's RpcClient
  `prompt(message, images?: ImageContent[])` (and steer/followUp) carry image
  parts, so the protocol supports it; toriel's `prompt` command is text-only
  today and would grow an `images` field. Gate on the model: pi drops images
  for a model whose entry lacks `input: ["text","image"]` (the read tool says
  "Current model does not support images"; hit 2026-10-24 on a LiteLLM model
  in models.json), so paste must check the session's model (`get_available_models`
  does not return modalities - read it from pi's registry or the child's
  state) and say so instead of silently sending nothing. Show what was
  pasted in the transcript (pi-tui Image component, see the clipboard notes
  above). Size matters for small local models (a 1.5 MB PNG overran a 16K-
  context Gemma): consider downscaling before sending.
- Tool manager (FUTURE GOAL, Ron 2026-10-23; supersedes "Extension manager"):
  one place to see and control what a session can use: pi extensions, MCP
  servers and individual tools, per session or per agent profile, instead of
  hand-editing settings and dotfiles. Building blocks that exist today: toriel
  owns pi/extensions and loads them by flag (resources.ts); pi's `packages`
  setting and `pi install` / `pi config`; `defaultTools` with +name/-name
  entries; `--tools` / `--no-tools` / `--no-extensions` / `--no-mcp` child
  flags; `tool_search`/`codemode` built-ins; `pi.registerMcpServer()`. Likely
  shape: a switcher-style list of tools/extensions/servers with on/off per
  agent profile (ties to "Agent definitions": the profile snapshot records
  the loadout, since a lazy respawn loses launch flags), plus install/update
  of the extensions toriel ships. Open: whether to flip tools on a LIVE
  session (pi's RPC surface for active tools is unverified) or only at
  spawn; where profiles live (the toriel settings file is the natural home).
  Today's de-facto version is resources.ts (toriel's own pieces, by flag) plus
  pi's own settings for everything the user chose.

## Risks

- pi-tui and the RPC protocol move with pi: pin the pi version; adapters
  isolated one-per-module; re-verify markdown reuse each upgrade.
- Two protocols to maintain (pi rpc + controller/daemon), three event
  vocabularies to normalize (pi events, session file entries, daemon
  records).
- Unified transcript model (live + replay) is the design linchpin; get it
  right before chrome.
- Memory per child unmeasured; cap + lazy deactivation mitigates.
- Exclusive-attach semantics can surprise (controller died while attached:
  daemon must release the lock).

## Session bridge (designed + built 2026-10-29; #16/#52/#47 successor)

Replace text-labeled `prompt(..., "steer")` injection of messages from other
sessions with a pi extension ("the bridge") that owns a per-session,
id-tracked injection queue, with graceful fallback to the legacy path.
Implements the #52 "option B" direction (authoritative state + events as
invalidation) on the write and queue-read paths, and fixes #16's pains
(history pollution, naming side effects, delivery that can strand) without
a pi fork. Only messages FROM OTHER SESSIONS use it: the user's own prompts
(including ones held during a compaction) stay ordinary user messages, so
rewind, naming and history behave as before.

Revised after review the same day: the first version held a second,
persistent socket per pi process (registry by session file, reconnect timer,
pid matching). It was replaced by the command route below, which uses the
pipe the daemon already has to each child and removes the whole class of
"which process is this" bugs (a stray pi opening the same file stealing the
bridge, a changed session file after /clear, a dead socket).

### Verified pi facts (spiked 2026-10-29, pi 1.3.0 installed / 1.4.0 pinned)

- An RPC `prompt` whose message names a registered extension command is
  handled immediately even during streaming; the command text never becomes a
  user prompt. The handler receives the raw argument string. `get_commands`
  lists the command (how the daemon detects the bridge).
- `pi.sendMessage({customType, content, display, details},
  {triggerTurn: true})` from a handler starts a run; over RPC the message
  streams as `message_start`/`message_end` with `role: "custom"`,
  `customType` and `details` intact. Checked against the real pi through the
  real daemon, not just the fake.
- `turn_end` and `agent_before_settle` handlers return
  `BoundaryResult {entries?, continue?}`; entries may be `custom_message`
  drafts and `continue: true` buys one more provider request with them in
  context. Entries appended this way are NOT announced as `message_*` events:
  pi emits `entry_appended {entry}` instead (with `details.id` intact), so
  the daemon and the controller handle both shapes.
- `ctx.ui.setStatus(key, text)` reaches the daemon as an
  `extension_ui_request` (the channel toriel-usage already uses).
- pi documents that a steer's queued state "is not guaranteed to remain"
  (rpc-commands.md) - the loss #47 hit is acknowledged upstream.

### Protocol

No new sockets or client commands.

- daemon -> bridge: `prompt("/toriel-inject {"id": "b7", "text": "<labeled
  body>"}")` over the child's RPC pipe. `text` is the formatReceived-labeled
  body, so the model sees what it always has and the controller renders the
  "from" row by parsing it.
- bridge -> daemon: `setStatus("toriel-bridge", {v:1, kind, ...})` with kind
  `injected {id}`, `failed {id, error}` or `requeued {ids}`. Only failures
  and recoveries need it; the append itself is seen directly (below).
- Confirmation: the daemon acks an inject when pi announces the append
  (`entry_appended`, or `message_end` with `role: "custom"`, carrying the id).
  The `injected` status is a second, redundant route.

### Delivery (extension, pi/extensions/toriel-session-bridge.ts)

`InjectQueue` holds `pending` (waiting for a chance) and `inflight` (handed to
pi, not yet seen in the transcript). Busy state is tracked from
agent_start/agent_settled.

1. idle: move one pending message to inflight and
   `sendMessage(custom toriel-inject, {triggerTurn: true})`; a throw reports
   `failed`.
2. mid-run: `turn_end` returns all pending messages as custom_message entries
   with `continue: true`; they move to inflight.
3. end-of-run: `agent_before_settle` does the same, closing the exit race that
   stranded steers (#47).
4. Confirmation from the transcript: at `turn_start` inflight ids found in the
   session branch are reported `injected`; at `agent_settled` those still
   missing (an abort between the hook and the append) go back to the front of
   `pending` (reported `requeued`) and are delivered on the next chance. Never
   requeued mid-run, when the append may just be late.
5. Aborted turns hand nothing over; messages stay pending, like queued
   steering. `session_shutdown` drops the queue (the process is going away).

### Daemon

`daemon-bridge.ts`: `BridgeTracker` (per daemon session id: injects handed
over and not yet confirmed, unique ids, the warn-once set), `injectedId`,
`parseBridgeReport`. `daemon-handlers-bridge.ts`: `deliverToSession` sends the
inject command when `s.sessionBridge` is true, else steers (warning once in the
log). `ChildManager.detectBridge` looks for the command in `get_commands` at
start and caches it as `s.sessionBridge` (shown in the session meta).
Failures: a refused command, or a `failed` report, hands the text to pi's
steering queue so it is not lost. A child that goes away with unconfirmed
injects broadcasts `exited` with a reason naming them, and the controller shows
it, so the sender's "delivered" is never silently untrue. The #47 refreshMeta
re-sync keeps held and bridge-pending texts in the strip.

### Visibility

A running session without the extension has `sessionBridge: false`; the
switcher notice line says how many (`bridgeNotice`; restart them). It was
log-only in the first version.

### Controller rendering

`toriel-local-command` is the same path with a different type: a `!command` result (ticket 291, built 2026-11-25). The daemon used to steer the result as a user prompt in a text wrapper, and every consumer (naming, history, rewind, transcript, the chat bridge) then had to parse the wrapper back out to tell it from something typed. Now `/toriel-inject` takes an optional `type` (allowlisted in the extension) and `data` (merged into `details` beside the id), `deliverToSession` takes the same as `InjectKind`, and consumers branch on `role: "custom"`. Behaviour change: such a result is not a rewind point. Still text-labelled user messages, to move the same way: scheduled prompts (`[scheduled #N]`) and the no-bridge fallback of `[from NAME]`.

`toriel-inject` custom messages render as "from NAME" rows: `message_start`
(idle delivery), `entry_appended` (boundary delivery) and `itemsFromMessages`
(replay) each have a branch; rewind excludes them like received labels.

### Known limits

- A message held during compaction (from another session) is delivered through
  the bridge on release; the user's own held prompts are not.
- A session whose first input is such a message has no user message to name it
  by; it shows as an unnamed session until it has one.
- Images are never part of an inject (messages between sessions are text).

### Deliberately out of scope

Follow-up-mode injection, injecting into external (non-daemon) pi
processes, per-message delivery receipts surfaced in the UI, and the
#52 full snapshot-epoch transport (this is its write/queue half; the
read half is below).

## Display state: events invalidate, snapshots reconcile (#52 read half; 2026-10-29)

Problem: a controller's view is built by patching it with events. Whatever an
event stream misses (a controller not attached, a daemon restart, a boundary
entry that arrives as `entry_appended` instead of `message_start/end`) leaves
the view wrong until something replaces it. The rule: **events are hints that
update the view cheaply; a snapshot of pi's own state is the truth, and a view
is replaced from a snapshot whenever the two may differ.**

What is snapshotted: the transcript, via the existing `history` message
(`historyOf`: pi's `get_messages`, or the session file after a compaction).
Everything else already has a pull path: session metadata (`sessions`
broadcast, rebuilt from `get_state` by `refreshMeta`), the queue strip (the
`pendingMessageCount` re-sync at settle/start), dialogs (the daemon's
`pendingDialog`, resent on attach). Not snapshotted: scroll position, expanded
state, the editor.

When re-syncs run:

1. **Connect / reconnect**: the daemon's initial sync (history for every live
   child); the controller replaces each view and drops its transient state.
2. **Settle (drift check)**: `digest {messages}` after every run; a settled
   view whose seen-message count differs asks for `resync`. Never judged
   while streaming: events are in flight and a snapshot would race them.
3. **After operations that rewrite the transcript** (compact, clear, rewind,
   reload): the handler sends history, as before.

How the two event shapes reconcile: both are only ever *added* to the view by
`applyEvent` and both count as one message in `messagesAdded` (`message_end`
for user/assistant/toolResult/custom, `entry_appended` for custom messages), so
the count equals what `get_messages` holds regardless of which shape carried
the message. Assistant streaming is bound to the item its own `message_start`
opened (`view.streaming`): update/end events never fall back to "the last
assistant item", which is what drew thinking above newer output (#49) when a
start was missed. A message_end with no open item becomes a new item at the
end.

Known gaps: `bashExecution` messages have no message event, so `!command`
costs one false-alarm replay; the check is a count, so a same-count content
difference is not caught (a hash of roles + timestamps would be the next step);
metadata and the strip are reconciled by their own checks, not by the digest;
the data-driven item model (no TUI components in state) stays parked.

## Permission grants (designed + built 2026-11-01; #81, #64, #47, #82)

Full design, threat model, spike results and the list of where the build differs from the
design: `docs/permissions.md`. Summary: pi-permission-system keeps "for this session" grants in
memory only, so the daemon keeps its own per-session grant store (`permissions.ts`,
`permissions.json`) and a `toriel-grants` extension answers pi's `ask`s through pi's
authorizer chain. Saved grants come back dormant after a restart until `/permissions restore`.

Parked from that work:

- Let a model keep working while a permission ask is pending (Ron, 2026-11-01). The link
  could return `deny` with a reason ("awaiting approval, continue other work") instead of
  leaving the call blocked; toriel parks the request, shows it independent of the turn, and on
  approval adds a timed grant and tells the session to retry. Reuses the grant store. Risks: the
  model must retry on its own (weak models will not, or will loop), and a pending-approval
  object needs UI that exists apart from a blocked child. Pairs with #88 (auto-deny) for
  unattended runs.
- (built, ticket 94: `toriel_permission_check`, an agent asks whether one action would run without a prompt; docs/permissions.md "The agent tool".)
- Wide hand-written grant patterns (`git *`, glob-matched against the ask's value); per-project
  scope as an explicit opt-in; `--permit` on schedules for unattended runs.
- Sandboxing the agent (the container ticket) is the only thing that makes a grants file safe
  against an agent that tries; the path rule is a speed bump (it misses `python -c` and
  variable-built paths).

## Background commands (built 2026-11-02, slices 1-2; #97, #8)

Built: `pi/extensions/toriel-jobs.ts` replaces pi's `bash` with a same-named tool that adds
`run_in_background`, plus `toriel_job` (list / output / stop). User-facing behavior and limits:
docs/reference.md "Background commands".

Decisions and why:
- **Same name, not a new tool.** pi-permission-system gates by tool name and command, so a tool
  called `bash` keeps every `bash` rule and grant with no setup. A differently named tool would
  need a `shellTools` entry in the user's permission config (a setup requirement, so a doctor
  check) or it would bypass the `git *` / `sudo *` rules. Verified with real pi: a background
  `sudo -n true` was stopped by the `sudo *` rule.
- **Foreground stays pi's own code.** `createBashToolDefinition(...).execute` is called as is.
  Only the background path spawns anything. A background job gets pi's PATH (its vendored bin
  directory; `getShellEnv` is not exported, so `shellEnv` repeats it) and the PI_* session
  variables.
- **The session owns its jobs.** Detached process group, SIGKILL on `session_shutdown`. Simple,
  and matches Claude Code. Cost: a pi that is SIGKILLed or crashes leaves its jobs running, and
  they lose the 2-hour cap and the exit notice along with the pi process that enforced them.
- **The exit notice is sent from inside the extension** with `pi.sendMessage(..., {triggerTurn:
  true, deliverAs: "followUp"})`, not through the daemon bridge; the transcript shows it
  because `isInjectType` accepts `toriel-job`.

Slice 3, the user key (#8, built 2026-11-02, with #100):
- **Custom `operations`, not `spawnHook`.** `spawnHook` only rewrites the command, cwd and
  env of pi's own spawn; it never gives up the child, so it cannot hand a running process to
  the registry. pi's bash tool accepts `operations.exec(command, cwd, {onData, signal,
  timeout, env})`, and everything above `exec` stays pi's code (output accumulator, truncation,
  full-output temp file, streaming updates, renderers). So the extension supplies an `exec`
  backed by `JobRegistry.runForeground`.
- **Foreground = registered process.** Invisible until moved (id `fgN`, no listing, no log
  kept after it ends, no notice) and not counted against the 5-job limit: a refused foreground
  command would break pi's contract that bash runs. The limit applies at the moment of the
  move; a command past it stays in the foreground and the notice says so.
- **The move resolves `exec` with exit code 0** after writing a note into the output stream
  ("moved to the background as job jN ..."), so pi returns a normal, successful tool result;
  the process keeps its stdout/stderr pipes and writes the log from then on.
- **Reaching the extension.** The daemon sends the extension command `/toriel-background`
  with `child.prompt` (the same channel as `/toriel-inject`, handled at once mid-turn). It
  first checks `getCommands` for the command, because pi would otherwise treat the text as a
  prompt for the model (a session started before this extension version has no such command:
  the user gets "restart the session"). The result comes back as the extension's `notify`.
- **Key.** `ctrl-b`, taken only while the agent is working, so it stays cursor-left when
  idle; `/background` is the same action. No tmux concern (the author does not use it).
- **`!command` environment (#100).** `bangEnv` gives the daemon-run command the child's
  toriel variables, `PI_SESSION_ID`/`PI_SESSION_FILE` and pi's bin directory on PATH; the
  model variables are omitted on purpose.
- Not done: pi's `shellPath` (plain `bash` is used for foreground too now, a change from
  slice 2; `getShellConfig` is not exported). `commandPrefix` was never applied: the override
  builds pi's tool without options.

Not done (slices 4+):
- `/jobs` (list, tail, stop) and a status segment (`STATUS_KEY` is set; nothing reads it yet).
- Moving a `!command` to the background (the daemon runs those, not pi; they would need to
  become jobs of the session's pi, or the daemon would need its own registry).
- A daemon-owned registry, if jobs must survive `/stop` or pi crashes (needs a `job_*`
  protocol, an orphan sweep on daemon start, and a decision about who gets the notice).
- `commandPrefix` / `shellPath` from pi's settings are ignored for background jobs (plain
  `bash`).
- Jobs in subagent sessions and whether they count against the spawn limits (ticket 5).
- A profile that names `bash` in `tools:` without `toriel_job` can start jobs it cannot list or
  stop (see agents/README.md).

## Client/daemon identity and isolated instances (#105, #106, built 2026-11-02)

Found while verifying #8: a stray controller from the main checkout kept restarting a main-checkout
daemon, and a branch controller's new request got 30 s of silence. Two parts.

- **Handshake.** The daemon sends `hello` before the first session list; the controller compares at
  every connect. `protocol` (hand-bumped integer) blocks, the content `fingerprint` only warns. Decided
  against comparing git hashes: a commit cannot tell a daemon from main apart from a worktree with
  uncommitted edits on top of the same commit, which is the case that went wrong. The hash is the label
  for people. The ticket suggested path + size + mtime; content is used instead because mtime differs
  between two checkouts of the same code (a fresh `git checkout` sets it to now) and the whole tree is a
  few hundred KB, hashed once at start. A daemon with no hello counts as older and only warns: blocking
  would lock out the one daemon that still works. The blocked state allows `list` and `shutdown` only,
  enforced in `DaemonLink` so no caller can forget it.
- **Isolation.** One variable (`TORIEL_PROFILE`, set by `--isolated [name]` before `config.ts` loads,
  so the daemon it spawns inherits it) derives every path. It does not isolate `~/.pi`, and a
  `--seed` option is not built. `kill-server` watches for a respawn rather than trying to find other
  controllers: the daemon cannot tell which checkout a controller runs, and what matters is the
  observable fact that a new daemon appeared.
- Not done: a per-session "child predates the daemon's build" marker (ticket item 5): children do not
  outlive the daemon today. Per-request refusal of unknown types (from #8) stays as the second line of
  defence for a daemon that is new enough to answer.

## /performance: throwaway transcript analysis (ticket 143, 2026-11-05)

A session command that runs a toolless `pi --print` over a capped copy of the session's transcript
with a fixed review prompt and shows the report in the info panel. Built on the /btw machinery:
`btw.ts` gained a `sideRun` (the temp-copy + print-run that `askBtw` now calls; the copy goes
through an optional `prepare` transform), and `performance.ts` holds the prompt, the cap and the
save. Decisions: the handler does not call `liveMeta()` (it only reads the session file and spawns
pi itself, like /btw; a sleeping session stays asleep); only a tail excerpt of the transcript (the
session header plus the most recent whole lines) is sent as raw context - see the addenda below
for how the excerpt was sized and why the tail cut is safe; timeout is
5 minutes, SIGKILL; results auto-save under `$XDG_DATA_HOME/toriel/performance/`.

Addendum (ticket 147, 2026-11-05): the cap became a tail plus header. The prefix cut
reviewed a session's beginning, not its current state, so `capTranscript` now keeps the session
header (first line) plus the most recent whole lines that fit, with `[toriel: N earlier entries
omitted ...]` between them. This is safe because of how pi loads a session file
(`pi-coding-agent/dist/core/session-manager.js`): `parseSessionEntries` (:90-103) JSON-parses each
line and silently skips malformed lines, so the note line never reaches the model; `_loadEntries`
(~:727) only looks for the `type: "session"` header line and starts fresh without one, so the kept
header is enough; `buildSessionPath` (:124-145) walks `parentId` up and a missing parent just ends
the walk, so dropping middle entries leaves exactly the kept tail chain - no crash, nothing of the
tail lost. Before fitting, a line over 64 KiB has every string value over 8000 characters cut to a
`...[N characters cut]` marker (`clipEntryLine`), keeping the line valid JSON, so one huge tool
output survives instead of being dropped whole. `truncated` now means entries were dropped (not
"file over cap": clipping alone can bring a file under the cap), and the prompt - not just the
file note - says the earliest entries were dropped, because skipped lines never reach the model.

Addendum (ticket 149, 2026-11-05): the cap is now `TRANSCRIPT_TAIL_BYTES` (256 KiB) and the
prompt carries a mechanical stats block. The profiler exists so the model interprets measured
numbers instead of eyeballing a raw transcript: `performance-profiler.ts` (pure, no fs) makes one
pass over the full transcript text - malformed lines skipped exactly like pi's
`parseSessionEntries` - and yields span/entry count, per-model usage and cost plus the
cacheRead-vs-(input+cacheWrite) ratio, per-tool calls/errors/duration/output bytes, the five
biggest single tool outputs, repeated file paths, exact `bash` command repeats (plus a
normalized repeat count when collapsing digit runs and quoted strings finds more), the three
longest tool durations, the three biggest gaps between consecutive assistant messages, and
compaction count with the last `tokensBefore`. `runPerformance` profiles the whole file, caps
the copy to header + the most recent whole lines within 256 KiB (the omission note and the
prompt's dropped-entries line now say "tail excerpt"), and the prompt is the review prompt,
one framing line, then `renderProfilerStats` - every list capped at five so the block stays
around 1-3 KB even for a big session. The raw tail excerpt is still sent for qualitative color.

Parked (out of this ticket):
- ~~`/performance --keep`: leave the analysis run in the switcher as a real session for follow-ups.~~ Delivered by ticket 158 (2026-11-06): the report opens as a seeded review session (`performance review <date>`, starts asleep).
- Filing the findings as Vikunja tickets.
- Analyzing lineage (forks/subagents) instead of one transcript.

## Directory-scoped sessions: 148 phase 1 (probed 2026-11-06; board 6)

The sandboxing program (docs/file-handling-proposal.md, "Toriel - Sandboxing" board) ran its
verification-first phase: pi-permission-system 42.0.0 source is unpacked at
`~/projects/pi-permission-system-src` (npm tarball; raw TS, no dist, pi loads it via jiti). Probes
live in the (uncommitted, outside this repo) worktree `~/projects/toriel-worktrees/phase1-scope-probes`
@ `eb434f5` (`FINDINGS-148-phase1.md` + `probes/` scripts and outputs), together with
`SPEC-148-phase1.md`/`SPEC-148-scope.md`. The conclusions are inlined below; the later specs
(`SPEC-163-T1.md` ... `SPEC-177-clean-worktree.md`) are in `docs/specs/`.

Findings that shape everything downstream:
- The guard is ask-path only: a config ALLOW on the covered surfaces short-circuits the authorizer
  chain before the link (P4), so the doctor must flag operator allows on
  path/path_write/external_directory_write/write/edit for scoped sessions (ticket 165).
- The matcher's `matchValues()` is lexical ∪ canonical, so a `W/**` allow matches a symlink that
  points out (P2 symlink-alias bypass). The link must decide on canonical `boundaryValue`, never
  the pattern text. Rule precedence is last-match-wins (`rule.ts:107`), so `"*": deny` must come
  BEFORE the `W/**` allow.
- Bash side effects go through a tree-sitter parser (21/24 corpus caught); misses: `dd of=`,
  var-expanded redirect, command-substitution redirect, `eval` not fail-closed (tickets 168-171).
  Program-side effects (interpreters, make) remain residue until the phase-5 sandbox (166).
- Read jail deferred (167): expressible but needs a link-side allowlist whose failure mode is a
  silent hard-deny of a needed read.
- Headless deny never hangs; a throwing link blocks with a generic reason (links must not throw).
- Agent audit: no shipped profile needs shell git or `git_write`/`git_net`; scoped `implement`
  prompts must keep git out (the manager commits) - ticket 164.

Follow-ups filed: 163 (T1 scope deny link via TORIEL_SCOPE_ROOT in child env), 164 (T2 profile
`scope` field, default-on), 165 (T3 doctor), 166 (T6 sandbox spike), 167 (T7 read jail), 168-171
(T4a-d parser gaps). T1 is the keystone: 165 and 166 are blocked on it.

Addendum (2026-11-07): T1 is implemented on branch `phase1-scope-deny` (spec: `docs/specs/SPEC-163-T1.md`, built from a step-0 probe of the real gate stack). The link's COVERED set is
`external_directory_write`, bare `external_directory` (the edit-tool family fold - discovered by
the probe: an edit outside the cwd surfaces as the bare family, not a directional surface) and
`path_write` defensively; in-cwd asks carry bare `write`/`bash`/`read` surfaces and defer. The
phase-1 rollout is deliberately narrow: only a profile session whose cwd is a linked-worktree
root is scoped (`scopeRootFor`), T2/T8 own the broader default-on.

Addendum (2026-11-09, T2): ticket 164 shipped the profile opt-out: `scope: none` in an agent
file's frontmatter (the only legal value; any other throws at parse, absent = scoped when the
spawn qualifies) makes the daemon skip setting `TORIEL_SCOPE_ROOT` for that profile's sessions
(`agents/README.md`, `src/agents.ts` `scope`). Two decisions recorded with it:
`PI_SUBAGENT_PARENT_SESSION` stays unset for scoped children (P5 verified un-granted asks
resolve as a fast legible deny, and the scope guard denies covered writes before the forwarding
path, so there is nothing a parent session could approve that should override the scope; revisit
only if a real session shows a need), and the agent git-via-MCP audit folded in as a verified
no-op: `agents/implement.md:19` and `agents/test-runner.md:16` already forbid git mutation and
no shipped profile names `git_write`/`git_net` (`test/agents-shipped.test.ts` enforces), so no
`agents/*.md` changed.

Addendum (2026-11-09, T8, later same day): ticket 172 extended scoping to every profile spawn - the scope root
is the launch directory's realpath, not just a linked-worktree root (`scopeForSession`,
`src/scope-root.ts`). Three decisions with the why:
- One env pair, two modes: `TORIEL_SCOPE_MODE` ("deny"/"ask") joins `TORIEL_SCOPE_ROOT`; deny
  exactly when the launch cwd is a linked-worktree root (T1's incident), ask otherwise.
  Un-profiled sessions and `scope: none` profiles stay unscoped, and subagents inherit the
  parent's cwd, so an agent tree is bounded by its root session's launch dir.
- Invalid env in ask mode defers, never denies: deny mode keeps T1's fail-closed deny (P6), but
  in ask mode the guard cannot know inside from outside and the mode's promise is "prompt,
  never silently allow" - an unusable root defers every covered write (more prompting, never
  less). The link still never throws.
- `TORIEL_SCOPE_MODE` defaults to deny: a root without a mode (older daemon, hand-set env)
  behaves exactly as T1 shipped.
T3's doctor check needed no change (it flags config allows that would short-circuit the chain
regardless of mode). Review note (Claude, F1): ask mode is observably a no-op today - the link
runs only on asks, so a config allow short-circuits it like any other; ask mode ships as the
boundary marker and the seam for a future pre-config prompt mechanism, and the docs say so
(reference.md TORIEL_SCOPE_MODE). The same review flagged F3: `btw.ts` and `summarize.ts` spawn
pi with a `{...process.env}` spread, so a daemon started inside a scoped session leaks
TORIEL_SCOPE_ROOT/MODE into those children - fixed here by stripping both (pre-existing for
ROOT, now closed for both).

Session wrap-up 2026-11-06 (unpushed): main `69817c3` (docs) <- `2b6474f` (AGENTS.md board line)
<- `97ad4c2` (qwen defaults for implement/explore/summarize/test-runner/triage; implement
maxTurns 120). `/performance` flow final shape: review session opens at command time, report
delivered into it as a message (f1ca255, ticket 158 closed). Delegation rule of record: briefs
never teach permission bypasses; scripts spawn gated binaries only when execution is the test
subject; workers' own repo ops go through the MCP git verbs.

## File triggers (/watch, board 98, built 2026-11-12)

`/watch <path> <prompt...>` is a schedule whose trigger is a file change
(`Trigger` kind `watch`, no clock slot at all) instead of a time. Design of
record: it rides the scheduler unchanged - idle-gating, caps, daily limit,
expiry, retries - and a new `WatchManager` (daemon-watch.ts) turns `fs.watch`
events into `Scheduler.triggered(id)`. The pending fire is consumed before
delivery so a change mid-delivery is a new fire, not a lost one; a failed
delivery restores it. Live-only by design (inotify neither wakes a sleeping
machine nor replays); user-only in v1 (the agent schedule tool cannot express
a watch). Details: reference.md "File triggers"; the watcher's traps (atomic
saves, burst cooldown, replaced directories) are in file-watch.ts's header.
Parked: recursive watches and globs, a catch-up check on resume, an agent
tool, and a watch on a special filesystem (/proc, /sys) arms but never fires.

## T10 session-wide write grant: finding kept, design superseded (2026-11-10; board 175)

Recovered from an abandoned branch (`park-t10-note`). The finding still holds: pi-permission-system
42.0.0 (`src/authority/delegation-envelope.ts`, `encloseInDelegationEnvelope`) caps any link `allow`
on the `path` and `external_directory` families to `defer`; only the "nothing-on-disk" license on
`external_directory` asks passes, which a write never carries. That is why a link-side grant cannot
cover file writes, and why `GrantStore.add` refuses capped surfaces unless the grant is made from the
open prompt (`source "dialog"`).

The note originally parked the one design that works: the daemon answers a covered file-path
permission `select` dialog itself ("Yes") in `ChildManager.onEvent` (`src/daemon-children.ts`),
before any controller sees it. Ticket 194 built that, narrowly: only for grants the user made by
answering the file-path prompt (with an editable pattern), never for the grants file or pi's own
config, with a notice naming the grant each time. docs/permissions.md "File-path grants" is the
current description. What was parked is the wide form, a session-wide `*` write
grant ("auto mode"): it circumvents a deliberate cap of the package, and a sandbox that confines the
child (board 166, `docs/sandbox-spike.md`) makes it unnecessary. **Built later as ticket 213 (2026-11-14),
in a different shape**: not a grant (nothing is stored, no pattern, no cap circumvented in the file) but a
per-session, in-memory mode in which the daemon answers the prompt dialogs itself, behind an always-ask floor
of credentials, destructive commands, pushes and writes outside the directory (docs/reference.md "Auto mode").
The sandbox is still the real boundary; the floor is a lexical convenience on top of it. The broader question, layer on the
package or own the gate through pi's `tool_call` hook, is board 189.

## Scoped-session guard: phase 1 probes (board 148)

Recovered from an abandoned branch (`phase1-scope-probes`). The probe scripts and their output are in
`probes/scope-guard/`; the specs and the write-up are `docs/specs/SPEC-148-scope.md`,
`SPEC-148-phase1.md` and `FINDINGS-148-phase1.md`. Headline results: the guard caught 21 of 24 bash
cases (misses: `dd of=`, variable-expanded and command-substituted redirects, `eval`); a config
`allow` short-circuits the permission chain, so the guard's deny is reachable only on `ask` (the
doctor flags operator allows on the covered surfaces); the last matching pattern wins, and a symlink
alias bypasses a pattern match, so a link must match the boundary value; a throwing link blocks with
a generic reason, so a link must never throw; a headless deny never hangs. Some of this predates the
bwrap sandbox (#38) and may be superseded; read it as history.

## Naming: one authority (ticket 156, built 2026-11-13)

Design of record: docs/naming-design.md (the review). What is built:

- The daemon decides a session's name; pi's report is only an observation. `DaemonSession.wantedName`
  (with `nameSource`) is the name toriel meant it to have; `sessionName`, which controllers display, is
  `wantedName` while there is one, so a fork never shows its parent's name. `src/daemon-naming.ts`
  (`DaemonNaming`, on `DaemonContext.naming`) is the only code that decides or writes a name.
- `claim(s, requested, {source, ifUnset?})` is synchronous: trim, one line, cap 120, then `uniqueName`
  over every other session's `wantedName ?? sessionName` (inactive ones included) - ` #2`, ` #3`, never a
  refusal - recorded before any await, so two simultaneous requests cannot both get a name. `source: "auto"`
  never overrides a `"user"` name; `ifUnset` is a compare-and-set for the future auto-namer (62).
- `apply(s)` writes it. With a child: `set_session_name`, then `get_state` must report it, up to three
  attempts (waits 100, 300 ms), each rpc raced against 5 s because pi's RpcClient has no timeout. Not
  confirmed = `verified: false`, never a throw (a fork's file exists already; orphaning it over a name would
  be worse); the wanted name stays and the guard below keeps asserting it. Without a child: pi's own
  `SessionManager.appendSessionInfo`, read back; a failure there is a real error and gives the claim back.
- The guard: `refreshMeta` (every settle, `compaction_end`, most handlers) already fetches pi's name, so
  `noteObserved` is one comparison. A mismatch re-sends the wanted name, fire and forget (the next refresh is
  the verification): at most once per 30 s and five in a row, then it logs once and stops until the name
  converges or is set again. Not while the session is starting or a write is being verified. This is what
  repairs a compaction that leaves the name entry off the active branch.
- Callers: `/fork` (`handleAdopt`: claim before the start so `--name` and the fork record use the final
  name, `apply` inside the `spawning` window, non-fatal, `recordFork` records the applied name) and
  `/rename` (`handleRename`: also covers a session with no process and a bare file). Both answer with
  `{name, nameVerified}` (PROTOCOL 6); the controller still makes a name unique first, now only as a preview,
  and says "renamed to X #2 (X is taken)" and when pi has not confirmed it.
- Test double: `FAKE_PI_NAME_MODE` in test/fixtures/fake-pi.mjs resolves names like pi (entries in the file,
  a fork starting as a copy, the latest on-branch entry wins) and injects `ignore:N` / `fail:N` / `delay:MS`
  faults; `FAKE_PI_COMPACT_ORPHANS_NAME=1` models the compaction case. test/naming.test.ts is the module,
  test/naming-daemon.test.ts the daemon.

PR 2 (same day) moved the remaining writers onto it: `/new` and spawn (`handleSpawn`) and a wake that carries a
name (`handlePrompt`) claim synchronously, start pi with `--name`, and check it in the background
(`applyInBackground`, so the first paint is not delayed; only for a session that has no name yet, as before);
a subagent (`daemon-subagents.ts`) claims its `"agent: description"` name synchronously with its record, which the
book needs and which keeps parallel calls from sharing one, and checks it in the background (a `context: fork`
subagent starts as a copy of its parent's file, so it had the same bug). A failed start gives the claim back.
`Controller.uniqueSessionName` stays on purpose, as the preview: it is the only code that sees the names of
session files the daemon never registered, and deleting it would let a new name collide with those until the
daemon reads them too.

Parked: what to do about a rename pi reports that the daemon did not issue (an external or in-session `/name`;
today the wanted name is re-asserted up to five times, then left), `uniqueName` turning a user's own `Task #5`
into `Task #2`, reading the names of unregistered session files into the taken set (then the controller's
preview can go), and the auto-namer (62), which is now just `claim(..., {source: "auto", ifUnset: true})`.

## Opening a long session: measured, not slow (ticket 116, 2026-11-13)

Ticket 116 (written 2026-11-02) proposed truncating or lazily building the initial transcript because
opening a months-long session from the switcher was slow. Measured on the largest real session on disk
(21.3 MB, 5,563 lines, 5,517 messages, 19 compactions, 3,970 items, 17,255 rendered rows at width 120), on
the code after the session-file reader work (board 183):

| step | time |
|---|---|
| read, split and parse the file (`readActiveEntries`) | ~70 ms |
| `messagesFromFile` (active branch, compaction markers) | ~80 ms |
| `itemsFromMessages` (one component per message) | ~180 ms |
| first render of every item | ~180 ms |
| the same render again (per-item caches) | 11 ms |
| the chat container rendered as one document, steady state | ~1 ms |
| a live session's `history` message: stringify 18 MB / parse | 40 ms / 26 ms |

So a switcher open is about 0.45 s of controller CPU for a file this size, about 0.55 s plus pi's own
`get_messages` for a live session, and a repaint (keypress, streamed token, scroll) never rebuilds anything.
No stage is superlinear. The slowness the ticket saw predates the single reader (#44-#46), which stopped
parsing every entry several times. Truncation or a "load earlier" affordance would cost the drift counter
and the dimming/fold contracts the ticket lists, for a saving of under half a second at ten times the size
of a typical session, so none was built. Revisit if a file past ~100 MB turns up, with the same breakdown
(`probes`-style script: time `messagesFromFile`, `itemsFromMessages`, one `render(120)` per item) before
choosing between truncation, lazy building and virtualization.

## MCP servers that are not always up (ticket 209, 2026-11-14)

The case: `freecad` in pi's `mcp.json` is an HTTP server (`http://127.0.0.1:39280/mcp`) that exists only while the FreeCAD GUI runs. Every session start fails to connect it and says so.

What pi 1.4.0 actually does (read from `dist/extensions/mcp/index.js` and `dist/core/mcp-servers.js`, not guessed):

- **Eager, in the background.** At session start `startConnection` runs for every enabled server; the first prompt waits only for servers whose tools are declared to the model (`exposure: "direct"`), and not indefinitely. There is no lazy-launch option.
- **One warning.** Failed and needs-sign-in servers are reported once, after startup: `MCP servers need attention: freecad: failed: ...  Run /mcp to fix.` (`reportProblems`). That is the noise in every session.
- **Reconnect on next call only after a connection existed.** A server that connected and later dropped shows `disconnected, reconnects on next call`; one that never connected stays `failed` until `/mcp reconnect` (or the manager's Reconnect).
- **No `optional` flag.** The per-server keys pi validates are `type`, `exposure`, `enabled`, `timeout`, `toolExposure` and `description`.
- **`enabled` is the nearest thing**, and it is stronger than it looks: a disabled server is never started and never warned about, `/mcp`'s manager enables and disables it and saves the change to the `mcp.json` that defines it, and a project's `.pi/mcp.json` entry with no `command`/`url` overrides only `enabled`, `exposure` and `toolExposure` of the global entry (`OVERRIDE_KEYS` in `extensions/mcp/config.js`).
- **The popup that loses the error on the second look is pi's**: the manager's detail line calls `describeState(server, false)` for the state text. Not toriel's to change.

The options of the ticket, judged:

1. **Lazy startup**: needs pi (the built-in extension has no such mode), and the owner does not want to request things upstream. The extension below does the equivalent for URL servers.
2. **An optional flag**: does not exist. `enabled: false` is the config-only substitute, and the extension below is the real one.
3. **A doctor finding for "configured but not reachable"**: rejected. The doctor reports things that are broken; an intentionally intermittent server would be a permanent PROBLEM line there, which is the same noise moved to another screen. (A feature-level hint that only appears for a server that is disabled AND was just asked for would need state toriel does not have.)
4. **An always-up shim**: rejected, as the ticket's own note predicted: a process to babysit, stale-connection handling, and tools that look present when what is behind them is not.

What was built, in two steps. First ticket 209's `mcpWhenUp` setting plus an extension (the owner will not ask upstream, and was open to an extension of our own, as toriel has several). That left MCP servers in two places, pi's `mcp.json` and a toriel setting, which the owner did not want to maintain, so ticket 216 went further: **toriel owns the MCP config**. A one-file alternative was tried against real pi and does not work: a `whenUp` marker in `mcp.json` on an entry set `enabled: false`, with the extension registering the same name when reachable, is silently masked, because the disabled file entry wins and pi never connects the registered one (observed: no connection reached a listening server). A different name for the registered copy would change the tool names.

- **`~/.config/toriel/mcp.yaml`** holds every server (YAML: comments, flexibility); the `toriel-mcp` extension registers them into pi with `pi.registerMcpServer` at `session_start`. Checked with real pi: a stdio server registered this way connects and declares its tools (`mcp__<name>__<tool>`) with `exposure: direct`; a bad entry is reported and skipped; a `whenUp` server that is down is not registered and prints nothing; `/mcp-up` answers. pi's own `mcp.json` is not used.
- **The path, not the contents, goes to the child** (`TORIEL_MCP_FILE`): an entry's `env` may hold a secret, and a child's environment is readable by the agent's own commands. The extension reads the file itself (it imports the `yaml` package from the toriel checkout, which resolves under pi's loader).
- **One definition** of what an entry may hold and how a file parses (`pi/extensions/lib/mcp-config.ts`) is shared by the extension and the daemon side (`src/mcp-config.ts`: `/mcp add`, `/mcp remove`, the doctor's `exposure: direct` fix and the move from `mcp.json`), so they cannot drift. Edits go through the yaml Document, so a person's comments survive.
- **Everything that read `mcp.json` moved:** `/mcp add|remove|status|explore`, the doctor's exposure checks and their fix (now a custom fix with a backup), the agent-profile warnings (`mcpWarnings`), and pi's none-configured text, which points at the old file and is replaced in `/mcp list`.
- **Migration** is one `toriel doctor --fix` (finding `mcp-json`): missing servers are added to `mcp.yaml`, the old file is renamed to a backup. A real `mcp.json` with nine servers (stdio and URL, headers, env, exposure, timeouts) imports with nothing dropped.
- **Protected path.** `mcp.yaml` joins the grants file and pi's agent dir in `protectedPaths`: an entry is a command the next session runs, so an ask about it always reaches the user and auto mode never answers it.
- **Limits, stated.** One decision per session start (plus `/mcp-up`); a session started while an app was down has no tools of its `whenUp` server until `/mcp-up`; URL servers only for `whenUp`; pi's own `/mcp` panel changes to a registered server last for the session only; a project's `.pi/mcp.json` no longer applies.
- **Parked.** A server whose tools never appear in `getAllTools` (resources-only, or no tools) is never learned and never cleaned from the summaries file: it is only ever touched through a tool's namespace.
- **Resume waits for the servers (ticket 390).** pi restores the tools a resumed transcript had loaded with `tool_search` only for servers that have registered, and drops the rest for good (a `toolsRemoved` entry) when the first run starts; the model then calls tools that are gone and gets empty `stop` turns. `handlePrompt` therefore awaits `ChildManager.awaitMcpReady` (pi's own `/mcp`, which holds until every server connected or failed; `MCP_READY_CAP_MS`, the /mcp question's own 75s bound, so a late answer never lands after a given-up tap) after starting a child for an existing transcript, before the prompt. A child without `/mcp`, a failure or the cap lets the prompt go. Prompt requests get `PROMPT_TIMEOUT_MS` (90s) in `daemon-link.ts` and the bridge 90s, both past the wait plus the start and history that share the request, so the daemon's own error reaches the caller. The daemon log line "MCP servers ready Nms after start" measures the race. Evidence: in an affected session every `toolsRemoved` is stamped at the same millisecond as the first user message after a wake. The real fix is upstream in pi; a session already damaged recovers by asking the model to call `tool_search` again. Not covered: wake paths that do not go through `handlePrompt` (a schedule fire, a session message), a prompt to a session a just-run session command has already started (the child is then up, so `handlePrompt` skips the branch that waits), and the fork case (#141).
- **Parked.** A detached fork keeps its `kind: "fork"` lineage entry for ever (nothing prunes lineage when a session is trashed), so lineage.json grows slowly: prune ids with no session file during the usage scan or on trash.

## Sending a queued message now (ticket 222, investigated 2026-11-15)

The ask: while an agent is mid-run and going the wrong way, deliver the message just typed immediately, like Claude Code's ctrl-x ctrl-s, instead of waiting.

**What exists today, read from pi's source** (`pi-agent-core` `agent-loop.js`, `agent.js`; `pi-coding-agent` `agent-session.js`, `rpc-mode.js`):

- A message typed during a run is not held for the end of the run. toriel sends every prompt as `prompt(..., "steer")`, which pi queues (`queue_update`) and the agent loop drains at the next **turn boundary**: after the current assistant message and the tool calls it made have finished, before the next model request. With `steeringMode: "all"` (toriel's default) everything queued is delivered together there; `one-at-a-time` delivers one per boundary. (fake-pi's header says "when the turn ends", which is an approximation: in real pi a turn is one model response plus its tools.)
- So the delay a user feels is the length of the **current** turn, not of the whole run. It is long exactly when it hurts: one long generation, a slow tool (a test suite, a build), or a subagent call. Nothing in pi delivers a steering message inside a running tool batch or inside a streaming response; there is no urgent flag. The RPC surface has `steer`, `follow_up`, `abort`, `clear_queue`, `set_steering_mode`, `set_follow_up_mode`; none interrupts.
- `abort` aborts the stream and the tool signal (a running `bash` is killed), waits for idle, and the interrupted assistant message stays in the transcript with `stopReason: "aborted"` (partial text kept). The steering queue is NOT cleared by `abort` (only by `reset` and `clear_queue`); `Agent.continue()` after an aborted assistant message drains the steering queue and runs it, but the RPC surface does not expose `continue`. pi's interactive mode restores queued messages to its editor on abort (`restoreQueuedMessagesToEditor`); toriel's does not.

**So there are two different needs**, and the second is the ask:

1. *Sooner at the boundary*: already how it works; nothing to build except making it visible (the queued lines say "queued"; they could say "delivered at the next step").
2. *Interrupt now*: only possible by aborting, which is the same thing a user does today with esc and then re-typing.

**Design for the interrupt, using only what pi has** (no upstream change, no patch):

`send now` on the queued message = `clear_queue` (returns the queued texts and empties pi's queue, so nothing is delivered twice) -> `abort` (the run ends the way an abort does today: partial assistant message stays, a running tool is killed) -> `prompt` with the texts joined (idle now, so it starts a new turn). The daemon does the three steps in order for one `send_now` command, so a controller that loses its connection halfway cannot leave the texts in limbo; the texts are held in the daemon between the steps and put back on failure.

What it costs, said plainly:
- the in-flight model response is dropped after whatever streamed (that output was already paid for; the partial message stays in the transcript and in the next request's context, marked aborted);
- a running tool is killed. For a long build or test this loses its progress, and a tool with side effects can be left half-done. That is the same as esc today, but a user pressing "send now" on a message may not expect their command to die, so the row should say so ("stops the running step").
- pi may have already moved to the next boundary between the user's keypress and the abort; then the queue is empty (`clear_queue` returns nothing) and `send now` is a no-op that says "already delivered".

**UX**: the transcript's queued rows (`activity.ts` renders `queue`) get a hint on the last line, `ctrl-s: send now (stops the running step)`; the key acts on all queued messages (they are delivered together, like `steeringMode: "all"`), so there is no per-line cursor to build. Auto-interrupt as a setting (`steering: interrupt`) is possible on the same path but is a bigger change of behaviour: every typed message would kill the running tool, which is the wrong default; leave it as an explicit key.

**Wiring** (nothing started): a `send_now` command in `shared.ts` (PROTOCOL bump) and handler in `daemon-handlers-ops.ts` next to `abort`; a key in `session-commands.ts` like `abort`; the hint in `activity.ts`; fake-pi needs `clear_queue` (it has it) and an `abort` that ends the run (it has it). Tests: the three steps in order, an empty queue is a no-op, a failed abort puts the texts back. Size: small to medium.

**Decided and built (2026-11-15).** The owner chose the interrupt behaviour and a single key, `ctrl-s` (the chord was not wanted). It acts only while messages are queued, and inside ctrl-r history search the key keeps meaning "newer" (that handler runs first). It is done in the controller (`SessionActions.sendQueuedNow`, the same place esc takes the queue back into the editor), not as a new daemon command, so there is no protocol change: `clear_queue` -> `abort` (a request, so the next step waits for the run to stop) -> an ordinary prompt of the texts joined by a blank line. If the abort fails the texts go back in the editor. The queued rows carry the hint `ctrl-s: send now (stops the running step)`. Raw mode turns terminal flow control off, so the key reaches the program. Known limit: images attached to a queued message are not carried (same as esc restoring the queue).

## File history: rewinding the code with the conversation (ticket 11, built 2026-11-15)

Goal: like Claude Code, a rewind can also put back the files the agent changed, and the rewind list shows how much changed ("3 files changed +12 -4").

**Recording.** `pi/extensions/toriel-filehistory.ts` (children only, needs `TORIEL_FILE_HISTORY`, which the daemon sets to `<state>/file-history`) hooks pi's `tool_call` for `write` and `edit`: before the call runs it copies the target file's content to a content-addressed blob (`<session id>/blobs/<sha256>`) and appends a `before` record to `<session id>/journal.jsonl`; on `tool_result` it appends an `after` record with what the file holds now. It sees calls a codemode script makes (pi fires both events for nested calls). The target path is resolved the way the scope guard resolves it (`~`, relative to the session's cwd, symlinks followed). It only observes: it never blocks, never throws. Files over 4 MB are recorded as "too big" and never restored. The directories are 0700 and the files 0600 because the blobs are copies of the user's files.

**What it does not see.** Anything a command does (`sed -i`, a build, `git checkout`, a formatter): bash is opaque, and the shadow-repo alternative that would see it was rejected for its disk and time cost and because it would snapshot the whole tree for every message. The rewind question says so. A subagent has its own session and journal: rewinding the parent does not undo the subagent's edits. A fork starts with no history.

**Planning.** The rewind target is a user message with a timestamp T. For each path with a record at or after T, the state at T is the `before` of its first such record. The plan per file: `same` (already that), `restore`, `changed-since` (the file is not what the agent last wrote: you or a command changed it afterwards, so it is left alone, never overwritten), or `too-big`. The counts are a line diff from the state at T to the file as it is now (Myers; a change too large to compare counts every differing line once each way).

**Doing it.** The picker computes the summary for the highlighted message in the controller (read-only, from the journal). Enter on a message with changes asks: Conversation and code / Conversation only / Code only / Cancel. The daemon does the work: `rewind` with `code: true` cuts the conversation first and then restores (so a failed rewind leaves both as they were), and drops the journal from T on; `restore_code` restores and leaves the conversation and the records (they still describe the conversation that exists). The answer lists the files put back and the ones left alone with why, never their contents.

**Not done.** A journal is never cleaned up when a session is deleted (blobs are deduplicated, so growth is bounded by distinct file versions). The session's own file is not told what was restored.

## Chat bridge, piece 1: the `published` flag (ticket 269, built 2026-11-24; board 8 "Toriel - Remote")

The bridge that shows sessions in Chatto (design of record: ticket 266) is built in pieces; this is the first. A session is **published** only when the user runs `/publish` in it; chat cannot publish, and nothing else sets the flag. `/unpublish` and `/delete` clear it. `/park` (session or switcher) unpublishes but remembers it (`resume` in `published.json`): a parked session that was published is published again when a run starts in it (`ChildManager.onRunStart`, a run that starts from idle, so a parked session still finishing its run does not) or when `/park -u` unparks it (`publish {unpark}`); an explicit `/publish` or `/unpublish` forgets the memory. This replaced the first decision (a parked session stays unpublished until `/publish`), at Ron's request on 2026-11-24.

- **State.** `PublishedStore` (`src/published.ts`) holds session UUIDs in `<data>/toriel/published.json` (`TORIEL_PUBLISHED` overrides), loaded at daemon start, written atomically on every change. Keyed by UUID, not by the daemon's session number, so a sleeping session can be published and the flag survives a daemon restart and a session going to sleep.
- **Command.** `publish {sessionId, on?}` (protocol 16; no `on` toggles) answers `{published}` and rebroadcasts the session list. It is only a flag: `/publish` never wakes a sleeping session (`publish` is in `NO_CHILD_COMMANDS`), the bridge will react to the change.
- **Display.** `SessionMeta.published` and `chatUp` (`chatUp` = the bridge is connected; `PublishedStore.bridgeUp`, false until the bridge exists). The status line shows `chat` (or a dim `chat (bridge down)`) at drop level 3, so it goes before the model but after the safety banners on a narrow terminal; the switcher row gets a ` chat` badge after the schedule clock.
- **Known limit.** The switcher marker comes from the session's meta, so a session file the daemon has never registered (never woken since the daemon started) shows no badge until it is. `/publish` itself works on such a session (the id comes from the file). Since ticket 280 a published session is registered from its file at daemon start (below), so only a session published and never opened in this daemon's lifetime still waits.

## Chat bridge, piece 2: dialogs from any controller (ticket 270, built 2026-11-24)

Findings in ticket 263 (comments 747, 748): the `ui_request` went only to the attached controller, `handleUiResponse` wrote any answer to pi even when it matched no pending dialog, and other controllers closed their box only when the next session list said nothing was pending. Built:

- `observe_dialogs` (a controller command, `ClientHub.observe`): the daemon sends the subscriber every dialog of a session it is not attached to, as `ui_request`. Dropped when the socket closes. Only DIALOG_METHODS (select/confirm/input/editor) are copied; notifications are not.
- First answer wins. The daemon tracks one open dialog per session (`lastDialog`), so "pending" means the id matches it; anything else is `already answered`. A late answer from the slower client therefore never reaches pi, and pi never sees an `extension_ui_response` for an id it has already settled (so what pi does with an unknown id no longer matters).
- `ui_resolved` is broadcast by `handleUiResponse` and by `clearDialog` (expiry, deny-after, stop, death). The `agent_settled` drop stays the controller's, from the session list.
- Not done: the transcript does not yet say that a prompt came from chat (`source` is only logged), and the desktop box's repaint on `ui_resolved` was not checked in a live terminal (it calls `renderChrome`, as an answer does).

## Chat bridge: the past, catching up, and sessions nobody opened (tickets 279, 280, built 2026-11-25)

- **`read_history {session, last?}`** (protocol 18) answers `{turns, total}`: `digestHistory` (`daemon-history.ts`) keeps user and assistant text, the number of tool calls in an assistant turn and a marker at a compaction, and drops tool results, thinking and custom entries; `at` is pi's own message timestamp. A live session is read through `historyOf`, a sleeping one from its file (`messagesFromFile`), so reading never wakes anything, never attaches and, unlike `resync`, sends the reader no `history` message to replace its view with.
- **Mirroring** (`Bridge.mirrorHistory`, `bridge/history.ts`): a channel that did not exist before gets the last 40 turns (and the character budget) between the pinned post and the acknowledgement; a channel that existed gets only the turns newer than `ChannelRecord.mirroredAt`, the pi timestamp of the newest user or assistant message the channel shows (updated on every live `message_end`). A channel adopted from its tag with no `mirroredAt` shows nothing (it may already hold the past). A session started from a chat channel has its record before its first listing, so it counts as existing and does not echo the first message back.
- **Catch-up** (`Bridge.catchUp`): a cursor per channel, `ChannelRecord.cursor`, the id of the last message dealt with (the acknowledgement post when the channel opens). Chatto's `getRoomEvents` returns the newest page oldest-first and its `after` cursor is opaque (`tl:...`, an event id is refused), so the adapter's `recentMessages(roomId, 200)` gives the page and the bridge slices after the cursor's position. Every live message of a session channel goes through it: the messages after the cursor are delivered in order and the live one last (or alone when the page cannot be read or does not hold the cursor). `handled` (the last 500 ids) keeps a message the event and the poll both carry from counting twice. Without a cursor the pinned post is the fence; a cursor that is not in the page means nothing is caught up (no guess, so no duplicate prompts). The 30 second discover tick also runs `catchUpAll`.
- **Reasoning, so it is not redone.** Chat can also lose reactions while the bridge is away; a dialog's reaction is not caught up (the dialog stays open and can be answered by typing the number). Whether a message can be written into an archived channel at all was not tried; the catch-up covers what is written while a channel is open and the bridge is not listening.
- **`registerPublished`** (`daemon-published.ts`, ticket 280): after `published.load()` each published UUID the registry lacks is found with `findSession` (the file name carries the UUID, so one directory is read) and registered with `registry.create(cwd, file)`, `sessionId` and name set; nothing starts. The list is broadcast, and the bridge opens the channels as it does for any listed published session.
- **Not done:** no ticket for a catch-up of reactions; history for a session published while it is streaming a long run shows what pi has recorded so far.

## Chat bridge: errors are shown, and `/publish`, `/unpublish` (ticket 283 follow-ups, built 2026-11-25)

- **Errors.** `Bridge.problem(label, err, where)` is the one place a failure goes: logged, posted as `⚠ <label>: <reason>` (in the session's channel when it has an open one, else in the room of the message that caused it, else in the inbox), and sent to the daemon as `chat_status {up: true, problem, session?}` (protocol 19). The daemon keeps one `PublishedStore.problem` (memory only), puts it in `SessionMeta.chatProblem` of published sessions (status line: `chat: <problem>`, or `chat (bridge down: <problem>)` when the bridge is not up), and, when the problem belongs to a session, leaves a durable notice `chat bridge: ...` in its transcript (the bridge does not post that notice back, `BRIDGE_NOTICE_PREFIX`). The same text is told once in ten minutes. A sync that goes through with nothing waiting to be retried sends `chat_status {up: true}` and the problem clears. When the bridge process dies the daemon sets the problem to the last line it wrote to stderr (or `exited (code)`), so a bridge that cannot start says why in the status line.
- **One session's failure no longer stops the others.** `syncSessions` used to abort on the first channel that could not be made (a room name clash was the first real case), so every session after it got no channel either. Each session is now tried alone, a failed one waits `retryMs` (30 s) and the 30 s tick runs a sync, so it is retried.
- **`/publish`, `/unpublish`.** `/publish off` became `/unpublish` (neither takes an argument). `/publish` on a published session sets nothing and shows `publishInfo` (`src/publish-info.ts`): the chat server's host (`PublishedStore.server`, set by the supervisor from `chatto.url`), the channel (`chat_channels`, the bridge's map of open channels by session id, resent when it changes; `SessionMeta.chatChannel`) and the state of the link (connected, connected but a problem, channel not open yet, bridge down and why).

## Chat bridge: failure paths (from the review on ticket 283, built 2026-11-25)

- **A retried open resumes.** `Bridge.opening` keeps, per session, what an earlier try of `openChannel` did (`rootId`, `mirrored`, and whether the channel `existed` / was `reopened` at the first try), so a failure after the pinned post neither posts and pins it again nor loses the history on the retry (the second try sees the channel as already existing). `syncSessions` calls `openChannel` for any session with an entry. `mirrorHistory` moves `mirroredAt` only after its posts went through, so a failed post is not skipped by a later reopen; the cost is that a failure half way through the history repeats the part that was posted.
- **Problems clear.** `retryAt` (and `opening`) entries of sessions the daemon no longer lists are dropped after each sync, so a problem that belonged to a vanished session does not hold the status line forever.
- **One line.** A problem's text is collapsed to one line (`oneLine`, control characters to a space) in the bridge and again in the daemon's `chat_status` handler (300 characters at most), so a multi-line server error cannot garble the status line or the transcript note. A bridge's crash reason is the last stderr line that reads like an error and is not a stack frame (`crashReason`).
- **Quiet logs.** A catch-up that cannot progress (cursor gone, channel unreadable) logs once in ten minutes per channel instead of every 30 seconds.
- **Delivery is at most once across a crash**, on purpose: the cursor is saved before a message is delivered, so a crash between the two loses that one message instead of sending a prompt twice. A prompt is not idempotent, a repeated one costs a run and may do a thing twice.
- **A message in a room the bridge was not told about.** One written before the event that announces a new room arrived is no longer dropped: the bridge looks at the group, treats the room as the owner's new channel and starts the session with that message.
- **A session whose first prompt failed.** The session exists (it is bound to the channel on its first listing); the message is kept in `awaiting.retryText` and sent when the session is listed, and the failure is reported.
- **`listArchived`** lists a room once even if a page boundary moved while paging.

## Chat bridge: review findings 1-3, 6, 8-11 of ticket 278 (built 2026-11-25)

- **1. Permission prompts.** The bridge runs a permission ask through `withOwnLayout` and answers through `answerValue` / `grantRowFor`, the same functions the desktop controller uses (`src/dialogs.ts`), so chat has toriel's rows and cannot hand pi an in-memory session allow toriel cannot see. `Bridge.answerWithGrant` mirrors `SessionActions.answerWithGrant`: `permission_add` for every grant the ask carries (a `dialog` id for the capped file-path surfaces), then "Yes". The arrival guard (`grantGuarded`) is not applied.
- **2. A deaf bridge.** The adapter polls `server.status` every 3 s; five polls without `connected` is `onStatus(false)`, `connected` again is `onStatus(true)`. The client's own reconnect does the reconnecting; the bridge shows the outage as a problem and on return runs `catchUpAll` and `syncSessions`. Events missed meanwhile are not replayed by the server: messages are found by the catch-up, reactions are not.
- **3. Stalls.** `Bridge.run` wraps each step in `stepTimeoutMs` (2 min): a step that exceeds it is reported (`took longer than ... and was given up on`) and the queue goes on (the call itself is not cancelled and may still finish). `connectDaemon` requests time out after 60 s.
- **6. Attachments.** No text and an attachment is refused with a note, in the inbox and in a channel. The catch-up keeps the live event's copy of a message where it has fields, and the page's attachments (the real adapter maps them from `recentMessages`).
- **8. Discover.** A room whose members cannot be read is skipped, not closed.
- **9. `source`** is validated in the daemon (`cleanSource`: a short word, else dropped) before it reaches the log, the decision log or `ui_resolved`.
- **10. Supervisor.** SIGKILL 15 s after SIGTERM; a last stderr line without a newline is logged and counts as the crash reason; a missing room group exits 2; the bridge's environment is an allowlist (`bridgeEnv`), the one variable `tokenEnv` names included.
- **11.** Two stripped spaces fixed.
- **Not done, on purpose.** (4) Quote replies are not special-cased: a quote reply to a dialog answers the open dialog as any message does, and a quote reply to an old post is a plain prompt without a quote prefix (the design of record had a prefix; dropped as not worth the surprise). (5) Any text answers an open text dialog, and a typed number answers a select; the design's "anything else is queued behind it" would make an input dialog unanswerable from a phone. (7) A channel the owner made in chat that has no first message when the bridge restarts is closed by the start-up sweep: recreate it.

## Chat bridge: commands (tickets 275, 268, 284; built 2026-11-25)

- **One grammar, two prefixes.** `!name` is the design of record (ticket 268) and `/name` is what Ron types; both are the same command. Whatever starts with either is the bridge's: unknown names are answered, never passed on.
- **Built:** the A, C and D groups of ticket 268 that are single daemon requests (`abort`, `continue`, `background`, `name`, `stop`, `reload`, `auto`, `plan`, `deny-after`, `tasks`, `permissions`, `mcp`, `list`, `status`, `help`), the pickers `model` and `think`, and `init`, `compact`, `clear`, `cd`.
- **Left for the desktop, on purpose:** `park` (it edits the groups file, which the bridge does not own, and closes the channel the message was typed in), `fork`, `delete` and `restore` (destructive or a trash picker: the desktop asks twice and the confirm-by-reaction decision of ticket 268 question 3 is open), `new` (a bare message in the inbox already starts a session; `--agent` is not wired), `go`, `why` and `summarize` (they call a model from the controller, not through the daemon), `agents`, `detach`.
- **`!!shell` runs, with no permission prompt (Ron's decision).** `!!command` is the daemon's `bash` request, the console's `!command` under the spelling chat needs (`!name` is a chat command there); the agent sees the output, and pi's hidden-output `!!` is not offered anywhere in toriel. From a phone it bypasses the prompts every agent action goes through, which is accepted because an allowed user can already talk the agent into the same; it is why the chat token file is on the protected list (`chatTokenFile`). It runs outside the bridge's serial queue (a long command would freeze every channel), at most one per session, and `!abort` sends `abort_bash`.
- **Ticket 281 (doctor: can the bot create channels?) became ticket 293's server probe, and ticket 295 made the probe create the inbox when it is missing (2026-11-26, PR #96): the bridge's own create is the only ask that gets the truth, and a room it creates is visible at once, so a doctor create-test is exact rather than noise. The earlier "the client exposes no way to ask" reasoning kept here for the record; `chat: ...` in the status line and a post in the inbox (ticket 283) are still the live view.

## Per-call context: what a model call carries (tickets 296-298, measured 2026-11-25)

Every model call resends the whole context. Prompt caching (litellm `openai/` route to Ollama Cloud's `/v1`; the `ollama_chat` route dropped the cached-token count, so pi and litellm showed 0 cache reads and overstated cost about 4.5x) makes the resent part cheap, not free: size times calls is still the bill and the latency. One review session: 275 calls, 40k to 245k tokens each.

- **The first call of a plain session** (measured with a `before_provider_request` hook, Ron's mcp.yaml): 135 KB, of which 100 KB tool schemas. The gdb MCP server alone, set to `direct`, declared 98 tools (59 KB, about 15k tokens) on every call of every session; ghidra 7 KB, git 3 KB. With toriel's new default (`deferred`, found with `tool_search`, ticket 298) and those `exposure: direct` lines removed, the first call is 61 KB; agent profiles still get their servers directly (`TORIEL_MCP_DIRECT`).
- **Left as is: the memory tools.** pi-hermes-memory's six tools are about 16 KB (`skill_manage` alone 6 KB). They are a third-party package's, registered `direct`; toriel cannot defer them without wrapping them. `bundledPackagesOff: [pi-hermes-memory]` drops them.
- **Left as is: thinking replay.** pi-ai's chat-completions adapter sends every earlier assistant message's thinking back as `reasoning_content` (`openai-completions.js`, the `nonEmptyThinkingBlocks` branch). In the review session thinking was about a third of the context. Dropping it is not safe across the board: GLM's preserved thinking and tool-calling models in general expect the thinking of the current turn's tool loop, and most of those 275 calls were inside a few long turns, where nothing could be dropped. Dropping only thinking from before the last user message would save little for agent loops. Parked.
- **Left as is: a compaction cap.** The litellm route reports a 1M window, so pi's auto-compaction never fires; Ron prefers compacting by hand (`/compact <focus>`) and shorter sessions to a cap (ticket 299 closed).
- **Duplicate names in the tools list.** pi prints `- <name>: <promptSnippet>`; toriel's snippets began with the name again (`- toriel_message: toriel_message: ...`). Fixed.

## MCP tools and the prompt cache (tickets 303-307, 310; measured 2026-11-26)

On openai-completions pi folds the system prompt, every later system change (prompt sections, `toolsAdded`) and the tool list into one leading system message, so anything that changes them makes the next call re-send the whole conversation uncached (only the 4-9k tokens before the change stay cached). Seen in Ron's sessions: four `tool_search` loads re-sent 243k tokens in a 34-call session (about a fifth of its cost); the `mcp_servers` section changing when servers connected re-sent 82k and 175k in two others.

- **Built: a stable server list (303).** Servers are registered with the summary an earlier session saw. Live check: before, the section changed at the second prompt and that call read 0 cached tokens; after, it did not change and the call read 4,992 of 5,142 from cache.
- **Built: exposure from usage (304).** A declared server costs cached tokens per call; a deferred one costs an uncached re-send per load. The doctor recommends from the last 30 days of sessions: a session's declarations are its system messages' `toolsAdded` in the file - the leading one carries the tools the first call carried (a `direct` server's among them), a later delta each `tool_search` load (pi folds the declarations into one leading system message only in the request itself); the `mcp_servers` section's `(codemode)`/`(tool_search)` mentions are not declarations (pi lists only the servers whose tools it has not declared there). On Ron's machine (20 sessions; git used in 3, vikunja 2) it recommends nothing: deferred is right there.
- **Built: one early load (305), short explore skills (306)**, and the cache-expiry warning ignores misses after a prompt change (310).
- **Spiked: a fixed tool list (307).** Two toriel tools in place of `tool_search`: `mcp_tools(query)` returns the matching tools' schemas as text in the tool result (appended, so cached like any message) and `mcp_call(tool, arguments)` runs one through `ctx.executeTool`. Findings:
  1. Nested calls run through pi's own pipeline with the session's hooks (`_executeNestedToolCall` -> `runToolCall` with `beforeToolCall`), so the extensions' `tool_call` event (the permission gate, plan mode's refusals, `readOnly`) sees the inner tool's own name and arguments. **But** the callable set is every registered deferred tool (`_getCallableTools`), not the profile's `--tools` allowlist: a profile naming `mcp__git__*` could reach vikunja through `mcp_call`. So it may only be offered to plain sessions, or must check the allowlist itself.
  2. glm-5.3-flash, the same read-only two-server task (git log, a vikunja task): with `tool_search` 3 calls and the call after the load read 12,449 uncached tokens; with `mcp_tools`/`mcp_call` 3 calls, the cache held (4,928 then 9,216 read), and 4,379 new tokens (the schema text). Both answered correctly. One run each: enough to say it works, not how reliably.
  3. pi records the inner calls on the result message (`nestedCalls`); toriel's transcript shows the `mcp_call` with its arguments. The `mcp_servers` section still says "load with tool_search", which would need replacing.

  **Go, as an opt-in setting first** (plain sessions only), measured over a week of real sessions against `tool_search` for success rate and cost, before it becomes the default. Spike files: the session scratchpad's `cachefix/mcp-call-ext.ts` and `arm.sh`.

## Skill load notice: what the announcement waits for (ticket 317, built 2026-11-26)

When the model reads a skill's file (a `read` of `.../skills/<name>/SKILL.md`) and the read succeeds, the daemon
announces it once per skill per session: one durable notice `skill loaded(<name>)` carrying the read's toolCallId
(protocol 20). A controller docks it under that call by id (the call may be long done, and the note is appended
to what the call already carries) and flashes the same line for the session being viewed, so flash and note are
one announcement; the chat bridge posts the one notice it receives. pi reports a call's start before its path is
checked and before a permission gate has answered it, so `takeSkillLoad` (`src/daemon-children.ts`) only
remembers the call in `pendingSkillReads` at the start and fires on a non-error end; a failed or denied read
costs nothing. `/clear` resets the per-session set (`handleClear`), `skillNameFromPath` (`src/skill-notice.ts`)
normalizes the path and checks the shape of the name.

Parked:
- pi's skill frontmatter `name` can differ from the skill's directory name; the announcement uses the directory name (pi only warns when a frontmatter name has bad characters, it does not tell anyone the mismatch).
- Codemode and bash-style reads of skill files are not caught: only the read tool's own execution events are.
- A subagent session announces within its own session only; parents and viewers of other sessions see nothing of a child's loads.

## Per-session goals (ticket 258; built 2026-11-26)

One goal text per session UUID (goals.json, `GOALS_FILE`): set, marked done or cleared with `/goal` and the daemon's `goal` command, flagged on the switcher row (` goal: <text>`, dimmed once done, a done row's green check), copied by /fork, deleted with the session. The user-done note reaches only the controllers' transcript views, not the pi child's context.
- Parked: delivering that note into the pi child's context (plausibly via a session bridge message), so a running agent hears it directly instead of picking the goal state up at its next session start.

## Permission presets: what the review rounds changed and left behind (tickets 356/357; built 2026-11-28)

Three review rounds on top of the built feature: the doctor's `presets-path-rule` is unconditional (an agent that can write under the config directory can plant `permission-presets.yaml`, and a planted preset goes live at the first `load`, so being silent must not depend on the file existing); the doctor audit resolves the presets file from the env it is given, so tests and `--fix` runs never look at the developer's real config; save and read share one entry-validity predicate (`presetEntryProblem`: only the four grant surfaces, no C0/C1 control characters in surface, pattern or note) so a save can no longer write an entry that makes the file refuse everything until it is hand-edited; deleting a preset keeps each session's `loaded` history (the record's current name is cleared, so a bare save is still refused and says so, and a delete-then-reload can no longer silently merge the deleted preset's grants into another); the load notice warns about a bare `*` pattern coming from the file; the MCP deny warning checks every spelling pi matches (`mcpAskSpellings` + `pathActionAny`, including `mcp_call`); the presets completion cache is dropped after every save, load and delete.

Parked:
- `protectedPaths()` matches only literal paths: a relative `TORIEL_PERMISSION_PRESETS` or a symlinked `~/.config/toriel` (stow) is caught only tail-wise. The same gap already exists for the grants file and mcp.yaml; fix all of them in one change.
- The deny warning cannot catch a deny rule written against a dashed server name (`danger-srv:...`): only the sanitized spelling is derivable from a grant, and guessing dashed forms would warn falsely.
- `load` treats a dialog grant as already granted whatever its expiry (a 5-minute dialog grant stays 5 minutes after a `load` without `--for`), and a timed grant is stored in a preset without its expiry, so loading it back makes it permanent - documented, but a save notice could say it.
- Hand edits (comments, formatting) in `permission-presets.yaml` are lost on save (`writePresets` rewrites the file); either preserve them through the YAML Document, like the mcp-exposure fix does, or say so in the save notice.
- A grant the user saved with the note "preset NAME" is treated as made-by-load and dropped by the next save; provenance should be a field, not note text.
- A grant whose note carries a control character is skipped whole, where dropping just the note would do; only matters if notes hold newlines.
- Test gaps: no YAML round-trips for `*`-leading, `#`, quoted or multi-line patterns; no daemon test for `load` hitting the per-session cap; a preset's file-path entries load like any other since ticket 400 (nothing is skipped any more); fork and subagent preset inheritance is tested at `copyPreset` and for a plain `/fork` (ticket 399).
- Wording nits: the save skip reason reuses the reader's "has an entry with" phrasing (daemon-permissions.ts); the delete notice says sessions "now have none" though they keep their loaded history; the switcher help describes save/load, which refuse there.
- test/permission-daemon.test.ts starts one more session than one delete test uses (slows it only).
- The doctor's `audit` test helper still sets `process.env.HOME`, because `~`-expansion in `shownPath` reads the process home (pre-existing).

## The editor's saved drafts: what the paste store keeps and what it cannot (ticket 288; built 2026-11-30)

A large paste sits in the input box as a `[paste #N +M lines]` marker backed by pi-tui's private `pastes` map; `getText()` returns the marker, `getExpandedText()` the content, and `setText()` empties the map. `InputEditor.saveDraft()/restoreDraft()` (src/editor.ts) copy that map and its counter - the same three pieces pi-tui's own undo keeps - and every save-and-put-back flow (ctrl-r, ctrl-f, the secret prompt, restoreQueued) goes through them now; the typed dialog answer reads `getExpandedText()`.

Parked:
- Save-during-history-browsing: the up/down history view has its own draft (`historyDraft`, never touching the paste store), but pressing ctrl-r/ctrl-f while browsing saves the history entry shown and discards the typed draft in the process (`setText` exits the browse). Restoring that typed draft too would mean parking the browse state in the saved draft; ask for it if it ever bites.
- A queued message whose text literally contains marker-shaped text (`[paste #1 +5 lines]`, such as pasted toriel output) would be expanded into the restored paste's content at send, as anywhere else in pi-tui; folding queued text back into markers instead of plain text would avoid it, at the cost of the marker syntax.

## Batch 11 review round: what the review changed and left behind (tickets 385-388; built 2026-12-01)

- `surfaceProblem` (ticket 387) refuses only surfaces shaped like a tool id, after the review found pi also asks about tools and skills by their own names (pi-permission-system's `input-normalizer` collapses a path-less ask to `surface: <tool name>, values: ["*"]`, and `GrantStore.covers` matches that surface exactly, so a bare tool-name grant - `web_search "*"` - really does match). `GRANT_SURFACES` stays the completion/menu vocabulary, not the set pi can ask. Parked: `presetEntryProblem` (ticket 357) still enforces only the four surfaces, so a preset save of a dialog grant on a tool-named surface is refused; give presets the same tool-name allowance when it bites.
- Parked: `permission_add` skips the surface check for `source: "dialog"` on the sender's word (there is no open-dialog proof). The two in-repo dialog senders (`session-actions.ts`, `bridge/bridge.ts`) are the only ones; subagent seeds go straight to `grants.add`.
- Parked (ticket 388): `InputEditor`'s raw-input debug log (`TORIEL_KEYS`) now writes a placeholder while a secret prompt is open (`redactLog`), since each typed key was otherwise the secret in the clear. The editor's undo stack still keeps the masked-dot states the prompt drew - after the prompt closes, undo walks back through dots and an enter would send them; clearing the stack needs a pi-tui hook.
- Parked (ticket 388 test doubles): the fake clipboard cannot model a text type offered with empty text (the empty-clipboard notice inside a prompt), a configured-but-broken clipboard tool, or the late image guard, so those branches have no tests.

## Batch 15 review round: what the review changed and left behind (tickets 396, 399, 400; built 2026-12-05)

- Parked (ticket 396): a project agent profile shadows a user profile of the same name (`loadAgents` lets the project directory win), so a repository can replace the trusted profile the user meant to restart as. The covering-profile row already says "(from this project)" and a widening one is never offered or loaded, so the collision renames rather than escalates; a stricter fix would refuse the shadow or warn on `/agents`.
- Parked (ticket 396): after the "More profiles..." row opens the rest, a pick within 300 ms of expanding is refused (`EXPAND_PICK_GUARD_MS` in session-actions.ts), because the opener row's key now stands for the first profile it opened. A cleaner fix would move the panel highlight, which needs a pi-tui hook.
- Parked (ticket 400): only a top-level dot-entry's symlink is followed (homeDotfiles), so a link inside one (stow-style `~/.config/fish/config.fish -> ~/stuff/...`) protects only through the dot-entry it lives under, not its target's own spelling. Writing the target directly names a path no protection covers unless another needle matches it. The dangling-link fallback names only the first hop spelled in the link (resolve on the link's own directory), without following a symlinked directory on the way or a second dangling link; realpathing the nearest existing ancestor would close that.

## Macros: what the first build left parked (ticket 405; built 2026-12-05)

- Parked: per-project macros (`<project>/.toriel/macros.yaml`). A cloned repository could define `/review` with a permissive `--permissions` preset, so v1 reads only the config directory file, like checks.yaml and mcp.yaml.
- Parked: macros from the chat bridge (it treats any leading `/name` as its own command and never forwards it) and a transcript label (like the scheduled-prompt one in `schedule-label.ts`) saying a macro started a session.
- Parked: a pi command that shares a session macro's name is shadowed silently (toriel wins in `commandsFor`, as for its own commands); the load cannot warn because pi's command list is per session.
- Decision: a macro is parsed as its own commander spec (`macroSpec`) and expanded to words, not to a line, so the expansion never goes through the tokenizer: no quoting to get wrong, and the prompt always follows `--` (option injection through a param or free text, ticket 328's lesson). Unused params and placeholders are load errors on purpose: each is a typo on one side or the other.

## Quick take-back: what the settle window still leaves open (ticket 440; built 2026-12-19)

- Parked (ticket 440): the esc side of the double-press ticket 416 closed for up. Once the abort inside `quickRewind` lands, the daemon stops reporting the session as streaming and the echoes are gone, so the session reads idle while the take-back is still settling, and an esc then takes one of the idle esc branches in keys() (below the working branch: the box-text clear and the esc-esc rewind arming): it clears the box text the take-back has not put back yet, or with an empty box arms the `esc esc` rewind list. Same bug class, rare - the box has to be empty and the window between the abort and the `finally` that clears `quickRewindingKey` narrow. Closing it would mean treating esc as swallowed for the whole take-back, not only while the session looks busy.

## Subagents: what the queued-spawn work still leaves open (ticket 436; built 2026-12-22)

- Parked (ticket 436): when one session has some subagents running and more of its foreground calls still queued, the strip's queued wording (`waiting for a subagent slot (position N of M)`) drops the fact that other calls are running - the wait numbers are truthful for the queued calls, but a wording naming both (like `running toriel_agent (N waiting for a slot, position P of M)`, on a meta flag saying the parent has running foreground subagents) would be exact for the mixed case.
- Parked (ticket 436): a controller opened (or a view rebuilt) while a spawn waits shows `working` (the reconnect floor) instead of the queued wording, until the next event or broadcast reapplies it; carrying the wait into the history rebuild would close it.
