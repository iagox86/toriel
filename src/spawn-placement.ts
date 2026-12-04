// Where a switcher-spawned session lands: in the group of the row highlighted
// when the spawn was started (a header is that group's title, a session is
// that session's group); nothing highlighted means ungrouped (ticket 326).
import { ARCHIVE_GROUP, resolveGroup, type GroupsFile } from "./groups.ts";

/** A highlighted switcher row, from the switcher's point of view: a group header, or a session (with its group, if any). */
export type SpawnRow = { kind: "header"; title: string } | { kind: "session"; group?: string };

/**
 * The group a new session joins, from the highlighted row: a header's title,
 * a session's group. Nothing highlighted, the "(ungrouped)" pseudo-group, the park group (`archive`, ticket 397), or
 * a session without a group leaves the session ungrouped - undefined, so the
 * caller writes nothing (never a null tombstone, never "(ungrouped)").
 */
export function groupForSpawn(row: SpawnRow | undefined, archive: string = ARCHIVE_GROUP): string | undefined {
  if (!row) {
    return undefined;
  }
  const group = row.kind === "header" ? (row.title === "(ungrouped)" ? undefined : row.title) : row.group || undefined;
  // the park group is a destination for /park, not a place to be born (ticket 397): a spawn there stays ungrouped
  return group !== undefined && group.trim().toLowerCase() === archive.trim().toLowerCase() ? undefined : group;
}

/** Assign `sessionId` to `title` (resolved against `groups`), touching nothing else. */
export function applySpawnGroup(groups: GroupsFile, sessionId: string, title: string): void {
  groups.assignments[sessionId] = resolveGroup(groups, title);
}
