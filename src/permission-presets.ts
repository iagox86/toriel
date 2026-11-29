// Permission presets (ticket 357): named sets of grants kept in ~/.config/toriel/permission-presets.yaml, so a session with a
// known job (a code reviewer that posts to GitHub) can start with the few writes it needs. The file is configuration you can
// edit by hand and sync; it is protected like the grants file (protectedPaths), and a preset grants nothing until the user
// loads it. Pure apart from reading and writing the file.
import * as fs from "node:fs";
import * as path from "node:path";
import { parseDocument, stringify } from "yaml";
import { configDir } from "./config-dir.ts";
import { type Grant, GRANT_SURFACES, isCappedSurface } from "./permissions.ts";
import { writeFileAtomic } from "./util.ts";
import { fmtDuration } from "./when.ts";

/** One grant of a preset: what a session gets when the preset is loaded. */
export interface PresetGrant {
  surface: string;
  pattern: string;
  note?: string;
}

export interface PresetFile {
  presets: Map<string, PresetGrant[]>;
  /** What is wrong with the file (it still loads what it can), or undefined. */
  problem?: string;
}

/** Where the presets live: beside settings.yaml; TORIEL_PERMISSION_PRESETS overrides it. */
export function presetsFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.TORIEL_PERMISSION_PRESETS || path.join(configDir(env), "permission-presets.yaml");
}

/** A character the entry cannot hold: C0 controls (0x00-0x1f) and the C1 range including DEL (0x7f-0x9f). */
function hasControlCharacter(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/.test(text);
}

/** Why `name` cannot name a preset, or undefined when it can. */
export function presetNameProblem(name: string): string | undefined {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) ? undefined : `"${name}" is not a preset name: use letters, digits, ".", "_" and "-" (up to 64, starting with a letter or digit)`;
}

/** The note `load` puts on the grants it makes when the preset entry has none; `save` does not copy it back. */
export function loadNote(name: string): string {
  return `preset ${name}`;
}

/**
 * Why `e` cannot be a preset file entry (or be saved into one), or undefined when it can: a preset is a stored yes, so a
 * control character would not survive a grant line, and an entry pi never asks for must not reach one either.
 */
export function presetEntryProblem(e: { surface: string; pattern: string; note?: string }): string | undefined {
  const note = e.note?.trim();
  if (hasControlCharacter(e.surface) || hasControlCharacter(e.pattern) || (note !== undefined && hasControlCharacter(note))) {
    return `has an entry with a control character in its surface, pattern or note`;
  }
  if (!GRANT_SURFACES.includes(e.surface)) {
    return `has an entry with an unknown surface "${e.surface}" (use one of: ${GRANT_SURFACES.join(", ")})`;
  }
  return undefined;
}

/** Read the preset file. A missing file is no presets; a broken one says so and keeps what it could read. */
export function readPresets(file: string = presetsFile()): PresetFile {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { presets: new Map() };
    }
    return { presets: new Map(), problem: `cannot read ${file}: ${(err as Error).message}` };
  }
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) {
    return { presets: new Map(), problem: `${file} is not valid YAML: ${doc.errors[0]?.message.split("\n")[0] ?? "parse error"}` };
  }
  const data: unknown = doc.toJS();
  if (data === null || data === undefined) {
    return { presets: new Map() };
  }
  if (typeof data !== "object" || Array.isArray(data)) {
    return { presets: new Map(), problem: `${file} should map preset names to lists of grants` };
  }
  const presets = new Map<string, PresetGrant[]>();
  const problems: string[] = [];
  for (const [name, list] of Object.entries(data as Record<string, unknown>)) {
    const bad = presetNameProblem(name);
    if (bad) {
      problems.push(bad);
      continue;
    }
    if (!Array.isArray(list)) {
      problems.push(`"${name}" should be a list of grants`);
      continue;
    }
    const grants: PresetGrant[] = [];
    for (const g of list) {
      const e = g as Partial<PresetGrant> | null;
      if (!e || typeof e.surface !== "string" || typeof e.pattern !== "string" || !e.surface.trim() || !e.pattern.trim()) {
        problems.push(`"${name}" has an entry without a surface and a pattern`);
        continue;
      }
      const surface = e.surface.trim();
      const pattern = e.pattern.trim();
      const note = typeof e.note === "string" && e.note ? e.note : undefined;
      const badEntry = presetEntryProblem({ surface, pattern, note });
      if (badEntry) {
        problems.push(`"${name}" ${badEntry}`);
        continue;
      }
      grants.push({ surface, pattern, ...(note ? { note } : {}) });
    }
    presets.set(name, grants);
  }
  return { presets, problem: problems.length > 0 ? `${file}: ${problems.join("; ")}` : undefined };
}

/** Write the presets (sorted by name, one flow-style line per grant), 0600, atomically. */
export function writePresets(presets: ReadonlyMap<string, readonly PresetGrant[]>, file: string = presetsFile()): void {
  const names = [...presets.keys()].sort();
  const body = names
    .map((name) => {
      const grants = presets.get(name) ?? [];
      const lines = grants.map((g) => `  - ${stringify({ surface: g.surface, pattern: g.pattern, ...(g.note ? { note: g.note } : {}) }, { collectionStyle: "flow", lineWidth: 0 }).trim()}`);
      return `${stringify(name).trim()}:${lines.length > 0 ? `\n${lines.join("\n")}` : " []"}`;
    })
    .join("\n");
  const head = "# toriel permission presets: /permissions new NAME makes one, /permissions load NAME grants it to a session, and a prompt's \"save it to preset\" row adds to it.\n# Each entry is a grant: surface (bash, mcp, tool, skill) and pattern (a glob; MCP tools are mcp__<server>__<tool>).\n";
  writeFileAtomic(file, `${head}${body}${body ? "\n" : ""}`, 0o600);
}

/** Why a grant cannot go into a preset, or undefined when it can (tickets 357, 364). `now` is for a timed grant's time left. */
export function unsaveable(g: Pick<Grant, "surface" | "pattern" | "note" | "expiresAt">, now: number): string | undefined {
  if (isCappedSurface(g.surface)) {
    return "a file-path grant comes only from answering a prompt";
  }
  if (g.expiresAt !== null) {
    // a preset grants until revoked: saving a timed grant would turn a capped yes into a permanent one (ticket 364)
    return `timed grant, ${fmtDuration(Math.max(0, g.expiresAt - now))} left: a preset grants until revoked`;
  }
  const bad = presetEntryProblem({ surface: g.surface, pattern: g.pattern, note: g.note });
  return bad ? `not saveable in a preset: ${bad}` : undefined;
}

/**
 * What a new preset keeps of a session's grants: surface, pattern and a note of the user's own. Left out, each with the reason:
 * file-path grants (pi allows them only as a prompt answer), timed grants (a preset grants until revoked, ticket 364), and the ones
 * a preset file could not hold (unknown surface or a control character) - the same test `readPresets` applies, so nothing is
 * written that a load would reject.
 */
export function presetFromGrants(grants: readonly Grant[], now: number = Date.now()): { keep: PresetGrant[]; skipped: Array<{ grant: Grant; reason: string }> } {
  const keep: PresetGrant[] = [];
  const skipped: Array<{ grant: Grant; reason: string }> = [];
  const seen = new Set<string>();
  for (const g of grants) {
    const reason = unsaveable(g, now);
    if (reason !== undefined) {
      skipped.push({ grant: g, reason });
      continue;
    }
    const key = `${g.surface}\0${g.pattern}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const note = g.note && !/^preset \S+$/.test(g.note) ? g.note : undefined;
    keep.push({ surface: g.surface, pattern: g.pattern, ...(note ? { note } : {}) });
  }
  return { keep, skipped };
}

/** The grants `next` adds to `before` and the ones it drops, by surface and pattern. */
export function presetDiff(before: readonly PresetGrant[], next: readonly PresetGrant[]): { added: PresetGrant[]; removed: PresetGrant[] } {
  const key = (g: PresetGrant) => `${g.surface}\0${g.pattern}`;
  const had = new Set(before.map(key));
  const has = new Set(next.map(key));
  return { added: next.filter((g) => !had.has(key(g))), removed: before.filter((g) => !has.has(key(g))) };
}

/** An existing name one edit (insert, delete, substitute, or swap two neighbours) away from `name`, for a typo hint. */
export function didYouMean(name: string, names: Iterable<string>): string | undefined {
  for (const n of names) {
    if (n !== name && oneEditApart(name.toLowerCase(), n.toLowerCase())) {
      return n;
    }
  }
  return undefined;
}

function oneEditApart(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  if (Math.abs(a.length - b.length) > 1) {
    return false;
  }
  if (a.length === b.length) {
    const diff = [...a].flatMap((c, i) => (c === b[i] ? [] : [i]));
    if (diff.length === 1) {
      return true;
    }
    const [i, j] = diff;
    return diff.length === 2 && j === (i as number) + 1 && a[i as number] === b[j] && a[j] === b[i as number];
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  for (let i = 0; i < long.length; i++) {
    if (long.slice(0, i) + long.slice(i + 1) === short) {
      return true;
    }
  }
  return false;
}

/** A preset's grants as one short line, cut to `width`: `3 grants: mcp__github__add_issue_comment, ...`. */
export function presetSummary(grants: readonly PresetGrant[], width = 70): string {
  const head = `${grants.length} grant${grants.length === 1 ? "" : "s"}`;
  if (grants.length === 0) {
    return head;
  }
  const line = `${head}: ${grants.map((g) => (g.surface === "mcp" || g.surface === "bash" ? g.pattern : `${g.surface} ${g.pattern}`)).join(", ")}`;
  return line.length <= width ? line : `${line.slice(0, Math.max(0, width - 3))}...`;
}
