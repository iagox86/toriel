import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GroupsFile } from "../src/groups.ts";
import type { GoalSummary } from "../src/goals.ts";
import {
  appendUnranked,
  archiveSession,
  buildSessionList,
  deleteEmptyGroup,
  displayName,
  type LocalSession,
  moveGroup,
  moveSession,
  sessionKey,
  sortSessions,
  groupTldr,
} from "../src/session-list.ts";
import type { SessionMeta } from "../src/shared.ts";
import type { SwitcherSession } from "../src/switcher.ts";

const NOW = 1_000_000_000_000;

function local(file: string, over: Partial<LocalSession> = {}): LocalSession {
  return {
    path: file,
    id: `uuid-${file}`,
    cwd: "/work/proj",
    firstMessage: "",
    lastActivity: "",
    modified: NOW - 60_000,
    ...over,
  };
}

function meta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 1,
    cwd: "/work/proj",
    model: "prov/model-x",
    messageCount: 0,
    streaming: false,
    compacting: false,
    dead: false,
    active: true,
    pendingDialog: false,
    attachedToYou: false,
    attachedElsewhere: false,
    ...over,
  };
}

function build(opts: { daemon?: SessionMeta[]; files?: LocalSession[]; groups?: GroupsFile; summaries?: Map<string, string>; goals?: Record<string, GoalSummary> }) {
  return buildSessionList({
    daemon: opts.daemon ?? [],
    local: new Map((opts.files ?? []).map((l) => [l.path, l])),
    groups: opts.groups ?? { groups: [], assignments: {} },
    summaries: opts.summaries ?? new Map(),
    goals: opts.goals,
    now: NOW,
  });
}

describe("sessionKey", () => {
  it("is the session file when known, else a daemon-local id", () => {
    assert.equal(sessionKey(meta({ sessionFile: "/a.jsonl" })), "/a.jsonl");
    assert.equal(sessionKey(meta({ id: 7 })), "daemon:7");
  });
});

describe("displayName", () => {
  it("prefers the live name, then the file name, then the first message", () => {
    const info = local("/a", { name: "from file", firstMessage: "first words" });
    assert.equal(displayName(meta({ sessionName: "live" }), info), "live");
    assert.equal(displayName(meta(), info), "from file");
    assert.equal(displayName(undefined, local("/a", { firstMessage: "first words" })), "first words");
    assert.equal(displayName(undefined, local("/a")), "<unnamed>");
  });

  it("renders a bang-first first message as the command, not the wrapper", () => {
    const wrapped = `<local-command-caveat>The user ran this.</local-command-caveat>\n<local-command>cat /etc/passwd</local-command>\n<local-command-output exit="0">root</local-command-output>`;
    assert.equal(displayName(undefined, local("/b", { firstMessage: wrapped })), "$ cat /etc/passwd");
  });
});

describe("buildSessionList", () => {
  it("merges a daemon session and its file into one row", () => {
    const rows = build({
      daemon: [meta({ sessionFile: "/a.jsonl", sessionId: "uuid-/a.jsonl", streaming: true })],
      files: [local("/a.jsonl", { name: "alpha" })],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "streaming");
    assert.equal(rows[0].name, "alpha");
    assert.equal(rows[0].daemonId, 1);
    assert.equal(rows[0].model, "model-x");
  });

  it("lists file-only sessions as inactive", () => {
    const rows = build({ files: [local("/a.jsonl")] });
    assert.equal(rows[0].state, "inactive");
    assert.equal(rows[0].daemonId, undefined);
  });

  it("carries the goal from a live meta, and from the broadcast map for a row without one (ticket 258)", () => {
    const live = build({ daemon: [meta({ sessionFile: "/a.jsonl", sessionId: "uuid-/a.jsonl", goal: "ship the release", goalState: "done" })] })[0];
    assert.equal(live.goal, "ship the release");
    assert.equal(live.goalState, "done");
    // asleep since a daemon restart: only the file and the sessions map are left, so the row reads there
    const asleep = build({
      files: [local("/a.jsonl")],
      goals: { "uuid-/a.jsonl": { text: "outlive the restart", state: "open", at: 1 } },
    })[0];
    assert.equal(asleep.state, "inactive");
    assert.equal(asleep.goal, "outlive the restart");
    assert.equal(asleep.goalState, "open");
    const doneRow = build({ files: [local("/a.jsonl")], goals: { "uuid-/a.jsonl": { text: "outlive the restart", state: "done", at: 1 } } })[0];
    assert.equal(doneRow.goalState, "done");
  });

  it("marks a crashed child dead with a respawn note", () => {
    const rows = build({ daemon: [meta({ sessionFile: "/a", dead: true })], files: [local("/a")] });
    assert.equal(rows[0].state, "dead");
    assert.match(rows[0].note ?? "", /crashed/);
  });

  it("shows a compacting session as compacting, winning over streaming", () => {
    const rows = build({ daemon: [meta({ sessionFile: "/a", compacting: true })], files: [local("/a")] });
    assert.equal(rows[0].state, "compacting");
    const busy = build({ daemon: [meta({ sessionFile: "/a", compacting: true, streaming: true })], files: [local("/a")] });
    assert.equal(busy[0].state, "compacting");
  });

  it("tags sessions live in another pi as muted with an adopt note", () => {
    const rows = build({ daemon: [meta({ id: -1, sessionFile: "/a", externallyLive: true, active: false })], files: [local("/a")] });
    assert.equal(rows[0].muted, true);
    assert.match(rows[0].description ?? "", /adopt/);
  });

  it("hides an externally live session whose file is not on disk yet", () => {
    const rows = build({ daemon: [meta({ id: -1, sessionFile: "/unwritten", externallyLive: true, active: false })] });
    assert.deepEqual(rows, []);
  });

  it("keeps a daemon-only session that has no file yet", () => {
    const rows = build({ daemon: [meta({ id: 3 })] });
    assert.equal(rows[0].key, "daemon:3");
  });

  it("notes a sleeping session whose child is being started, and flags its row as starting until it is active (ticket 352)", () => {
    const [row] = build({ daemon: [meta({ sessionFile: "/a", active: false, starting: true })], files: [local("/a")] });
    assert.equal(row?.note, "starting");
    assert.equal(row?.starting, true);
    const [up] = build({ daemon: [meta({ sessionFile: "/a", active: true, streaming: true })], files: [local("/a")] });
    assert.equal(up?.starting, undefined);
  });

  it("prioritizes a permission wait over other notes", () => {
    const rows = build({ daemon: [meta({ sessionFile: "/a", pendingDialog: true, attachedElsewhere: true })], files: [local("/a")] });
    assert.equal(rows[0].note, "waiting on permission");
  });

  it("notes a held context, and says it holds an untrusted prompt when the session marks it so (ticket 429)", () => {
    const [held] = build({ daemon: [meta({ sessionFile: "/a", staged: true })], files: [local("/a")] });
    assert.equal(held?.note, "staged context - prompt to send it");
    const [untrusted] = build({ daemon: [meta({ sessionFile: "/a", staged: true, stagedUntrusted: true })], files: [local("/a")] });
    assert.equal(untrusted?.note, "untrusted prompt held - review, then send it with your first prompt");
    assert.match(untrusted?.description ?? "", /untrusted prompt held/);
  });

  it("assigns the group from the session id", () => {
    const rows = build({
      files: [local("/a")],
      groups: { groups: ["work"], assignments: { "uuid-/a": "work" } },
    });
    assert.equal(rows[0].group, "work");
  });

  it("describes a row with the live summary before the file's last activity", () => {
    const files = [local("/a", { lastActivity: "from file" })];
    assert.equal(build({ files })[0].description, "from file");
    assert.equal(build({ files, summaries: new Map([["/a", "live"]]) })[0].description, "live");
  });

  it("prefers a saved summary over the live last message", () => {
    const files = [local("/a", { id: "u-a", lastActivity: "from file" })];
    const groups = { groups: [], assignments: {}, summaries: { "u-a": { text: "saved", messages: 2, at: "t", model: "m" } } };
    assert.equal(build({ files, groups, summaries: new Map([["/a", "live"]]) })[0].description, "saved");
  });

  it("falls back to the project directory for unnamed sessions", () => {
    assert.equal(build({ files: [local("/a")] })[0].description, "proj");
  });
});

describe("sortSessions", () => {
  const rows = (...keys: string[]): SwitcherSession[] =>
    keys.map((k) => ({ key: k, name: k, state: "inactive", sessionId: `id-${k}` }));

  it("puts manually ordered sessions first, in manual order", () => {
    const list = rows("a", "b", "c");
    sortSessions(list, ["id-c", "id-a"], ["a", "b", "c"]);
    assert.deepEqual(list.map((s) => s.key), ["c", "a", "b"]);
  });

  it("orders unplaced sessions by the order captured when the switcher opened", () => {
    const list = rows("a", "b", "c");
    sortSessions(list, [], ["c", "a", "b"]);
    assert.deepEqual(list.map((s) => s.key), ["c", "a", "b"]);
  });

  it("sorts sessions that appeared after opening to the bottom", () => {
    const list = rows("new", "a");
    sortSessions(list, [], ["a"]);
    assert.deepEqual(list.map((s) => s.key), ["a", "new"]);
  });
});

describe("moveSession", () => {
  const row = (id: string, group?: string): SwitcherSession => ({ key: id, name: id, state: "inactive", sessionId: id, group });
  const names = (g: GroupsFile) => g.order;

  it("swaps with the neighbor inside a section", () => {
    const groups: GroupsFile = { groups: [], assignments: {} };
    const list = [row("a"), row("b"), row("c")];
    const res = moveSession(groups, list, list, list[0], 1);
    assert.equal(res.changed, true);
    assert.deepEqual(names(groups), ["b", "a", "c"]);
  });

  it("moves into the next group when crossing the end of a section", () => {
    const groups: GroupsFile = { groups: ["g"], assignments: { c: "g" } };
    const list = [row("a"), row("b"), row("c", "g")];
    moveSession(groups, list, list, list[1], 1);
    assert.equal(groups.assignments.b, "g");
    assert.deepEqual(names(groups), ["a", "b", "c"]);
  });

  it("moves into the previous section when crossing upward, landing last", () => {
    const groups: GroupsFile = { groups: ["g"], assignments: { c: "g" } };
    const list = [row("a"), row("c", "g")];
    moveSession(groups, list, list, list[1], -1);
    assert.equal(groups.assignments.c, null);
    assert.deepEqual(names(groups), ["a", "c"]);
  });

  it("can move into an empty group", () => {
    const groups: GroupsFile = { groups: ["empty"], assignments: {} };
    const list = [row("a")];
    moveSession(groups, list, list, list[0], 1);
    assert.equal(groups.assignments.a, "empty");
  });

  it("reports the edges instead of moving", () => {
    const groups: GroupsFile = { groups: [], assignments: {} };
    const list = [row("a")];
    assert.deepEqual(moveSession(groups, list, list, list[0], 1), { changed: false, hint: "already at the bottom" });
    assert.deepEqual(moveSession(groups, list, list, list[0], -1), { changed: false, hint: "already at the top" });
  });

  it("does not move a child whose row follows a session without an id", () => {
    // kidA2 sits directly under a and follows it when a moves; kidX belongs to
    // anon (no id, closes the tree), so it is neither swept nor reassigned
    const groups: GroupsFile = { groups: [], assignments: {} };
    const anon: SwitcherSession = { key: "anon", name: "anon", state: "inactive" };
    const list = [row("a"), { ...row("kidA2"), depth: 1 }, anon, { ...row("kidX"), depth: 1 }, row("b")];
    const res = moveSession(groups, list, list, list[0], 1);
    assert.equal(res.changed, true);
    assert.equal(groups.assignments.kidX, undefined);
    assert.deepEqual(names(groups), ["kidX", "b", "a", "kidA2"], "kidX stays in the order where it was, ahead of the moved block");
  });

  it("does nothing for a session without an id", () => {
    const groups: GroupsFile = { groups: [], assignments: {} };
    const s: SwitcherSession = { key: "k", name: "k", state: "inactive" };
    assert.equal(moveSession(groups, [s], [s], s, 1).changed, false);
  });

  describe("under a /filter (ticket 337)", () => {
    it("keeps order entries that no displayed row carries in their places", () => {
      // h1 and h2 are filter-hidden, ghost is in the order but on no row at all (trashed): only a moves
      const groups: GroupsFile = { groups: [], assignments: {}, order: ["h1", "a", "ghost", "b", "h2", "c"] };
      const ordered = [row("h1"), row("a"), row("b"), row("h2"), row("c")];
      const displayed = [row("a"), row("b"), row("c")];
      assert.equal(moveSession(groups, displayed, ordered, displayed[0], 1).changed, true);
      assert.deepEqual(groups.order, ["h1", "ghost", "b", "a", "h2", "c"]);
      assert.equal(moveSession(groups, [row("b"), row("a"), row("c")], ordered, row("a"), 1).changed, true);
      assert.deepEqual(groups.order, ["h1", "ghost", "b", "h2", "c", "a"], "moving down passes the hidden h2 along with c");
    });

    it("swaps with the displayed neighbor, skipping hidden rows between them, moving up too", () => {
      const groups: GroupsFile = { groups: [], assignments: {}, order: ["a", "h", "b"] };
      const ordered = [row("a"), row("h"), row("b")];
      const displayed = [row("a"), row("b")];
      moveSession(groups, displayed, ordered, displayed[1], -1);
      assert.deepEqual(groups.order, ["b", "a", "h"]);
    });

    it("carries filter-hidden children with their parent", () => {
      // the filter matched the parent but not its child, so the displayed list has no row for kid
      const groups: GroupsFile = { groups: [], assignments: {}, order: ["a", "kid", "b"] };
      const ordered = [row("a"), { ...row("kid"), depth: 1 }, row("b")];
      const displayed = [row("a"), row("b")];
      moveSession(groups, displayed, ordered, displayed[0], 1);
      assert.deepEqual(groups.order, ["b", "a", "kid"]);
    });

    it("crosses into the next group ahead of its hidden members, and reassigns the hidden children too", () => {
      const groups: GroupsFile = { groups: ["g"], assignments: { gh: "g", gv: "g" }, order: ["a", "kid", "gh", "gv"] };
      const ordered = [row("a"), { ...row("kid"), depth: 1 }, row("gh", "g"), row("gv", "g")];
      const displayed = [row("a"), row("gv", "g")];
      moveSession(groups, displayed, ordered, displayed[0], 1);
      assert.equal(groups.assignments.a, "g");
      assert.equal(groups.assignments.kid, "g");
      assert.deepEqual(groups.order, ["a", "kid", "gh", "gv"], "first of g, so still above the hidden gh when the filter is cleared");
    });

    it("crosses up into the previous section behind its hidden members", () => {
      const groups: GroupsFile = { groups: ["g"], assignments: { x: "g" }, order: ["v", "h", "x"] };
      const ordered = [row("v"), row("h"), row("x", "g")];
      const displayed = [row("v"), row("x", "g")];
      moveSession(groups, displayed, ordered, displayed[1], -1);
      assert.equal(groups.assignments.x, null);
      assert.deepEqual(groups.order, ["v", "h", "x"]);
    });
  });
});

describe("archiveSession", () => {
  const row = (id: string, group?: string, depth?: number): SwitcherSession => ({
    key: id,
    name: id,
    state: "inactive",
    sessionId: id,
    group,
    ...(depth !== undefined ? { depth } : {}),
  });

  it("files under the configured park group instead of Archive (ticket 397)", () => {
    const groups: GroupsFile = { groups: ["g"], assignments: { a: "g" } };
    const list = [row("a", "g")];
    assert.equal(archiveSession(groups, list, list[0], "Parked").changed, true);
    assert.deepEqual(groups.groups, ["g", "Parked"]);
    assert.equal(groups.assignments.a, "Parked");
  });

  it("moves a top-level session with its subtree to the bottom of a new Archive group", () => {
    const groups: GroupsFile = { groups: ["g"], assignments: { a: "g", kid: "g", other: "g" } };
    const list = [row("a", "g"), row("kid", "g", 1), row("b"), row("other", "g")];
    const res = archiveSession(groups, list, list[0]);
    assert.equal(res.changed, true);
    assert.deepEqual(groups.groups, ["g", "Archive"]);
    assert.equal(groups.assignments.a, "Archive");
    assert.equal(groups.assignments.kid, "Archive");
    assert.deepEqual(groups.order, ["b", "other", "a", "kid"]);
  });

  it("uses the existing Archive group when one is there, whatever its casing", () => {
    const groups: GroupsFile = { groups: ["archive"], assignments: { a: "g" } };
    const list = [row("a", "g"), row("b", "archive")];
    const res = archiveSession(groups, list, list[0]);
    assert.equal(res.changed, true);
    assert.deepEqual(groups.groups, ["archive"]);
    assert.equal(groups.assignments.a, "archive");
    assert.deepEqual(groups.order, ["b", "a"]);
  });

  it("appends a session that is already in Archive to its bottom", () => {
    const groups: GroupsFile = { groups: ["Archive"], assignments: { a: "Archive", b: "Archive" } };
    const list = [row("a", "Archive"), row("b", "Archive")];
    const res = archiveSession(groups, list, list[0]);
    assert.equal(res.changed, true);
    assert.deepEqual(groups.groups, ["Archive"]);
    assert.deepEqual(groups.order, ["b", "a"]);
  });

  it("moves an ungrouped session into Archive in an empty groups file", () => {
    const groups: GroupsFile = { groups: [], assignments: {} };
    const list = [row("a")];
    const res = archiveSession(groups, list, list[0]);
    assert.equal(res.changed, true);
    assert.deepEqual(groups.groups, ["Archive"]);
    assert.deepEqual(groups.order, ["a"]);
  });

  it("keeps other sections' order while archiving across mixed-case groups", () => {
    const groups: GroupsFile = { groups: ["Archive", "z"], assignments: { za: "z", zb: "z", az: "Archive" }, order: ["za", "zb", "az"] };
    const list = [row("za", "z"), row("zb", "z"), row("az", "Archive")];
    const res = archiveSession(groups, list, list[1]);
    assert.equal(res.changed, true);
    assert.deepEqual(groups.groups, ["Archive", "z"]);
    assert.equal(groups.assignments.zb, "Archive");
    // z's remaining member stays where it was; the archived one re-appears last among Archive's members
    assert.deepEqual(groups.order, ["za", "az", "zb"]);
  });

  it("re-appends an already-archived parent together with its children", () => {
    const groups: GroupsFile = { groups: ["Archive"], assignments: { a: "Archive", kid: "Archive" }, order: ["a", "kid", "b"] };
    const list = [row("a", "Archive"), row("kid", "Archive", 1), row("b")];
    const res = archiveSession(groups, list, list[0]);
    assert.equal(res.changed, true);
    assert.deepEqual(groups.groups, ["Archive"]);
    assert.equal(groups.assignments.a, "Archive");
    assert.equal(groups.assignments.kid, "Archive");
    assert.deepEqual(groups.order, ["b", "a", "kid"]);
  });

  it("keeps order entries that no displayed row carries in their places", () => {
    // a filter-hidden or trashed session that is still in groups.order: only the
    // archived subtree moves, the unknown ids never fall to the bottom
    const groups: GroupsFile = { groups: [], assignments: {}, order: ["a", "ghost", "b", "tombstone"] };
    const list = [row("a"), row("b")];
    const res = archiveSession(groups, list, list[0]);
    assert.equal(res.changed, true);
    assert.deepEqual(groups.groups, ["Archive"]);
    assert.deepEqual(groups.order, ["ghost", "b", "tombstone", "a"]);
  });

  it("does not sweep a child whose row follows a session without an id", () => {
    // kidA2 sits directly under topA and follows it; kidX belongs to anon (which
    // has no id and closes the tree), so archiving topA must leave kidX alone
    const groups: GroupsFile = { groups: [], assignments: {} };
    const anon: SwitcherSession = { key: "anon", name: "anon", state: "inactive" };
    const list = [row("topA"), row("kidA2", undefined, 1), anon, row("kidX", undefined, 1)];
    const res = archiveSession(groups, list, list[0]);
    assert.equal(res.changed, true);
    assert.equal(groups.assignments.kidA2, "Archive");
    assert.equal(groups.assignments.kidX, undefined);
    assert.deepEqual(groups.groups, ["Archive"]);
    assert.deepEqual(groups.order, ["kidX", "topA", "kidA2"]);
  });

  it("does nothing for a child row", () => {
    const groups: GroupsFile = { groups: ["g"], assignments: { kid: "g" }, order: ["kid"] };
    const kid = row("kid", "g", 1);
    const res = archiveSession(groups, [kid], kid);
    assert.equal(res.changed, false);
    assert.deepEqual(groups.groups, ["g"]);
    assert.deepEqual(groups.assignments, { kid: "g" });
    assert.deepEqual(groups.order, ["kid"]);
  });

  it("does nothing for a session without an id", () => {
    const groups: GroupsFile = { groups: [], assignments: {} };
    const s: SwitcherSession = { key: "k", name: "k", state: "inactive" };
    assert.equal(archiveSession(groups, [s], s).changed, false);
    assert.deepEqual(groups.groups, []);
    assert.equal(groups.order, undefined);
  });
});

describe("moveGroup", () => {
  it("swaps a group with its neighbor", () => {
    const groups: GroupsFile = { groups: ["a", "b", "c"], assignments: {} };
    assert.equal(moveGroup(groups, "a", 1).changed, true);
    assert.deepEqual(groups.groups, ["b", "a", "c"]);
  });

  it("stops at the ends", () => {
    const groups: GroupsFile = { groups: ["a", "b"], assignments: {} };
    assert.equal(moveGroup(groups, "a", -1).hint, "already the first group");
    assert.equal(moveGroup(groups, "b", 1).hint, "already the last group");
    assert.deepEqual(groups.groups, ["a", "b"]);
  });
});

describe("deleteEmptyGroup", () => {
  it("refuses to delete a group that still has sessions", () => {
    const groups: GroupsFile = { groups: ["g"], assignments: { a: "g" } };
    const list: SwitcherSession[] = [{ key: "a", name: "a", state: "inactive", group: "g" }];
    const res = deleteEmptyGroup(groups, list, "g");
    assert.equal(res.changed, false);
    assert.match(res.hint ?? "", /1 session /);
    assert.deepEqual(groups.groups, ["g"]);
  });

  it("deletes an empty group and tombstones stale assignments to it", () => {
    const groups: GroupsFile = { groups: ["g", "h"], assignments: { gone: "g", other: "h" } };
    assert.equal(deleteEmptyGroup(groups, [], "g").changed, true);
    assert.deepEqual(groups.groups, ["h"]);
    assert.equal(groups.assignments.gone, null);
    assert.equal(groups.assignments.other, "h");
  });

  it("never deletes the ungrouped section", () => {
    const groups: GroupsFile = { groups: [], assignments: {} };
    assert.equal(deleteEmptyGroup(groups, [], "(ungrouped)").changed, false);
  });
});

describe("appendUnranked", () => {
  const row = (sessionId?: string) => ({ sessionId }) as SwitcherSession;
  it("puts sessions the order does not know at the end, in display order", () => {
    assert.deepEqual(appendUnranked(["a", "b"], [row("c"), row("a"), row("d"), row("b")]), ["a", "b", "c", "d"]);
  });
  it("ranks everything on first run and ignores rows without an id", () => {
    assert.deepEqual(appendUnranked(undefined, [row("x"), row(), row("y")]), ["x", "y"]);
  });
  it("reports no change when the order is complete", () => {
    assert.equal(appendUnranked(["a"], [row("a"), row()]), null);
  });
});

describe("parked sessions", () => {
  const file = local("/a.jsonl", { modified: NOW - 3600_000 });

  it("drop out of the recent colour once parked", () => {
    const [recent] = build({ files: [file] });
    const [parked] = build({ files: [file], groups: { groups: [], assignments: {}, parked: { [file.id]: NOW - 60_000 } } });
    assert.equal(recent?.parked, false);
    assert.equal(parked?.parked, true);
    assert.equal(parked?.ageMs, undefined);
    assert.equal(parked?.age, recent?.age);
  });

  it("are recent again once the session has been used after the mark", () => {
    const [row] = build({ files: [file], groups: { groups: [], assignments: {}, parked: { [file.id]: NOW - 2 * 3600_000 } } });
    assert.equal(row?.parked, false);
    assert.equal(row?.ageMs, 3600_000);
  });
});

describe("groupTldr", () => {
  const row = (state: SwitcherSession["state"], age: string, ageMs: number) => ({ key: age, name: age, state, age, ageMs }) as SwitcherSession;

  it("counts sessions, what they are doing, and the newest age", () => {
    const text = groupTldr([row("idle", "3h", 3 * 3600_000), row("streaming", "5m", 300_000), row("inactive", "9d", 9 * 86_400_000)]);
    assert.equal(text, "3 sessions - 1 working - 1 idle - newest 5m");
  });

  it("counts a compacting session as compacting", () => {
    assert.equal(groupTldr([row("compacting", "5m", 300_000), row("idle", "3h", 3 * 3600_000)]), "2 sessions - 1 compacting - 1 idle - newest 5m");
  });

  it("speaks of a single session in the singular and leaves out empty parts", () => {
    assert.equal(groupTldr([row("inactive", "2d", 2 * 86_400_000)]), "1 session - newest 2d");
    assert.equal(groupTldr([]), "empty");
  });
});

describe("session comments", () => {
  it("reach the row by session id but do not replace the description", () => {
    const groups: GroupsFile = { groups: [], assignments: {}, comments: { "uuid-/a.jsonl": "remind me why" } };
    const [row] = build({ files: [local("/a.jsonl")], groups });
    assert.equal(row?.comment, "remind me why");
    assert.notEqual(row?.description, "remind me why");
  });
});

describe("buildSessionList: subagents", () => {
  const finishedOf = (subagent?: SessionMeta["subagent"]) => build({ daemon: [meta({ sessionFile: "/a", subagent })], files: [local("/a")] })[0]?.finished;

  it("marks a subagent finished once it has ended and its parent has the result", () => {
    assert.equal(finishedOf({ state: "done", delivered: true, parent: "p", tokens: 0, budget: 150000, turns: 0 }), true);
    assert.equal(finishedOf({ state: "stopped", delivered: true, parent: "p", tokens: 0, budget: 150000, turns: 0 }), true);
  });

  it("keeps a running or not yet delivered subagent looking alive, and says nothing about other sessions", () => {
    assert.equal(finishedOf({ state: "running", delivered: false, parent: "p", tokens: 0, budget: 150000, turns: 0 }), false);
    assert.equal(finishedOf({ state: "done", delivered: false, parent: "p", tokens: 0, budget: 150000, turns: 0 }), false);
    assert.equal(finishedOf(undefined), undefined);
  });
});

describe("buildSessionList: a running subagent's budget", () => {
  const descriptionOf = (subagent: SessionMeta["subagent"]) => build({ daemon: [meta({ sessionFile: "/a", subagent })], files: [local("/a")] })[0]?.description;

  it("leads a running subagent's description with how much of its budget it used", () => {
    assert.match(descriptionOf({ state: "running", delivered: false, parent: "p", tokens: 3000, budget: 150000, turns: 2 }) ?? "", /^budget 3\.0k\/150\.0k - /);
  });

  it("leaves a finished subagent's and an ordinary session's description alone", () => {
    assert.doesNotMatch(descriptionOf({ state: "done", delivered: true, parent: "p", tokens: 3000, budget: 150000, turns: 2 }) ?? "", /budget/);
    assert.doesNotMatch(descriptionOf(undefined) ?? "", /budget/);
  });
});

describe("buildSessionList: a badly ended subagent", () => {
  const rowOf = (subagent?: SessionMeta["subagent"]) => build({ daemon: [meta({ sessionFile: "/a", subagent })], files: [local("/a")] })[0];

  it("leads a limit's description with the record's own reason", () => {
    const row = rowOf({ state: "limit", delivered: false, parent: "p", tokens: 3000, budget: 150000, turns: 5, note: "stopped: it used 3000 tokens, over its budget of 150000" });
    assert.match(row?.description ?? "", /^limit - it used 3000 tokens, over its budget of 150000 - proj/);
  });

  it("leads a turn-capped limit's description with the cap it reached", () => {
    const row = rowOf({ state: "limit", delivered: false, parent: "p", tokens: 100, budget: 150000, turns: 25, maxTurns: 25, note: "stopped: it reached its limit of 25 turns" });
    assert.match(row?.description ?? "", /^limit - it reached its limit of 25 turns - proj/);
  });

  it("shows a bare limit when the record carries no note", () => {
    const row = rowOf({ state: "limit", delivered: false, parent: "p", tokens: 1200, budget: 0, turns: 0 });
    assert.match(row?.description ?? "", /^limit - proj/);
  });

  it("leads a failed or stopped description with the state and the short note, or just the state without one", () => {
    const failed = rowOf({ state: "failed", delivered: true, parent: "p", tokens: 10, budget: 150000, turns: 1, note: "its process exited (code 1): boom" });
    assert.equal(failed?.description, "failed - its process exited (code 1) - proj");
    const stopped = rowOf({ state: "stopped", delivered: true, parent: "p", tokens: 10, budget: 150000, turns: 1, note: "was aborted mid-run; no stop was requested" });
    assert.equal(stopped?.description, "stopped - aborted mid-run; no stop was requested - proj");
    assert.equal(rowOf({ state: "failed", delivered: true, parent: "p", tokens: 10, budget: 150000, turns: 1 })?.description, "failed - proj");
  });

  it("leaves a done subagent's and an ordinary session's description alone", () => {
    assert.equal(rowOf({ state: "done", delivered: true, parent: "p", tokens: 3000, budget: 150000, turns: 2 })?.description, "proj");
    assert.equal(rowOf(undefined)?.description, "proj");
  });

  it("flags the bad rows and only the bad rows", () => {
    assert.equal(rowOf({ state: "limit", delivered: false, parent: "p", tokens: 10, budget: 150000, turns: 5 })?.subagentFail, true);
    assert.equal(rowOf({ state: "failed", delivered: true, parent: "p", tokens: 10, budget: 150000, turns: 1, note: "x" })?.subagentFail, true);
    assert.equal(rowOf({ state: "stopped", delivered: true, parent: "p", tokens: 10, budget: 150000, turns: 1 })?.subagentFail, true);
    assert.equal(rowOf({ state: "done", delivered: true, parent: "p", tokens: 3000, budget: 150000, turns: 2 })?.subagentFail, undefined);
    assert.equal(rowOf({ state: "running", delivered: false, parent: "p", tokens: 3000, budget: 150000, turns: 2 })?.subagentFail, undefined);
    assert.equal(rowOf(undefined)?.subagentFail, undefined);
  });
});
