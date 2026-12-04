---
name: pi-permission-system
description: How to add, change or check a persistent permission rule (the pi-permission-system config.json), mainly an ask or deny rule for an MCP server or tool. Use for "add a permission rule", "make this MCP ask first", "restrict an MCP", "ask rule", "mcp ask", "why does this tool prompt", "pi-permission-system".
---

# Permission rules for pi-permission-system

Every toriel session runs under `@gotgenes/pi-permission-system`. What it asks, allows or denies comes from one JSON file; this skill is the short path to editing it. Do not grep pi's docs for it (pi does not document the permission system) or read the package's `docs/configuration.md` (1000+ lines): everything needed for MCP rules is here.

## Pick the right tool first

- Allow ONE thing for a while, now: the user types `/permissions add <surface> <pattern>` (add `--session` or `--save`; `/permissions` alone lists the grants, `/permissions revoke` removes one). Grants only ever make an ask go away.
- A standing rule (ask or deny a server, always): edit the config file below.
- A rule bundle for several sessions: a preset (`/permissions new NAME`).

## The file

- Global: `~/.pi/agent/extensions/pi-permission-system/config.json` (the directory `PI_CODING_AGENT_DIR` names, when that is set, replaces `~/.pi/agent`).
- Project: `<cwd>/.pi/extensions/pi-permission-system/config.json`, loaded only in a project pi reports as trusted. Later scopes win: global, then project, then an agent profile's own frontmatter.
- Rules live under the `permission` key. The file is JSON, and any `//` or `/* */` comments it has are stripped when it is read, so keep them. The package fails closed on an invalid project file (every allow turns into ask), so keep the edit small and valid.
- The file is a protected path: editing it makes the permission system ask the user, by design. You propose the exact edit and the user approves it; do not look for a way around the prompt.

## MCP rules

An MCP tool is called `mcp__<server>__<tool>` (every character outside letters, digits and `_` in the server name becomes `_`: server `danger-srv` is `mcp__danger_srv__...`). Rules go under `permission.mcp`, a map of pattern to `allow`, `ask` or `deny`. A call is matched against several spellings of itself, and a rule written for any of them applies:

| Rule key | Matches |
| --- | --- |
| `"myserver"` | every tool of that server (the recommended form) |
| `"mcp__myserver__*"` | every tool of that server, by full tool name |
| `"myserver:search"` or `"myserver_search"` | one tool |
| `"myserver:*"`, `"myserver_*"` | every tool of that server |
| `"*"` | every MCP call |

The last matching rule wins, so write the broad rule first and the exception after it. A call no rule matches falls back to the universal fallback, the `"*"` key of the `permission` object (an omitted one means ask), so check what it says before assuming "no rule" means allowed.

Gate one server behind a prompt:

```json
{
  "permission": {
    "mcp": {
      "myserver": "ask"
    }
  }
}
```

Ask for all of a server but let one read tool through (the exception comes last):

```json
{
  "permission": {
    "mcp": {
      "myserver": "ask",
      "myserver:list_items": "allow"
    }
  }
}
```

Merge the keys into the file's existing `permission` object; do not replace the file or the keys already there.

## Grants are stricter than rules

A user's grant (`/permissions add mcp ...`) matches only the full tool name: `mcp__myserver__*` works, `myserver:*` matches nothing. Config rules accept all the spellings above; grants do not.

## How an edit takes effect

The package re-reads the file by modification time whenever it decides a call, so a saved edit applies to the next call, with no reload or restart (read from the 42.0.0 source; not watched in a live session). A syntax or schema error is reported and an invalid project file fails closed.

## Check it worked

- Make the call (or ask the user to). A `deny` hides the tool from the model; an `ask` shows the prompt.
- `toriel_permission_check` with `surface: "mcp"` and the full tool name answers allow, ask, deny or granted, but only a session whose agent profile lists that tool has it.

## Pitfalls

- Rule order: a catch-all written after a specific rule overrides it.
- A rule in the wrong spelling for a grant (`github:*` as a grant) silently covers nothing.
- A server added with `/mcp add` is loaded into that session at once (add reloads it); sessions already open elsewhere need `/reload`. The rule can be written before or after.
- Do not edit the file without the user seeing the diff, and never loosen a `deny` or add a broad `allow` on your own initiative.
