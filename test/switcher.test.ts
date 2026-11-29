import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spinnerFrame } from "../src/activity.ts";
import { WAITING_NOTE } from "../src/session-tree.ts";
import { type SwitcherSession, Switcher } from "../src/switcher.ts";
import { attention } from "../src/theme.ts";

const session = (key: string, group: string | undefined, state: SwitcherSession["state"] = "idle"): SwitcherSession =>
  ({ key, name: key, group, state, age: "1h", ageMs: 3600_000 }) as SwitcherSession;

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

const FRAMES = new Set(Array.from({ length: 10 }, (_, i) => spinnerFrame(i * 100)));

/** The marker character of the row for `key` in a single-session switcher (selected by default, so it is undimmed). */
function markerOf(s: SwitcherSession): string {
  const sw = new Switcher();
  sw.sessions = [s];
  sw.refresh();
  // pick the session row, not a title line that happens to contain the name: rows indent the name at least two spaces
  const row = sw.render(120).map(strip).filter((l) => new RegExp(`\\s{2,}${s.name}(\\s|$)`).test(l)).at(-1);
  assert.ok(row, `no row for ${s.name}`);
  return row[0];
}

function build(collapsed: string[]): Switcher {
  const sw = new Switcher();
  sw.groups = ["Work"];
  sw.sessions = [session("a", undefined), session("b", "Work"), session("c", "Work", "streaming")];
  sw.collapsed = new Set(collapsed);
  sw.refresh();
  return sw;
}

describe("switcher group folding", () => {
  it("shows a group's sessions under an open-arrow header", () => {
    const text = build([]).render(100).map(strip).join("\n");
    assert.match(text, /▾ Work/);
    assert.match(text, /\bb\b/);
  });

  it("hides a collapsed group's sessions and puts a summary next to its header", () => {
    const lines = build(["Work"]).render(100).map(strip);
    const header = lines.find((l) => l.includes("Work"));
    assert.match(header ?? "", /▸ Work\s+2 sessions - 1 working - 1 idle - newest 1h/);
    assert.ok(!lines.some((l) => /^\S*\s*[*·-]\s+b\b/.test(l)), "session b should be hidden");
  });

  it("keeps the hidden sessions in the order list so reordering does not forget them", () => {
    const sw = build(["Work"]);
    assert.deepEqual(sw.sessions.map((s) => s.key), ["a", "b", "c"]);
  });

  it("moves the cursor to the header when its session gets hidden", () => {
    const sw = build([]);
    sw.selectedKey = "b";
    sw.refresh();
    sw.collapsed = new Set(["Work"]);
    sw.refresh();
    assert.equal(sw.current(), undefined);
    assert.equal(sw.currentHeaderTitle(), "Work");
  });

  it("shows every session while a filter is on", () => {
    const sw = build(["Work"]);
    sw.filterNote = "filter: x";
    sw.refresh();
    assert.match(sw.render(100).map(strip).join("\n"), /\bb\b/);
  });

  it("still folds groups, and still lists empty ones, while only a hidden-sessions note is showing (ticket 248)", () => {
    const sw = new Switcher();
    sw.groups = ["Work", "Empty"];
    sw.sessions = [session("a", undefined), session("b", "Work"), session("c", "Work")];
    sw.collapsed = new Set(["Work"]);
    sw.hiddenNote = "3 outside sessions hidden  -  /external show";
    sw.refresh();
    const lines = sw.render(100).map(strip);
    assert.ok(lines.some((l) => l.includes("3 outside sessions hidden")), "the note is shown");
    assert.match(lines.find((l) => l.includes("Work")) ?? "", /▸ Work\s+2 sessions/);
    assert.ok(!lines.some((l) => /\bb\b/.test(l) && !l.includes("outside")), "session b is folded away");
    assert.ok(lines.some((l) => l.includes("Empty")), "an empty group is still listed");
  });

  it("tells whether the highlighted header is folded, and nothing for a session row", () => {
    const sw = build(["Work"]);
    assert.equal(sw.currentHeaderFolded(), undefined); // the cursor starts on session a
    sw.move(1); // the Work header, folded
    assert.equal(sw.currentHeaderFolded(), true);
    const open = build([]);
    open.move(1);
    assert.equal(open.currentHeaderFolded(), false);
  });

  it("gives an empty group the same arrow and a bold title, so it cannot pass for a session", () => {
    const sw = new Switcher();
    sw.groups = ["Empty"];
    sw.sessions = [session("a", undefined)];
    sw.refresh();
    const line = sw.render(60).find((l) => strip(l).includes("Empty")) ?? "";
    assert.match(strip(line), /\u25be Empty/);
    assert.ok(line.includes("\x1b[1m"), "header should be bold");
  });

  it("marks a compacting session with c and a compacting summary", () => {
    const sw = new Switcher();
    sw.sessions = [session("k", undefined, "compacting")];
    sw.refresh();
    const lines = sw.render(100).map(strip);
    const row = lines.find((l) => l.startsWith("c  k")) ?? "";
    assert.ok(row, `no row with the c marker: ${JSON.stringify(lines)}`);
    assert.match(row, /compacting/);
  });
});

describe("switcher row markers", () => {
  it("marks a badly ended subagent with the dead glyph in the attention style, and still gives the bang to one waiting on permission", () => {
    const sw = new Switcher();
    sw.sessions = [
      { ...session("d", undefined), subagentFail: true },
      { ...session("e", undefined), note: WAITING_NOTE, subagentFail: true },
    ];
    sw.refresh();
    const raw = sw.render(100);
    const failLine = raw.find((l) => strip(l).startsWith("x  d")) ?? "";
    assert.ok(failLine, `no row with the x marker: ${JSON.stringify(raw.map(strip))}`);
    assert.ok(failLine.includes(attention("x")), "the x is drawn in the attention style");
    const waitLine = raw.find((l) => strip(l).startsWith("!  e")) ?? "";
    assert.ok(waitLine, `no row with the ! marker: ${JSON.stringify(raw.map(strip))}`);
  });
});

describe("switcher spawn anchor (ticket 326)", () => {
  it("with no selection it anchors the first shown session (refresh defaults there)", () => {
    assert.deepEqual(build([]).spawnAnchor(), { kind: "session", group: undefined });
  });

  it("an empty list has no anchor", () => {
    assert.equal(new Switcher().spawnAnchor(), undefined);
  });

  it("a highlighted session row anchors its own group, an ungrouped one none", () => {
    const sw = build([]);
    sw.selectedKey = "b";
    sw.refresh();
    assert.deepEqual(sw.spawnAnchor(), { kind: "session", group: "Work" });
    sw.selectedKey = "a";
    sw.refresh();
    assert.deepEqual(sw.spawnAnchor(), { kind: "session", group: undefined });
  });

  it("a highlighted group header anchors that group", () => {
    const sw = build(["Work"]);
    sw.selectedKey = "b";
    sw.refresh(); // the hidden session's header stands in
    assert.deepEqual(sw.spawnAnchor(), { kind: "header", title: "Work" });  });
});

describe("switcher marker precedence (ticket 258)", () => {
  it("a done goal's check outranks the streaming spinner and the dead, compacting and inactive markers", () => {
    for (const state of ["streaming", "dead", "compacting", "inactive"] as const) {
      assert.equal(markerOf({ ...session(`d-${state}`, undefined, state), goal: "ship it", goalState: "done" }), "\u2713", state);
    }
  });

  it("waiting on permission (!) outranks the done check, which beats the state markers, and a streaming row shows a spinner", () => {
    assert.equal(markerOf({ ...session("w", undefined), note: WAITING_NOTE, goal: "ship it", goalState: "done" }), "!");
    assert.equal(markerOf({ ...session("f-x", undefined), subagentFail: true, goal: "ship it", goalState: "done" }), "x", "the subagent's x outranks the done check");
    assert.equal(markerOf(session("d", undefined, "dead")), "x");
    assert.equal(markerOf(session("i", undefined, "inactive")), "-");
    const frame = markerOf(session("s", undefined, "streaming"));
    assert.ok(FRAMES.has(frame), `a streaming row spins (got ${JSON.stringify(frame)})`);
  });

  it("a failed goal is a red x, a goal that needs help an amber ?, ranked below ! and above the done check (tickets 355, 360)", () => {
    assert.equal(markerOf({ ...session("gf", undefined, "streaming"), goal: "g", goalState: "failed" }), "x");
    assert.equal(markerOf({ ...session("gh", undefined, "streaming"), goal: "g", goalState: "needs-help" }), "?");
    assert.equal(markerOf({ ...session("gw", undefined), note: WAITING_NOTE, goal: "g", goalState: "needs-help" }), "!", "a waiting prompt still comes first");
    assert.equal(markerOf({ ...session("gx", undefined), subagentFail: true, goal: "g", goalState: "needs-help" }), "x", "an ended-badly x outranks the ?");
    assert.equal(markerOf({ ...session("go", undefined, "inactive"), goal: "g", goalState: "open" }), "-", "an open goal leaves the state marker");
  });

  it("a sleeping session whose child is being started spins though it is not active yet (ticket 352)", () => {
    const frame = markerOf({ ...session("st", undefined, "inactive"), starting: true });
    assert.ok(FRAMES.has(frame), `a starting row spins (got ${JSON.stringify(frame)})`);
  });
});

describe("switcher row alignment (ticket 258)", () => {
  it("a done goal's dim codes are not counted as columns: the age column lines up with a plain row", () => {
    const sw = new Switcher();
    sw.sessions = [
      { ...session("done-one", undefined), goal: "a longer goal than fourteen chars", goalState: "done" },
      session("plain-one", undefined),
    ];
    sw.refresh();
    const rows = sw.render(140).map(strip);
    const doneRow = rows.find((l) => l.includes(" goal: "));
    const plainRow = rows.find((l) => !l.includes(" goal: ") && l.includes("plain-one"));
    assert.ok(doneRow, "the done row renders");
    assert.ok(plainRow, "the plain row renders");
    assert.equal(doneRow.lastIndexOf("1h"), plainRow.lastIndexOf("1h"), "the age column starts at the same offset in both rows");
  });
});
