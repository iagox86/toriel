---
name: write-a-macro
description: How to write a macro for the user - a custom slash command in toriel's macros.yaml that expands into an existing toriel command (/new, /in, ...). Use for "make me a /command", "add a macro", "custom slash command", "alias for /new ...", "custom command that spawns X", "a shortcut for /new --agent ...", "edit or fix my macros.yaml".
---

# Writing a toriel macro

A macro is a slash command the user defines in `macros.yaml`: a name, the toriel command it runs, params that become flags, and an optional prompt template. Example: `/review --focus security "the auth flow"` runs `/new --agent code-review --name "review: security"` and sends a filled-in briefing as the first message. No code changes: you write YAML, the user types the command.

You cannot run a macro or any `/command`: name the command and ask the user to type it. A macro can only do what the user could type themselves.

## 1. Find out what they want

Ask only for what you cannot work out. You need:

- **The name.** Lowercase letters, digits and dashes, starting with a letter (`review`, `quick-fix`). It must not be one of toriel's own commands in that box (the `toriel` skill lists them): the macro is dropped and the problem names the clash. The clash is per box: `new` is taken in the session list, `in` and `model` inside a session.
- **Where it runs (`scope`).** `switcher` (the default) is the session list: the macro targets `new`, `init` and the other list commands, so it spawns sessions. `session` is inside a session: it targets `in`, `at`, `model`, `name` and the like, for the session the user is typing in. A macro whose only job is a templated prompt duplicates a pi prompt template: suggest one of those instead, and use a session macro for a toriel command such as `/in 10m`.
- **The target command and its options.** `/new` takes `-n/--name`, `-m/--model`, `-C/--cwd`, `-a/--agent` and `--permissions <preset>`, then a prompt. The user types `/new --help` (or `/help`) to see the options of any command. Never guess an option: a wrong one is reported when the file loads. An agent profile or preset name is not checked until the macro runs: look at `/agents` and `/permissions presets` with the user, or have them confirm the name.
- **What varies each time.** Each becomes a param (a flag) or the free text at the end (`rest`). Anything that never changes goes straight into `target`.
- **The prompt**, if the command takes one: the briefing that starts the session. Ask for the wording rather than inventing the user's instructions.

## 2. The file

`~/.config/toriel/macros.yaml` (beside `settings.yaml`; the `TORIEL_MACROS` environment variable moves it). It is a map of name to entry, and it is **a protected path**: when your file tool asks about it, no grant or auto mode can answer for the user. A protected path does not guarantee a prompt, though, so do not lean on one: show the user the whole entry in chat and get a yes before you write it, above all when it names `--permissions`, `--agent` or `-C`, since a macro runs those with its own authority. Write with your edit or write tool only; if it is refused, stop and say so, and never go round it with `sed -i`, `tee` or another shell command. Read the file first so you add to it and do not overwrite their other macros, and read it again after the write to check what landed. Anchors, aliases and merge keys (`&x`, `*x`, `<<`) are refused: write every macro out.

```yaml
review:
  description: spawn a fussy review agent
  target: [new, --agent, code-review, --name, "review: ${focus}"]
  params:
    focus: { help: what to concentrate on, default: general, choices: [security, perf, general] }
  rest: { help: the review request, required: true }
  prompt: |
    You're a review agent. Focus: ${focus}. Be fussy and push back when you're done.
    The review request is: ${rest}
```

Entry keys: `description`, `scope`, `target` (required), `params`, `rest`, `prompt`. Any other key is a problem, which catches typos such as `promt`.

- **`target`** is a list: the command name first, then its arguments, one item each. Write `[new, --agent, explore]`, never one string with spaces (a quoted string is one argument).
- **`params`** each become a `--name <value>` flag. Keys: `help`, `default`, `choices` (tab-completed and enforced), `required` (not together with `default`). Names are lowercase letters and digits joined by single dashes, starting with a letter; `help` and `rest` are taken. Two params whose option names collide (`a-1` and `a1`) are refused. A default must be one of the `choices`. A param is always `--name <value>`, never an on/off switch.
- **`rest`** is the free text after the flags: `true`, a help string, or `{ help, required }`. Options go before it, as in `/new`, and text of the user's that starts with a dash needs `--` in front (`/review -- -v is a flag`), so say that in a help text when it could matter.
- **`prompt`** is not an argument of the target: it is sent after `--`, so text starting with a dash is never read as an option. It is trimmed and an empty one is not sent.

## 3. Placeholders

`${name}` fills in a param, `${rest}` the free text. They work in `target` items (not the command name) and in `prompt`.

- `$$` is a literal dollar. A bare `$HOME` or `$x` is left as written, so shell variables in a prompt survive.
- Every placeholder must be declared (a param or `rest`), and every param and `rest` must be used somewhere: both are load problems.
- An optional param with no default and no value is dropped from `target` together with the flag before it (a flag that takes a value; a boolean flag stays): `[new, --model, "${model}"]` or the one-item form `--model=${model}` leaves out the whole option, where an empty `--model ""` would be refused. In the prompt it is empty.
- A param value that would make a `target` item start with a dash is refused, so a value can never become an option.
- YAML turns a bare number-like value into a number. A bare decimal (`1.0`) is caught as a load problem, but leading zeros (`007`, a time such as `0900`) and `~` are quietly rewritten or refused with a misleading message. Quote every value that is not plain text: versions, times, leading zeros, `~`.
- The free text keeps single spaces between words, as `/new`'s prompt does.

A session macro:

```yaml
nudge:
  description: remind me about this session in a while
  scope: session
  target: [in, "${delay}", "${rest}"]
  params:
    delay: { help: "how long to wait, e.g. 10m", default: 10m }
  rest: { help: what to say to this session, required: true }
```

`/nudge --delay 30m check the build` runs `/in 30m check the build`.

A macro may target another macro of the same scope (the outer prompt becomes the inner macro's `rest`), up to 5 levels; macros that expand into each other are refused. Only the command a line starts with is expanded: `/in 10m /mymacro` sends the text as typed, so for that use a session macro whose target is `in`.

## 4. Check it

A bad entry (an unknown key, a bad target, a placeholder nothing declares) is left out and the others still load. A YAML syntax error is not like that: it loses **every** macro in the file, the user's other ones included (see Mistakes for what causes it). So read the file back after you write it, then ask the user to type:

1. `/macros` - lists every macro with its description and, under Problems, each one that did not load and why (a YAML syntax error shows as a single line). The file is read again whenever it changes: no reload is needed.
2. `toriel doctor` in a shell (or `/doctor`) - the `macros-yaml` check names the same problems, and also an unreadable file.
3. The macro itself with `--help` (`/review --help`): usage, options and choices as the user will see them. Then one real run. For a macro that starts a session, say what to expect (the name, the agent, the first message), so they can tell if it is right.

If `/macros` reports a problem, read the message, fix that entry and ask them to look again. A target is checked when the file loads: an unknown command, an option the command does not have, too many arguments, or items that would run as the target's free text together with the macro's prompt (for `/new`, `/fork`, `/comment`, `/compact`, `/continue`, `/feedback`, `/btw`, `/goal` and `/watch`: write a value that contains commas as one quoted item, or put its text in the prompt). A value the command checks for itself (a model id, a preset or agent name) is only checked when the macro runs, so a first real run matters.

## Mistakes

- A flag and its placeholder in one string: `"--model ${model}"` is one argument. Use two items, or `--model=${model}`.
- A name that is a built-in command in that box: pick another.
- A param declared but never used in `target` or `prompt`, or `${focus}` used but never declared.
- `scope` left out for a macro that targets `in` or `model`: those are session commands, so it needs `scope: session`.
- A comma inside an unquoted flow-map value (`{ help: how long, e.g. 10m }`) splits it and drops that macro. Quote the text.
- An unquoted comma inside a flow-list item (`target: [new, --goal, Complete the work, review it]`) splits it into separate items: the option takes the first fragment and the rest run as the target's free text together with the prompt, which the load check refuses. Quote the whole value as one item: `--goal, "text, with commas"`.
- Things that break the whole file, not one macro: an unquoted `${...}` in a flow list (`target: [new, --name, ${x}]`; write `"${x}"`; a block list is fine), and an unquoted `: ` in a `description` or `prompt` (`description: spawn: a thing`), or in a flow-map value. Quote such text, or write a multi-line prompt as a `|` block. Also quote anything starting with `*`, `&`, `!` or `#`.
- A secret or token in the prompt or target: the file is plain text, and macros have no environment expansion. Keep the secret where the tool that needs it reads it (`/login` for a provider key, `/mcp token` for an MCP server).
- Naming an agent profile, a permission preset or a directory (`--agent`, `--permissions`, `-C`) the user did not ask for: a macro starts a session with those from its first prompt, so only name what they asked for, and tell them which you used.
- Per-project macros and macros started from chat do not exist: the file is the user's own, and a macro never reaches subagents or the chat bridge.
