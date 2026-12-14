# Agent profiles

A profile is a markdown file: frontmatter that decides how a session launches, then the system prompt. Start one with `/new --agent <name>` (tab completes names), list them with `/agents`. Same shape as Claude Code's agent files, so those can be pasted in; toriel does not read Claude's own folders.

## Shipped types

| name | for | tools |
|---|---|---|
| `explore` | where is X, how does Y work (file:line answers) | read, grep, find, ls |
| `summarize` | digest a log, diff or long file | read, grep, find, ls |
| `code-review` | bugs, risky changes and missing tests in a diff or files | read, grep, find, ls, `mcp__git__git_read*` (extensions on: MCP is an extension) |
| `plan` | an ordered implementation plan after reading the code | read, grep, find, ls |
| `git-archaeology` | why code is the way it is: the commits and messages behind it | read, grep, find, ls, `mcp__git__git_read*` (extensions on) |
| `test-runner` | run a test or build command, report only the failures | read, grep, find, ls, bash, toriel_job (keeps extensions, so the permission system still guards bash) |
| `verify` | live-verify a running system (daemon, sandbox, CLI): run the given checks and report PASS/FAIL with observed output | read, grep, find, ls, bash, toriel_job (keeps extensions, so the permission system still guards bash) |
| `research-web` | look something up on the web, report sources with URLs | web_search, fetch_content (extensions on: they come from the pi-web-access package) |
| `edit-writing` | edit prose: cut AI-isms and passive voice, flag inconsistencies and claims to check | read, grep, find, ls |
| `docs-writer` | write or update docs from the code (**edits files**: start it only when asked) | read, grep, find, ls, edit, write (extensions on, so the permission system guards the edits) |
| `implement` | code a triaged change: smallest diff plus tests, then run the project's checks (**edits files and runs commands**: start it only for a task the user approved) | read, grep, find, ls, edit, write, bash, toriel_job (extensions on, so the permission system guards the edits and commands; minimal off, so it reads AGENTS.md) |
| `triage` | sort failures or logs into causes with evidence and next steps | read, grep, find, ls |
| `debug` | debug a program or core dump with gdb: breakpoints, stepping, state, the cause of a crash | read, grep, find, ls, `mcp__gdb__*` (extensions on) |
| `crash-analysis` | analyze a crash (core dump, or binary plus crashing input) with gdb: root cause and exploitability | read, grep, find, ls, `mcp__gdb__*` (extensions on) |
| `re-explain` | what does this binary code do (Binary Ninja): decompile, follow the calls that matter, annotate | read, grep, find, ls, `mcp__binaryninja__*` (extensions on) |
| `re-find` | find the code in a binary that does X (Binary Ninja): strings, imports, constants, xrefs; ranked candidates | same |
| `re-trace` | how does function A relate to B (Binary Ninja): call paths, callers, callees, xrefs, with the gaps | same |
| `binary-diff` | compare two versions of a binary (Binary Ninja): changed functions, what each change does, likely security fixes | read, grep, find, ls, `mcp__binaryninja__*` (extensions on) |
| `advisory-diff` | given a CVE or advisory, find the upstream fix and decide whether this repo is affected | read, grep, find, ls, web_search, fetch_content, `mcp__git__git_read*` (extensions on) |
| `vuln-hunt` | review source (and binaries, read-only) for vulnerabilities: location, root cause, reachability, confidence | read, grep, find, ls, `mcp__binaryninja__*` (extensions on) |
| `design` | architecture options, tradeoffs and a recommendation after reading the code | read, grep, find, ls |

None sets a model unless the frontmatter pins one (`model:`); the cheap-lane profiles (`implement`, `explore`, `summarize`, `test-runner`, `triage`) ask for the `cheap` model tier (`agentLanes` in the toriel settings; a model of your choice, or your default when unset), everything else uses your settings' default. `research-web` needs the `pi-web-access` package in pi's `settings.json` `packages` and a search provider set up for it; `toriel doctor` checks the package. `debug` and `crash-analysis` need an MCP server named `gdb` (gdb-mcp) and the `re-` types and `binary-diff` one named `binaryninja`, all in toriel's `mcp.yaml` like the git one; `toriel doctor` checks each. The toriel repo itself adds one project-local profile: `ticket-brief`, the repo's board agent, lives in `.toriel/agents/` and loads only for sessions whose working directory is the repo (or a worktree) root. It needs a `vikunja` server; doctor does not check project profiles, and `/agents` warns when the server is missing (that is why it is project-local and not shipped: the server is a home service, and machines without it rightly do not carry the check). The binaryninja server's tools are found with tool_search (the prompts tell the agent to load them all in one call). `vuln-hunt` reads source, and may read binaries with the binaryninja tools to confirm a finding (full reversing goes to the `re-` types, running them to `debug`); the Binary Ninja types carry `budget: 400000`, since their tool output is token-heavy. The `git` types need the git MCP server named `git` in toriel's `mcp.yaml` (toriel-git-mcp, started without `--repository`, so every call passes `repo:`; the prompts say to use the working directory). Any `exposure` will do: a profile's sessions register the servers its tool list names as `direct` (ticket 298), so the agent has their tools at once. `toriel doctor` checks the shipped profiles' servers are configured, and `/agents` warns about any profile whose MCP server is missing. `test/agents-shipped.test.ts` holds every shipped profile to the same limits: a description of at most 160 characters (it is shown in each parent's `toriel_agent` description), a prompt of at most 2500 (1500 for the first six, which were written to that bar), an explicit tool list of known names, no `canSpawn`, a model only where the frontmatter pins one, no `git_write`/`git_net`, and `bash`/`edit`/`write` only with extensions on.

Searched in order, a later folder replacing an earlier agent of the same name:

1. `agents/` in the toriel repo (shipped)
2. `~/.config/toriel/agents/` (yours)
3. `<project>/.toriel/agents/` (this project only)

A project profile sits inside the directory its sessions may write, so an agent (or a cloned repository) can put one there. Two limits follow (ticket 376): the toriel_agent tool refuses to start a project profile that sets `scope: none` or `extensions: false` (it would be a less restricted copy of the agent that asked; move a profile you trust to `~/.config/toriel/agents/`), and an agent's sandboxed commands and write tools cannot write `<project>/.toriel` (read-only, like `.pi`). Your own spawns are not limited.

```
---
name: reverse-engineer          # required: lowercase letters, digits, - and _
description: What it is for.    # required: what picks the agent
tools: read, grep, bash, mcp__binaryninja__*   # allowlist; patterns allowed; Claude names (Read, Glob) are mapped
model: cheap                    # provider/id, or a tier (cheap, medium, expensive) from agentLanes in the toriel settings; default = your settings
thinking: low                   # off, minimal, low, medium, high, xhigh, max
extensions: false               # default true; false drops pi extensions: the permission system, memory tools AND pi's MCP support (so not with mcp__ tools)
minimal: true                   # default true; skips AGENTS.md/CLAUDE.md, skills, prompt templates
maxTurns: 25                    # turns a subagent may take before it is cut off (toriel_agent runs)
budget: 150000                  # fresh tokens (input + output, not cache reads) a subagent may use; default 150000, capped by its parent's remainder
canSpawn: false                 # may this agent start subagents of its own (also needs depth left; default false)
scope: none                     # opt out of scoping: the daemon then never sets TORIEL_SCOPE_ROOT/TORIEL_SCOPE_MODE for this profile's sessions (default: scoped - deny mode in a linked-worktree root [outside-root covered writes are denied], ask mode everywhere else [outside-root covered asks are deferred to the normal dialog/grants flow; the config still decides whether they prompt])
---
The system prompt, appended to pi's own.
```

What the launch does:

- `tools` becomes `--tools`. pi keeps MCP tools unless an entry starts with `mcp__`, so a profile with no `mcp__` entry also gets `--no-mcp`. **An explicit `tools` list owns the loadout**: tools that extensions add are only kept if named (measured on the pinned pi 1.4.0 - a `-e` extension's tools are filtered out unless listed; pi's own agent-dir extension tools survive, so do not rely on that either). To keep messaging under `extensions: false`, name them: `tools: read, grep, toriel_message, toriel_usage`. The one exception is a session you drive yourself (started on the profile, not by another session's `toriel_agent`): it also gets `todo_write`, `enter_plan_mode` and `exit_plan_mode`, since the task list and plan mode belong to the session you talk to (`SESSION_TOOLS`); a subagent gets them only when its profile names them. A profile with no `tools` entry keeps toriel's tools (the daemon adds them additively); `extensions: false` alone makes a bare agent. A profile with `canSpawn: true` that lists `tools` must name `toriel_agent` and `toriel_agents` to use them. A profile that names `bash` should also name `toriel_job`: `bash` accepts `run_in_background` in every toriel session, but without `toriel_job` the agent cannot list, read or stop what it starts (it still gets the exit notice).
- **Worker lanes have no MCP by construction (ticket 79).** `implement`, `test-runner` and `verify` list no `mcp__` tool, so they launch with `--no-mcp`: Vikunja, mealie and every other MCP server are unreachable, and "workers never touch the job board" is a fact of the launch, not an instruction in a prompt. `implement` keeps `minimal: false` on purpose (it reads the project's AGENTS.md/CLAUDE.md for the checks to run), so there is no separate `worker` profile; start one with `/new --agent implement`. `test/agents-shipped.test.ts` fails if one of the three gains an MCP tool.
- **MCP tool names need a `*`**: pi's `--tools` never matches an exact `mcp__server__tool` name (measured on pi 1.4.0), so the loader appends one (`mcp__git__git_read` becomes `mcp__git__git_read*`); write `mcp__server__*` for a whole server. **A profile that names MCP tools must keep `extensions` on**: pi's MCP support is a built-in extension, so `extensions: false` removes every MCP tool; the loader refuses that combination with a message (the permission system, also an extension, then guards the MCP tools). Without `*` or with extensions off the agent silently gets no tool and improvises - that is how `code-review` first ran with no git access.
- A profile with `mcp__server__*` tools only sees that server's tools, but toriel registers every enabled server of `mcp.yaml` into pi when the session starts (a `whenUp: true` server only when it is reachable). There is no per-run server choice in pi. The loader warns when a pattern names a server that is not configured.
- **Model tiers.** `model: cheap` (or `medium`, `expensive`) is looked up in the toriel settings' `agentLanes` (`agentLanes: { cheap: litellm/local-model }`) when the session starts, so a shipped profile names a lane and not a machine-specific model. A tier the settings do not set gives the session's default model, with a line in the daemon log, never a refused launch. A value with a `/` is a literal provider/id and is used as written. The five cheap-lane profiles (`implement`, `explore`, `summarize`, `test-runner`, `triage`) ask for `cheap`.
- `model` and `thinking` apply when a session is created; a resumed session keeps its own. The prompt, tools and flags are re-applied on every respawn (the profile is saved per session in `~/.local/share/toriel/session-agents.json`, so editing the file later does not change existing sessions).
- **Supplied by an external app (ticket 422).** `toriel_create_session`'s `agent_path` (an absolute path) or `agent_profile` (the file's text) starts a session as a profile that is in none of these folders. With `agent` also given, the supplied profile can only narrow that installed one (tools covered by its tools, lower limits, no `canSpawn`); alone, it may not set `scope: none` or `extensions: false`. See docs/mcp.md "Plan mode, meta, supplied profiles and the settle signal".
