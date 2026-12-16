// Pure session-list logic for the switcher: merging daemon sessions with
// session files into rows, ordering them, and the group/order mutations behind
// shift-move and group delete. No I/O, no UI - everything takes plain data.
import * as path from "node:path";
import type { GoalSummary } from "./goals.ts";
import { fmtAge, firstMessageLabel } from "./format.ts";
import { ARCHIVE_GROUP, type GroupsFile, isParked, resolveGroup } from "./groups.ts";
import type { SessionMeta } from "./shared.ts";
import { budgetText } from "./subagent-budget.ts";
import { badEnd, endedPrefix } from "./subagent-exit.ts";
import { STARTING_NOTE, WAITING_NOTE } from "./session-tree.ts";
import type { SessionState, SwitcherSession } from "./switcher.ts";

/** A session known from its file on disk (SessionManager.listAll). */
export interface LocalSession {
  path: string;
  id: string;
  name?: string;
  cwd: string;
  firstMessage: string;
  lastActivity: string;
  model?: string;
  modified: number;
}

/** Canonical key of a daemon session: its file path, else a daemon-local id. */
export function sessionKey(meta: SessionMeta): string {
  return meta.sessionFile ?? `daemon:${meta.id}`;
}

/** Explicit name, else the first message, else "<unnamed>". */
export function displayName(meta: SessionMeta | undefined, info: LocalSession | undefined): string {
  const first = info?.firstMessage ? firstMessageLabel(info.firstMessage, 40) : undefined;
  return meta?.sessionName ?? info?.name ?? first ?? "<unnamed>";
}

export interface ListInputs {
  daemon: Iterable<SessionMeta>;
  local: Map<string, LocalSession>;
  groups: GroupsFile;
  /** Last message text per session key (live descriptions). */
  summaries: Map<string, string>;
  /** A goal summary per session UUID (ticket 258): the fallback for rows with no live meta (a session asleep since a daemon restart). */
  goals?: Record<string, GoalSummary>;
  now: number;
}

/**
 * One row per session, from daemon sessions and session files merged by key.
 * An externally-live session pi has not written yet (pseudo entry, no file
 * visible locally) is skipped, so a row never exists without its [pi] tag.
 * Order is local-files-first insertion order; sortSessions() orders for display.
 */
export function buildSessionList(inp: ListInputs): SwitcherSession[] {
  const metaByKey = new Map<string, SessionMeta>();
  for (const meta of inp.daemon) {
    metaByKey.set(sessionKey(meta), meta);
  }
  const keys = new Set<string>([...inp.local.keys(), ...metaByKey.keys()]);
  const list: SwitcherSession[] = [];
  for (const key of keys) {
    const meta = metaByKey.get(key);
    const info = inp.local.get(key);
    if (meta && meta.id < 0 && !info) {
      continue;
    }
    const cwd = meta?.cwd ?? info?.cwd ?? (key.startsWith("daemon:") ? key : path.dirname(key));
    const explicitName = meta?.sessionName ?? info?.name;
    const first = info?.firstMessage ? firstMessageLabel(info.firstMessage, 40) : undefined;
    let state: SessionState = "inactive";
    if (meta?.active) {
      // compaction is the more specific thing happening, so it wins over streaming/idle
      state = meta.compacting ? "compacting" : meta.streaming ? "streaming" : meta.dead ? "dead" : "idle";
    }
    const sessionId = meta?.sessionId ?? info?.id;
    const goalFallback = sessionId ? inp.goals?.[sessionId] : undefined;
    const group = sessionId ? (inp.groups.assignments[sessionId] ?? undefined) : undefined;
    let note: string | undefined;
    if (meta?.pendingDialog) {
      note = WAITING_NOTE;
    } else if (meta?.staged) {
      // an untrusted hold says so: the text came from outside and a human still has to send it
      note = meta.stagedUntrusted ? "untrusted prompt held - review, then send it with your first prompt" : "staged context - prompt to send it";
    } else if (meta?.externallyLive) {
      note = "live in pi - /adopt to fork";
    } else if (meta?.attachedElsewhere) {
      note = "view-only";
    } else if (state === "dead") {
      note = "crashed - prompt respawns";
    } else if (meta?.starting && !meta.active) {
      note = STARTING_NOTE;
    }
    const modified = info?.modified ?? 0;
    let description =
      note ||
      (sessionId ? inp.groups.summaries?.[sessionId]?.text : undefined) ||
      inp.summaries.get(key) ||
      info?.lastActivity ||
      (explicitName ? (first ?? path.basename(cwd)) : path.basename(cwd));
    const subagent = meta?.subagent;
    const subagentFail = subagent && badEnd(subagent.state) ? true : undefined;
    if (subagent?.state === "running") {
      // a subagent that is still running shows how much of its budget it has used, ahead of the usual text
      description = `${budgetText(subagent)} - ${description}`;
    } else if (subagent && badEnd(subagent.state)) {
      // a subagent that ended badly says so up front, with the reason it was cut off
      description = `${endedPrefix(subagent.state, subagent.note)} - ${description}`;
    }
    list.push({
      key,
      // Unnamed sessions show their first message as the name; the project
      // (cwd basename) moves to the description column.
      name: displayName(meta, info),
      group,
      state,
      muted: !!meta?.externallyLive,
      finished: meta?.subagent ? meta.subagent.state !== "running" && meta.subagent.delivered : undefined,
      subagentFail,
      spawnsQueued: meta?.spawnsQueued,
      starting: meta?.starting && !meta.active ? true : undefined,
      daemonId: meta?.id,
      sessionId,
      cwd,
      note,
      schedules: meta?.schedules,
      published: meta?.published,
      nextFire: meta?.nextFire,
      goal: meta?.goal ?? goalFallback?.text,
      goalState: meta?.goal !== undefined ? meta.goalState : goalFallback?.state,
      goalAt: meta?.goal !== undefined ? meta.goalAt : goalFallback?.at,
      comment: sessionId ? inp.groups.comments?.[sessionId] : undefined,
      age: fmtAge(modified > 0 ? inp.now - modified : 0),
      // parked sessions take the oldest colour whatever their real age
      ageMs: modified > 0 && !isParked(inp.groups, sessionId, modified) ? inp.now - modified : undefined,
      parked: isParked(inp.groups, sessionId, modified),
      model: meta?.model ? meta.model.split("/").pop() : info?.model,
      description,
    });
  }
  return list;
}

/**
 * A session toriel never ran: a plain-pi session, or one from another toriel
 * instance. Adopted means the daemon has it (registry entry, not a presence
 * pseudo-entry) or ever ran a child on its file (`handled`); a session the
 * user filed into a group stays visible, and so do the `keep` keys (the one
 * being viewed; a hidden session cannot be entered until it is shown).
 */
export function isExternalRow(row: SwitcherSession, handled: ReadonlySet<string>, keep: ReadonlySet<string> = new Set()): boolean {
  const daemonOwned = row.daemonId !== undefined && row.daemonId >= 0;
  return !daemonOwned && !handled.has(row.key) && !row.group && !keep.has(row.key);
}

/**
 * Display order: the persisted manual order (groups.json `order`) first, then
 * sessions never manually placed, in `openedOrder` (captured when the switcher
 * opened and frozen, so background file activity elsewhere never reshuffles
 * the list under the cursor). Sorts in place.
 */
export function sortSessions(list: SwitcherSession[], manualOrder: string[], openedOrder: string[]): void {
  const manual = new Map(manualOrder.map((k, i) => [k, i]));
  const opened = new Map(openedOrder.map((k, i) => [k, i]));
  list.sort((a, b) => {
    let ra = a.sessionId !== undefined ? manual.get(a.sessionId) : undefined;
    let rb = b.sessionId !== undefined ? manual.get(b.sessionId) : undefined;
    if (ra !== undefined || rb !== undefined) {
      ra = ra ?? Number.MAX_SAFE_INTEGER;
      rb = rb ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) {
        return ra - rb;
      }
    }
    const oa = opened.get(a.key) ?? Number.MAX_SAFE_INTEGER;
    const ob = opened.get(b.key) ?? Number.MAX_SAFE_INTEGER;
    return oa !== ob ? oa - ob : a.key.localeCompare(b.key);
  });
}

/**
 * Sessions the manual order does not know yet (new ones; on first run, all of
 * them) are appended in display order, so a new session lands at the bottom
 * instead of wherever file recency would put it. Returns the new order, or
 * null when nothing was missing.
 */
export function appendUnranked(order: string[] | undefined, displayed: SwitcherSession[]): string[] | null {
  const known = new Set(order ?? []);
  const missing = displayed.flatMap((s) => (s.sessionId !== undefined && !known.has(s.sessionId) ? [s.sessionId] : []));
  return missing.length === 0 ? null : [...(order ?? []), ...missing];
}

export interface MutationResult {
  changed: boolean;
  /** Message for the switcher hint line. */
  hint?: string;
}

/**
 * Children that follow each top-level session, by row adjacency. A depth-0 row
 * without an id (a live session pi has not written yet) ends the tree it
 * appears to close: its followers stay nobody's instead of the parent before
 * it, so a move or archive that takes the previous parent cannot sweep them.
 */
function belowByRow(rows: readonly SwitcherSession[]): Map<string, string[]> {
  const below = new Map<string, string[]>();
  let owner: string | undefined;
  for (const x of rows) {
    if (x.sessionId === undefined) {
      if ((x.depth ?? 0) === 0) {
        owner = undefined;
      }
      continue;
    }
    if ((x.depth ?? 0) === 0) {
      owner = x.sessionId;
    } else if (owner !== undefined) {
      below.set(owner, [...(below.get(owner) ?? []), x.sessionId]);
    }
  }
  return below;
}

/**
 * shift+up/down on a session row: swap with the row above or below it in its section, or cross into the adjacent
 * section (reassigning its group). Mutates `groups.order` and `groups.assignments`. `displayed` is what the user sees
 * (it decides the neighbor and the section edges); `ordered` is the switcher's complete arranged list
 * (filter-hidden and hidden external rows included), which gives each parent its whole subtree. Like
 * archiveSession, the moved subtree is cut from the stored order and put back next to its new neighbor, so entries
 * that no displayed row carries keep their places (ticket 337).
 */
export function moveSession(groups: GroupsFile, displayed: readonly SwitcherSession[], ordered: readonly SwitcherSession[], s: SwitcherSession, delta: number): MutationResult {
  const uuid = s.sessionId;
  if (uuid === undefined) {
    return { changed: false };
  }
  if ((s.depth ?? 0) > 0) {
    return { changed: false, hint: "move the parent instead - children stay under it" };
  }
  // A parent moves with everything below it: only top-level sessions are placed, descendants follow.
  const below = belowByRow(ordered);
  const subtreeOf = (id: string): string[] => [id, ...(below.get(id) ?? [])];
  // Sections INCLUDING empty groups: [ungrouped, ...groups]. Moves are section-relative, so an empty group is a valid
  // target (the moved session becomes its only member).
  const sectionCount = 1 + groups.groups.length;
  const sectionIndex = (group: string | null) => (group === null ? 0 : 1 + groups.groups.indexOf(group));
  const secIdx = sectionIndex(s.group ?? null);
  const visible = displayed.flatMap((x) => (x.sessionId !== undefined && (x.depth ?? 0) === 0 && sectionIndex(x.group ?? null) === secIdx ? [x.sessionId] : []));
  const pos = visible.indexOf(uuid);
  if (pos === -1) {
    return { changed: false };
  }
  const step = delta > 0 ? 1 : -1;
  const neighbor = visible[pos + step];
  const adjIdx = secIdx + step;
  if (neighbor === undefined && (adjIdx < 0 || adjIdx >= sectionCount)) {
    return { changed: false, hint: step > 0 ? "already at the bottom" : "already at the top" };
  }
  const subtree = subtreeOf(uuid);
  const moving = new Set(subtree);
  const flat = (groups.order ?? ordered.flatMap((x) => (x.sessionId !== undefined ? [x.sessionId] : []))).filter((id) => !moving.has(id));
  // where in `flat` a set of ids starts and ends (-1 when none of it is there)
  const firstOf = (ids: string[]) => flat.findIndex((id) => ids.includes(id));
  const lastOf = (ids: string[]) => flat.findLastIndex((id) => ids.includes(id));
  let at: number;
  if (neighbor !== undefined) {
    // past the neighbor and everything below it
    const theirs = subtreeOf(neighbor);
    at = step > 0 ? lastOf(theirs) + 1 : firstOf(theirs);
    if (at === -1 || (step > 0 && at === 0)) {
      at = step > 0 ? flat.length : 0;
    }
  } else {
    // edge of the section: first of the next / last of the previous one, among ALL its members (hidden ones too)
    const group = adjIdx === 0 ? null : (groups.groups[adjIdx - 1] ?? null);
    const members = ordered.flatMap((x) => (x.sessionId !== undefined && (x.depth ?? 0) === 0 && (x.group ?? null) === group ? subtreeOf(x.sessionId) : []));
    at = step > 0 ? firstOf(members) : lastOf(members) + 1;
    if (at === -1 || (step < 0 && at === 0)) {
      at = flat.length; // an empty section: ranks only compare within a section, so anywhere will do
    }
    groups.assignments[uuid] = group;
    for (const kid of below.get(uuid) ?? []) {
      groups.assignments[kid] = group;
    }
  }
  groups.order = [...flat.slice(0, at), ...subtree, ...flat.slice(at)];
  return { changed: true };
}

/**
 * /park on a top-level session: file it (with everything below it) at the
 * bottom of the Archive group, creating the group if missing. Mutates
 * `groups.groups`, `groups.assignments` and `groups.order`; `ordered` is the
 * switcher's complete arranged list (hidden-but-ordered rows included). The
 * subtree is cut from the stored order and re-appended at the end, so entries
 * that no row carries (filter-hidden, trashed) keep their places. The park
 * marker itself is the caller's job (withParked).
 */
export function archiveSession(groups: GroupsFile, ordered: readonly SwitcherSession[], s: SwitcherSession, archive: string = ARCHIVE_GROUP): MutationResult {
  const uuid = s.sessionId;
  if (uuid === undefined) {
    return { changed: false };
  }
  if ((s.depth ?? 0) > 0) {
    return { changed: false, hint: "children stay under the parent" };
  }
  // A parent moves with everything below it: only top-level sessions are placed, descendants follow.
  const below = belowByRow(ordered);
  const subtree = [uuid, ...(below.get(uuid) ?? [])];
  const subtreeSet = new Set(subtree);
  // sortSessions ranks compare within a section, so the subtree at the very end
  // of the flat order lands last inside Archive's section; rebuild nothing else.
  const flat = groups.order ?? ordered.flatMap((x) => (x.sessionId !== undefined ? [x.sessionId] : []));
  groups.order = [...flat.filter((id) => !subtreeSet.has(id)), ...subtree];
  const group = resolveGroup(groups, archive);
  groups.assignments[uuid] = group;
  for (const kid of below.get(uuid) ?? []) {
    groups.assignments[kid] = group;
  }
  return { changed: true };
}

/** shift+up/down on a group header: swap with the neighboring group. */
export function moveGroup(groups: GroupsFile, title: string, delta: number): MutationResult {
  const gs = groups.groups;
  const i = gs.indexOf(title);
  const j = i + delta;
  if (i === -1 || j < 0 || j >= gs.length) {
    return { changed: false, hint: delta < 0 ? "already the first group" : "already the last group" };
  }
  gs[i] = gs[j];
  gs[j] = title;
  return { changed: true };
}

/** ctrl-x on a group header: delete it, but only when no session is in it. */
export function deleteEmptyGroup(groups: GroupsFile, sessions: SwitcherSession[], title: string): MutationResult {
  if (title === "(ungrouped)") {
    return { changed: false, hint: "(ungrouped) can't be deleted" };
  }
  const count = sessions.filter((x) => x.group === title).length;
  if (count > 0) {
    return { changed: false, hint: `${title} has ${count} session${count === 1 ? "" : "s"} - move them out first` };
  }
  const i = groups.groups.indexOf(title);
  if (i !== -1) {
    groups.groups.splice(i, 1);
    // Purge stale assignments (e.g. from trashed sessions) - saveGroups
    // resurrects any group an assignment still references.
    for (const [id, g] of Object.entries(groups.assignments)) {
      if (g === title) {
        groups.assignments[id] = null;
      }
    }
  }
  return { changed: true, hint: `group ${title} deleted` };
}

/** One line for a collapsed group: how many sessions, what they are doing, how recent the newest is. */
export function groupTldr(list: SwitcherSession[]): string {
  if (list.length === 0) {
    return "empty";
  }
  const count = (state: SwitcherSession["state"]) => list.filter((s) => s.state === state).length;
  const parts = [`${list.length} session${list.length === 1 ? "" : "s"}`];
  const states: Array<[SwitcherSession["state"], string]> = [
    ["streaming", "working"],
    ["compacting", "compacting"],
    ["idle", "idle"],
    ["dead", "crashed"],
  ];
  for (const [state, label] of states) {
    if (count(state) > 0) {
      parts.push(`${count(state)} ${label}`);
    }
  }
  const newest = list.filter((s) => s.ageMs !== undefined).sort((a, b) => (a.ageMs as number) - (b.ageMs as number))[0];
  if (newest) {
    parts.push(`newest ${newest.age}`);
  }
  return parts.join(" - ");
}
