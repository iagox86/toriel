// User-defined slash commands (ticket 405): ~/.config/toriel/macros.yaml names commands that expand into an existing toriel
// command with templated arguments. The file is the user's own and never project-relative, and a template can only fill in
// the arguments of another toriel command: there is no shell and no environment expansion. Expansion happens in the controller, at
// the moment a line is submitted, so the daemon, the chat bridge and schedules never see a macro (a `/in 10m /mymacro` stores the
// expanded text). This module is the file's parser, the expansion, and the lookup that the two command boxes share.
import * as fs from "node:fs";
import { type Command, Option } from "commander";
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
}

export interface LoadedMacros {
  macros: ReadonlyMap<string, Macro>;
  /** What is wrong with the file, one line each; the entries that were fine still apply. */
  problems: string[];
}

/** The names a macro may not take, per command box: toriel's own commands. */
export interface BuiltinNames {
  switcher: readonly string[];
  session: readonly string[];
}

/** How many macros may expand into one another before the line is refused. */
export const MAX_MACRO_DEPTH = 5;

const NAME = /^[a-z][a-z0-9-]*$/;
const PARAM_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const RESERVED_PARAMS = new Set(["help", "rest"]);
const ENTRY_KEYS = new Set(["description", "scope", "target", "params", "rest", "prompt"]);
/** `$$` is a literal dollar; `${name}` is a placeholder. A bare `$name` is left alone, so a shell variable in a prompt survives. */
const PLACEHOLDER = /\$\$|\$\{([^}]*)\}/g;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): v is string | number | boolean => ["string", "number", "boolean"].includes(typeof v);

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
      problems.push(`${where}: param ${name}: default must be a single value`);
      return undefined;
    }
    param.default = String(o.default);
  }
  if (o.choices !== undefined) {
    if (!Array.isArray(o.choices) || o.choices.length === 0 || !o.choices.every(isScalar)) {
      problems.push(`${where}: param ${name}: choices must be a list of values`);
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

function parseEntry(name: string, raw: unknown, builtins: BuiltinNames, problems: string[]): Macro | undefined {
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
  if (builtins[scope].includes(name)) {
    problems.push(`${where}: /${name} is one of toriel's own ${scope} commands and cannot be replaced; pick another name`);
    return undefined;
  }
  if (!Array.isArray(raw.target) || raw.target.length === 0 || !raw.target.every(isScalar)) {
    problems.push(`${where}: target must be a list: the command's name, then its arguments, one per item`);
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
function pruneTargets(macros: Map<string, Macro>, builtins: BuiltinNames, problems: string[]): void {
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of [...macros.values()]) {
      const t = m.target[0] as string;
      const other = macros.get(t);
      if (!builtins[m.scope].includes(t) && !(other && other.scope === m.scope)) {
        problems.push(`macro ${m.name}: target /${t} is not a ${m.scope} command or another ${m.scope} macro`);
        macros.delete(m.name);
        changed = true;
      }
    }
    for (const start of macros.keys()) {
      const trail: string[] = [];
      let cur = macros.get(start);
      while (cur && !trail.includes(cur.name)) {
        trail.push(cur.name);
        cur = macros.get(cur.target[0] as string);
      }
      if (cur) {
        const loop = trail.slice(trail.indexOf(cur.name));
        problems.push(`macros expand into each other forever: ${[...loop, cur.name].join(" -> ")}`);
        for (const n of loop) {
          macros.delete(n);
        }
        changed = true;
        break;
      }
    }
  }
}

/** Reads macros.yaml's text: a mapping of name to macro. A bad entry is reported and left out; the rest still apply. */
export function parseMacros(text: string, builtins: BuiltinNames): LoadedMacros {
  const problems: string[] = [];
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    return { macros: new Map(), problems: [`not valid YAML: ${(doc.errors[0]?.message ?? "").split("\n")[0]}`] };
  }
  const raw: unknown = doc.toJS();
  if (raw === null || raw === undefined) {
    return { macros: new Map(), problems };
  }
  if (!isObject(raw)) {
    return { macros: new Map(), problems: ["the file must be a mapping of macro name to its definition"] };
  }
  const macros = new Map<string, Macro>();
  for (const [name, entry] of Object.entries(raw)) {
    const m = parseEntry(name, entry, builtins, problems);
    if (m) {
      macros.set(name, m);
    }
  }
  pruneTargets(macros, builtins, problems);
  return { macros, problems };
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
    complete: (typed) => {
      const valued = m.params.map((p) => `--${p.name}`);
      if (!inOptions(typed, valued)) {
        return [];
      }
      for (const p of m.params) {
        const at = p.choices ? flagValueAt(typed, `-${p.name}`, p.name) : undefined;
        if (at && p.choices) {
          return p.choices.filter((c) => c.toLowerCase().startsWith(at.prefix.toLowerCase())).map((c) => `${at.head}${c}`);
        }
      }
      return [];
    },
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
  for (const token of m.target.slice(1)) {
    const word = render(token, values);
    // a value that begins with a dash would be read as an option of the target command
    if (word.startsWith("-") && !token.startsWith("-")) {
      return { ok: false, message: `a value would be read as an option of /${m.target[0]}: ${JSON.stringify(word)}` };
    }
    words.push(word);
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
  private readonly builtins: BuiltinNames;
  private cache: { stamp: string; loaded: LoadedMacros } | undefined;

  constructor(builtins: BuiltinNames, file: string = macrosYamlFile()) {
    this.builtins = builtins;
    this.file = file;
  }

  /** A missing file is no macros and no problems. */
  load(): LoadedMacros {
    let stamp: string;
    try {
      const st = fs.statSync(this.file);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      this.cache = undefined;
      return { macros: new Map(), problems: [] };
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
