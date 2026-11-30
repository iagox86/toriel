// /diff (ticket 313): what a session changed, from the file history its write and edit tools keep (pi/extensions/lib/file-history.ts),
// for the whole session or one turn, and the painted panel text. What a file held at a moment is the "before" of the first recorded
// change at or after it, or the file on disk when nothing changed it later: so a turn's diff is exact even when later turns rewrote the
// same file. The git view (`--git`) is git-diff.ts; both produce FileDiffs and share the painting here.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Change, type FileState, MAX_FILE_BYTES, readBlob, readChanges, stateOf } from "../pi/extensions/lib/file-history.ts";
import { messageText } from "./format.ts";
import { readLines } from "./session-file.ts";
import { hunkHeader, type TextDiff, unifiedDiff } from "./text-diff.ts";
import { accent, attention, dim, header, success } from "./theme.ts";
import { isInjectType } from "./transcript.ts";

/** What one side of a file diff holds: text, nothing (absent), or something /diff does not show line by line. */
export type Content = { kind: "text"; text: string } | { kind: "absent" } | { kind: "binary" } | { kind: "big"; size: number } | { kind: "lost" };

export interface FileDiff {
  /** Absolute path. */
  path: string;
  status: "added" | "deleted" | "modified";
  /** The lines, when both sides are text (or absent). */
  diff?: TextDiff;
  /** Why there are no lines (binary, too big, its copy is gone), or what else to know about this file. */
  note?: string;
}

/** Where a turn starts: a message that started a run (one the user typed, or a message toriel injected that wakes the agent). */
export interface Turn {
  ts: number;
  /** Its text on one line, for the panel's title. */
  text: string;
}

/** A NUL in the first 8000 bytes, as git decides. */
const isBinary = (data: Buffer): boolean => data.subarray(0, 8000).includes(0);

function bufferContent(data: Buffer | undefined): Content {
  if (data === undefined) {
    return { kind: "lost" };
  }
  return isBinary(data) ? { kind: "binary" } : { kind: "text", text: data.toString("utf8") };
}

/** What the file at `file` holds now. */
export function diskContent(file: string): Content {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return { kind: "absent" };
  }
  if (!st.isFile()) {
    return { kind: "absent" };
  }
  if (st.size > MAX_FILE_BYTES) {
    return { kind: "big", size: st.size };
  }
  try {
    return bufferContent(fs.readFileSync(file));
  } catch {
    return { kind: "lost" };
  }
}

function stateContent(dir: string, s: FileState): Content {
  if (s.kind === "absent") {
    return { kind: "absent" };
  }
  if (s.kind === "big") {
    return { kind: "big", size: s.size };
  }
  return bufferContent(readBlob(dir, s));
}

/** The diff between two sides of one file; undefined when they are the same (the change was undone, or never happened). */
export function fileDiff(file: string, before: Content, after: Content, note?: string): FileDiff | undefined {
  if (before.kind === "absent" && after.kind === "absent") {
    return undefined;
  }
  if (before.kind === "text" && after.kind === "text" && before.text === after.text) {
    return undefined;
  }
  const status = before.kind === "absent" ? "added" : after.kind === "absent" ? "deleted" : "modified";
  const textOf = (c: Content): string | undefined => (c.kind === "text" ? c.text : c.kind === "absent" ? "" : undefined);
  const a = textOf(before);
  const b = textOf(after);
  if (a !== undefined && b !== undefined) {
    return { path: file, status, diff: unifiedDiff(a, b), ...(note ? { note } : {}) };
  }
  const odd = [before, after].find((c) => c.kind !== "text" && c.kind !== "absent") as Content;
  const why = odd.kind === "binary" ? "binary, not shown" : odd.kind === "big" ? `too big to show (${odd.size} bytes)` : "its earlier copy is gone, not shown";
  return { path: file, status, note: note ? `${why}; ${note}` : why };
}

/**
 * What the session's write and edit calls in [sinceMs, untilMs) changed, file by file, oldest change first. With no `untilMs` the end
 * is the file as it is now, and a file something else changed after the agent's last edit says so (its diff includes that change).
 */
export function historyDiff(dir: string, sinceMs: number, untilMs?: number): FileDiff[] {
  const all = readChanges(dir);
  const inRange = (c: Change): boolean => c.ts >= sinceMs && (untilMs === undefined || c.ts < untilMs);
  const byPath = new Map<string, Change[]>();
  for (const c of all.filter(inRange)) {
    byPath.set(c.path, [...(byPath.get(c.path) ?? []), c]);
  }
  const out: FileDiff[] = [];
  for (const [file, calls] of byPath) {
    const before = stateContent(dir, (calls[0] as Change).before);
    let after: Content;
    let note: string | undefined;
    const later = untilMs === undefined ? undefined : all.find((c) => c.path === file && c.ts >= untilMs);
    if (later) {
      after = stateContent(dir, later.before);
    } else {
      const last = calls[calls.length - 1] as Change;
      const now = stateOf(dir, file, false) ?? { kind: "absent" as const };
      const same = last.after !== undefined && now.kind === last.after.kind && (now.kind !== "file" || now.sha === (last.after as typeof now).sha);
      // a turn ends with what the agent left (its copy is kept since ticket 313; older journals have none, so the file as it is now
      // stands in); the whole session ends with the file now, the net change you would commit
      const left = last.after === undefined || untilMs === undefined ? undefined : stateContent(dir, last.after);
      if (same || left === undefined || left.kind === "lost") {
        after = diskContent(file);
        if (!same) {
          note = "changed after the agent's last edit (by you or a command): shown as it is now";
        }
      } else {
        after = left;
        note = "changed since (by you or a command): shown as the agent left it";
      }
    }
    const d = fileDiff(file, before, after, note);
    if (d) {
      out.push(d);
    }
  }
  return out;
}

/** The moments a run started, oldest first: user messages and the injected messages that wake the agent (a received message, a check report...). */
export function turnStarts(sessionFile: string): Turn[] {
  let lines: ReturnType<typeof readLines>;
  try {
    lines = readLines(sessionFile);
  } catch {
    return [];
  }
  const out: Turn[] = [];
  for (const l of lines) {
    const e = l.entry as { type?: string; timestamp?: string; message?: { role?: string; content?: unknown }; customType?: unknown; content?: unknown } | undefined;
    const ts = Date.parse(e?.timestamp ?? "");
    if (!e || !(ts > 0)) {
      continue;
    }
    if (e.type === "message" && e.message?.role === "user") {
      out.push({ ts, text: oneLine(messageText(e.message as never)) });
    } else if (e.type === "custom_message" && typeof e.customType === "string" && isInjectType(e.customType)) {
      out.push({ ts, text: oneLine(typeof e.content === "string" ? e.content : `(${e.customType})`) });
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Turns that changed files, newest first, each with the window [ts, next turn's ts) its changes fall in. */
export function changingTurns(turns: readonly Turn[], dir: string): Array<Turn & { until?: number; number: number }> {
  const changes = readChanges(dir);
  const out: Array<Turn & { until?: number; number: number }> = [];
  turns.forEach((t, i) => {
    const until = turns[i + 1]?.ts;
    if (changes.some((c) => c.ts >= t.ts && (until === undefined || c.ts < until))) {
      out.push({ ...t, ...(until !== undefined ? { until } : {}), number: i + 1 });
    }
  });
  return out.reverse();
}

/** `file` relative to `cwd` when it is inside, else with ~ for the home directory. */
export function shownPath(file: string, cwd: string, home: string = os.homedir()): string {
  const rel = path.relative(cwd, file);
  if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel;
  }
  return home && (file === home || file.startsWith(`${home}/`)) ? `~${file.slice(home.length)}` : file;
}

/** The longest diff the panel shows, in lines; the file list above it is always complete. */
export const MAX_PANEL_LINES = 3000;

/** The panel text: a title, the totals, every file with its counts, then each file's hunks (cut after `maxLines`). */
export function renderDiff(title: string, files: readonly FileDiff[], cwd: string, opts: { maxLines?: number; footer?: string[] } = {}): string {
  const maxLines = opts.maxLines ?? MAX_PANEL_LINES;
  const added = files.reduce((n, f) => n + (f.diff?.added ?? 0), 0);
  const removed = files.reduce((n, f) => n + (f.diff?.removed ?? 0), 0);
  // the counts column is padded to the widest, so the paths line up
  const addW = Math.max(2, ...files.map((f) => `+${f.diff?.added ?? 0}`.length));
  const remW = Math.max(2, ...files.map((f) => `-${f.diff?.removed ?? 0}`.length));
  const counts = (f: FileDiff): string =>
    f.diff ? `${success(`+${f.diff.added}`.padStart(addW))} ${attention(`-${f.diff.removed}`.padEnd(remW))}` : dim(" ".repeat(addW + 1 + remW));
  const tag = (f: FileDiff): string => (f.status === "modified" ? "" : dim(` (${f.status === "added" ? "new" : "deleted"})`));
  const out: string[] = [header(title), `${files.length} file${files.length === 1 ? "" : "s"} changed, ${success(`+${added}`)} ${attention(`-${removed}`)}`, ""];
  for (const f of files) {
    out.push(`  ${counts(f)}  ${shownPath(f.path, cwd)}${tag(f)}${f.note ? dim(`  - ${f.note}`) : ""}`);
  }
  if (opts.footer?.length) {
    out.push("", ...opts.footer.map((l) => dim(l)));
  }
  const body: string[] = [];
  for (const f of files) {
    body.push("", header(`${shownPath(f.path, cwd)}${f.status === "modified" ? "" : f.status === "added" ? " (new)" : " (deleted)"}`));
    if (f.note) {
      body.push(dim(f.note));
    }
    if (f.diff?.coarse) {
      body.push(dim("too many changes to line up: the changed part shows as removed, then added"));
    }
    for (const h of f.diff?.hunks ?? []) {
      body.push(accent(hunkHeader(h)));
      for (const l of h.lines) {
        body.push(l.op === "+" ? success(`+${l.text}`) : l.op === "-" ? attention(`-${l.text}`) : dim(` ${l.text}`));
      }
    }
  }
  if (body.length > maxLines) {
    const cut = body.length - maxLines;
    body.length = maxLines;
    body.push("", dim(`... ${cut} more lines not shown (the diff is too long for the panel; the file list above is complete)`));
  }
  return [...out, ...body].join("\n");
}
