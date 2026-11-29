// The goal store (ticket 258): set/done/clear/get round-trip, persistence, and the /goal line parsing both scopes share.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { type CommandSpec, type CompletionSources, parseCommandLine } from "../src/cli.ts";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";
import { GOAL_LOG_MAX, goalAction, GoalStore, goalNote } from "../src/goals.ts";

const fileOf = (): { dir: string; file: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goals-"));
  return { dir, file: path.join(dir, "goals.json") };
};

const stores: string[] = [];
afterEach(() => {
  for (const dir of stores.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GoalStore", () => {
  it("sets, gets, marks done and clears, and the record persists", () => {
    const { dir, file } = fileOf();
    stores.push(dir);
    const a = new GoalStore(file, () => 1234);
    a.load();
    assert.equal(a.get("s1"), undefined);
    assert.deepEqual(a.set("s1", "fix the flaky build"), { text: "fix the flaky build", setAt: 1234 });
    assert.deepEqual(a.done("s1", "user"), { text: "fix the flaky build", setAt: 1234, state: "done", stateAt: 1235, stateBy: "user" }, "a change in the same millisecond is stamped past the last (ticket 373)");
    assert.equal(a.done("s-never", "user"), undefined);

    const b = new GoalStore(file);
    b.load();
    assert.deepEqual(b.get("s1"), { text: "fix the flaky build", setAt: 1234, state: "done", stateAt: 1235, stateBy: "user" });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).goals.s1, { text: "fix the flaky build", setAt: 1234, state: "done", stateAt: 1235, stateBy: "user" });

    assert.deepEqual(b.clear("s1"), { text: "fix the flaky build", setAt: 1234, state: "done", stateAt: 1235, stateBy: "user" });
    assert.equal(b.get("s1"), undefined);

    const c = new GoalStore(file);
    c.load();
    assert.equal(c.get("s1"), undefined);
  });

  it("replaces a goal on set (the new goal is not done), and copy keeps the record whole", () => {
    const { dir, file } = fileOf();
    stores.push(dir);
    const a = new GoalStore(file, () => 7);
    a.load();
    a.set("s1", "old job");
    a.done("s1", "agent");
    a.set("s1", "new job");
    assert.deepEqual(a.get("s1"), { text: "new job", setAt: 9 }, "past the done stamp (8), which was past the first set (7)");
    assert.equal(a.copy("s1", "s2"), true);
    assert.deepEqual(a.get("s2"), { text: "new job", setAt: 9 });
    assert.equal(a.copy("s-missing", "s3"), false);
    assert.equal(a.get("s3"), undefined);
  });

  it("keeps a history of goal changes that outlives a clear and a restart, goes with the session, and is copied on fork (ticket 348)", () => {
    const { dir, file } = fileOf();
    stores.push(dir);
    let now = 100;
    const a = new GoalStore(file, () => now++);
    a.load();
    a.set("s1", "fix the build");
    a.done("s1", "agent");
    a.done("s1", "user");
    a.clear("s1");
    a.clear("s1");
    const events = [
      { kind: "set", text: "fix the build", at: 100 },
      { kind: "done", text: "fix the build", at: 101, by: "agent" },
      { kind: "cleared", text: "fix the build", at: 102 },
    ];
    assert.deepEqual(a.history("s1"), events, "a second done and a clear of nothing add no event");
    assert.deepEqual(a.summary(), {}, "a cleared goal is not in the summary");
    a.set("s2", "other");
    assert.deepEqual(a.summary(), { s2: { text: "other", state: "open", at: 103 } });

    const b = new GoalStore(file);
    b.load();
    assert.deepEqual(b.history("s1"), events, "persisted");
    assert.equal(b.copy("s1", "fork"), false, "no goal to copy");
    assert.deepEqual(b.history("fork"), events, "but the history goes with the fork's transcript");
    b.remove("s1");
    assert.deepEqual(b.history("s1"), []);
    const c = new GoalStore(file);
    c.load();
    assert.deepEqual(c.history("s1"), [], "a deleted session's history is gone from the file too");
    assert.deepEqual(c.history("fork"), events);
  });

  it("keeps only the newest events of a session", () => {
    const { dir, file } = fileOf();
    stores.push(dir);
    let now = 0;
    const a = new GoalStore(file, () => now++);
    a.load();
    for (let i = 0; i < GOAL_LOG_MAX + 5; i++) {
      a.set("s1", `goal ${i}`);
    }
    const log = a.history("s1");
    assert.equal(log.length, GOAL_LOG_MAX);
    assert.equal(log.at(-1)?.text, `goal ${GOAL_LOG_MAX + 4}`);
    assert.equal(log[0]?.text, "goal 5");
  });

  it("starts empty from a missing or damaged file", () => {
    const { dir } = fileOf();
    stores.push(dir);
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    const nested = path.join(dir, "sub", "goals.json");
    fs.writeFileSync(nested, "not json");
    const s = new GoalStore(nested);
    s.load();
    assert.equal(s.get("s1"), undefined);
    s.set("s1", "text"); // also creates the missing directory
    assert.deepEqual(JSON.parse(fs.readFileSync(nested, "utf8")).goals.s1, { text: "text", setAt: s.get("s1")?.setAt });
  });
});

describe("the /goal line", () => {
  it("reads a first word that is not an action as the goal text", () => {
    assert.deepEqual(goalAction(""), { action: "get", text: "" });
    assert.deepEqual(goalAction("  "), { action: "get", text: "" });
    assert.deepEqual(goalAction("fix the flaky build"), { action: "set", text: "fix the flaky build" });
    assert.deepEqual(goalAction("set done"), { action: "set", text: "done" });
    assert.deepEqual(goalAction("set"), { error: "no text given - /goal <text> sets one (/goal shows the current goal)" });
  });

  it("takes done, clear and get as the action only as the one whole word", () => {
    assert.deepEqual(goalAction("get"), { action: "get", text: "" });
    assert.deepEqual(goalAction("done"), { action: "done", text: "" });
    assert.deepEqual(goalAction("clear"), { action: "clear", text: "" });
    // trailing words make it a goal text, not the action (so "done with refactor" never marks anything done)
    assert.deepEqual(goalAction("done with refactor"), { action: "set", text: "done with refactor" });
    assert.deepEqual(goalAction("clear the cache before deploy"), { action: "set", text: "clear the cache before deploy" });
    assert.deepEqual(goalAction("got to get the build green"), { action: "set", text: "got to get the build green" });
  });

  it("says what happened, in the words of the daemon's answer", () => {
    const rec = { text: "fix the flaky build", setAt: 1 } as const;
    const done = { ...rec, state: "done" as const, stateAt: 2, stateBy: "user" as const };
    assert.equal(goalNote("get", rec), "goal: fix the flaky build");
    assert.equal(goalNote("get", { ...rec, state: "done", stateAt: 2, stateBy: "agent" }), "goal: fix the flaky build (done, by the agent)");
    assert.equal(goalNote("set", rec), "goal set: fix the flaky build");
    assert.equal(goalNote("done", done), "goal marked done: fix the flaky build");
    assert.equal(goalNote("done", null), "no goal to mark done");
    assert.equal(goalNote("get", null), "no goal - /goal <text> to set one");
    // clear's reply is the removed record, so the wording comes from the answer alone (no meta guess)
    assert.equal(goalNote("clear", done), "goal cleared");
    assert.equal(goalNote("clear", null), "no goal to clear");
  });

  it("is a command of both scopes, with its action words completed", async () => {
    assert.equal(parseCommandLine(SESSION_COMMANDS, "/goal done").kind, "run");
    assert.equal(parseCommandLine(SWITCHER_COMMANDS, "/goal fix the build").kind, "run");
    const spec = SWITCHER_COMMANDS.find((c) => c.name === "goal") as CommandSpec;
    assert.ok(spec, "the switcher lists /goal");
    const src = {} as unknown as CompletionSources; // the goal completer looks nothing up
    assert.deepEqual(await spec.complete?.("do", src), ["done"]);
    assert.deepEqual(await spec.complete?.("fix the build", src), []);
  });
});

describe("GoalStore: failed and needs help (tickets 355, 360)", () => {
  const store = (start = 100) => {
    const { dir, file } = fileOf();
    stores.push(dir);
    let now = start;
    const s = new GoalStore(file, () => now++);
    s.load();
    return { s, file };
  };

  it("marks failed with a reason, as an event that keeps the reason, and a summary that says failed", () => {
    const { s } = store();
    s.set("s1", "ship it");
    const rec = s.mark("s1", "failed", "agent", "the API was removed upstream");
    assert.deepEqual(rec, { text: "ship it", setAt: 100, state: "failed", stateAt: 101, stateBy: "agent", reason: "the API was removed upstream" });
    assert.deepEqual(s.history("s1").at(-1), { kind: "failed", text: "ship it", at: 101, by: "agent", reason: "the API was removed upstream" });
    assert.deepEqual(s.summary(), { s1: { text: "ship it", state: "failed", at: 101 } });
    assert.equal(goalNote("get", rec ?? null), "goal: ship it (failed, by the agent: the API was removed upstream)");
  });

  it("acknowledges needs help back to open with no event, and only while the stamp is the one the caller saw", () => {
    const { s } = store();
    s.set("s1", "fix the build");
    const asked = s.mark("s1", "needs-help", "agent", "which branch?");
    const seenAt = asked?.stateAt;
    const events = s.history("s1").length;
    assert.equal(s.acknowledge("s1", (seenAt ?? 0) - 1), undefined, "a stale stamp changes nothing");
    assert.equal(s.get("s1")?.state, "needs-help");
    const opened = s.acknowledge("s1", seenAt);
    assert.equal(opened?.state, "open");
    assert.equal(opened?.reason, undefined);
    assert.equal(s.history("s1").length, events, "no event: seeing the request is not a goal change");
    assert.notEqual(s.summary().s1?.at, seenAt, "but a new stamp, so the rows redraw");
    assert.equal(s.acknowledge("s1"), undefined, "an open goal has nothing to acknowledge");
  });

  it("gives every change of a goal its own stamp, even in one millisecond, so an ack of an older request cannot open a newer one (ticket 373)", () => {
    const { dir, file } = fileOf();
    stores.push(dir);
    const s = new GoalStore(file, () => 500);
    s.load();
    s.set("s1", "fix the build");
    const first = s.mark("s1", "needs-help", "agent", "which branch?")?.stateAt;
    const second = s.mark("s1", "needs-help", "agent", "which remote?")?.stateAt;
    assert.ok(first !== undefined && second !== undefined && second > first, "the second mark is stamped past the first");
    assert.equal(s.acknowledge("s1", first), undefined, "the ack of the older request leaves the newer one standing");
    assert.equal(s.get("s1")?.state, "needs-help");
    assert.equal(s.acknowledge("s1", second)?.state, "open");
  });

  it("marking the same state with the same reason again changes nothing", () => {
    const { s } = store();
    s.set("s1", "g");
    s.mark("s1", "needs-help", "agent", "a");
    const at = s.get("s1")?.stateAt;
    s.mark("s1", "needs-help", "agent", "a");
    assert.equal(s.get("s1")?.stateAt, at);
    s.mark("s1", "needs-help", "agent", "b");
    assert.notEqual(s.get("s1")?.stateAt, at, "a new reason is a new request");
  });

  it("a fork of a goal that needs help starts open; done and failed copy as they are", () => {
    const { s } = store();
    s.set("a", "g");
    s.mark("a", "needs-help", "agent", "which branch?");
    s.copy("a", "fork");
    assert.equal(s.get("fork")?.state, "open");
    assert.equal(s.get("fork")?.reason, undefined);
    s.mark("a", "failed", "agent", "gone");
    s.copy("a", "fork2");
    assert.equal(s.get("fork2")?.state, "failed");
  });

  it("reads an old goals.json (done: true) as done, and keeps the new event kinds across a restart", () => {
    const { file } = store();
    fs.writeFileSync(
      file,
      JSON.stringify({
        goals: { old: { text: "legacy", setAt: 1, done: true, doneAt: 2, doneBy: "agent" } },
        log: { old: [{ kind: "needs-help", text: "legacy", at: 1, by: "agent", reason: "r" }, { kind: "failed", text: "legacy", at: 2, by: "agent", reason: "r" }, { kind: "bogus", text: "x", at: 3 }] },
      }),
    );
    const s = new GoalStore(file);
    s.load();
    assert.deepEqual(s.get("old"), { text: "legacy", setAt: 1, state: "done", stateAt: 2, stateBy: "agent" });
    assert.deepEqual(s.history("old").map((e) => e.kind), ["needs-help", "failed"]);
  });

  it("parses /goal failed as the user's mark, and a longer line as goal text", () => {
    assert.deepEqual(goalAction("failed"), { action: "failed", text: "" });
    assert.deepEqual(goalAction("failed to build"), { action: "set", text: "failed to build" });
  });
});
