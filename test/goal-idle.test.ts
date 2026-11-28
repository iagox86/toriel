// The idle goal reminder (ticket 361): the pure arm/cancel rules and timers, then the daemon wiring against the fake pi.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { IdleTimers, idleReminderText, mayArm, settleStartsStretch } from "../src/goal-idle.ts";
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
