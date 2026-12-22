// User-defined slash commands (ticket 405): ~/.config/toriel/macros.yaml names commands that expand into an existing toriel
// command with templated arguments. The file is the user's own and never project-relative, and a template can only fill in
// the arguments of another toriel command: there is no shell and no environment expansion. Expansion happens in the controller, at
// the moment a line is submitted, so the daemon, the chat bridge and schedules never see a macro. Only the command a line starts with
// is looked up: text a built-in takes as its prompt (`/in 10m /mymacro`) is not expanded. This module is the file's parser, the
// expansion, and the lookup that the two command boxes share.
import * as fs from "node:fs";
import { Command, Option } from "commander";
import { parseDocument } from "yaml";
import {
  type CommandSpec,
  type Invocation,
  type ParseResult,
  parseCommandLine,
  parseCommandWords,
  tokenize,
  usageHint,
} from "./cli.ts";
import { flagValueAt, inOptions } from "./completion.ts";
import { macrosYamlFile } from "./config-dir.ts";
import { errText } from "./util.ts";

/** Which command box a macro belongs to: the switcher's (it spawns sessions) or a session's. */
export type MacroScope = "switcher" | "session";

export interface MacroParam {
  /** The flag is `--name` and the placeholder `${name}`. */
  name: string;
  help: string;
  default?: string;
  choices?: string[];
  required: boolean;
}

export interface Macro {
  name: string;
  description: string;
  scope: MacroScope;
  /** The command it runs: the command's name, then its options, each item one argument. `${...}` placeholders are filled in per item. */
  target: string[];
  params: MacroParam[];
  /** The free text after the flags; its placeholder is `${rest}`. */
  rest?: { help: string; required: boolean };
  /** The prompt the target command gets, after `--`, so a value that starts with a dash can never be read as an option. */
  prompt?: string;
  /** The target command's flags that take a value (e.g. `--model`), set when the file loads: an omitted value for one takes the flag back out. */
  valueFlags?: ReadonlySet<string>;
}

export interface LoadedMacros {
  macros: ReadonlyMap<string, Macro>;
  /** What is wrong with the file, one line each; the entries that were fine still apply. */
  problems: readonly string[];
}

/** toriel's own commands per command box: the names a macro may not take, and what a macro's target is checked against. */
export interface BuiltinCommands {
  switcher: readonly CommandSpec[];
  session: readonly CommandSpec[];
}

const hasCommand = (builtins: BuiltinCommands, scope: MacroScope, name: string): boolean => builtins[scope].some((c) => c.name === name);

/** How many macros may expand into one another before the line is refused. */
export const MAX_MACRO_DEPTH = 5;

const NAME = /^[a-z][a-z0-9-]*$/;
const PARAM_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const RESERVED_PARAMS = new Set(["help", "rest"]);
const ENTRY_KEYS = new Set(["description", "scope", "target", "params", "rest", "prompt"]);
/** `$$` is a literal dollar; `${name}` is a placeholder. A bare `$name` is left alone, so a shell variable in a prompt survives. */
const PLACEHOLDER = /\$\$|\$\{([^}]*)\}/g;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Text, a whole number or a boolean. A decimal such as 1.0 is refused: YAML reads it as the number 1 and the zero is gone. */
const isScalar = (v: unknown): v is string | number | boolean => typeof v === "string" || typeof v === "boolean" || Number.isInteger(v);

/** The placeholder names a template uses. */
function placeholders(template: string): string[] {
  return [...template.matchAll(PLACEHOLDER)].flatMap((m) => (m[1] === undefined ? [] : [m[1]]));
}

function render(template: string, values: ReadonlyMap<string, string>): string {
  return template.replace(PLACEHOLDER, (_all, name: string | undefined) => (name === undefined ? "$" : (values.get(name) ?? "")));
}

/** commander's name for an option: `--focus-area` is `focusArea`. */
function optionKey(name: string): string {
  return name.replace(/-([a-z0-9])/g, (_all, c: string) => c.toUpperCase());
}

function parseParam(name: string, raw: unknown, where: string, problems: string[]): MacroParam | undefined {
  if (!PARAM_NAME.test(name) || RESERVED_PARAMS.has(name)) {
    problems.push(`${where}: param name "${name}" must be lowercase letters, digits and dashes (and not help or rest)`);
    return undefined;
  }
  const o = raw === null ? {} : raw;
  if (!isObject(o)) {
    problems.push(`${where}: param ${name} must be a mapping (help, default, choices, required)`);
    return undefined;
  }
  const unknown = Object.keys(o).filter((k) => !["help", "default", "choices", "required"].includes(k));
  if (unknown.length > 0) {
    problems.push(`${where}: param ${name} has unknown key ${unknown.join(", ")}`);
    return undefined;
  }
  const param: MacroParam = { name, help: "", required: false };
  if (o.help !== undefined) {
    if (typeof o.help !== "string") {
      problems.push(`${where}: param ${name}: help must be text`);
      return undefined;
    }
    param.help = o.help;
  }
  if (o.required !== undefined) {
    if (typeof o.required !== "boolean") {
      problems.push(`${where}: param ${name}: required must be true or false`);
      return undefined;
    }
    param.required = o.required;
  }
  if (o.default !== undefined) {
    if (!isScalar(o.default)) {
      problems.push(`${where}: param ${name}: default must be text or a whole number (quote a decimal such as "1.0")`);
      return undefined;
    }
    param.default = String(o.default);
  }
  if (o.choices !== undefined) {
    if (!Array.isArray(o.choices) || o.choices.length === 0 || !o.choices.every(isScalar)) {
      problems.push(`${where}: param ${name}: choices must be a list of text or whole numbers (quote a decimal such as "1.0")`);
      return undefined;
    }
    param.choices = o.choices.map(String);
  }
  if (param.required && param.default !== undefined) {
    problems.push(`${where}: param ${name} cannot be both required and have a default`);
    return undefined;
  }
  if (param.default !== undefined && param.choices && !param.choices.includes(param.default)) {
    problems.push(`${where}: param ${name}: the default is not one of the choices`);
    return undefined;
  }
  return param;
}

function parseEntry(name: string, raw: unknown, builtins: BuiltinCommands, problems: string[]): Macro | undefined {
  const where = `macro ${name}`;
  if (!NAME.test(name)) {
    problems.push(`${where}: the name must be lowercase letters, digits and dashes, starting with a letter`);
    return undefined;
  }
  if (!isObject(raw)) {
    problems.push(`${where}: must be a mapping (description, target, params, rest, prompt)`);
    return undefined;
  }
  const unknownKeys = Object.keys(raw).filter((k) => !ENTRY_KEYS.has(k));
  if (unknownKeys.length > 0) {
    problems.push(`${where}: unknown key ${unknownKeys.join(", ")} (known: ${[...ENTRY_KEYS].join(", ")})`);
    return undefined;
  }
  const scope = raw.scope ?? "switcher";
  if (scope !== "switcher" && scope !== "session") {
    problems.push(`${where}: scope must be switcher or session`);
    return undefined;
  }
  if (hasCommand(builtins, scope, name)) {
    problems.push(`${where}: /${name} is one of toriel's own ${scope} commands and cannot be replaced; pick another name`);
    return undefined;
  }
  if (!Array.isArray(raw.target) || raw.target.length === 0 || !raw.target.every(isScalar)) {
    problems.push(`${where}: target must be a list of text: the command's name, then its arguments, one per item (quote a decimal such as "1.0")`);
    return undefined;
  }
  const target = raw.target.map(String);
  target[0] = (target[0] as string).replace(/^\//, "");
  if (raw.description !== undefined && typeof raw.description !== "string") {
    problems.push(`${where}: description must be text`);
    return undefined;
  }
  if (raw.prompt !== undefined && typeof raw.prompt !== "string") {
    problems.push(`${where}: prompt must be text`);
    return undefined;
  }
  const params: MacroParam[] = [];
  if (raw.params !== undefined && raw.params !== null) {
    if (!isObject(raw.params)) {
      problems.push(`${where}: params must be a mapping of name to {help, default, choices, required}`);
      return undefined;
    }
    for (const [pname, praw] of Object.entries(raw.params)) {
      const p = parseParam(pname, praw, where, problems);
      if (!p) {
        return undefined;
      }
      params.push(p);
    }
  }
  // commander files `--a-1` and `--a1` under one key, so two such params would silently share a value
  const keys = params.map((p) => optionKey(p.name));
  const clash = params.find((p, i) => keys.indexOf(optionKey(p.name)) !== i);
  if (clash) {
    problems.push(`${where}: param ${clash.name} reads as the same option as an earlier param (--a-1 and --a1 do); rename one`);
    return undefined;
  }
  let rest: Macro["rest"];
  if (raw.rest !== undefined && raw.rest !== false && raw.rest !== null) {
    const r = raw.rest === true ? {} : typeof raw.rest === "string" ? { help: raw.rest } : raw.rest;
    if (!isObject(r) || Object.keys(r).some((k) => k !== "help" && k !== "required") || (r.help !== undefined && typeof r.help !== "string") || (r.required !== undefined && typeof r.required !== "boolean")) {
      problems.push(`${where}: rest must be true, a help text, or {help, required}`);
      return undefined;
    }
    rest = { help: (r.help as string | undefined) ?? "", required: r.required === true };
  }
  const prompt = raw.prompt as string | undefined;
  const used = new Set([...target.slice(1), ...(prompt === undefined ? [] : [prompt])].flatMap(placeholders));
  const known = new Set([...params.map((p) => p.name), ...(rest ? ["rest"] : [])]);
  const typos = [...used].filter((u) => !known.has(u));
  if (typos.length > 0) {
    problems.push(`${where}: \${${typos[0]}} is not a declared param${typos[0] === "rest" ? " (declare rest:)" : ""} (declared: ${[...known].join(", ") || "none"})`);
    return undefined;
  }
  const idle = [...known].filter((k) => !used.has(k));
  if (idle.length > 0) {
    problems.push(`${where}: ${idle[0] === "rest" ? "rest" : `param ${idle[0]}`} is declared but no \${${idle[0]}} uses it`);
    return undefined;
  }
  if (placeholders(target[0] as string).length > 0 || (target[0] as string).includes("$")) {
    problems.push(`${where}: the command name in target cannot be a placeholder`);
    return undefined;
  }
  return { name, description: (raw.description as string | undefined) ?? "", scope, target, params, ...(rest ? { rest } : {}), ...(prompt === undefined ? {} : { prompt }) };
}

/** Drops what cannot work: a target that is not a command, and macros that expand into each other forever. Reports each. */
function pruneTargets(macros: Map<string, Macro>, builtins: BuiltinCommands, problems: string[]): void {
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of [...macros.values()]) {
      const t = m.target[0] as string;
      const other = macros.get(t);
      if (!hasCommand(builtins, m.scope, t) && !(other && other.scope === m.scope)) {
        problems.push(`macro ${m.name}: target /${t} is not a ${m.scope} command or another ${m.scope} macro`);
        macros.delete(m.name);
        changed = true;
      }
    }
    // a macro has one way on (its target), so one walk from each finds any loop; a macro already walked is not walked again
    const done = new Set<string>();
    for (const start of macros.keys()) {
      const trail: string[] = [];
      const onTrail = new Set<string>();
      let cur = macros.get(start);
      while (cur && !done.has(cur.name) && !onTrail.has(cur.name)) {
        trail.push(cur.name);
        onTrail.add(cur.name);
        cur = macros.get(cur.target[0] as string);
      }
      if (cur && onTrail.has(cur.name)) {
        const loop = trail.slice(trail.indexOf(cur.name));
        problems.push(`macros expand into each other forever: ${[...loop, cur.name].join(" -> ")}`);
        for (const n of loop) {
          macros.delete(n);
        }
        changed = true;
        break;
      }
      for (const n of trail) {
        done.add(n);
      }
    }
  }
}

/**
 * Parses each macro's target as the command it names, with stand-in values, so an option that command does not have shows when the
 * file loads and not when the macro is first used. Certain wrongs are reported (an unknown option, too many arguments); so is one
 * that needs a judgment: the target's items that would join the macro's prompt (below). A stand-in value cannot satisfy a command's
 * own value checks, and a missing argument may be the prompt.
 */
function checkTargets(macros: Map<string, Macro>, builtins: BuiltinCommands, problems: string[]): void {
  const bad: string[] = [];
  for (const scope of ["switcher", "session"] as const) {
    const specs = [...builtins[scope], ...[...macros.values()].filter((o) => o.scope === scope).map(macroSpec)];
    for (const m of macros.values()) {
      if (m.scope !== scope) {
        continue;
      }
      const t = m.target[0] as string;
      // every surviving macro's target resolves to a spec here (pruneTargets kept only builtins of the box and sibling macros), so
      // expandCall learns at load which flags of the target take a value
      const targetSpec = builtins[scope].find((c) => c.name === t) ?? (macros.has(t) ? macroSpec(macros.get(t) as Macro) : undefined);
      m.valueFlags = targetSpec === undefined ? undefined : valueFlagsOf(targetSpec);
      const opts = Object.fromEntries(m.params.map((p) => [optionKey(p.name), p.choices?.[0] ?? p.default ?? "x"]));
      const textAfter = targetSpec === undefined ? undefined : targetSpec.textAfter;
      const x = expandCall(m, { args: ["x"], opts });
      const r = x.ok ? parseCommandWords(specs, x.name, x.words) : undefined;
      if (x.ok && r?.kind === "error" && /unknown option|too many arguments|excess arguments/i.test(r.message)) {
        problems.push(`macro ${m.name}: /${x.name} would refuse its target: ${r.message}`);
        bad.push(m.name);
      } else if (textAfter !== undefined && m.prompt !== undefined && m.prompt.trim() !== "") {
        // a yaml flow list splits at commas, so an unquoted value (`--goal, Complete the work, review it`) leaves the items after it
        // for the target's free text: with a prompt they and the prompt end up in one message, silently. Declaring rest does not
        // take them (it only feeds ${rest}), so the check turns on a prompt alone. A prompt-less expansion stands in for the call
        // (an empty prompt is not sent, so it is no reason), and one without args drops lone `${rest}` items: its args are the
        // target's own positionals, counted past the command's textAfter boundary.
        const y = expandCall({ ...m, prompt: undefined }, { args: [], opts });
        const yr = y.ok ? parseCommandWords(specs, y.name, y.words) : undefined;
        if (y.ok && yr?.kind === "run" && yr.call.args.length > textAfter) {
          problems.push(`macro ${m.name}: /${y.name} reads ${yr.call.args.length - textAfter} of its target's item(s) as free text with this macro's prompt (they all end up in one text); a value with commas in it? write it as one quoted item, or move the text into the prompt`);
          bad.push(m.name);
        }
      }
    }
  }
  if (bad.length > 0) {
    for (const n of bad) {
      macros.delete(n);
    }
    // a macro that led into a dropped one has no target now
    pruneTargets(macros, builtins, problems);
  }
}

/**
 * The flags of a command spec's options that take a value: `--model <name>` needs one, `--turn [n]` takes an optional one, and a
 * boolean flag takes none. That is what lets expandCall take a flag back out of an expansion whose value was left out.
 */
function valueFlagsOf(spec: CommandSpec): ReadonlySet<string> {
  const cmd = new Command();
  spec.build?.(cmd);
  const flags = new Set<string>();
  for (const o of cmd.options) {
    if (o.required || o.optional) {
      if (o.long !== undefined) {
        flags.add(o.long);
      }
      if (o.short !== undefined) {
        flags.add(o.short);
      }
    }
  }
  return flags;
}

/** Reads macros.yaml's text: a mapping of name to macro. A bad entry is reported and left out; the rest still apply. */
export function parseMacros(text: string, builtins: BuiltinCommands): LoadedMacros {
  const problems: string[] = [];
  let raw: unknown;
  // the entries that must be refused, by macro name: the bare decimals they hold, whether any node in them has an anchor or is an alias,
  // and whether the mapping's own name is an alias (then the whole file is refused)
  let tainted: TaintedFile = { entries: new Map(), keyAlias: false, rootNames: new Set() };
  try {
    const doc = parseDocument(text, { keepSourceTokens: true });
    if (doc.errors.length > 0) {
      return { macros: new Map(), problems: [`not valid YAML: ${(doc.errors[0]?.message ?? "").split("\n")[0]}`] };
    }
    // toJS throws on a document built to explode (aliases of aliases)
    raw = doc.toJS();
    // the parsed value says 1 for a written 1.0, and an anchor or alias is gone by then, so what the file says is only visible in the document's nodes
    tainted = taintedEntries(doc.contents);
  } catch (err) {
    return { macros: new Map(), problems: [`not valid YAML: ${errText(err)}`] };
  }
  if (raw === null || raw === undefined) {
    return { macros: new Map(), problems };
  }
  if (!isObject(raw)) {
    return { macros: new Map(), problems: ["the file must be a mapping of macro name to its definition"] };
  }
  for (const [name, entry] of tainted.entries) {
    for (const source of entry.decimals) {
      problems.push(`macro ${name}: ${source} is not a whole number; write it quoted ("${source}") or as a plain integer`);
    }
    if (entry.anchorsOrAliases) {
      problems.push(`macro ${name}: an anchor or alias (&name, *name) may not be used in macros.yaml; write the values out`);
    }
  }
  if (tainted.keyAlias) {
    problems.push("macros.yaml may not use an anchor or alias (&name, *name) as a name; write the names out");
  }
  const macros = new Map<string, Macro>();
  for (const [name, entry] of Object.entries(raw)) {
    if (tainted.keyAlias || tainted.entries.has(name)) {
      continue;
    }
    if (!tainted.rootNames.has(name)) {
      // a %YAML 1.1 merge key (<<) can pull a name in that no key line writes
      problems.push(`macro ${name}: the mapping merges it in (a merge key, <<); write every macro's name out`);
      continue;
    }
    const m = parseEntry(name, entry, builtins, problems);
    if (m) {
      macros.set(name, m);
    }
  }
  pruneTargets(macros, builtins, problems);
  checkTargets(macros, builtins, problems);
  return { macros, problems };
}

/** What one entry of the macros file gets refused for, read from the document's nodes. */
interface TaintedEntry {
  /** The bare decimals it holds (1.0), which yaml would have read as the number 1. */
  decimals: string[];
  /** Any node in it has an anchor, or is an alias. */
  anchorsOrAliases: boolean;
}

/** The entries to refuse, and whether the mapping's name itself is an alias (nothing to refuse it under, so the file is refused whole). */
interface TaintedFile {
  entries: ReadonlyMap<string, TaintedEntry>;
  keyAlias: boolean;
  /** What the root mapping's keys are written as; any macro name in the loaded yaml outside it comes from a merge key (<<) and is refused. */
  rootNames: ReadonlySet<string>;
}

/**
 * The entries to refuse, by macro name, read from the yaml document's nodes: a scalar is a bare decimal when its value is a number
 * that the file did not write as a plain integer, and an entry is tainted when any node in it - a key included - has an anchor or is
 * an alias. A collection's items are walked, each pair contributing its key and its value. A root key that is an alias resolves
 * before the walk (toJS would name the macro after it), so it is reported per file instead: there is no name to refuse it under, and
 * the alias could resolve to a name the walk otherwise accepts.
 */
function taintedEntries(contents: unknown): TaintedFile {
  const found = new Map<string, TaintedEntry>();
  const record = (name: string): TaintedEntry => {
    let e = found.get(name);
    if (!e) {
      e = { decimals: [], anchorsOrAliases: false };
      found.set(name, e);
    }
    return e;
  };
  const walk = (node: unknown, name: string): void => {
    if (!isObject(node)) {
      return;
    }
    // an anchor of any kind, or an alias node (no value of its own, a written name as its source)
    if (node.anchor !== undefined || (node.value === undefined && typeof node.source === "string")) {
      record(name).anchorsOrAliases = true;
    }
    if (typeof node.value === "number" && typeof node.source === "string" && !/^-?[0-9]+$/.test(node.source)) {
      record(name).decimals.push(node.source);
      return;
    }
    if (Array.isArray(node.items)) {
      for (const item of node.items) {
        if (isObject(item) && "key" in item) {
          walk(item.key, name);
          walk(item.value, name);
        }
        else {
          walk(item, name);
        }
      }
    }
  };
  const rootItems = isObject(contents) && Array.isArray(contents.items) ? contents.items : [];
  const rootNames = new Set<string>();
  let keyAlias = false;
  for (const item of rootItems) {
    const key = isObject(item) ? item.key : undefined;
    if (isObject(key) && key.value === undefined && typeof key.source === "string") {
      keyAlias = true;
      continue;
    }
    // the name toJS gives the entry, exactly as it will appear in the loaded map: a null key names "", the 1.1 merge key is no name at
    // all, anything else is String()'d the way toJS does it
    const name = isObject(key) && key.value !== undefined && typeof key.value !== "symbol" ? (key.value === null ? "" : String(key.value)) : undefined;
    if (name === undefined) {
      continue;
    }
    rootNames.add(name);
    // the root's pairs are (macro name, entry): the key and the entry subtree are what the macro is made of
    walk(key, name);
    walk(item.value, name);
  }
  return { entries: found, keyAlias, rootNames };
}

/** How a macro reads in --help: what it runs. */
function macroHelp(m: Macro): string {
  const runs = `/${m.target.map((t) => (/[\s"']/.test(t) ? JSON.stringify(t) : t)).join(" ")}`;
  const lines = [`A macro from macros.yaml (${m.scope}). It runs: ${runs}`];
  if (m.prompt !== undefined) {
    lines.push("with this prompt:", ...m.prompt.trimEnd().split("\n").map((l) => `  ${l}`));
  }
  return lines.join("\n");
}

/** The command spec of a macro, so parsing, --help, usage hints and errors are the ones every command has. */
export function macroSpec(m: Macro): CommandSpec {
  return {
    name: m.name,
    description: m.description || `macro: runs /${m.target.join(" ")}`,
    help: macroHelp(m),
    // a macro's call takes its free text right away (rest takes all the words), so a target macro with rest has the boundary at 0
    ...(m.rest ? { textAfter: 0 } : {}),
    build: (cmd: Command) => {
      // options come before the free text, as in /new: a dash word inside the text is text
      cmd.passThroughOptions();
      for (const p of m.params) {
        const o = new Option(`--${p.name} <value>`, p.help);
        if (p.choices) {
          o.choices(p.choices);
        }
        if (p.default !== undefined) {
          o.default(p.default);
        }
        if (p.required) {
          o.makeOptionMandatory();
        }
        cmd.addOption(o);
      }
      if (m.rest) {
        cmd.argument(m.rest.required ? "<rest...>" : "[rest...]", m.rest.help);
      } else {
        cmd.allowExcessArguments(false);
      }
    },
    // only a macro with choices to offer takes Tab for itself; any other keeps file completion for its text
    ...(m.params.some((p) => p.choices)
      ? {
          complete: (typed: string) => {
            if (!inOptions(typed, m.params.map((p) => `--${p.name}`))) {
              return [];
            }
            for (const p of m.params) {
              // a param has no short flag: the "short" pattern is the long one again (as /new --permissions)
              const at = p.choices ? flagValueAt(typed, `-${p.name}`, p.name) : undefined;
              if (at && p.choices) {
                return p.choices.filter((c) => c.toLowerCase().startsWith(at.prefix.toLowerCase())).map((c) => `${at.head}${c}`);
              }
            }
            return [];
          },
        }
      : {}),
  };
}

export type Expansion = { ok: true; name: string; words: string[] } | { ok: false; message: string };

/** What a parsed macro call becomes: the target command's name and its words, the prompt last and after `--`. */
export function expandCall(m: Macro, call: Invocation): Expansion {
  const values = new Map<string, string>();
  for (const p of m.params) {
    const v = call.opts[optionKey(p.name)];
    values.set(p.name, typeof v === "string" ? v : (p.default ?? ""));
  }
  values.set("rest", call.args.join(" ").trim());
  const words: string[] = [];
  // the last bare flag in the template (`--model`), whose option is what decides whether an omitted value after it takes it back out
  let bareFlag: string | undefined;
  for (const token of m.target.slice(1)) {
    const word = render(token, values);
    const lone = /^(-[^=\s]*=)?(\$\{[^}]+\})$/.exec(token);
    if (lone && render(lone[2] as string, values) === "") {
      // an omitted optional value is no argument at all, not an empty one (`--model ""` is refused by the daemon). The flag before it
      // is taken back out only when the target's options treat it as one that takes a value (valueFlags, read from the target when
      // the file loads), so a boolean flag or `--` stays. checkTargets fills every param with a stand-in, so only a real call sees
      // an omitted value
      if (bareFlag !== undefined && lone[1] === undefined && (m.valueFlags?.has(bareFlag) ?? false)) {
        words.pop();
      }
      bareFlag = undefined;
      continue;
    }
    // a value that begins with a dash would be read as an option of the target command
    if (word.startsWith("-") && !token.startsWith("-")) {
      return { ok: false, message: `a value would be read as an option of /${m.target[0]}: ${JSON.stringify(word)}` };
    }
    words.push(word);
    bareFlag = token.startsWith("-") && !token.includes("=") && !token.includes("$") ? token : undefined;
  }
  const prompt = m.prompt === undefined ? "" : render(m.prompt, values).trim();
  if (prompt !== "") {
    words.push("--", prompt);
  }
  return { ok: true, name: m.target[0] as string, words };
}

/** The macros of a macros.yaml, read again only when the file changes. */
export class MacroLibrary {
  readonly file: string;
  private readonly builtins: BuiltinCommands;
  private cache: { stamp: string; loaded: LoadedMacros } | undefined;

  constructor(builtins: BuiltinCommands, file: string = macrosYamlFile()) {
    this.builtins = builtins;
    this.file = file;
  }

  /** A missing file is no macros and no problems; a file that cannot be read is a problem. */
  load(): LoadedMacros {
    let stamp: string;
    try {
      const st = fs.statSync(this.file);
      // ctime and inode too: an edit that keeps the size and lands in the same timestamp tick (or a file moved into place) is still seen
      stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${st.size}`;
    } catch (err) {
      this.cache = undefined;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { macros: new Map(), problems: [] };
      }
      return { macros: new Map(), problems: [`${this.file} could not be read: ${errText(err)}`] };
    }
    if (this.cache?.stamp === stamp) {
      return this.cache.loaded;
    }
    let loaded: LoadedMacros;
    try {
      loaded = parseMacros(fs.readFileSync(this.file, "utf8"), this.builtins);
    } catch (err) {
      loaded = { macros: new Map(), problems: [`${this.file} could not be read: ${errText(err)}`] };
    }
    this.cache = { stamp, loaded };
    return loaded;
  }

  /** The /macros panel text. */
  listing(): string {
    return macroListing(this.load(), this.file);
  }

  /** The macros of one command box, as command specs (for completion and /help). */
  specs(scope: MacroScope): CommandSpec[] {
    return [...this.load().macros.values()].filter((m) => m.scope === scope).map(macroSpec);
  }

  /**
   * parseCommandLine that also understands the macros of `scope`: a macro is parsed as its own command, expanded, and the result
   * parsed as the target (which may be another macro, up to MAX_MACRO_DEPTH). A run carries the line as typed, so a failed spawn
   * can put it back.
   */
  parse(specs: readonly CommandSpec[], scope: MacroScope, line: string): ParseResult {
    const first = parseCommandLine(specs, line);
    const { macros } = this.load();
    if (first.kind !== "unknown" || macros.get(first.name)?.scope !== scope) {
      return first;
    }
    let name = first.name;
    let words: string[];
    try {
      words = tokenize(line.slice(1 + name.length));
    } catch (err) {
      return { kind: "error", spec: macroSpec(macros.get(name) as Macro), message: errText(err) };
    }
    for (let depth = 0; depth <= MAX_MACRO_DEPTH; depth++) {
      const m = macros.get(name);
      if (m?.scope !== scope) {
        const parsed = parseCommandWords(specs, name, words);
        return parsed.kind === "run" ? { ...parsed, call: { ...parsed.call, typed: line } } : parsed;
      }
      const spec = macroSpec(m);
      const parsed = parseCommandWords([spec], name, words);
      if (parsed.kind !== "run") {
        return parsed;
      }
      const expanded = expandCall(m, parsed.call);
      if (!expanded.ok) {
        return { kind: "error", spec, message: expanded.message };
      }
      name = expanded.name;
      words = expanded.words;
    }
    return { kind: "error", spec: macroSpec(macros.get(first.name) as Macro), message: `macros expand into more than ${MAX_MACRO_DEPTH} levels of macros` };
  }
}

/** The /macros panel: each macro with its usage and what it runs, then the problems with the file. */
export function macroListing(loaded: LoadedMacros, file: string): string {
  if (loaded.macros.size === 0 && loaded.problems.length === 0) {
    return `No macros.\n\nDefine them in ${file}: each is a name, a target command and a prompt. See docs/reference.md "Macros".`;
  }
  const rows = [...loaded.macros.values()].map((m) => {
    const spec = macroSpec(m);
    const usage = `/${m.name} ${usageHint(spec)}`.trimEnd();
    return `${usage}\n  ${spec.description}\n  ${m.scope} | runs /${m.target.join(" ")}${m.prompt === undefined ? "" : " + prompt"}`;
  });
  const issues = loaded.problems.length > 0 ? `\n\nProblems (${file}):\n${loaded.problems.map((p) => `  ${p}`).join("\n")}` : "";
  return `Macros (${file})\n\n${rows.join("\n\n")}${issues}`;
}
