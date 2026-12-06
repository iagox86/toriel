// /command (and, in a session, @file / path) completion for the chat box. The
// provider asks `source` what applies at every keystroke, so the switcher/
// session context switch and newly registered commands need no re-wiring.
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  CombinedAutocompleteProvider,
  type SlashCommand,
} from "@earendil-works/pi-tui";
import { type CompletionSources, usageHint } from "./cli.ts";
import { type CommandSpec, SESSION_COMMANDS, SWITCHER_COMMANDS } from "./commands.ts";

export interface AutocompleteContext {
  /** Switcher box: only toriel's commands, no file completion. */
  switcher: boolean;
  /** A group heading is highlighted in the switcher, so commands that need a session would only fail. */
  headerSelected?: boolean;
  /** Commands pi reported for the viewed session. */
  piCommands: ReadonlyArray<{ name: string; description?: string }>;
  cwd: string;
  /** The user's macros for this box (ticket 405): commands like toriel's own, and they win a name clash with pi's. */
  macros?: readonly CommandSpec[];
  /** Live data for argument completion; without it commands complete by name only. */
  sources?: CompletionSources;
}

/** The slash commands that apply in `ctx`; toriel's own win a name clash with pi's. */
export function commandsFor(ctx: AutocompleteContext): SlashCommand[] {
  const own: readonly CommandSpec[] = [...(ctx.switcher ? SWITCHER_COMMANDS : SESSION_COMMANDS), ...(ctx.macros ?? [])];
  const taken = new Set(own.map((c) => c.name));
  return [
    ...own.filter((c) => !(ctx.headerSelected && c.needsSession)).map((c) => ({
      name: c.name,
      description: c.description,
      argumentHint: usageHint(c) || undefined,
      getArgumentCompletions: async (typed: string) => {
        const choices = c.complete && ctx.sources ? await c.complete(typed, ctx.sources) : [];
        return choices.map((c) => (typeof c === "string" ? { value: c, label: c } : { value: c.value, label: c.value, description: c.description }));
      },
    })),
    ...(ctx.switcher ? [] : ctx.piCommands.filter((c) => !taken.has(c.name))),
  ];
}

const isEmpty = (lines: string[]): boolean => lines.every((l) => l.trim() === "");

/**
 * Whether `typed` is one of toriel's own commands, a space, and what follows, for a command that declares an argument completer.
 * pi-tui sends an explicit Tab on such a line to file completion (its argument path runs only for a non-forced request), so
 * without this a Tab after "/new -m " or "/model " never reaches the completer (ticket 247). A command with no completer
 * (/mcp add ...) keeps Tab for files; the commands it applies to follow the same filtering as `commandsFor`.
 */
function completesItsArguments(ctx: AutocompleteContext, typed: string): boolean {
  const name = /^\s*\/(\S+)\s/.exec(typed)?.[1];
  if (name === undefined || !ctx.sources) {
    return false;
  }
  const own: readonly CommandSpec[] = [...(ctx.switcher ? SWITCHER_COMMANDS : SESSION_COMMANDS), ...(ctx.macros ?? [])];
  return own.some((c) => c.name === name && c.complete !== undefined && !(ctx.headerSelected && c.needsSession));
}

export class CommandAutocomplete implements AutocompleteProvider {
  private readonly source: () => AutocompleteContext;

  constructor(source: () => AutocompleteContext) {
    this.source = source;
  }

  private delegate(): { ctx: AutocompleteContext; provider: CombinedAutocompleteProvider } {
    const ctx = this.source();
    return { ctx, provider: new CombinedAutocompleteProvider(commandsFor(ctx), ctx.cwd, null) };
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const { ctx, provider } = this.delegate();
    const typed = (lines[cursorLine] ?? "").slice(0, cursorCol);
    if (options.force && /^\s*\/\S*$/.test(typed)) {
      // a tab popup whose text has become a command name keeps completing commands, not files
      options = { ...options, force: false };
    } else if (options.force && completesItsArguments(ctx, typed)) {
      // Tab inside a command that completes its own arguments: those, not files
      options = { ...options, force: false };
    }
    if (isEmpty(lines)) {
      // tab on an empty box would list files; the command list is the useful default
      return provider.getSuggestions(["/"], 0, 1, { ...options, force: false });
    }
    if (ctx.switcher && !(cursorLine === 0 && (lines[0] ?? "").startsWith("/"))) {
      return null;
    }
    const suggestions = await provider.getSuggestions(lines, cursorLine, cursorCol, options);
    // An argument that already equals a completion needs no popup: pi-tui's editor applies the selection on Enter and
    // only submits for a "/..." prefix, which an argument's is not, so the open popup would eat the Enter (ticket 200).
    if (suggestions && /^\s*\/\S+\s/.test(typed) && suggestions.items.some((i) => i.value.trimEnd() === suggestions.prefix)) {
      return null;
    }
    return suggestions;
  }

  applyCompletion(lines: string[], cursorLine: number, cursorCol: number, item: AutocompleteItem, prefix: string) {
    if (isEmpty(lines) && prefix === "/") {
      // the suggestions were computed for "/", which the box does not hold yet
      return this.delegate().provider.applyCompletion(["/"], 0, 1, item, prefix);
    }
    return this.delegate().provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
  }

  shouldTriggerFileCompletion(): boolean {
    // always: a refusal leaves an open popup stale, whereas getSuggestions answers null (closing it) when nothing applies
    return true;
  }
}
