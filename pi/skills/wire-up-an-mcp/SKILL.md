---
name: wire-up-an-mcp
description: The end-to-end sequence for adding a new MCP server to toriel - install it, register it, check it connects, write its skill, set exposure and add permission rules. Use for "wire up an MCP", "add an MCP server", "new MCP", "hook up an MCP", "set up this MCP".
---

# Wiring up a new MCP server

Each step below is small; the trouble is knowing which file, which command and what to reload after which step. You cannot type `/commands`: name each one and ask the user to type it. Do the steps in order and say which one you are on.

## 1. Install the server

Machine-specific, so this skill stays out of it: a package (`npm`, `pip`, a container image) or a URL someone already runs. Ask the user how this server is supplied if you do not know. Do not install anything without their say-so. You need, for step 2, either a URL or the exact command line that starts it over stdio.

## 2. Register it

The user types `/mcp add <name> <url | command args...>` (a command with options goes after `--`):

- `/mcp add docs https://example.com/mcp`
- `/mcp add mealie -- podman run -i --rm ghcr.io/example/mealie-mcp`
- A URL server that needs a token: add `--token` (asks, masked), or `--bearer-env VAR`, or `--header NAME=VALUE`. Never ask the user to paste a secret into the chat.

`add` writes the server into toriel's `mcp.yaml` (`~/.config/toriel/mcp.yaml`) and reloads that session. Do not edit `mcp.yaml` yourself: it is a protected path, and an entry in it is a command the next session runs. Servers are never replaced by `add`; to change an entry the user edits the file or uses `/mcp remove` first.

## 3. Check it connects

The user types `/mcp list` (state and skill per server) or `/mcp status <name>` (state, error text, whether the command is installed or the URL answers, and what to try). `/mcp reconnect <name>` retries one. A server that never connects usually means the command is not on the PATH of the daemon, or a sign-in is missing (`/mcp login <name>`).

## 4. Choose how its tools are exposed

An entry with no `exposure` is `deferred`: its tools reach you only after you load them with `tool_search`, and cost nothing until used. A server most sessions use is cheaper `direct` (declared at once; the schemas are resent from the prompt cache). The user sets `exposure:` in `mcp.yaml`; `toriel doctor` recommends one from real usage later. Optional entry keys worth knowing: `readOnly: true` (the tools change nothing, so plan mode lets them run) or `readOnlyTools: [name, ...]` (only those tools change nothing), `whenUp` (registered only while it answers at its URL, so a down app is a server that is missing, not a failed session).

## 5. Write the server's skill

The user types `/mcp explore <name>`. This session's agent introspects the server (every tool with its schema) and writes a short pi skill for it under the pi agent dir's `skills/`: what the server is for, common tasks, gotchas, and the one `tool_search` call that loads the usual tools. Check the skill reads sensibly and edit it if not. `/mcp list` then shows `skill: <name>` for the server.

## 6. Add permission rules

Decide what must ask or be denied (anything that writes, spends money or reaches outside). The rule recipe, the spellings that match and how an edit takes effect are in the `pi-permission-system` skill: use it rather than guessing. You propose the exact edit to the config file, and the user approves the prompt; a bare server rule such as `"<name>": "ask"` under `permission.mcp` gates the whole server.

## 7. Verify end to end

1. A fresh session (or `/reload`) lists the server as connected in `/mcp list`.
2. With a deferred server, `tool_search` finds its tools and loads them; with `direct`, they are there already.
3. Call one harmless tool: it runs. Call a gated tool: the permission prompt appears. A denied one is not offered to the model.
4. `toriel doctor` reports no problem for `mcp.yaml`.

## Pitfalls

- Tools of a server added or changed mid-session appear only after the session is reloaded (`add` reloads the session you typed it in; other open sessions need `/reload`).
- A server's tools change over time: a stale skill is flagged by `toriel doctor` (`mcp-skill-stale`); `/mcp explore` with no name refreshes the stale ones.
- A rule or grant in the wrong spelling covers nothing and gives no error (see `pi-permission-system`).
- Rule order matters: the last matching rule wins.
