// The idle goal reminder (ticket 361): the pure arm/cancel rules and timers, then the daemon wiring against the fake pi.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { IDLE_REMINDER_HOURLY_CAP, IdleTimers, PROMPT_IN_FLIGHT_MS, idleReminderText, mayArm, settleStartsStretch, underHourlyCap } from "../src/goal-idle.ts";
import { GoalIdleReminders } from "../src/daemon-goal-idle.ts";
import type { DaemonContext } from "../src/daemon-context.ts";
import type { DaemonSession } from "../src/daemon-session.ts";
import { type Harness, type Msg, startDaemon, until } from "./helpers.ts";

/** IdleTimers on a hand-driven clock: `due()` runs the timers that would have gone off. */
function manual() {
  const pending = new Map<number, () => void>();
  let next = 1;
  const fired: number[] = [];
  const timers = new IdleTimers({
    delayMs: 1000,
    fire: (s) => fired.push(s),
    setTimer: (fn) => {
      const id = next++;
      pending.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (t) => pending.delete(t as unknown as number),
  });
  const due = () => {
    const fns = [...pending.values()];
    pending.clear();
    for (const fn of fns) {
      fn();
    }
  };
  return { timers, fired, due };
}

describe("idle goal reminder: the rules (ticket 361)", () => {
  it("arms only for a live, top-level, toriel-owned session with an open goal", () => {
    const ok = { live: true, subagent: false, external: false, goalOpen: true };
    assert.equal(mayArm(ok), true);
    assert.equal(mayArm({ ...ok, live: false }), false, "asleep or dead: never woken");
    assert.equal(mayArm({ ...ok, subagent: true }), false);
    assert.equal(mayArm({ ...ok, external: true }), false);
    assert.equal(mayArm({ ...ok, goalOpen: false }), false, "no goal, or done, failed or needing help");
  });

  it("only a run that ended on its own starts an idle stretch: not an abort, an error or a compaction", () => {
    const plain = { aborted: false, errored: false, compaction: false };
    assert.equal(settleStartsStretch(plain), true);
    assert.equal(settleStartsStretch({ ...plain, aborted: true }), false);
    assert.equal(settleStartsStretch({ ...plain, errored: true }), false);
    assert.equal(settleStartsStretch({ ...plain, compaction: true }), false, "a /compact on a quiet session starts nothing");
  });

  it("quotes the goal in a prompt that stands on its own and says it is not from the user", () => {
    const text = idleReminderText("fix the flaky build", 10);
    assert.match(text, /not the user/);
    assert.match(text, /idle for 10 minutes/);
    assert.match(text, /"fix the flaky build"/);
    assert.match(text, /needs_help/);
  });

  it("fires once per idle stretch: the reminder's own run does not re-arm it, a real run does", () => {
    const { timers, fired, due } = manual();
    assert.equal(timers.arm(1), true);
    assert.equal(timers.arm(1), false, "one timer at a time");
    due();
    assert.deepEqual(fired, [1]);
    timers.fired(1, true);
    timers.runStarted(1); // the reminder's own run
    assert.equal(timers.arm(1), false, "its settle cannot arm a second reminder");
    timers.runStarted(1); // a real prompt
    assert.equal(timers.arm(1), true, "fresh activity starts a new stretch");
  });

  it("a dropped fire also ends the stretch, and a goal change re-opens it", () => {
    const { timers, due, fired } = manual();
    timers.arm(2);
    due();
    timers.fired(2, false);
    assert.equal(timers.arm(2), false);
    timers.goalChanged(2);
    assert.equal(timers.arm(2), true);
    assert.deepEqual(fired, [2]);
  });

  it("a run start, a goal change and a stop cancel the timer", () => {
    const { timers, due, fired } = manual();
    timers.arm(3);
    timers.runStarted(3);
    timers.arm(4);
    timers.goalChanged(4);
    timers.arm(5);
    timers.forget(5);
    due();
    assert.deepEqual(fired, []);
    assert.equal(timers.armed(3) || timers.armed(4) || timers.armed(5), false);
  });

  it("delivers at most IDLE_REMINDER_HOURLY_CAP reminders in any hour across sessions (ticket 369)", () => {
    const hour = 60 * 60_000;
    const full = Array.from({ length: IDLE_REMINDER_HOURLY_CAP }, (_, i) => 1000 + i);
    assert.equal(underHourlyCap(full.slice(1), 2000), true);
    assert.equal(underHourlyCap(full, 2000), false);
    assert.equal(underHourlyCap(full, 1000 + hour), true, "the oldest has left the hour");
  });

  it("a new IdleTimers (a daemon restart) has nothing armed: nothing is read back", () => {
    const { timers } = manual();
    assert.equal(timers.armed(1), false);
  });
});

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

const isSettled = (m: Msg) => m.type === "event" && m.event?.type === "agent_settled";
const isReminder = (m: Msg) => m.type === "event" && m.event?.type === "message_end" && m.event.message?.customType === "toriel-idle-reminder";

describe("idle goal reminder: delivery guards (tickets 369, 371)", () => {
  /** A live, settled session with an open goal, in a context just big enough for the reminder service. */
  function rig(opts: { now: () => number; bridge?: boolean; fail?: boolean }) {
    const sent: string[] = [];
    const logs: string[] = [];
    const prompt = async (text: string) => {
      if (opts.fail) {
        throw new Error("the child is gone");
      }
      sent.push(text);
    };
    const s = { id: 1, sessionId: "u1", dead: false, streaming: false, compacting: false, pendingDialog: false, spawning: false, sessionBridge: opts.bridge, child: { prompt } } as unknown as DaemonSession;
    let detected = 0;
    let reminders: GoalIdleReminders | undefined;
    const ctx = {
      goals: { get: () => ({ text: "ship it", setAt: 1 }) },
      subagents: { isSubagent: () => false },
      presence: { has: () => false },
      registry: { get: () => s, all: () => [s] },
      bridges: { shouldWarnLegacy: () => false },
      children: {
        detectBridge: async (x: DaemonSession) => {
          detected++;
          // a prompt lands while the bridge is looked for (the window ticket 371 closes): its run starts as the daemon would
          reminders?.onRunStart(x);
          x.streaming = true;
          x.sessionBridge = false;
          return false;
        },
      },
    } as unknown as DaemonContext;
    reminders = new GoalIdleReminders(() => ctx, { delayMs: 5, parked: () => false, now: opts.now, log: (line) => logs.push(line) });
    /** Waits until the n-th fire is decided (delivered, dropped or failed). */
    const fires = (n: number) => until(() => logs.filter((l) => /goal reminder/.test(l)).length >= n);
    return { s, sent, logs, reminders, fires, detected: () => detected };
  }

  it("does not deliver into a prompt that was sent but whose run has not started", async () => {
    const { s, sent, reminders, fires } = rig({ now: () => 10_000, bridge: false });
    s.promptSentAt = Date.now();
    reminders.onSettled(s);
    await fires(1);
    assert.deepEqual(sent, [], "the prompt in flight counts as busy");
    s.promptSentAt = undefined;
    reminders.goalChanged("u1", "set");
    await fires(2);
    assert.equal(sent.length, 1, "with nothing in flight, the reminder goes");
  });

  it("no longer counts a prompt sent more than PROMPT_IN_FLIGHT_MS ago as in flight", async () => {
    const { s, sent, reminders, fires } = rig({ now: () => 10_000, bridge: false });
    s.promptSentAt = Date.now() - PROMPT_IN_FLIGHT_MS - 1;
    reminders.onSettled(s);
    await fires(1);
    assert.equal(sent.length, 1);
  });

  it("looks for the session bridge before the busy check, so a run that starts meanwhile is seen and may be reminded after", async () => {
    const { s, sent, reminders, fires, detected } = rig({ now: () => 10_000 });
    reminders.onSettled(s);
    await fires(1);
    assert.equal(detected(), 1);
    assert.deepEqual(sent, [], "the session turned busy during the await: dropped");
    s.streaming = false;
    reminders.onSettled(s);
    assert.equal(reminders.armed(1), true, "the run that started meanwhile began a new stretch, so its settle arms again");
    reminders.forget(s);
  });

  it("stops at the hourly cap, which counts every session's reminders", async () => {
    let now = 0;
    const { s, sent, reminders, fires } = rig({ now: () => now, bridge: false });
    for (let i = 0; i < IDLE_REMINDER_HOURLY_CAP + 1; i++) {
      now += 60_000;
      reminders.goalChanged("u1", "set");
      await fires(i + 1);
      s.promptSentAt = undefined;
    }
    assert.equal(sent.length, IDLE_REMINDER_HOURLY_CAP);
  });

  it("does not count a reminder whose delivery failed against the hourly cap", async () => {
    let now = 0;
    const { s, logs, reminders, fires } = rig({ now: () => now, bridge: false, fail: true });
    for (let i = 0; i < IDLE_REMINDER_HOURLY_CAP + 1; i++) {
      now += 60_000;
      reminders.goalChanged("u1", "set");
      await fires(i + 1);
      s.promptSentAt = undefined;
    }
    assert.equal(logs.filter((l) => /goal reminder failed/.test(l)).length, IDLE_REMINDER_HOURLY_CAP + 1);
    assert.equal(logs.some((l) => /hourly cap/.test(l)), false);
  });
});

async function liveSession(h: Harness) {
  const c = await h.connect();
  const { sessionId } = await c.request({ type: "spawn", cwd: h.dir });
  await c.request({ type: "prompt", session: sessionId, message: "hi" });
  await c.waitFor(isSettled);
  let uuid: string | undefined;
  for (let i = 0; i < 80 && !uuid; i++) {
    uuid = c.sessions().find((x) => x.id === sessionId)?.sessionId;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(uuid);
  return { c, session: sessionId as number, uuid: uuid as string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("daemon: idle goal reminder (ticket 361)", () => {
  it("reminds a live, settled session of its open goal once, as its own message type, and again only after real activity", async () => {
    harness = await startDaemon({ FAKE_PI_BRIDGE: "1", TORIEL_GOAL_IDLE_MS: "300" });
    const { c, session, uuid } = await liveSession(harness);
    await c.request({ type: "goal", action: "set", sessionId: uuid, text: "fix the flaky build" });
    const first = await c.waitFor(isReminder, 5000);
    assert.equal(first.session, session);
    assert.match(first.event.message.content, /"fix the flaky build"/);
    assert.equal(first.event.message.details.label, "goal reminder after 1m idle");
    await c.waitFor(isSettled);
    await sleep(900);
    assert.equal(c.messages.filter(isReminder).length, 1, "the reminder's own run does not buy another");
    await c.request({ type: "prompt", session, message: "carry on" });
    await until(() => c.messages.filter(isReminder).length === 2, 5000);
  });

  it("a goal marked done, failed or cleared before the timer goes off cancels it", async () => {
    harness = await startDaemon({ FAKE_PI_BRIDGE: "1", TORIEL_GOAL_IDLE_MS: "400" });
    const { c, uuid } = await liveSession(harness);
    await c.request({ type: "goal", action: "set", sessionId: uuid, text: "ship it" });
    await c.request({ type: "goal", action: "done", by: "agent", sessionId: uuid });
    await sleep(900);
    assert.equal(c.messages.filter(isReminder).length, 0);
  });

  it("a session with no live child is never woken: a goal set on a stopped session arms nothing", async () => {
    harness = await startDaemon({ FAKE_PI_BRIDGE: "1", TORIEL_GOAL_IDLE_MS: "300" });
    const { c, session, uuid } = await liveSession(harness);
    await c.request({ type: "deactivate", session });
    await c.request({ type: "goal", action: "set", sessionId: uuid, text: "ship it" });
    await sleep(900);
    assert.equal(c.messages.filter(isReminder).length, 0);
    assert.equal(c.sessions().find((x) => x.id === session)?.active, false, "still asleep");
  });

  it("an acknowledged needs-help goal does not buy the agent a wake-up", async () => {
    harness = await startDaemon({ FAKE_PI_BRIDGE: "1", TORIEL_GOAL_IDLE_MS: "300" });
    const { c, uuid } = await liveSession(harness);
    await c.request({ type: "goal", action: "set", sessionId: uuid, text: "fix the build" });
    await c.request({ type: "goal", action: "needs_help", by: "agent", sessionId: uuid, reason: "which branch?" });
    const asked = await c.request({ type: "goal", action: "get", sessionId: uuid });
    await c.request({ type: "goal", action: "ack", sessionId: uuid, at: asked.stateAt });
    await sleep(900);
    assert.equal(c.messages.filter(isReminder).length, 0);
  });
});
