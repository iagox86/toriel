import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_IDLE_MS, DEFAULT_SUBAGENT_LIMITS, noticeBreach, subagentLimitsFrom, watchdogBreach } from "../src/subagents.ts";
import { type Client, type Harness, type Msg, startDaemon, until } from "./helpers.ts";

describe("watchdogBreach", () => {
  const base = { now: 100_000, startedAt: 0, lastEventAt: 90_000, background: false, idleMs: 0, maxMs: 0 };

  it("is off at 0, and fires on the idle gap alone", () => {
    assert.equal(watchdogBreach(base), undefined);
    assert.equal(watchdogBreach({ ...base, idleMs: 20_000 }), undefined);
    assert.match(watchdogBreach({ ...base, idleMs: 10_000 }) ?? "", /produced nothing for 10 s/);
    assert.match(watchdogBreach({ ...base, idleMs: 120_000, lastEventAt: -30_000 }) ?? "", /produced nothing for 2 min/);
  });

  it("caps the total time of a background run only", () => {
    assert.equal(watchdogBreach({ ...base, maxMs: 50_000 }), undefined, "a foreground caller can stop its own");
    assert.match(watchdogBreach({ ...base, maxMs: 60_000, background: true }) ?? "", /ran for 1 min, the time limit/);
    assert.equal(watchdogBreach({ ...base, maxMs: 200_000, background: true }), undefined);
  });

  it("defaults to a 15 minute idle limit and no total cap", () => {
    assert.equal(DEFAULT_SUBAGENT_LIMITS.idleMs, 15 * 60_000);
    assert.equal(DEFAULT_SUBAGENT_LIMITS.maxMs, 0);
  });
});

describe("noticeBreach", () => {
  const base = { now: 100_000, lastEventAt: 95_000, noticeMs: 10_000, idleMs: 20_000, handle: 3, noticed: false };

  it("says nothing while the run is inside the notice threshold", () => {
    assert.equal(noticeBreach(base), undefined);
    assert.equal(noticeBreach({ ...base, lastEventAt: 92_000 }), undefined, "8 s of silence is under a 10 s notice");
  });

  it("warns the parent once the silence reaches the threshold, and only once for that stretch", () => {
    assert.match(
      noticeBreach({ ...base, lastEventAt: 90_000 }) ?? "",
      /^Subagent #3 has been idle 10 s with no output - the watchdog stops it after 20 s of silence; consider toriel_agents stop #3\.$/,
    );
    assert.match(noticeBreach({ ...base, lastEventAt: 40_000 }) ?? "", /has been idle 1 min with no output/);
    assert.equal(noticeBreach({ ...base, lastEventAt: 40_000, noticed: true }), undefined, "the parent is not told twice about one stretch");
  });

  it("is off at 0, however long the silence", () => {
    assert.equal(noticeBreach({ ...base, noticeMs: 0, lastEventAt: 0 }), undefined);
  });

  it("notices at half the idle limit by default, and follows both settings", () => {
    assert.equal(DEFAULT_SUBAGENT_LIMITS.noticeMs, DEFAULT_IDLE_MS / 2);
    assert.equal(subagentLimitsFrom({}).noticeMs, DEFAULT_SUBAGENT_LIMITS.noticeMs);
    assert.equal(subagentLimitsFrom({ subagentIdleMinutes: 4 }).noticeMs, 120_000);
    assert.equal(subagentLimitsFrom({ subagentIdleMinutes: 1 }).noticeMs, 60_000, "never less than a minute");
    assert.equal(subagentLimitsFrom({ subagentIdleMinutes: 20, subagentIdleNoticeMinutes: 2 }).noticeMs, 120_000);
    assert.equal(subagentLimitsFrom({ subagentIdleNoticeMinutes: 0 }).noticeMs, 0, "0 turns the notice off");
    assert.equal(subagentLimitsFrom({ subagentIdleMinutes: 0 }).noticeMs, 0, "a run nothing stops is a run nothing warns about");
  });
});

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

const isSettled = (m: Msg) => m.type === "event" && m.event?.type === "agent_settled";

/** A session that has answered once, so it has a UUID to spawn from, and a project profile to spawn. */
async function parentSession(h: Harness): Promise<{ c: Client; uuid: string }> {
  const dir = path.join(h.dir, ".toriel", "agents");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "worker.md"), "---\nname: worker\ndescription: test agent worker\n---\nBe brief.\n");
  const c = await h.connect();
  const { sessionId } = await c.request({ type: "spawn", cwd: h.dir });
  await c.waitFor((m) => m.type === "history" && m.session === sessionId);
  await c.request({ type: "prompt", session: sessionId, message: "hi" });
  await c.waitFor(isSettled);
  for (let i = 0; i < 40; i++) {
    const uuid = c.sessions().find((s) => s.id === sessionId)?.sessionId as string | undefined;
    if (uuid) {
      return { c, uuid };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the session never reported an id");
}

const spawn = (c: Client, from: string, over: Msg = {}) => c.request({ type: "agent_spawn", from, agent: "worker", task: "look around", description: "look", ...over });

describe("daemon: subagent watchdog (ticket 159)", () => {
  it("stops a subagent that goes silent, keeps what it said, and tells the parent why", async () => {
    harness = await startDaemon({ TORIEL_SUBAGENT_IDLE_MS: "600" });
    const { c, uuid } = await parentSession(harness);
    const started = Date.now();
    const r = await spawn(c, uuid, { task: "[turns 2] [hang]" });
    assert.equal(r.state, "stopped");
    assert.match(r.text, /produced nothing for 1 s \(stuck in a tool call\?\)/);
    assert.match(r.text, /Partial result:\nstep 1/);
    assert.ok(Date.now() - started < 8000);
  });

  it("leaves a subagent alone while it keeps producing events", async () => {
    harness = await startDaemon({ TORIEL_SUBAGENT_IDLE_MS: "600" });
    const { c, uuid } = await parentSession(harness);
    const started = Date.now();
    const r = await spawn(c, uuid, { task: "[turns 40] steady" });
    assert.equal(r.state, "done", r.text);
    assert.ok(Date.now() - started > 900, "the run outlasted the idle limit");
  });

  it("warns the parent once about a subagent going quiet, before the watchdog stops it (ticket 431)", async () => {
    harness = await startDaemon({ TORIEL_SUBAGENT_IDLE_MS: "900", TORIEL_SUBAGENT_IDLE_NOTICE_MS: "300" });
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { task: "[hang]" });
    assert.equal(r.state, "stopped");
    const log = path.join(harness.dir, "daemon.log");
    await until(() => /has been idle/.test(fs.readFileSync(log, "utf8")));
    const text = fs.readFileSync(log, "utf8");
    assert.equal(text.match(/has been idle/g)?.length, 1, "one notice for the one silent stretch");
    assert.match(text, /subagent note for [0-9a-f-]+: Subagent #1 has been idle \d+ s with no output - the watchdog stops it after 1 s of silence; consider toriel_agents stop #1\./);
    assert.ok(text.indexOf("has been idle") < text.indexOf("stopped: it produced nothing"), "the notice goes out before the stop does");
  });

  it("caps a background subagent's total time, however busy it is", async () => {
    harness = await startDaemon({ TORIEL_SUBAGENT_IDLE_MS: "0", TORIEL_SUBAGENT_MAX_MS: "700" });
    const { c, uuid } = await parentSession(harness);
    await spawn(c, uuid, { task: "[turns 200] busy", background: true });
    const done = await c.request({ type: "agents_op", from: uuid, action: "wait", ref: "#1", timeoutMs: 8000 });
    assert.match(done.text, /ran for 1 s, the time limit for a background subagent/);
  });
});
