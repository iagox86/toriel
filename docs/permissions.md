# Permission grants: /permissions, persistence, timed grants

Built 2026-11-01 (branch `permissions`): tickets #81 (grant store and chain link),
#64 (`/permissions`), #47 (grants survive restarts) and #82 (dialog rows). User-facing
description: docs/reference.md "Permission grants". This file is the design and the record
of why; where the build differs from the design as first written, "As built" below says so.
Related: #88 (auto-deny after a timeout; not built) and #94 (agent tool `toriel_permission_check`; built, see "The agent tool" below).

## As built: where it differs from the design below

- Connections carry no identity. The extension talks to the daemon with one-shot socket
  requests (no hello), so `permission_check` takes the session UUID from its payload (the
  child's `TORIEL_SESSION_ID`), not from the connection: a caller could probe another
  session's grants (information only). The planned "refuse grant changes from child
  connections" guard could not be built as designed, because a child cannot be told from `nc`.
  What exists instead (added after review): `permission_add`, `permission_revoke` and
  `permission_restore` are refused on a connection that has not announced itself as a
  controller, i.e. whose first line is not `list` (the real controller always sends `list`
  first; src/daemon-server.ts). That stops an accidental self-grant, not a deliberate one: any
  caller that sends `list` first gets through. Real protection rests on dormant restore, the
  path rule and review of the grants file.
- Restoring saved grants is an explicit `/permissions restore` plus a status-line warning
  ("N saved grants off"), not a y/n panel on attach. Same property (a keypress-level user
  action is required, held in memory per daemon start per session), far less UI.
- The dialog's pattern comes from the link's report matched to the dialog by its `tool :` /
  `command :` title lines. There is no option-text parsing fallback: when nothing matches,
  no grant is offered (the layout stays the same, with pi's own session row in the session slot).
- `permissionGrantDurations` defaults to `["1h", "session"]`: pi's own "for this session"
  row dies on restart, so toriel's "kept across restarts" row replaces it rather than sitting beside it.
- Expiry notices come from a 30 s sweep in the daemon; matching never depends on it.
- The extension reads the package's service from its documented `globalThis` map, because an
  extension outside the package cannot import it (found in the spike).
- Verified end to end against the real package (real daemon, real pi child, real model):
  the first `sudo -V` ask produced a dialog carrying `toriel.grants`, `permission_add` stored
  a one-hour grant, and the same ask in the next turn ran with no dialog.
- MCP asks (ticket 356, read from the 42.0.0 source, not yet observed in a live session): for a
  tool pi's MCP registers (`mcp__<server>__<tool>`, every exposure toriel uses) the suggested
  grant is `{surface: "mcp", pattern: <the full tool name>}` (`suggestValueSessionPattern` in
  `handlers/gates/tool.ts`), and the link hands the daemon only that pattern. Config rules are
  matched against several spellings (`github_<tool>`, `github:<tool>`, `github`, `<tool>`, `mcp_call`, the full
  name), a grant only against the full name: `mcp__github__*` covers every github tool, `github:*`
  covers none. `/permissions add mcp` says so for a pattern without the `mcp__` prefix.
- Not built: a `/permissions` row-action picker.

## What pi gives us, and what it does not

toriel has no permission system of its own; the gate is `@gotgenes/pi-permission-system`
in each child (42.0.0, a pinned dependency of toriel since ticket 230 stage 4, loaded by flag in every session; used unmodified: no fork, no patch). Facts checked in
its source and docs:

- "Yes, allow X for this session" records a rule in an in-memory `SessionRules`
  object. It is never persisted and cleared on `session_shutdown`
  (docs/session-approvals.md). There is no public way to list it, add to it or
  remove from it.
- So today grants die on every child respawn, `/reload` and daemon restart (#47),
  and toriel cannot enumerate them (#64).
- Project config (`<cwd>/.pi/extensions/pi-permission-system/config.json`) is only
  honored for trusted projects and lives in the repo: wrong place for personal
  grants, and writing into a checkout from the daemon is not acceptable.
- The supported extension seam is the authorizer chain: a sibling extension registers
  a named link with `getPermissionsService(sessionId).registerAuthorizer(name, fn)`
  from a `permissions:ready` handler. When a request lands on `ask`, the configured
  links run before the dialog and may answer `allow`, `deny` or `defer`. A link does
  nothing until the operator names it in `authorizerChain` in config.json. The chain
  owner downgrades a link's `allow` to `defer` for the `path` and
  `external_directory` surface families; every other surface honors it.

## Decision: toriel owns the grants, a chain link enforces them

```
  /permissions, dialog extras --(client cmd)--> daemon: grant store (permissions.json)
                                                   ^
  child pi: ask -> toriel-grants link --(socket: "is this granted?")--+
            allow -> no dialog;  defer -> normal dialog
```

1. The daemon holds the store. It is loaded at start, kept in memory, written
   atomically (mode 0600) to `$XDG_DATA_HOME/toriel/permissions.json` on change.
   Persistence across daemon restarts falls out of that.
2. A new extension `pi/extensions/toriel-grants.ts` (in `resources.ts`, so the usual
   audit covers it) registers the link `toriel-grants` at `permissions:ready`. On an
   ask it sends the daemon `{session, surface, grants, value}` and answers `allow`
   when a live grant matches, else `defer`. Daemon unreachable, slow (over 1s) or
   confused: `defer`. The failure mode is always more prompting, never less. Two
   rules from the package: the chain does not catch a link's errors (a throw breaks the
   ask), so the whole link body sits in a catch-all that returns `defer`, and the 1s
   timeout also cancels the pending socket callback; and `permissions:ready` may fire
   more than once per session while registering a duplicate name throws, so
   registration is guarded and idempotent.
   Since ticket 163 the link also holds the scope guard for directory-scoped sessions:
   when the daemon set `TORIEL_SCOPE_ROOT` in the child's environment, covered write
   asks whose canonical target is outside it are denied (with a reason naming the path
   and the root) before the grants check ever runs - in deny mode. Since ticket 172
   the daemon scopes every agent-profile session to its launch dir and pairs the root
   with `TORIEL_SCOPE_MODE`: `ask` (any launch dir that is not a linked-worktree
   root) defers outside-root and unresolvable covered writes to the dialog instead of
   denying them. Both modes never silently allow and never throw; the deny-mode half
   fails closed (an invalid env denies every covered write, it does not defer), the
   ask-mode half fails to prompting (an invalid env defers every covered write); and
   when the env is absent the guard is off and the link behaves exactly as before.
   Details and limits: `docs/reference.md` "Env" under `TORIEL_SCOPE_ROOT`.
   Since ticket 219 the same boundary is also a `tool_call` veto (`pi/extensions/toriel-veto.ts`) that sees calls a rule
   allows outright, which the link cannot; see `docs/reference.md` "The scope veto" and `docs/permission-gate-decision.md`.
3. The operator opts in once by adding `"authorizerChain": ["toriel-grants"]` to
   pi-permission-system's config.json. toriel never edits that file. The resources
   audit warns, with the exact line, when the extension is loaded but the chain does
   not name the link (same style and silencing as `warnNoPermissionSystem`).

Alternatives rejected: forking or patching the package (rebase chore, and upstream is
explicit that grants are ephemeral); answering the dialog from the daemon when a grant
matches (the dialog would still appear, race with the user, and need the same
matching); a project config overlay (above).

### Limits that follow from the chain

- The chain cannot let a grant cover `path` / `external_directory` asks (their `allow` is
  capped to `defer`; the one niche exception is an `external_directory` ask carrying pi's
  nothing-on-disk license, which we do not rely on), and pi has no way to add a session
  rule with a pattern of your choosing. pi's own "for this session" option dies on restart,
  and toriel no longer shows it unless it has no grant to offer instead. `/permissions add` refuses these surfaces.
- **File-path grants (ticket 194).** toriel answers these itself instead. The daemon sees
  every dialog before a controller does, so a file-path prompt carries toriel's
  allow rows like any other, and picking one (or tabbing to widen the
  pattern, say `project/deep/dir/docs/*` to `project/*`) stores a grant. When a later
  file-path prompt in that session has every suggested pattern covered by such a grant, the
  daemon writes pi's plain "Yes" to the child and no controller is asked (a notice says
  which grant did it). Guards, since this goes around pi's cap on purpose:
  - a file-path grant is only made as the answer to the file-path prompt that is open for
    the session (`permission_add` names its id, and the daemon checks it against the prompt it
    holds), so it cannot be added from `/permissions add`, an agent tool or a stray socket
    line without one; it is never `spawn` or `command` sourced, and the prompt
    must have asked about that surface, and the pattern is the user's choice: narrower than
    pi's suggestion is allowed (`/etc/passwd` for a suggested `/etc/*`), and a grant that
    misses only brings the prompt back (ticket 249). The daemon judges such a prompt against
    the path asked about too (`toriel.value` on the dialog, `GrantStore.covers`'s `value`),
    so the narrowed grant answers the next ask for that file;
  - only grants from a prompt answer, or a preset's file-path entries (ticket 400), ever cover a file-path ask, in the stored file too
    (dormant until `/permissions restore`, like all grants);
  - the grants file and pi's own config (`~/.pi/agent`) are never answered from a grant,
    however wide the pattern: those prompts always reach the user, and answering one with a
    toriel row is refused up front rather than storing a grant that would never fire. "Names
    a protected file" (`touchesProtected` in `src/daemon-permissions.ts`) means the absolute
    path, the `~` form, or the path's last two segments (`.pi/agent`, `toriel/permissions.json`),
    so `../.pi/agent/mcp.json` and a repo-local `.pi/agent` count (toriel's own `mcp.yaml` is protected the same way: an entry there is a command the next session runs), and the text is also tried
    with `..`, `.` and doubled `/` collapsed. Whitespace is ignored (pi wraps long commands).
    It errs toward matching: the cost of a false positive is one more prompt, never a grant.
    Two agent-maintained subtrees under `~/.pi/agent` are carved out (`exemptPaths`, ticket 246:
    the Hermes skill store `pi-hermes-memory/skills/` and project memory `projects-memory/`),
    which sessions write to constantly; only on file-path asks and non-bash ones, and the
    collapsed reading is judged too, so a `..` run out of a carved tree fails closed, and the
    rest of `~/.pi/agent` (sessions.db, MEMORY.md, USER.md, the user's own `skills/`) stays
    protected.
    Not covered: a path built at run time (`$HOME/...`, a symlink, a command that computes
    it), which the title does not show; the sandbox, not this check, is the answer there;
  - the surface stays exact (`path_write` does not cover `path_read`), the pattern is a glob
    over the path text pi suggested, and an ask with several suggested patterns (a
    directory) offers the rows but no pattern edit.
  The socket is still only guarded by the "controller announced itself" check, so a caller
  holding the socket that learns an open prompt's id could still answer it; that is the
  same trust as answering the prompt directly.
- The layout that hides pi's session row is drawn by the controller, and `protectedAsk` is set
  by the daemon, with no protocol bump (both are optional fields). An old controller against a
  new daemon still shows pi's native session row, so "pi's session answer cannot bypass the
  protected-path check" holds only when both ends are new. They launch together, and the
  degraded state is how it was before.
- pi's own native session grants stay invisible to toriel. `/permissions` says so in a
  footer line instead of pretending the list is complete.
- A small latency cost on every ask (one local socket round trip). Measured in the
  spike.

## The grant

```
Grant { id, session (uuid), surface, pattern, createdAt, expiresAt|null,
        source: "dialog"|"command"|"spawn", note? }
```

- Keyed by session UUID, like schedules: survives stop, park, respawn, `/reload`,
  daemon restart. Deleting the session removes its grants (same hook as schedules).
  A forked or spawned toriel session has its own uuid and starts with the parent's
  active grants copied (fork) or seeded + inherited (subagent spawn, see "Seeded
  grants"; the daemon does this, not an agent tool). Exception: an
  in-process pi subagent node shares its parent's process and so its
  `TORIEL_SESSION_ID`; its asks match the parent session's grants. Acceptable and
  probably desirable; it is absorbed by the permission trickle-up ticket.
  When a toriel subagent's prompt is answered from its parent's view (trickle-up), the
  grant and pi's answer go to the subagent that asked, never to the parent being
  viewed (`test/session-actions-dialog.test.ts`, "a subagent's prompt answered from its
  parent's view").
- No per-project or "always" scope in v1: a grant never applies outside its session.
- Match: same surface, and the grant's pattern covers the ask's pattern as a glob:
  `*` matches any run of characters including path separators, `?` matches one
  character, everything else literal, full match. The ask's pattern is literal text
  (a `*` in it is a character, not a wildcard), so a wider grant such as
  `projects/code/*` covers narrower asks like `projects/code/tests/*` or
  `projects/code/foo`; `git *` covers `git status` and `git checkout main`. Exact
  matches remain covered. Hand-typed wider patterns are first-class for this reason.
- `--for never` is an explicit alias of `--session` (the shared duration parser
  accepts `never`).
- Expiry is checked at ask time (an expired grant simply does not match) and swept from
  the listing. No timers. Default for dialog/`add` is the session (no expiry); timed is
  opt-in.
- Cap per session (100) so the store stays reviewable.
- Only user actions create grants: controller commands and dialog answers. No agent
  tool grants anything (same reasoning as `--until`) - the one exception is the
  daemon's spawn-time seeding ("Seeded grants" below), which is daemon policy, not an
  agent tool.

### Threat model, stated plainly

The store is a stored "yes", and the agent runs as the same uid as everything it
could attack. Today a session with plain `bash` can already edit pi's `config.json`
(loosening its own policy, or removing the `authorizerChain` line), write
`~/.local/share/toriel/`, or talk to the daemon socket. The grant file adds no new class
of risk, but nothing in place stops tampering with it, and a same-uid agent with an
unrestricted shell cannot be fully contained short of sandboxing (the container
ticket). What the design does:

1. Dormant on restart. Grants loaded from disk at daemon start are NOT applied. The
   first controller to attach to a session with saved grants shows "3 saved
   permission grants: re-enable? (y/n)" and only a keypress activates them. A
   tampered file therefore needs the user's confirmation. (Grants created in the
   running daemon apply immediately; only restore-from-disk is gated.) The answer is
   remembered once per daemon start per session, in memory only: one keypress per
   restart, not one per attach. It is never persisted, because a stored confirmation
   would sit in a file the same agent can write.
2. The daemon trusts its in-memory copy once running; editing the file mid-run does
   nothing.
3. Grant changes (`permission_add`, `permission_revoke`, `permission_restore`) are refused
   on a connection whose first line is not `list`: the real controller announces itself that
   way, a stray one-shot caller does not (the refused line does not even sync it as a
   controller). A caller that sends `list` first used to get through, `nc -U` from bash
   included; since ticket 375 the daemon also asks who the caller is. A connection that sends
   anything beyond what toriel's own pi extensions send (`SESSION_COMMANDS` in
   daemon-server.ts: `list`, `permission_check`, `message`, `agent_spawn`, `agents_op`,
   `goal`, the schedule and watch adds, presence) is checked once: the daemon finds the peer
   process (`ss -xnp`, then /proc; `socket-peer.ts`) and refuses the command when that process
   runs under one of its pi children or carries a hosted session's `TORIEL_SESSION_ID`, or
   when it cannot be found (a caller that wrote and exited). That covers answering a
   permission dialog, every grant change, prompts and settings. Since ticket 379 the same check
   also pins the extensions' commands that act on a session to the caller's own: from inside
   a session, a schedule or watch add, a schedule op, a goal change, `agent_spawn` and
   `agents_op`, and a `permission_check` that is not a probe (it leaves a suggestion for that
   session's next dialog) must name the session the process runs under (its pi child's
   ancestry decides, its `TORIEL_SESSION_ID` only for a process outside every pi child's
   tree), and a schedule op over every session is refused. Reads (a goal `get`, a probe,
   `schedule_list`) and `message` are not checked. It is a strong speed bump,
   not a wall: a process that double-forks away from its pi parent and scrubs its
   environment is not recognized, and without `ss` the check is skipped (the doctor's
   `socket-peer-check`). The sandbox, which hides the socket, is the wall. Probing another
   session's grants (`permission_check` with `probe`) is possible and reveals only whether a
   pattern is granted.
4. File mode 0600, atomic writes.
5. Path rules in pi's config (first line of defense; the package does not protect its
   own config or any file by default, and Ron's config has no `path` key today). A `path`
   rule covers the built-in file tools, bash path tokens (redirects, `sed -i`), MCP
   path arguments and extension tools; it matches the path as written and its
   symlink-resolved form; a `deny` cannot be overridden by a per-tool allow; unparseable
   bash and wrapped commands (`bash -c`, `eval`, `sudo`, `xargs`) drop to `ask`.
   Suggested set, merged into `permission` (the catch-all must come first, last match
   wins):

   ```json
   "path": {
     "*": "allow",
     "~/.local/share/toriel/permissions.json": "ask",
     "~/.pi/agent/extensions/pi-permission-system/*": "ask",
     "~/.pi/agent/settings.json": "ask"
   }
   ```

   `ask` for the grant file, so an agent that wants to write permissions can, but only
   with Ron's approval each time (reads of it ask too: path rules have no read/write
   split); `ask` for pi's config and settings, so the agent cannot loosen its own policy
   unnoticed but Ron can still approve edits while configuring pi. Use `deny` instead if
   no agent should ever touch the grant file. Scoped to the one file, not the whole
   toriel data dir, so agents working on toriel itself are not blocked. A toriel grant
   never answers an ask about this file (nor pi's config), whatever pattern it has, and a
   file-path grant exists only as the user's answer to a file-path prompt (see the limits),
   so an agent cannot approve its own write to the file by getting a grant first.
   Optional: deny `/run/user/*/toriel.sock` to block `nc -U` from bash (only matches
   when the path is written out; pi does not expand `$XDG_RUNTIME_DIR`).
   Limits: a shell can build a path indirectly (`python -c`, variable-built paths),
   and `deny` blocks reads too. A strong speed bump, not a wall. The patterns are
   untested against 42.0.0: the spike verifies a write via the edit tool, a redirect and
   `sed -i` are each blocked.
   toriel's resources audit warns when no `path` rule (`ask` or `deny`) covers
   `permissions.json`, and prints the suggested rules. It never edits the config.

## Sensitive files (ticket 376)

Every file toriel keeps gets a decision, in one table: `sensitiveFiles()` and `OPEN` in
`src/sensitive-files.ts`, from which `protectedPaths()` and `hiddenFromSandbox()` are built.
`test/sensitive-files.test.ts` fails when a `..._FILE` / `..._DIR` constant in config.ts is in
neither, so a new file is a decision, not an accident. The protections:

- **protect**: an ask about the file always reaches the user (no "allow ..." row, auto mode never
  answers, no grant covers it). It does not create an ask: the sandbox (writes only under the
  session's root), the scope guard and the doctor's `path` rules do that.
- **hide**: a sandboxed or plan-mode command sees the file as empty.
- The cost of protecting: an ask whose text holds a protected path, or its last two segments
  (`config/toriel`, `1000/toriel.sock`), always reaches the user, even with a matching grant and in
  auto mode. A repo checked out under a path with `config/toriel` in it, or a session debugging the
  socket with `nc -U`, sees more prompts. Fail closed: never a bypass.
- Hiding pi's `auth.json` and `models.json` means a sandboxed or plan-mode command cannot run `pi`
  itself (`pi -p`, `pi mcp`): it finds no keys. The session's own pi process is not affected.
- What toriel cannot do: gate an unsandboxed bash read. pi-permission-system's bash path gate does
  not fire for a `cat` (ticket 377), and toriel does not fork the package; a `path` rule only
  gates the file tools.

| File | Protect | Hide | Why |
| --- | --- | --- | --- |
| `permissions.json` (grants) | yes | yes | every session's grants: a stored yes |
| `permission-presets.yaml` | yes | yes | stored yeses every session on a preset has |
| the chat token file | yes | yes | the key to a bot that answers prompts and starts sessions |
| the daemon socket | yes | (always hidden) | a controller answers prompts and changes grants; also the peer check (ticket 375) |
| `~/.config/toriel/` (settings.yaml, agents/, mcp.yaml, checks.yaml, presets) | yes | no | settings switch off the sandbox, codemode, the bundled permission gate; a user profile sets scope and extensions; mcp.yaml holds commands. The doctor's `settings-path-rule` adds a `path` rule for settings.yaml |
| `checks.yaml` (wherever `TORIEL_CHECKS` puts it) | yes | no | each check is a command the daemon runs unsandboxed after a run that changed files (ticket 314). The doctor's `checks-path-rule` adds a `path` rule for it |
| `~/.pi/agent/` | yes | no | pi's configuration, extensions and policy (the memory subtrees are exempt) |
| every dot-entry of the home (`~/.ssh`, `~/.zshrc`, `~/.config`, ...) | yes | no | keys, tokens, shell startup files (a persistence route) and every tool's configuration (ticket 400): no grant, however wide, answers an ask about them, so a preset holding `~/*` still leaves them asking. The credential and shell-startup names are protected before they exist (`.zshenv`, `.npmrc`, `.git-credentials`, ...). `~/.cache` and `~/.npm` are left open (sessions write them). A dot-entry that is a symlink also protects the path it points to - dangling ones included, spelled out - so writing the real file of a linked dotfile counts; reading is as free as pi makes it. Computed from the home directory each time (`homeDotfiles`) |
| pi's `auth.json`, `models.json` | yes | yes | API keys and OAuth tokens; pi reads them itself, no command needs them |
| MCP summaries, explore records | yes | no | prompt injection that persists; a fake sighting |
| `schedules.json` | yes | no | prompts run later as if sent |
| `published.json` | yes | no | an entry mirrors a transcript to chat |
| `session-agents.json`, `lineage.json` | yes | no | which profile a session respawns with; spawn depth and budgets |
| `daemon.pid` | yes | no | `toriel kill-server` signals the pid in it |
| `history.jsonl`, the key log | no | yes | what the user typed, pasted secrets included |
| everything in `OPEN` | no | no | roots, agent-writable dirs (shared, sandbox tmp, plan), transcripts and copies readable anyway (trash, feedback), the daemon log (debugging toriel from a session), low-impact state (goals, tips, handled files, litellm routes); each with its reason in the code |

Project directories: `<root>/.pi` and `<root>/.toriel` are read-only in the sandbox and refused
by the write tools' scope guard (`PROTECTED_DIRS`), and the toriel_agent tool refuses a project
profile that sets `scope: none` or `extensions: false` (`projectProfileWidens`), since an agent
can put one there and spawn a less restricted copy of itself. AGENTS.md and CLAUDE.md are left
out: they steer an agent but grant nothing. toriel's own checkout (`pi/extensions`, the bundled
permission package) is not protected: sessions that work on toriel edit it all day, and a
sandboxed session outside the checkout cannot write it anyway.

## /permissions

Declared once in `src/commands.ts` with help and completion like the other families.

```
/permissions                          list this session's grants (id, surface, pattern,
                                      source, expires in 52m); footer: pi's own native
                                      grants are not listed; saved grants awaiting
                                      re-enable, if any
/permissions add <surface> <pattern> [--for 1h|--session] [--note ...]
                                      e.g.  /permissions add bash "git status *" --for 1h
                                      surface completes from: bash mcp tool skill; a surface shaped like
                                      a tool id (`mcp__github__get_me`, or one with `__` or a colon) is
                                      refused with the `/permissions add mcp ...` spelling (ticket 387);
                                      bare words stay allowed, since pi asks about tools and skills by name
/permissions revoke <id|#id|pattern>  remove one; no argument opens a pick list
/permissions revoke --all
/permissions --help
```

- `--for` takes the same durations as the scheduler (`90m`, `1h30m`, `never`);
  `--session` is the default.
- In the switcher the command lists all sessions' grants (session named in each
  line), like `/schedules`. `add` needs a session; revoke works anywhere.
- Echo on add says what it matched: `granted bash "git status *" for 1h (until 15:42)`.
- Markers: status segment `grants 3`; expiry has no timer, so the notice appears on the
  next list, ask or status refresh after the instant passes (the 5s keep-awake tick
  can drive a prompt one if wanted); notice line when a grant expires while the
  session is viewed.
- Reuse: `pickSchedule`-style pick list, `fmtDuration`/`parseDurationText` from
  `when.ts`, the info-panel listing.

### Presets (tickets 357, 364-367, as built: by reference)

```
/permissions new NAME                  make a preset from this session's lasting grants (they move in), and work on it
/permissions load [NAME]               work on a preset: its grants apply here, live (bare: pick list)
/permissions unload                    stop: the preset's grants no longer apply; the session's own stay
/permissions presets [reload]          list them; reload reads the file again after a hand edit
/permissions preset delete [NAME]      delete one (bare: pick list); sessions on it lose its grants
/permissions add S P --save            grant into the current preset (every session on it)
/permissions revoke REF --from-preset  revoke, and take it out of the current preset (every session on it)
```

- **By reference (Ron, 2026-11-29).** A session's permission set is its preset's grants as a
  baseline, read live, plus its own grants (the 1-hour and this-session rows, `add`). What
  any session saves into a preset, every session on it has at once; there is no copy to
  drift. `GrantStore.effective()` is what covering asks see: the session's own active
  grants, then `presetGrants()` (id 0, marked `preset`) while its preset grants are on.
- **Explicit, always.** A grant reaches a preset only when you say so as you grant it: the
  prompt row `Yes, allow "P" and save it to preset NAME` (shown while the session works on a
  preset; not for a protected file; a file-path grant gets the row too, ticket 400), `add --save`, or `new`, which
  moves the session's until-revoked grants into the new preset. Timed grants never go in
  (ticket 364: a preset grants until revoked); they stay the session's own.
- **Revoke (Ron's pick (b)).** A preset grant cannot be revoked from one session alone (that
  would be drift): the refusal says `--from-preset` (out of the preset, for every session
  on it) or `/permissions unload`. A glob or `--all` that covers preset grants revokes the
  session's own and lists what the preset kept. Globs (ticket 366): every grant the typed
  glob covers, `*` = all; an exact pattern still refuses ambiguity.
- **The daemon holds the presets** (`PresetBook` in permission-presets.ts): it reads the
  file when it starts and on `/permissions presets reload`, changes it only by user
  commands, and is its only writer. An edit made outside toriel is never picked up silently
  (an agent that slipped a line into the file would otherwise grant it to every bound
  session there and then): writes refuse while the file differs from what the book last read
  or wrote, `/permissions presets` says the file changed, and the user's `reload` reads it
  and lists what each preset gained and lost.
- **Restart (Ron's pick).** A session's binding to its preset is kept in `permissions.json`;
  its preset grants come back off, like its own saved grants, until `/permissions restore`,
  which now lists everything it turned on (a line planted in either file shows up there).
  Load and new turn them on at once (the user asked). `/permissions restore` is the
  boundary; it holds because a session's own processes cannot send `permission_restore` (or
  any grant change) over the daemon socket: the peer check of ticket 375, Threat model item 3.
- **Inheritance (Ron's pick).** Every `/fork` (with or without `--keep-permissions`, ticket 399) and subagents stay bound to the
  parent's preset, on if the parent's is on. Since ticket 400 a preset's file-path entries (directory grants) are inherited the same way, so a subagent answers its own `external_directory` asks from the parent's preset with no prompt; the sandbox and the scope guard are what bound a scoped subagent, not these asks.
- The save row's target is checked when you answer: still the session's current preset (a
  prompt shown before an unload or another load would write elsewhere), a grant a preset
  can hold, a file the book may write, a preset that exists; otherwise nothing is granted
  and the prompt stays open. A save is stored before pi hears "Yes".
- Storage: `~/.config/toriel/permission-presets.yaml`, 0600, atomic writes, one
  `{surface, pattern, note?}` line per grant. No shipped presets, no project-local presets.
- Security: every action is a user action on the controller-only grant-change path (the
  save row is a user's answer; auto mode never picks a grant row); the file is in
  `protectedPaths()`, the doctor's `presets-path-rule` asks for a `path` rule (a bare `path`
  rule expands to `path_read` and `path_write`, so a file tool's read or edit of the file
  asks; bash is a separate judge, see Reads below). MCP grants must name the tool as pi does,
  `mcp__<server>__<tool>` (ticket 356). `load` warns about grants the pi policy denies and
  a bare `*`.
- Reads (ticket 365): the `path` rule gates the file tools, but not bash: a plain `cat <file>`
  reads it unasked (the permission package's bash-path gate does not fire; ticket #295 tracks
  that). What is left is the hide list: the daemon sets `TORIEL_SANDBOX_HIDE` on every child,
  and a sandboxed or plan-mode command sees `/dev/null` over the grants file, the presets file
  and the chat token file, and since ticket 376 pi's `auth.json` and `models.json`, the typed-prompt
  history and the key log (`hiddenFromSandbox()`; planWrap includes it). The boundary: a session that is neither
  sandboxed nor in plan mode reads the files with a plain `cat` (and by any path its commands construct). mcp.yaml and
  the MCP state files stay readable (no stored yeses or secrets by design).

## Permission dialog layout (#82, tickets 194, 195)

A recognised permission prompt (a `select` titled "Permission Required" with a plain "Yes" and
"No") is always drawn in toriel's own layout, whatever pi offered and whether or not the daemon
has a suggestion for it. Every other select (an extension's own picker) is left as pi sent it:

```
 1. Yes, this once
 2. Yes, and allow "sudo -V" for 1 hour
 3. Yes, and allow "sudo -V" for this session, kept across restarts
 4. No
 5. No, with a reason
```

Each row maps to one of pi's literal answers (`answers` on the dialog, `answerValue` in
`src/dialogs.ts`): once is "Yes", No is "No", the reason row is pi's "No, provide reason". An
allow row answers pi with the plain "Yes" (so this one call proceeds) and tells the daemon to
store the grant. The 700ms guard, esc-means-deny and the deny-reason flow are as before.
Durations come from a setting (`permissionGrantDurations`, default `["1h", "session"]`).

pi's own "Yes, allow X for this session" row is never shown, because pi keeps that answer in
memory where toriel can neither list nor limit it, and it would cover files toriel refuses to
grant (the grants file, toriel's or pi's configuration, a dot-entry of the home). Only when there is no grant to offer (the grants link is
not set up, or the daemon could not match the prompt) does it stand in for the session row,
labelled "Yes, and allow for this session (pi's own: lost on restart)", so the layout stays
the same and nothing is lost. The allow-for-an-hour row needs a suggestion and is absent
without one; a row pi did not offer (no reason option) is absent too.

**Protected asks (ticket 197, with 400).** When a prompt is about the grants file, toriel's or pi's configuration, or a dot-entry of the home, the
daemon marks it (`toriel: {protectedAsk: true}`, decided from the title alone, so it holds
even with no suggestion) and the layout is once / No / No with a reason, plus a dim note that
grants never cover these. No allow row of any kind exists on it: not a toriel grant (the daemon
would refuse it), and not pi's session row (nothing would stop it). This closes the hole where
pi's built-in session answer went around the protected-path check.

**Editing the pattern (T13).** Tab on an allow row opens the pattern inline, pre-filled with the
suggestion, the way tab on the reason row opens the reason. Type a broader pattern (an ask for
`projects/code/docs/*`, edit to `projects/code/*`) and press enter: pi still hears the plain
"Yes", and the grant is stored with the typed pattern and that row's duration. With
broader-grant matching (T11) the one edited grant then covers the narrower asks for the rest of
its life. The editor has a cursor (ticket 196): left, right, home, end, delete and backspace
work at it, up and down leave the edit and the highlighted row alone. Empty is refused; esc
leaves the editor without answering. Offered only when the ask carries exactly one suggested
grant (nothing single to edit otherwise), and never on the once, No or reason rows. A typed
pattern is stored as typed, narrower than the suggestion included (ticket 249: the user knows
which file they mean); one that misses what was asked only makes the prompt come back. It is
toriel's own record, glob-matched, on the surface the row appeared for. For a file-path ask the grant is stored
first, against the open prompt, and pi is answered "Yes" only once the daemon accepted it.

**Who answers (tickets 121, 122).** A subagent's prompt is shown in its parent's view and
answered from there, with the answer and the grant going to the subagent, not the parent. Only
the controller attached to the parent shows or answers it, so two controllers viewing one parent
cannot both answer.

**What the daemon did is a transcript row (ticket 198).** A notice about something the daemon
did on the user's behalf (a grant answered a prompt, a grant expired, a child exited) is sent
with `durable: true` and the controller adds it to that session's transcript as a dim
"toriel: ..." row next to the tool call it explains, kept across history reloads (not across a
reconnect). Other notices stay a four-second flash.

Where the controller gets the pattern and surface: the link reports its
`sessionApproval` suggestion (with the ask's `requestId` and command) to the daemon just
before the dialog. The spike showed asks are serialized per session (one pending dialog
at a time) and that the dialog's own id and title do not carry `requestId`, so the daemon
keeps the latest suggestion per session and attaches it to the next `select` dialog whose
`tool :` / `command :` title lines match the reported value (the request is a free-form
record, so it can be decorated). When nothing matches there is no suggestion: the layout is
the same, with pi's own session row standing in for the session grant.

## Daemon and protocol changes

- `src/permissions.ts` (pure store, injected clock, like `Scheduler`): add, revoke,
  list, match, expiry, caps, load/save, `removeSession`, restore gating.
- Client commands: `permission_list`, `permission_add`, `permission_revoke`,
  `permission_restore`. Extension command: `permission_check` (link to daemon).
  Dispatch is exhaustive, so all are compile errors until handled.
- `SessionMeta.grants` count for the status segment; a `notice` on expiry.
- `handleDelete` also drops the session's grants.
- Settings: `permissionGrantDurations`, `permissionGrantLimit`.
- Docs: `reference.md` section, README, the resources audit text, and
  `permission-dialogs.md` (the "no timeout / no controller-side policy" rules still
  hold: grants add policy by explicit user action, they do not time out dialogs).

## Spike results (2026-11-01, pi 1.3.0, pi-permission-system 42.0.0)

Run in an isolated pi agent dir (a throwaway link extension, real model, rpc mode).
Items not covered are marked.

- `permissions:ready` fired twice per session (session_start, first turn): the
  registration guard is required, as documented.
- The link receives `requestId`, `command`, `toolName`, `source`, `payload.request`
  (surface, value, matched rule) and `sessionApproval.grants`, e.g. `[{surface:"bash",
  pattern:"sudo -V"}]`. The suggestion is the EXACT command for these asks
  (`dnf --version` suggests `dnf --version*`), and the grant's pattern covers that
  suggestion as a glob (so `dnf *` covers it, while a grant of the bare `git status`
  covers only `git status`).
- The link runs before the dialog, and `allow` suppresses it (`sudo -V` ran with no
  dialog while `dnf` still asked). A `defer` falls through to the normal dialog.
- A link that THROWS makes the gate fail closed: the tool call is blocked with
  "Permission gate failed and blocked the tool call (fail-closed)". So the catch-all
  returning `defer` is essential, not hygiene.
- There is no timeout in the package: a link that takes 3s delays the ask by 3s. Our
  1s timeout (then `defer`) is ours to enforce.
- Asks are serialized per session: with two asking tool calls in one turn, the second
  ask's link did not run until the first dialog was answered (3s later with a slow
  answer). So at most one dialog is pending per session. The dialog request id
  (a UUID) is NOT the `requestId`, and the title does not carry it. Correlation is
  therefore: the daemon keeps the latest suggestion per session and attaches it to
  the next `select` dialog whose `command :` / `tool :` title lines match the
  reported value. Option-text parsing remains the fallback.
- Not measured: the daemon round trip (no daemon yet; the link itself added 0ms).
  Not tested: mcp and non-bash tool asks (the payload shape for those is read from
  source, not observed).
- Path rules (absolute-path deny on a `permissions.json`), observed:
  - blocked: the write tool, `echo > file`, `sed -i`, `cp`, `cat` (reads too), and a
    relative path after a literal `cd` (`cd dir && echo a > permissions.json`);
  - ASKED (opaque wrapper): `bash -c "echo d > file"`;
  - NOT blocked: `python3 -c "open(...).write(...)"` with a built-up path string, and
    `d=...; f=...; echo c > $d/$f` (variable-built path). Both overwrote the file.
  So the rule is a real speed bump against direct and common edits, and defeated by
  trivial indirection, exactly as the limits above say. It does not make the file safe
  against an agent that tries; dormant-on-restart (item 1) is what covers that.

- `ask` on the grant file (Ron's preferred setting, so agents may write it with approval),
  observed: the write tool and a `cat` each open a dialog (`surface : path_write` /
  `path_read`); "No" blocks and leaves the file unchanged, "Yes" lets the call through.
  Caveat: the dialog also offers pi's own "Yes, allow writes to <path> for this session";
  choosing that stops further prompts for that file for the rest of the session (it dies
  with the child). Say "Yes" rather than the session option when writing the grant file.

## Spike before building (original plan; see results above)

1. In a real child, register a link from `permissions:ready` that logs `details` for a
   bash ask, an mcp ask and a tool ask. Confirm `payload.request` fields,
   `sessionApproval.grants` content, that the link runs before the dialog, and that
   `allow` really suppresses it.
2. Correlation, repeated `permissions:ready`, link throw: done, see results.
3. Measure the link round trip to the daemon.
4. Verify the suggested `path` rules (threat model, item 5) against the installed
   package: edit tool, shell redirect and `sed -i` on `permissions.json` are blocked.

## Order of work

1. Spike, then #81 (store, extension, protocol, audit check, tests).
2. #64 (the command).
3. #82 (dialog rows).

## The agent tool: `toriel_permission_check` (ticket 94)

`toriel_permission_check({surface, value?})` answers, for one action, whether it would run without a prompt: `allow` or `deny` with the matched rule (pi-permission-system's read-only `checkPermission`), `ask`, or `granted ... until HH:MM` when the policy says `ask` but a toriel grant of this session covers it. It lives in `pi/extensions/toriel-grants.ts` next to the authorizer link, because that file already holds both halves: the package's service (policy) and the daemon socket (grants).

- **Opt-in.** The tool is registered with `defaultActive: false` and is not in `TORIEL_TOOLS`, so a session has it only when its profile names `toriel_permission_check` in `tools` (weaker models over-call tools; the point is unattended and batch work, not checking before every command). No shipped profile names it yet.
- **One action at a time.** There is no list-everything tool: a dump invites policy shopping, and listing stays with the user (`/permissions`).
- **The grant half is a probe.** The extension sends `permission_check` with `probe: true` (PROTOCOL 8). The daemon answers from the grants as usual but remembers no suggestion for a dialog (a probe is not an ask, and must not take the place of a real one) and adds `expiresAt` (soonest-ending grant used; null = until revoked). It only ever reads the asking session's own grants (the UUID in the payload, the same trust as the link; see the threat model).
- **What it cannot say.** `ask` does not mean anyone is present or would approve; the tool's answer says so, and for an unattended run tells the agent to pick an allowed route or end with exactly what needs approval. Answers go stale (timed grants, rule edits). Failure of any part (no permission system, a daemon that does not answer, a throwing service) reports what is known or "cannot tell, assume a prompt", never an error that stops the run.
- A prompt-injected agent learns which commands are unguarded; a shell-capable agent could find that out by trial, so this adds little.

## Auto mode (ticket 213)

`/auto` or shift+tab makes the daemon answer a session's permission prompts "Yes" itself, except an always-ask floor. User-facing description and the floor's list: docs/reference.md "Auto mode". Why it is built this way:

- **Where.** `ChildManager.answerAuto`, next to the file-path answer (`answerCovered`) and after it: the daemon sees every dialog first, so one place covers every surface, including the file-path ones the chain cannot allow (their `allow` is capped to `defer`). A link-side version would have needed a second mechanism for those.
- **It is a mode, not a grant.** Nothing goes into `permissions.json`, so nothing is restored, listed or stored (the stored-"yes" risk of ticket 55 does not apply): it lives in `DaemonSession.autoUntil`, in memory, and a daemon restart ends it. `/auto 2h` makes it end by itself (24h at most). It is per session and a subagent does not inherit it.
- **Your own ask rules win too.** The link reports `rule` (explicit or the default) with every ask, read from the package's `PermissionQuery` at gate parity; auto mode answers only default asks, and an ask with no report is left to the user (fail closed). Deny rules never reach it: a denied action is never a prompt. Checked against the real pi-permission-system service (not only fakes), with `bash: {"*": ask, "git *": ask, "ls *": allow, "sudo *": deny}` and `*: ask` in the global config: `git status` is an ask from the pattern `git *` (explicit), `npm test` an ask from the bare `*` (not), a file write and an outside-directory write asks from `*` (not; the surfaces `path_write` and `external_directory_write` are understood), an MCP call and a skill asks with no pattern (not), `ls -la` is allowed and `sudo -V` is denied (neither prompts).
- **Grants win first; the floor wins last.** A grant answers before auto mode is asked; the floor is checked before auto mode answers. Prompts pi denies never exist as prompts.
- **The floor is lexical.** `floorReason` reads the prompt's text and the grants link's report (surface, command): the protected files (the grants file, pi's configuration, toriel's mcp.yaml and its mcp-summaries.json, and the chat bridge's token file, wherever `chatto.tokenFile` points: `chatTokenFile` in `daemon-permissions.ts`), credential-file names (`chatto*.token` among them), the `external_directory_write` surface, and a small shell reader (`shellCommands`: split on `&& || ; | & newline ( ) $(` and backticks, skip assignments and wrapper words) for destructive, publishing and privilege-escalating commands. It errs toward asking, and it can be fooled by a command that hides what it does; the sandbox is the boundary. pi wraps a long command across lines mid-word, so with no unwrapped value both the wrapped and the joined readings are checked.
- **Visible.** A durable notice on every switch and every answer (the answer notice attaches to its tool call, ticket 205), a flash when the floor asks, and `AUTO MODE` in the status line, never dropped.
- **Related.** #88 (auto-deny after a timeout) is the mirror image and could share `isPermissionPrompt`; nothing else is shared yet.

## Later, not now

- `--permit "<surface> <pattern>"` on schedules, for unattended runs (pairs with #88).
- A `/permissions` picker with row actions.
- Per-project scope as an explicit opt-in.
- If path-surface grants ever matter, revisit carrying a patched fork (pi's `git:`
  sources can be pinned by commit); not needed for v1.

## Seeded grants (T12)

Every subagent is seeded at spawn (daemon-subagents.ts, list in seed-grants.ts) with
read-only git/gh grants - `git status*`, `git diff*`, `git log*`, `git show*`,
`git blame*`, `git grep*`, `git branch --list*`, `git branch --show-current*`,
`git branch -a`, `git branch -r`, `git branch -v`, `git branch -vv`, `git branch -av`,
`git remote`, `git remote -v`, `git remote get-url*`, `git remote show*`,
`gh pr view/list/checks/diff*`, `gh issue view/list*`, `gh repo view*` (source `spawn`) - plus a copy of the parent's
active grants made first (copySession: expiry and notes kept, copies not shared -
revoking one side does not touch the other, and the child's grants expire with its
session; a seed with the same pattern as an inherited grant replaces it). Inheritance
is NOT filtered to reads: a parent's `git push*` grant (say) copies too, so the worker
gets no more than the parent but may be able to mutate - the manager commits, and it
keeps its grants. The seed list is deliberately read-only by review, not by
construction: `git branch*`/`git remote*` are narrowed to their read subcommands
(`git branch -D`, `git remote set-url` and friends mutate), `git fetch*`/`git pull*`
are not seeded (pull merges, fetch deletes refs, and a linked worktree shares refs and
objects with the main checkout), and residual caveats (`git grep -O<pager>`,
`git diff/log --output=<file>`) are accepted under a mistakes-only threat model. This
is a change to the "only user actions create grants" rule, by decision: the daemon
seeds at spawn, no agent tool grants anything. Seeding never throws - a failure is
logged and means more prompting, never less.
