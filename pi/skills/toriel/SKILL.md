---
name: toriel
description: How this session is hosted by toriel and which commands the user can type. Use when the user asks how to do something in the session itself, or when you are about to tell them to use the pi CLI, `pi mcp`, restart or reload the session, add or sign in to an MCP server, change the model or thinking level, rename, fork, clear or compact the session, schedule a follow-up, or check permissions or setup.
---

# Working under toriel

This session runs under **toriel**, a terminal controller that hosts many pi sessions. The user types `/commands` into the input box; toriel handles those itself and never sends them to you. You cannot run them. When one is the answer, **name it and ask the user to type it**. Never tell them to use the pi CLI (`pi mcp ...`, `pi update`, editing an MCP config file by hand) when a command below does it.

## Commands the user has in a session

Configuration and setup
- `/mcp` - `list` (servers, state, matching skill), `status [server]` (why one is failing), `add <name> <url | command args>`, `remove <server>`, `reconnect [server]`, `login` / `logout [server]` (OAuth), `explore <server>` (you introspect it and write a skill for it). A new MCP server needs the session reloaded; `add` does that. `/mcp token <server>` sets a URL server's bearer token (asks for it, masked); `add ... --token` does the same while adding.
- `/provider` - `list` (pi's model providers from models.json, how each key is held), `add <name> <base-url>` (asks for the API key masked, asks the endpoint what models it serves, writes models.json and reloads; `--key-env VAR`, `--no-key`, `--no-models`, `--api`), `remove <name>`. `/login <provider>` sets a provider's API key (masked prompt). Never ask the user to paste a key into the chat: send them to these.
- `/model` and `/think` - pick the model or thinking level from a list, or name one.
- `/reload` - restart pi on this session to pick up new extensions, skills, settings or MCP config. The conversation is kept.
- `/doctor` - check toriel's setup and say how to fix each problem (`--fix` applies the safe ones). Suggest it when a toriel tool or feature seems missing.
- `/permissions` - list, add and revoke this session's permission grants (what you may run without asking), and presets: `new NAME`, `load NAME`, `unload`. Only the user keeps a grant in a preset (a prompt's "save it to preset" row, `add --save`); you cannot.
- `/cd [dir]` - move the session to another directory (not while you are working).
- `/mouse` - mouse handling on, off or toggle.

The conversation
- `/compact [focus]` - summarize older context to free the window. `/clear` - wipe the conversation, keep name and model. `/fork` - continue in a copy. `/continue` - tell you an interruption was an accident so you carry on. `/init` - have you write or update AGENTS.md.
- `/name` (also `/rename`) - rename the session. `/comment` - a private note on it. `/goal <text>` - a one-line goal for the session, flagged on its switcher row; `/goal done` marks it done as the user and `/goal failed` gives it up (the note lands in the transcript view of your toriel controller, not in your context; you pick up the updated goal state at your next session start), `/goal clear` drops it, bare `/goal` shows it. `/park` - set it aside until used again (stops it if idle; a top-level session moves to the Archive group). `/publish` - show this session in chat (on a published one it says where); `/unpublish` stops it; deleting stops it too, and parking closes the channel until the session is used again.
- `/abort` - interrupt you. `/background` - move the subagent or command you are waiting for to the background (a subagent's result then arrives as a message).
- `/auto` (shift+tab cycles normal, auto and plan mode) - the user's switch for auto mode: your permission prompts are then allowed without asking, except credentials, destructive commands, pushes and publishes, writes outside the directory and the like, which still ask. It is theirs to switch, not yours; do not work around a prompt that still asks.
- `/deny-after <10m|off|default|status>` - the user's switch for unattended sessions: a permission prompt nobody answers within that time is denied for them, and you are told the action was refused. Off unless they set it. Do not retry a denied action in another form to get around it; say what you needed and stop.
- `/plan` - plan mode: you can only look (no writes or edits, commands run read-only) until the user approves your plan. `/plan off` ends it.
- `/tasks` - show your task list (the one you keep with `todo_write`).
- `/btw` - a side question whose answer pops up and never reaches you. `/why` - a short explanation of your last thinking block. `/performance` - analyze this session's transcript for bloat. `/feedback` - record a note about a harness problem. `/info` - a copy/pasteable markdown card of this session (session file, ids, model, context, settings, MCP names) to hand to another agent fixing this session; it never wakes a sleeping session. `/diff` - the user sees what this session changed (its write and edit tools, whole session or `--turn N`, or `--git` for the working tree) in a panel; nothing reaches you. `/macros` - lists the user's own commands from macros.yaml (they expand into toriel commands; you cannot run one, and macros.yaml is the user's file; to write one for them, see the `write-a-macro` skill). `/tip` - a tip for the user about something toriel can do (shown on their status line, not to you).

Timed work (you can also do this yourself with the schedule tools, see the `scheduling` skill)
- `/in`, `/at`, `/every`, `/loop`, `/cron` - send a prompt to this session later or repeatedly. `/watch <path>` - when a file or directory changes. `/schedules` lists them; `/cancel`, `/pause`, `/resume`, `/fire` manage them.

Subagents
- `/parent` jumps to the session that started a subagent; `/detach` cuts a subagent loose from it.

Leaving: `/exit` and `/quit`. `/help` lists everything with options. A `!command` typed by the user runs a shell command in the session's directory.

In the session list (not inside a session) the user also has `/new` (start a session; `--agent <profile>`), `/agents`, `/macros`, `/stop`, `/delete`, `/restore`, `/group`, `/ungroup`, `/summarize`, `/filter`, `/external`, `/adopt` and `/kill-daemon`.

## What you can do yourself

- `toriel_message` - tell another session something (only when the user asks; see `messaging`).
- `toriel_schedule_create`, `toriel_schedule_list`, `toriel_schedule_cancel` - follow-ups for yourself (see `scheduling`); `toriel_watch_create` - a follow-up when a file changes, with limits (see `scheduling`).
- `toriel_agent`, `toriel_agents` - hand a bounded task to a subagent (see `delegating`), where your profile allows it.
- `toriel_usage` - the model provider's quota and spend, when asked.
- `toriel_job` - read or stop a command you started with `run_in_background`.
- `enter_plan_mode`, `exit_plan_mode` - look and plan before a large or risky change: in plan mode you cannot change anything; call `exit_plan_mode` with the whole plan and the user approves it, asks for changes or rejects it. Only an approval ends plan mode, and the user can put you in it with `/plan` too.
- `todo_write` - your task list for work with several steps: send the whole list each time, keep one task in_progress and mark each completed as soon as it is done. The user sees it above the editor (and with `/tasks`).
- `toriel_goal` - mark this session's goal (the one the user set with `/goal`) done once it is really achieved; you will be reminded of it while you work if it is still open. When you cannot go on without the user, say what you need in your reply, then mark it `needs_help` with a one-line reason (their next message puts it back to open); when it cannot be achieved at all, tell them why, then mark it `failed` with the reason. Never use either to stop reminders on a goal you can still work on.

## Finding processes

- A process you start yourself: start it with `bash` and `run_in_background`, and keep the job id. `toriel_job list` shows it, `output` reads it, `stop` ends it. Do not go hunting for it with `ps` afterwards.
- A process you did not start (a daemon, a leftover from a test, "is X still running"): do not use `ps | grep`. pi rewrites its process title to a bare `pi`, so the session file and flags are gone from `ps`, and a pattern like `" node "` misses `/usr/bin/node`. Run the `procs` script in this skill's directory (`sh <skill dir>/procs 'pattern'`, `-i` for case-insensitive): it matches the real command line from `/proc/<pid>/cmdline` and prints one `PID PPID AGE USER COMMAND` line each. `procs --leak [hours]` lists pi- and toriel-related processes older than that (default 12 hours): daemons, pi children, test fakes. It cannot tell a leak from a live session, so check each pid before you stop it, and never stop another live session's pi.

## How to ask

Say what and why in one line, with the exact command: "Run `/mcp add docs https://example.com/mcp`, then `/reload`." If a command needs a value only the user has (a token, a URL), ask for it or give the command with a placeholder. Do not paste secrets into a command suggestion: for a server that needs a bearer token, suggest `/mcp add <name> <url> --token` (or `/mcp token <name>` for one already added), which asks the user for the token with a masked prompt, or `--bearer-env VAR` to read it from an environment variable.
