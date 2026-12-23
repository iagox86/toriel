import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { Schedule } from "../src/scheduler.ts";
import { AWAKE_BEFORE_FIRE_MS, DEFAULT_DIALOG_GRACE_MS, dialogGraceMs, dialogHoldsAwake, dialogWaitedPastGrace, needsAwake, parentReleasedByGracedChildren, type SpawnFn, SleepInhibitor, type SubagentWait } from "../src/sleep-inhibit.ts";

const NOW = 1_000_000_000_000;
const idle = { streaming: false, compacting: false };
const sched = (over: Partial<Schedule>): Schedule => ({
  id: 1,
  session: "s",
  prompt: "p",
  trigger: { kind: "every", ms: 60_000, anchor: 0 },
  fired: 0,
  createdAt: 0,
  expiresAt: null,
  catchup: "once",
  by: "user",
  state: "active",
  nextFire: NOW + 3_600_000,
  ...over,
});

describe("needsAwake", () => {
  it("is false for an idle fleet with nothing due soon", () => {
    assert.equal(needsAwake([idle], [sched({})], NOW), false);
    assert.equal(needsAwake([], [], NOW), false);
  });

  it("is true while any session is working or compacting", () => {
    assert.equal(needsAwake([idle, { streaming: true, compacting: false }], [], NOW), true);
    assert.equal(needsAwake([{ streaming: false, compacting: true }], [], NOW), true);
  });

  it("holds for a streaming session whose dialog is still inside the grace, and stops holding once it has waited past it", () => {
    const grace = 60_000;
    const waiting = (at: number) => ({ streaming: true, compacting: false, pendingDialog: true, dialogAt: at });
    assert.equal(needsAwake([waiting(NOW - grace + 1000)], [], NOW, grace), true, "a young dialog keeps the machine awake");
    assert.equal(needsAwake([waiting(NOW - grace)], [], NOW, grace), false, "one past the grace no longer does, on its own");
    assert.equal(needsAwake([idle, waiting(NOW - grace - 60_000)], [sched({ nextFire: NOW + AWAKE_BEFORE_FIRE_MS - 1000 })], NOW, grace), true, "a schedule due soon still does");
    assert.equal(needsAwake([{ streaming: true, compacting: false }, waiting(NOW - grace - 60_000)], [], NOW, grace), true, "another session still working does");
    assert.equal(needsAwake([waiting(NOW - 5000)], [], NOW), true, "the default grace is half an hour");
    assert.equal(needsAwake([waiting(NOW - DEFAULT_DIALOG_GRACE_MS - 1000)], [], NOW), false);
  });

  it("holds for a pending dialog of unknown age, and not for one on a session that is not streaming", () => {
    assert.equal(needsAwake([{ streaming: true, compacting: false, pendingDialog: true }], [], NOW, 60_000), true, "no dialog age means keep holding");
    assert.equal(needsAwake([{ streaming: false, compacting: false, pendingDialog: true }], [], NOW, 60_000), false);
    assert.equal(needsAwake([{ streaming: false, compacting: true, pendingDialog: true }], [], NOW, 60_000), true, "a compaction always holds");
  });

  it("says which dialog holds the machine awake, and which has outstayed its grace", () => {
    const waiting = (over: { streaming?: boolean; at?: number } = {}) => ({ streaming: over.streaming ?? true, compacting: false, pendingDialog: true, dialogAt: over.at });
    assert.equal(dialogHoldsAwake([waiting({ at: NOW - 1000 })], NOW, 60_000), true);
    assert.equal(dialogHoldsAwake([waiting({ at: NOW - 60_000 })], NOW, 60_000), false);
    assert.equal(dialogHoldsAwake([waiting({})], NOW, 60_000), true, "unknown age holds");
    assert.equal(dialogHoldsAwake([waiting({ streaming: false, at: NOW - 1000 })], NOW, 60_000), false);
    assert.equal(dialogHoldsAwake([waiting({ at: NOW - 1000 })], NOW), true, "the default grace");
    assert.equal(dialogWaitedPastGrace([waiting({ at: NOW - 60_000 })], NOW, 60_000), true);
    assert.equal(dialogWaitedPastGrace([waiting({ at: NOW - 1000 })], NOW, 60_000), false);
    assert.equal(dialogWaitedPastGrace([waiting({ at: NOW - 60_000 })], NOW), false, "inside the default half-hour grace");
    assert.equal(dialogWaitedPastGrace([], NOW, 60_000), false);
  });

  it("reads the sleepDialogGrace setting, falling back to the default grace", () => {
    assert.equal(dialogGraceMs("10m"), 600_000);
    assert.equal(dialogGraceMs(undefined), DEFAULT_DIALOG_GRACE_MS);
    assert.equal(dialogGraceMs("soon"), DEFAULT_DIALOG_GRACE_MS, "a value the settings layer already refused is theirs to report");
  });

  it("an overdue schedule its graced session holds back stops holding; other sessions' overdue fires keep holding", () => {
    const stuck = { sessionId: "s1", id: 1, streaming: true, compacting: false, pendingDialog: true, dialogAt: NOW - 120_000 };
    assert.equal(needsAwake([stuck], [sched({ session: "s1", nextFire: NOW - 5000 })], NOW, 60_000), false, "the graced session's overdue fire may sleep");
    assert.equal(needsAwake([stuck], [sched({ session: "s1", nextFire: NOW + 1000 })], NOW, 60_000), true, "a fire due soon still holds");
    assert.equal(needsAwake([{ ...stuck, dialogAt: NOW - 1000 }], [sched({ session: "s1", nextFire: NOW - 5000 })], NOW, 60_000), true, "a young dialog keeps the overdue fire held too");
    assert.equal(needsAwake([{ ...stuck, compacting: true }], [sched({ session: "s1", nextFire: NOW - 5000 })], NOW, 60_000), true, "a compaction always holds");
    assert.equal(needsAwake([stuck], [sched({ session: "s2", nextFire: NOW - 5000 })], NOW, 60_000), true, "another session's overdue fire holds as before");
    assert.equal(needsAwake([], [sched({ session: "s1", nextFire: NOW - 5000 })], NOW, 60_000), true, "a schedule whose session is not live holds as before");
    assert.equal(needsAwake([stuck], [sched({ session: "s1", nextFire: NOW - 5000, state: "paused" })], NOW, 60_000), false, "a paused schedule never holds");
  });

  it("a session that only streams for its foreground subagents stops holding once those children are stuck past the grace", () => {
    const parent = { sessionId: "p", id: 9, streaming: true, compacting: false };
    const stuck = { sessionId: "c", id: 2, streaming: true, compacting: false, pendingDialog: true, dialogAt: NOW - 120_000 };
    const wait = (over: Partial<SubagentWait> = {}): SubagentWait => ({ parent: "p", session: 2, background: false, state: "running", ...over });
    assert.equal(needsAwake([parent, stuck], [], NOW, 60_000, [wait({})]), false, "nothing else to wait for: the parent lets go with its child");
    assert.equal(needsAwake([parent, { ...stuck, dialogAt: NOW - 1000 }], [], NOW, 60_000, [wait({})]), true, "a young child keeps the parent");
    assert.equal(needsAwake([parent, stuck], [], NOW, 60_000, [wait({}), wait({ session: 3 })]), true, "a second, open foreground wait keeps it");
    assert.equal(needsAwake([parent, stuck], [], NOW, 60_000, [wait({}), { parent: "p", background: false, state: "queued" }]), true, "a queued spawn keeps it");
    assert.equal(needsAwake([parent, stuck], [], NOW, 60_000, [wait({ background: true })]), true, "a background wait keeps it");
    assert.equal(needsAwake([parent], [], NOW, 60_000, [wait({})]), true, "a child missing from the registry keeps it (defensive)");
    assert.equal(needsAwake([parent, stuck], [], NOW, 60_000, []), true, "with no waits recorded the streaming alone holds");
    assert.equal(needsAwake([{ ...parent, pendingDialog: true, dialogAt: NOW - 120_000 }, stuck], [], NOW, 60_000, [wait({})]), false, "a parent stuck itself plus a graced child also lets go");
    const healthyBg = { sessionId: "c2", id: 4, streaming: true, compacting: false };
    assert.equal(parentReleasedByGracedChildren(parent, [parent, healthyBg, stuck], [wait({}), wait({ session: 4, background: true })], NOW, 60_000), true, "a background child does not stop the parent releasing");
    assert.equal(needsAwake([parent, stuck, healthyBg], [], NOW, 60_000, [wait({}), wait({ session: 4, background: true })]), true, "the background child's own turn holds");
    assert.equal(needsAwake([parent, stuck], [sched({ session: "p", nextFire: NOW - 5000 })], NOW, 60_000, [wait({})]), false, "an overdue fire on a graced-out parent may sleep");
    assert.equal(needsAwake([parent, { ...stuck, dialogAt: NOW - 1000 }], [sched({ session: "p", nextFire: NOW - 5000 })], NOW, 60_000, [wait({})]), true, "the young child's own dialog holds the overdue fire back at that point too");
  });

  it("is true when an active schedule is due within half an hour, but not for a paused one or a far one", () => {
    assert.equal(needsAwake([idle], [sched({ nextFire: NOW + AWAKE_BEFORE_FIRE_MS - 1000 })], NOW), true);
    assert.equal(needsAwake([idle], [sched({ nextFire: NOW + AWAKE_BEFORE_FIRE_MS + 1000 })], NOW), false);
    assert.equal(needsAwake([idle], [sched({ nextFire: NOW + 1000, state: "paused" })], NOW), false);
    assert.equal(needsAwake([idle], [sched({ nextFire: NOW - 5000 })], NOW), true, "overdue still counts");
  });
});

class FakeChild extends EventEmitter {
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function setup(opts: { platform?: NodeJS.Platform } = {}) {
  const spawned: Array<{ cmd: string; args: string[]; child: FakeChild }> = [];
  const logs: string[] = [];
  let t = NOW;
  const spawn: SpawnFn = (cmd, args) => {
    const child = new FakeChild();
    spawned.push({ cmd, args, child });
    return child as never;
  };
  const inhibitor = new SleepInhibitor({ spawn, log: (m) => void logs.push(m), ownerPid: 4242, platform: opts.platform ?? "linux", now: () => t });
  return { inhibitor, spawned, logs, tick: (ms: number) => {
      t += ms;
    },
  };
}

describe("SleepInhibitor", () => {
  it("takes one inhibitor lock when work starts, however often it is told, and drops it when work ends", () => {
    const { inhibitor, spawned, logs } = setup();
    inhibitor.update(true);
    inhibitor.update(true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]?.cmd, "systemd-inhibit");
    assert.ok(spawned[0]?.args.includes("--what=idle:sleep"));
    assert.ok(spawned[0]?.args.includes("--mode=block"));
    assert.equal(inhibitor.held, true);
    inhibitor.update(false);
    assert.equal(spawned[0]?.child.killed, true);
    assert.equal(inhibitor.held, false);
    assert.equal(logs.length, 2);
    inhibitor.update(false);
    assert.equal(spawned.length, 1);
  });

  it("says what let go when the lock is released, and defaults to nothing running", () => {
    const { inhibitor, logs } = setup();
    inhibitor.update(true);
    inhibitor.update(false);
    assert.equal(logs.at(-1), "sleep allowed again (nothing is running or due soon)");
    inhibitor.update(true);
    inhibitor.update(false, "a dialog has waited past the sleepDialogGrace window");
    assert.equal(logs.at(-1), "sleep allowed again (a dialog has waited past the sleepDialogGrace window)");
  });

  it("makes the lock end by itself when the daemon's pid disappears", () => {
    const { inhibitor, spawned } = setup();
    inhibitor.update(true);
    assert.match(spawned[0]?.args.at(-1) ?? "", /kill -0 4242/);
  });

  it("takes the lock again for later work", () => {
    const { inhibitor, spawned, tick } = setup();
    inhibitor.update(true);
    inhibitor.update(false);
    tick(60_000);
    inhibitor.update(true);
    assert.equal(spawned.length, 2);
  });

  it("restarts the lock if its process died after running a while", () => {
    const { inhibitor, spawned, tick } = setup();
    inhibitor.update(true);
    tick(60_000);
    spawned[0]?.child.emit("exit", 0);
    assert.equal(inhibitor.held, false);
    inhibitor.update(true);
    assert.equal(spawned.length, 2);
  });

  it("gives up with one log line when systemd-inhibit is missing or exits straight away", () => {
    const missing = setup();
    missing.inhibitor.update(true);
    missing.spawned[0]?.child.emit("error", new Error("spawn systemd-inhibit ENOENT"));
    missing.inhibitor.update(true);
    assert.equal(missing.spawned.length, 1);
    assert.equal(missing.logs.filter((l) => l.includes("cannot inhibit sleep")).length, 1);
    assert.match(missing.logs.join("\n"), /preventSleep/);

    const quick = setup();
    quick.inhibitor.update(true);
    quick.spawned[0]?.child.emit("exit", 1);
    quick.inhibitor.update(true);
    assert.equal(quick.spawned.length, 1);
  });

  it("does nothing off Linux, and nothing after stop", () => {
    const mac = setup({ platform: "darwin" });
    mac.inhibitor.update(true);
    assert.equal(mac.spawned.length, 0);
    const { inhibitor, spawned } = setup();
    inhibitor.update(true);
    inhibitor.stop();
    assert.equal(spawned[0]?.child.killed, true);
    inhibitor.update(true);
    assert.equal(spawned.length, 1);
  });
});
