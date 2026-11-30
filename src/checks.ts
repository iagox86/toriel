// Checks after edits (ticket 314): commands the user configured per directory (a typecheck, a linter, the tests) that the daemon
// runs after a run that changed files, telling the agent what failed. The config is the user's own (~/.config/toriel/checks.yaml),
// never a file in the project: a cloned repo must not be able to make toriel run commands by itself. This module is pure: the
// config, which checks a change wants, what counts as a failure, the guard against a check that fails forever, and the message the
// agent reads. daemon-checks.ts runs them.
import * as path from "node:path";
import { parseDocument } from "yaml";
import { configDir } from "./config-dir.ts";
import type { LocalResult } from "./local-command.ts";
import { parseDurationText } from "./when.ts";

/** One configured check. */
export interface CheckSpec {
  name: string;
  /** A bash command, run in the session's directory. */
  run: string;
  /** Globs of the changed files that make it run (relative to the session's directory); none = any change. */
  files: string[];
  timeoutMs: number;
  /** Output matching this fails the check even on exit 0: warnings a linter prints but does not fail on. */
  failOn?: RegExp;
}

export interface CheckDir {
  /** Absolute; a session whose directory is this one or inside it gets the checks. */
  dir: string;
  checks: CheckSpec[];
}

export interface ChecksConfig {
  dirs: CheckDir[];
  /** What is wrong with the file, one line each; the entries that were fine still apply. */
  problems: string[];
}

export const EMPTY_CHECKS: ChecksConfig = { dirs: [], problems: [] };
/** The custom message type of a check report: the model reads the report, the transcript and chat show `details.label`. */
export const CHECK_TYPE = "toriel-check";
export const DEFAULT_CHECK_TIMEOUT_MS = 5 * 60_000;
/** Longest a check may run, whatever the config says. */
export const MAX_CHECK_TIMEOUT_MS = 30 * 60_000;
/**
 * A check reported failing this many runs in a row is then only run, not reported, until it passes again: each report starts a turn,
 * so a check the agent cannot fix would otherwise loop it. The user hears when that happens.
 */
export const MAX_FAIL_STREAK = 3;
/** The end of a failing check's output the agent reads (where errors and summaries usually are). */
export const REPORT_TAIL_CHARS = 4_000;

/** Where the checks are configured; TORIEL_CHECKS overrides it (tests). */
export function checksFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.TORIEL_CHECKS || path.join(configDir(env), "checks.yaml");
}

function expandHome(p: string, home: string): string {
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

/**
 * Reads checks.yaml: a list of `{dir, checks: [{name?, run, files?, timeout?, failOn?}]}`. A bad entry is reported in `problems` and
 * left out; the good ones still apply.
 */
export function parseChecks(text: string, home: string): ChecksConfig {
  const problems: string[] = [];
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    return { dirs: [], problems: [`not valid YAML: ${doc.errors[0].message.split("\n")[0]}`] };
  }
  const raw: unknown = doc.toJS();
  if (raw === null || raw === undefined) {
    return { dirs: [], problems: [] };
  }
  if (!Array.isArray(raw)) {
    return { dirs: [], problems: ["the file must be a list of {dir, checks} entries"] };
  }
  const dirs: CheckDir[] = [];
  raw.forEach((entry: unknown, i) => {
    const where = `entry ${i + 1}`;
    const e = entry as { dir?: unknown; checks?: unknown } | null;
    if (typeof e?.dir !== "string" || e.dir.trim() === "") {
      problems.push(`${where}: dir must be a directory`);
      return;
    }
    const expanded = expandHome(e.dir.trim(), home);
    // checked before resolving: a relative dir would resolve against the daemon's cwd
    if (!path.isAbsolute(expanded)) {
      problems.push(`${where}: dir must be absolute or start with ~/ (${e.dir})`);
      return;
    }
    const dir = path.resolve(expanded);
    if (!Array.isArray(e.checks) || e.checks.length === 0) {
      problems.push(`${where} (${e.dir}): checks must be a non-empty list`);
      return;
    }
    const checks: CheckSpec[] = [];
    e.checks.forEach((c: unknown, j) => {
      const spec = parseCheck(c, `${where} (${e.dir}), check ${j + 1}`, problems);
      if (spec) {
        checks.push(spec);
      }
    });
    if (checks.length > 0) {
      dirs.push({ dir, checks });
    }
  });
  return { dirs, problems };
}

function parseCheck(c: unknown, where: string, problems: string[]): CheckSpec | undefined {
  const o = c as { name?: unknown; run?: unknown; files?: unknown; timeout?: unknown; failOn?: unknown } | null;
  if (typeof o?.run !== "string" || o.run.trim() === "") {
    problems.push(`${where}: run must be a command`);
    return undefined;
  }
  const run = o.run.trim();
  const name = typeof o.name === "string" && o.name.trim() !== "" ? o.name.trim() : run;
  let files: string[] = [];
  if (o.files !== undefined) {
    const list = typeof o.files === "string" ? [o.files] : o.files;
    if (!Array.isArray(list) || !list.every((f) => typeof f === "string" && f.trim() !== "")) {
      problems.push(`${where} (${name}): files must be a glob or a list of globs`);
      return undefined;
    }
    files = list.map((f: string) => f.trim());
  }
  let timeoutMs = DEFAULT_CHECK_TIMEOUT_MS;
  if (o.timeout !== undefined) {
    const d = parseDurationText(String(o.timeout));
    if (!d.ok || d.ms <= 0) {
      problems.push(`${where} (${name}): timeout must be a duration such as 5m`);
      return undefined;
    }
    timeoutMs = Math.min(d.ms, MAX_CHECK_TIMEOUT_MS);
  }
  let failOn: RegExp | undefined;
  if (o.failOn !== undefined) {
    if (typeof o.failOn !== "string" || o.failOn === "") {
      problems.push(`${where} (${name}): failOn must be a regular expression`);
      return undefined;
    }
    try {
      failOn = new RegExp(o.failOn, "m");
    } catch (err) {
      problems.push(`${where} (${name}): failOn is not a valid regular expression (${(err as Error).message})`);
      return undefined;
    }
  }
  return { name, run, files, timeoutMs, ...(failOn ? { failOn } : {}) };
}

/** The checks for a session in `cwd`: every entry whose dir holds it, the closest dir first; one per name (the closest wins). */
export function checksFor(config: ChecksConfig, cwd: string): CheckSpec[] {
  const at = path.resolve(cwd);
  const holding = config.dirs.filter((d) => at === d.dir || at.startsWith(d.dir.endsWith(path.sep) ? d.dir : `${d.dir}${path.sep}`)).sort((a, b) => b.dir.length - a.dir.length);
  const seen = new Set<string>();
  const out: CheckSpec[] = [];
  for (const d of holding) {
    for (const c of d.checks) {
      if (!seen.has(c.name)) {
        seen.add(c.name);
        out.push(c);
      }
    }
  }
  return out;
}

/**
 * A glob as a regular expression: `**` any depth, `*` and `?` within one path part, `{a,b}` either (not nested); anything else,
 * `[` and `]` included, is literal.
 */
export function globRegex(glob: string): RegExp {
  let re = "";
  let inBraces = false;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else if (ch === "{" && !inBraces && glob.indexOf("}", i) > i) {
      inBraces = true;
      re += "(?:";
    } else if (ch === "," && inBraces) {
      re += "|";
    } else if (ch === "}" && inBraces) {
      inBraces = false;
      re += ")";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/**
 * Whether `rel` (a path relative to the session's directory) matches `glob`. A glob without a slash matches the file's name; a
 * leading `./` is dropped and a trailing `/` means everything below that directory.
 */
export function globMatch(glob: string, rel: string): boolean {
  let g = glob.startsWith("./") ? glob.slice(2) : glob;
  if (g.endsWith("/")) {
    g = `${g}**`;
  }
  const target = g.includes("/") ? rel : path.posix.basename(rel);
  return globRegex(g).test(target);
}

/** Whether a change to `changed` (paths relative to the session's directory) wants `spec` run. */
export function wants(spec: CheckSpec, changed: readonly string[]): boolean {
  if (changed.length === 0) {
    return false;
  }
  return spec.files.length === 0 || changed.some((f) => spec.files.some((g) => globMatch(g, f)));
}

/** Why a check's result is a failure, or undefined when it passed. */
export function failureOf(spec: CheckSpec, r: LocalResult): string | undefined {
  if (r.cancelled) {
    return `stopped after ${Math.round(spec.timeoutMs / 1000)}s`;
  }
  if (r.exitCode === undefined) {
    return "could not run";
  }
  if (r.exitCode !== 0) {
    return `exit ${r.exitCode}`;
  }
  if (spec.failOn?.test(r.output)) {
    return `exit 0, but the output matches failOn /${spec.failOn.source}/`;
  }
  return undefined;
}

export interface CheckFailure {
  name: string;
  run: string;
  why: string;
  output: string;
}

const CLOSE = "</check>";
const ENVELOPE = "</toriel-checks>";

/** The message the agent reads when checks failed: what ran, why it failed, and the end of its output. */
export function failureReport(failures: readonly CheckFailure[], changed: readonly string[]): string {
  const files = changed.length > 8 ? `${changed.slice(0, 8).join(", ")} and ${changed.length - 8} more` : changed.join(", ");
  const parts = failures.map((f) => {
    const tail = f.output.length > REPORT_TAIL_CHARS ? `[... start cut ...]\n${f.output.slice(-REPORT_TAIL_CHARS)}` : f.output;
    const attr = (v: string) => v.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
    // output cannot close its envelope early: a check result that prints an end tag must not end the report
    return `<check name="${attr(f.name)}" command="${attr(f.run)}" result="${attr(f.why)}">\n${tail.replaceAll(CLOSE, "<\\/check>").replaceAll(ENVELOPE, "<\\/toriel-checks>")}\n${CLOSE}`;
  });
  return [
    "<toriel-checks>",
    `The checks the user configured for this project ran after your last turn changed files (${files}), and ${failures.length === 1 ? "this one" : "these"} failed. ` +
      "Fix what they report before you go on or say you are done; warnings count too, the user wants them fixed, not left. The checks run again after your next turn that changes files.",
    ...parts,
    "</toriel-checks>",
  ].join("\n");
}

/** The one line the transcript and chat show for a report. */
export function failureLabel(failures: readonly CheckFailure[]): string {
  return `checks failed: ${failures.map((f) => `${f.name} (${f.why})`).join(", ")}`;
}

/**
 * How many runs in a row each check failed, per session (the guard against a check that fails forever and would loop the agent).
 * State lives in the instance the daemon owns.
 */
export class FailStreaks {
  private readonly streaks = new Map<string, number>();

  private key(session: string, name: string): string {
    return `${session}\u0000${name}`;
  }

  /** Whether a check has already failed MAX_FAIL_STREAK runs in a row, so a further failure is not reported. */
  held(session: string, name: string): boolean {
    return (this.streaks.get(this.key(session, name)) ?? 0) >= MAX_FAIL_STREAK;
  }

  /** Record a result; answers the streak after it. */
  record(session: string, name: string, failed: boolean): number {
    const k = this.key(session, name);
    const next = failed ? (this.streaks.get(k) ?? 0) + 1 : 0;
    if (next === 0) {
      this.streaks.delete(k);
    } else {
      this.streaks.set(k, next);
    }
    return next;
  }

  /** Forget a session's streaks (it stopped). */
  reset(session: string): void {
    for (const k of [...this.streaks.keys()]) {
      if (k.startsWith(`${session}\u0000`)) {
        this.streaks.delete(k);
      }
    }
  }
}
