# AGENTS.md

toriel is a daemon plus a terminal controller that host several pi (coding
agent) sessions at once. The daemon (`src/daemon.ts`) owns the pi child
processes; the controller (`src/controller.ts`, started via `toriel.ts`) is a
pi-tui app that talks to it over a unix socket. User docs: `README.md`.
Everything else (keys, env, code layout, design, backlog): `docs/`.

## Job board

Work is tracked on the Vikunja board (projects "Toriel - base",
"Toriel - Subagents", and "Toriel - Sandboxing" for the file-handling /
scoped-agent work tracked in docs/file-handling-proposal.md), not in this
repo's issues. Full workflow: the `toriel-dev-workflow` skill, which lives in
git at `.agents/skills/toriel-dev-workflow/` (pi loads project skills from
`.agents/skills/` only for sessions run from inside this repo; delegation
lanes, the review loop, PM-owned commits, the PR dance, and ticket closing:
close tickets you self-verified yourself; leave `needs verification` plus
validation steps only for what only Ron can test). These workflow rules bind
sessions working the board under Ron's standing grants - they are how his
global "commit only when explicitly asked" rule is satisfied here, not a
blanket for other sessions. API details: the
`vikunja-mcp` skill.

## Commands

Any node >= 22.18 on PATH works (the code is TypeScript run directly by node; `.nvmrc` pins the floor). `bin/toriel` finds an nvm node when PATH's node is older.

- `npm run check` - typecheck, lint and all tests in one command, with a short summary; the full output goes to `.toriel-check.log`. This is the command to use (agents especially): it needs no `cd`, `env -u`, `flock` or redirection, so one permission grant covers it.
  - `npm run check -- test/a.test.ts test/b.test.ts` - just those tests
  - `npm run check -- --name "some behavior"` - just the tests whose name matches
  - `npm run check -- --typecheck` (or `--lint`, `--tests`) - just that step
- `npm test` - all tests with node's full output (also drops the session variables); `npm run typecheck` - tsc (node strips types at runtime and never checks them); `npm run lint` - biome, lint only (the formatter is disabled; formatting is not enforced); a warning fails it like an error (`--error-on-warnings`), so fix warnings rather than leaving them
- `toriel doctor` - the setup report (`/doctor` inside toriel); run it after changing anything a user has to set up

Run it with `bin/toriel` (the launcher picks the right node) or `npm start`.

A single test file or pattern, with node's full output (the same variables dropped; `npm test` passes its arguments to `node --test`):

```
npm test -- test/commands.test.ts
npm test -- --test-name-pattern="some behavior" test/daemon.test.ts
```

Run `npm run check` (all three steps) before calling work done. Test runs from different worktrees take turns through its lock in `~/.cache/toriel/check.lock` (some tests, such as `test/procs.test.ts`, look at the machine's processes and trip over a parallel run), so no `flock` wrapper is needed; a plain `node --test` skips both the lock and the env cleanup. Restarting the real daemon is fine,
but never kill other live pi sessions.

## Layout

- `toriel.ts` - entry point: statically imports only `src/preflight.ts` (startup checks that must run before a missing dependency can fail the module link), then imports the controller dynamically. `bin/toriel` - sh launcher that picks the node in `.nvmrc`.
- `src/` TypeScript source, run directly by node (no build step). `daemon-*.ts` is the daemon side; `controller.ts`, `switcher*.ts`, `session-*.ts`, `transcript.ts` the UI. `docs/reference.md` "Code layout" lists every file.
- `test/` node:test files, one per module; `test/daemon.test.ts` and the other integration tests run a real daemon against `test/fixtures/fake-pi.mjs` via the harness in `test/helpers.ts`, which isolates everything in a temp dir (`TORIEL_SOCK`, `TORIEL_LOG`, `TORIEL_TRASH`), so tests never touch real sessions. It also drops the variables a toriel session would hand down (`TORIEL_SOCK`, `TORIEL_CAN_SPAWN`, `TORIEL_AGENT_TYPES`, ...; `withoutSessionEnv`), so `npm test` gives the same result inside a toriel session as in a plain shell; a test that spreads `process.env` into a spawned process should go through it.
- `agents/` - shipped agent profiles (markdown + frontmatter); format in `agents/README.md`.
- `pi/extensions`, `pi/skills` - run inside pi, not inside toriel. The daemon passes them to every child as `-e` / `--skill` flags (`src/resources.ts`); nothing is installed into `~/.pi/agent`, which is the user's own pi config (`src/pi-dir.ts`). `pi/themes` is read by toriel itself. `toriel-presence.ts` is the one extension toriel does not load: plain pi opts in through its `settings.json`.
- `.agents/skills/toriel-dev-workflow/` - the dev workflow for working this repo's job board (see "Job board" above). Pi loads project skills from `.agents/skills/` itself, discovered from the session's working directory up through its ancestors to the repo root, so nothing passes it to children and only sessions run from inside the repo see it; pi asks once to trust the project first (saved per directory in `~/.pi/agent/trust.json`, `/trust` in a session grants it), and until then headless runs skip the skill silently.

For agents reading this file as prose: pi sessions running `toriel-dev-workflow`
carry Ron's standing grants and do the committing, pushing, PR/merge dancing and
self-closing of verified tickets described there. A Claude Code session follows
`CLAUDE.md` instead: commit its own worktree work, never push, merge or rebase,
and leave finished tickets with the `needs verification` label.
- `docs/design.md` - architecture, validated pi findings, parked work. Read the relevant part before changing protocol or lifecycle behavior.

## Conventions

- Node type stripping: no enums, namespaces or constructor parameter properties; use `import type` for types; import with the `.ts` extension.
- 2-space indent, no tabs (see `.editorconfig`). Block statements always (`if (x) { ... }`, never one-line).
- Pure logic goes in small modules with a unit test beside it in `test/`; classes take their collaborators explicitly. No module-level mutable state in the daemon (handlers get a `DaemonContext`).
- A /command is declared once in `src/commands.ts` (name, description, commander `build`, optional `complete`); parsing, `--help` and autocomplete derive from it, and a handler table keyed by name must cover it (tsc enforces that); a command that must not wake a sleeping session also needs a row in `src/wake-on-type.ts`'s `NO_CHILD_COMMANDS`. Give commands likely options, tab completion and help: every option and argument needs a description, and every command a `help:` text (what it does, examples - with a blank line before `Examples:`), which `--help` prints after the options; `test/commands.test.ts` fails when one is missing.
- The daemon<->controller protocol is typed in `src/shared.ts` (JSONL over a unix socket, LF-only framing - never readline, which also splits on U+2028/U+2029, legal inside JSON strings). Spawn requests carry an explicit cwd; never rely on the daemon's inherited cwd. `daemon-dispatch.ts` switches exhaustively over `ClientCommand`, so a new message type is a compile error until both ends handle it. Read `docs/design.md` "Protocol gotchas" before changing protocol or lifecycle behavior.
- A session command that needs a running pi child (anything that calls the daemon about the session: model, compact, clear, mcp list, `!command`) must start a sleeping session first with `await this.liveMeta()` in `session-commands.ts` (it returns undefined after telling the user why it could not), never fail with "send a message first". Commands that only read the file, edit toriel's own state, or send a prompt (the prompt path wakes the session itself) do not wake it. State which kind a new command is in its handler's doc comment.
- One daemon per state directory: it holds `daemon.pid` (`src/daemon-lock.ts`) and a second refuses to start. Tests isolate with `XDG_DATA_HOME` (the harness does), so a test daemon never meets the real one. To run a branch by hand without touching the real instance use `toriel --isolated` (docs/reference.md "Developing toriel"). Change `PROTOCOL` in `src/shared.ts` when a message shape changes so that an old daemon or controller would misbehave; the controller blocks on a mismatch.
- Shared helpers live in `src/util.ts` (`errText`, atomic writes, `readJsonOr`, `rotateLog`); use them instead of copying `err instanceof Error ? ...` or the tmp-file-and-rename dance.
- Prefer explicit error handling; report failures to the user (notice/panel) rather than swallowing them.
- Never print or commit secrets: `~/.pi/agent/models.json` and `auth.json` hold API keys. So does the chat bridge's token file, wherever `chatto.tokenFile` in toriel's settings points (reading it is protected too: docs/reference.md "The token file is protected").
- Setup requirements live in the doctor. Anything a user must install, configure or set for a feature to work (a package, a line in pi's or toriel's config, an env var, a binary on PATH) needs: an entry in `CATALOG` in `src/doctor.ts` with a level (required / recommended / feature / hardening), a finding for it (from `collectFindings` there or `auditFindings` in `src/resources.ts`), a test, and a line in `docs/reference.md` "Doctor". Change or remove the check when the requirement changes or goes away; `test/doctor.test.ts` fails on a finding the catalog lacks and on a catalog entry nothing reports. Do not add a requirement that the doctor cannot see. Fixes are the default: every finding carries either a `fix` (an automatic, previewed, backed-up JSON edit) or a `manual` string, the stated reason there is none (a package install, a machine-specific value, a deliberate security posture, a config shape an edit could clobber); the `Finding` type requires one of the two and the report prints `[fixable: ...]` or `[manual: ...]` per problem. A finding may set `advisory: true`: the report prints it as a note (`note: ...`), excludes it from the closing problem count, the exit code ignores it, and `--fix` does not offer a fix it carries (advice is yours to act on); the fix-or-manual requirement still applies. Write the fix whenever one is safe; `manual` is for when it is not, and says why.
- Update `README.md` (user-facing) and `docs/reference.md` (details) when behavior changes; park follow-ups in `docs/design.md`. A new /command must be mentioned in `README.md` and a new settings key documented in `docs/reference.md`: `test/readme.test.ts` fails otherwise (a command deliberately left out goes in its `NOT_IN_README`, with the reason). The startup tips are written from the README, so what it leaves out no tip teaches.
