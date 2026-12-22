import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { type Client, type Harness, type Msg, startDaemon } from "./helpers.ts";

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

const isSettled = (m: Msg) => m.type === "event" && m.event?.type === "agent_settled";

/** Project agent profiles for the temp project the sessions run in; the verify ones go to the user's directory, since a project profile may not carry a gate (ticket 432). */
function writeAgents(h: Harness): void {
  const dir = path.join(h.dir, ".toriel", "agents");
  fs.mkdirSync(dir, { recursive: true });
  const agent = (name: string, extra = "") => fs.writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\ndescription: test agent ${name}\n${extra}---\nBe brief.\n`);
  agent("worker");
  agent("tiny", "budget: 25\n");
  agent("short", "maxTurns: 3\n");
  agent("ten", "maxTurns: 10\n");
  agent("ghostmodel", "model: fake/ghost\n");
  agent("goodmodel", "model: fake/fake-big\n");
  agent("lister", "tools: read, grep\n");
  agent("tasker", "tools: read, todo_write\n");
  const user = path.join(h.dir, "config", "toriel", "agents");
  fs.mkdirSync(user, { recursive: true });
  const userAgent = (name: string, extra = "") => fs.writeFileSync(path.join(user, `${name}.md`), `---\nname: ${name}\ndescription: test agent ${name}\n${extra}---\nBe brief.\n`);
  userAgent("echo-verify", "verify: echo verify-ran\n");
  userAgent("fail-verify", "verify: exit 3\n");
  userAgent("sleepy-verify", "verify: touch gate-marker; sleep 2\n");
  userAgent("launch-verify", "verify: sleep 5\n");
}

/** A session that has answered once, so it has a UUID to spawn from. */
async function parentSession(h: Harness): Promise<{ c: Client; session: number; uuid: string }> {
  writeAgents(h);
  const c = await h.connect();
  const { sessionId } = await c.request({ type: "spawn", cwd: h.dir });
  await c.waitFor((m) => m.type === "history" && m.session === sessionId);
  await c.request({ type: "prompt", session: sessionId, message: "hi" });
  await c.waitFor(isSettled);
  for (let i = 0; i < 40; i++) {
    const uuid = c.sessions().find((s) => s.id === sessionId)?.sessionId as string | undefined;
    if (uuid) {
      return { c, session: sessionId, uuid };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the session never reported an id");
}

/** Pids of every fake pi the daemon has started in this harness (each writes its own to <session file>.env.json). */
const pids = (h: Harness): number[] =>
  fs
    .readdirSync(h.sessionsDir)
    .filter((f) => f.endsWith(".env.json"))
    .map((f) => (JSON.parse(fs.readFileSync(path.join(h.sessionsDir, f), "utf8")) as { pid: number }).pid);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  for (let waited = 0; !cond() && waited < ms; waited += 25) {
    await new Promise((r) => setTimeout(r, 25));
  }
};

const untilAsync = async (cond: () => Promise<boolean>, ms = 5000): Promise<void> => {
  for (let waited = 0; waited < ms; waited += 50) {
    if (await cond()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the condition never held");
};
const listText = async (c: Client, from: string): Promise<string> => (await c.request({ type: "agents_op", from, action: "list" })).text as string;

const spawn = (c: Client, from: string, over: Msg = {}) => c.request({ type: "agent_spawn", from, agent: "worker", task: "look around", description: "look", ...over });
const lineage = (h: Harness): Msg => JSON.parse(fs.readFileSync(path.join(h.dir, "data", "toriel", "lineage.json"), "utf8"));

/** The --tools value of every child the daemon has started, by the profile it ran (the fake pi writes its argv next to the session file). */
const toolsLists = (h: Harness): string[] =>
  fs
    .readdirSync(h.sessionsDir)
    .filter((f) => f.endsWith(".argv.json"))
    .flatMap((f) => {
      const argv = JSON.parse(fs.readFileSync(path.join(h.sessionsDir, f), "utf8")) as string[];
      return argv.flatMap((a, i) => (a === "--tools" ? [argv[i + 1] as string] : []));
    });

describe("daemon: subagents", () => {
  it("runs a profile's verify gate after the subagent settles and puts the outcome in the parent's result (ticket 432)", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const ok = await spawn(c, uuid, { agent: "echo-verify", task: "check" });
    assert.equal(ok.state, "done");
    assert.match(ok.text, /echo: check/);
    assert.match(ok.text, /^verify: PASS \(exit 0, \d+s\)/m);
    assert.match(ok.text, /verify-ran/);
    const bad = await spawn(c, uuid, { agent: "fail-verify", task: "check" });
    assert.equal(bad.state, "done");
    assert.match(bad.text, /^verify: FAIL \(exit 3, \d+s\)/m);
    const plain = await spawn(c, uuid, { task: "check" });
    assert.equal(plain.state, "done");
    assert.doesNotMatch(plain.text, /verify/, "a profile without verify gets no gate block");
  });

  it("delivers a background subagent's verify outcome in the parent's result message (ticket 432)", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { agent: "echo-verify", task: "check", background: true });
    assert.equal(r.state, "running");
    const got = await c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && JSON.stringify(m.event.message).includes("Subagent #1 (echo-verify: look) finished"));
    const text = JSON.stringify(got.event.message);
    assert.match(text, /verify: PASS \(exit 0, \d+s\)/);
    assert.match(text, /verify-ran/);
  });

  it("answers a stop that arrived during the verify gate with the outcome still in the result (ticket 432)", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    // foreground and not awaited: the call stays open until the gate itself (touched marker, sleep 2) has run
    const pending = spawn(c, uuid, { agent: "sleepy-verify", task: "check" });
    const marker = path.join(harness.dir, "gate-marker");
    await until(() => fs.existsSync(marker), 8000);
    const stopped = await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
    const done = await pending;
    assert.equal(stopped.state, "stopped");
    assert.match(done.text, /Subagent #1 stopped by its parent\./);
    assert.match(done.text, /^verify: PASS \(exit 0, \d+s\)$/m, "the gate outcome rides the answered text whatever the stop did");
  });

  it("honors a stop that lands while the subagent is still launching, gate and all (ticket 432)", async () => {
    // the fake pi takes 1.5 s to reach its first answer, so the stop below arrives while children.start is still
    // waiting; the gate (sleep 5) then keeps the record "running" past the launch, which is exactly the window the
    // launch's stop check must see - the record may not read as quietly ended there and take the prompt anyway
    harness = await startDaemon({ FAKE_PI_STARTUP_MS: "1500" });
    const h = harness;
    const { c, uuid } = await parentSession(harness);
    const plain = () => fs.readdirSync(h.sessionsDir).filter((f) => f.endsWith(".jsonl"));
    const before = plain();
    const spawning = spawn(c, uuid, { agent: "launch-verify", task: "count the files" });
    const b = await h.connect();
    let listed = "";
    await untilAsync(async () => {
      listed = ((await b.request({ type: "agents_op", from: uuid, action: "list" })).text as string) ?? "";
      return listed.includes("#1");
    }, 4000);
    const stopped = await b.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
    assert.equal(stopped.state, "stopped");
    // the stop's own reply answers only when its gate settles, so the awaited foreground call marks the end
    const done = await spawning;
    assert.equal(done.state, "stopped");
    assert.match(done.text, /\(the subagent produced no text\)/, "the stopped child was never prompted");
    assert.doesNotMatch(done.text, /echo/);
    assert.match(done.text, /^verify: PASS \(exit 0, \d+s\)$/m, "the gate ran even for a record stopped in the launch");
    assert.deepEqual(plain(), before, "the stopped child never wrote a session file");
    const lineagePath = path.join(h.dir, "data", "toriel", "lineage.json");
    const subs = fs.existsSync(lineagePath) ? Object.values(JSON.parse(fs.readFileSync(lineagePath, "utf8")) as Record<string, { kind?: string }>).filter((e) => e.kind === "subagent") : [];
    assert.deepEqual(subs, [], "a record stopped in the launch never gained a lineage entry");
  });

  it("gives a subagent only the tools its profile lists, while a session the user drives on a profile also gets the task list and plan mode (ticket 232)", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    await spawn(c, uuid, { agent: "lister", task: "look" });
    await spawn(c, uuid, { agent: "tasker", task: "look" });
    const sub = toolsLists(harness).filter((t) => t.startsWith("read,"));
    assert.deepEqual(sub.sort(), ["read,grep", "read,todo_write"], "no plan tools and no task list unless the profile names them");
    const driven = await c.request({ type: "spawn", cwd: harness.dir, agent: "lister" });
    await c.waitFor((m) => m.type === "history" && m.session === driven.sessionId);
    assert.ok(toolsLists(harness).includes("read,grep,todo_write,enter_plan_mode,exit_plan_mode,toriel_goal"), toolsLists(harness).join(" | "));
  });

  it("runs a foreground subagent to its final text, nests it under the parent and parks its session", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { task: "count the files" });
    assert.equal(r.state, "done");
    assert.equal(r.text, "echo: count the files");
    const entries = Object.values(lineage(harness)).filter((e) => e.kind === "subagent");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].parent.id, uuid);
    assert.match(entries[0].parent.name ?? "", /.*/);
    const listed = await c.request({ type: "agents_op", from: uuid, action: "list" });
    assert.match(listed.text, /^#1 worker: look \[done, 1 turn\(s\)/);
    const child = c.sessions().find((s) => s.sessionName?.startsWith("worker: look"));
    assert.ok(child, "the subagent is a session with a readable name");
    assert.equal(child.active, false);
  });

  it("runs several foreground calls in parallel and answers each with its own result", async () => {
    harness = await startDaemon({ FAKE_PI_RUN_MS: "300" });
    const { c, uuid } = await parentSession(harness);
    const started = Date.now();
    const [a, b] = await Promise.all([spawn(c, uuid, { task: "one" }), spawn(c, uuid, { task: "two" })]);
    assert.deepEqual([a.text, b.text], ["echo: one", "echo: two"]);
    assert.ok(Date.now() - started < 3000);
  });

  it("makes a fourth concurrent spawn wait for a free slot instead of refusing it, and still refuses a nested spawn (ticket 341)", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    for (const n of [1, 2, 3]) {
      await spawn(c, uuid, { task: `[hang] ${n}`, background: true });
    }
    const fourth = await spawn(c, uuid, { task: "[hang] 4", background: true });
    assert.equal(fourth.state, "waiting", "a background call answers at once while its spawn waits (ticket 353)");
    assert.match(fourth.text, /waits for one as #q1; it starts by itself when a running subagent ends/);
    assert.doesNotMatch(await listText(c, uuid), /^#4/m, "the fourth spawn waits while three run");
    const childId = Object.entries(lineage(harness)).find(([, e]) => e.kind === "subagent")?.[0] as string;
    await assert.rejects(spawn(c, childId), /may not start subagents/);
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
    await untilAsync(async () => /^#4 worker: look \[running/m.test(await listText(c, uuid)));
    for (const ref of ["#2", "#3", "#4"]) {
      await c.request({ type: "agents_op", from: uuid, action: "stop", ref });
    }
  });

  it("serves waiting spawns first come first served, and drops a foreground one whose caller went away (ticket 341)", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    for (const n of [1, 2, 3]) {
      await spawn(c, uuid, { task: `[hang] ${n}`, background: true });
    }
    // a second client's foreground call waits first, then goes away; the next in line must get the slot, and the gone one never starts
    const gone = await harness.connect();
    void spawn(gone, uuid, { task: "[hang] gone", description: "gone" }).catch(() => undefined);
    await until(() => c.sessions().some((s) => s.spawnsQueued === 1));
    assert.equal((await spawn(c, uuid, { task: "[hang] a", description: "a", background: true })).state, "waiting");
    assert.equal((await spawn(c, uuid, { task: "[hang] b", description: "b", background: true })).state, "waiting");
    gone.close();
    await until(() => c.sessions().some((s) => s.spawnsQueued === 2));
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
    await untilAsync(async () => /^#4 worker: a \[running/m.test(await listText(c, uuid)));
    assert.match(await listText(c, uuid), /^#q\d+ \(waiting\) worker: b /m, "only one slot freed, and it went to the oldest spawn still waiting");
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#2" });
    await untilAsync(async () => /^#5 worker: b \[running/m.test(await listText(c, uuid)));
    assert.doesNotMatch(await listText(c, uuid), /gone/, "the spawn whose caller left never started");
    for (const ref of ["#3", "#4", "#5"]) {
      await c.request({ type: "agents_op", from: uuid, action: "stop", ref });
    }
  });

  it("shows spawns waiting for a slot on the parent's row and in its toriel_agents list, until they start or their caller goes away (ticket 345)", async () => {
    harness = await startDaemon();
    const { c, uuid, session } = await parentSession(harness);
    for (const n of [1, 2, 3]) {
      await spawn(c, uuid, { task: `[hang] ${n}`, background: true });
    }
    const queued = (): unknown => c.sessions().find((s) => s.id === session)?.spawnsQueued;
    assert.equal(queued(), undefined, "nothing waits while slots are free");
    const gone = await harness.connect();
    void spawn(gone, uuid, { task: "[hang] gone", description: "gone" }).catch(() => undefined);
    await until(() => queued() === 1);
    const kept = spawn(c, uuid, { task: "[hang] kept", description: "kept", background: true });
    await until(() => queued() === 2);
    assert.equal(queued(), 2, "the parent's meta counts both waiting spawns");
    const listed = await c.request({ type: "agents_op", from: uuid, action: "list" });
    assert.match(listed.text, /^#q1 \(waiting\) worker: gone \[waiting for a free slot, 1 in line, \d+s; it starts when a running subagent ends; stop #q1 cancels it\]$/m);
    assert.match(listed.text, /^#q2 \(waiting\) worker: kept \[waiting for a free slot, 2 in line/m);
    assert.match(listed.text, /^#1 worker: look \[running/m, "the running ones are listed as before");
    gone.close();
    await until(() => queued() === 1);
    assert.equal(queued(), 1, "a dropped spawn leaves the row");
    assert.doesNotMatch((await c.request({ type: "agents_op", from: uuid, action: "list" })).text, /gone/);
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
    await kept;
    await until(() => queued() === undefined);
    assert.equal(queued(), undefined, "a started spawn leaves the row: it is a session now");
    const after = (await c.request({ type: "agents_op", from: uuid, action: "list" })).text;
    assert.doesNotMatch(after, /\(waiting\)/);
    assert.match(after, /^#4 worker: kept \[running/m);
    for (const ref of ["#2", "#3", "#4"]) {
      await c.request({ type: "agents_op", from: uuid, action: "stop", ref });
    }
  });

  it("keeps a waiting background spawn when its caller goes away, and drops it when the parent stops running (ticket 353)", async () => {
    harness = await startDaemon();
    const { c, uuid, session } = await parentSession(harness);
    for (const n of [1, 2, 3]) {
      await spawn(c, uuid, { task: `[hang] ${n}`, background: true });
    }
    // an interrupted turn closes the tool call's connection: the waiting background spawn must survive it
    const caller = await harness.connect();
    const answer = await spawn(caller, uuid, { task: "[hang] kept", description: "kept", background: true });
    assert.equal(answer.state, "waiting");
    caller.close();
    await new Promise((r) => setTimeout(r, 200));
    assert.match(await listText(c, uuid), /^#q\d+ \(waiting\) worker: kept /m, "still in line after its caller left");
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
    await untilAsync(async () => /^#4 worker: kept \[running/m.test(await listText(c, uuid)));

    // one more waits; its parent stops running before a slot frees, so it never starts
    assert.equal((await spawn(c, uuid, { task: "[hang] orphan", description: "orphan", background: true })).state, "waiting");
    await c.request({ type: "deactivate", session });
    for (const ref of ["#2", "#3", "#4"]) {
      await c.request({ type: "agents_op", from: uuid, action: "stop", ref });
    }
    const log = path.join(harness.dir, "daemon.log");
    await until(() => fs.existsSync(log) && /orphan\) did not start: its parent session stopped running/.test(fs.readFileSync(log, "utf8")));
    assert.match(fs.readFileSync(log, "utf8"), /orphan\) did not start: its parent session stopped running/);
    assert.doesNotMatch(await listText(c, uuid), /orphan/);
    await until(() => pids(harness as Harness).filter(alive).length === 0);
  });

  it("lets the parent cancel a spawn still waiting for a slot by its #q id, so it never starts and the line moves on (ticket 380)", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    for (const n of [1, 2, 3]) {
      await spawn(c, uuid, { task: `[hang] ${n}`, background: true });
    }
    const dropped = await spawn(c, uuid, { task: "[hang] dropped", description: "dropped", background: true });
    assert.equal(dropped.state, "waiting");
    assert.equal(dropped.ref, "#q1", "the waiting answer names the id that cancels it");
    assert.match(dropped.text, /toriel_agents stop #q1 cancels it before it starts/);
    assert.equal((await spawn(c, uuid, { task: "[hang] next", description: "next", background: true })).state, "waiting");

    const status = await c.request({ type: "agents_op", from: uuid, action: "status", ref: "#q1" });
    assert.match(status.text, /^#q1 \(waiting\) worker: dropped \[waiting for a free slot, 1 in line/);
    await assert.rejects(c.request({ type: "agents_op", from: uuid, action: "result", ref: "#q1" }), /has not started yet/);
    await assert.rejects(c.request({ type: "agents_op", from: "someone-else", action: "stop", ref: "#q1" }), /no subagent waiting as #q1/, "only its own parent can cancel it");

    const stopped = await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "q1" });
    assert.equal(stopped.state, "cancelled");
    assert.match(stopped.text, /Cancelled #q1 \(worker: dropped\) before it started/);
    assert.doesNotMatch(await listText(c, uuid), /dropped/, "it left the line");
    await assert.rejects(c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#q1" }), /no subagent waiting as #q1 \(waiting: #q2\)/);

    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
    await untilAsync(async () => /^#4 worker: next \[running/m.test(await listText(c, uuid)));
    assert.doesNotMatch(await listText(c, uuid), /dropped/, "the cancelled spawn never started; the freed slot went to the next one");
    const log = fs.readFileSync(path.join(harness.dir, "daemon.log"), "utf8");
    assert.match(log, /#q1 \(worker: dropped\) cancelled by its parent/);
    assert.doesNotMatch(log, /dropped\) did not start/, "the parent was answered by stop, so no failure message is sent to it");
    for (const ref of ["#2", "#3", "#4"]) {
      await c.request({ type: "agents_op", from: uuid, action: "stop", ref });
    }
  });

  it("cuts a subagent off at its token budget and returns what it had", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { agent: "tiny", task: "[turns 9] dig" });
    assert.equal(r.state, "limit");
    assert.match(r.text, /over its budget of 25/);
    assert.match(r.text, /Partial result:\nstep \d/);
    const named = () => c.sessions().find((x) => x.sessionName?.startsWith("tiny: look"));
    await until(() => !!named()?.subagent?.note);
    assert.match(named()?.subagent?.note ?? "", /over its budget of 25/, "the record's note reaches the session meta");
  });

  it("warns a subagent once, in its transcript, when its turns are nearly spent, and lets it finish (ticket 382)", async () => {
    harness = await startDaemon({ FAKE_PI_BRIDGE: "1" });
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { agent: "ten", task: "[turns 10] dig" });
    assert.equal(r.state, "done", "nine tool turns and the answer fit in maxTurns 10");
    const child = c.sessions().find((x) => x.sessionName?.startsWith("ten: "));
    const entries = fs.readFileSync(child?.sessionFile as string, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const warnings = entries.filter((e) => e.type === "custom_message" && e.customType === "toriel-budget");
    assert.equal(warnings.length, 1, "exactly one warning");
    assert.match(warnings[0].content, /^You have about .* tokens and 2 turns of your budget left; .*write your final report/);
    const at = entries.indexOf(warnings[0]);
    assert.ok(entries.slice(at + 1).some((e) => e.message?.role === "assistant" && e.message?.stopReason === "stop"), "the warning came before the final answer");
  });

  it("does not warn a subagent that finishes well inside its budget", async () => {
    harness = await startDaemon({ FAKE_PI_BRIDGE: "1" });
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { agent: "ten", task: "[turns 3] dig" });
    assert.equal(r.state, "done");
    const child = c.sessions().find((x) => x.sessionName?.startsWith("ten: "));
    assert.doesNotMatch(fs.readFileSync(child?.sessionFile as string, "utf8"), /toriel-budget/);
  });

  it("cuts a subagent off at its maxTurns", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { agent: "short", task: "[turns 9] dig" });
    assert.equal(r.state, "limit");
    assert.match(r.text, /limit of 3 turns/);
  });

  it("stops a foreground subagent when the call is cancelled", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const caller = await harness.connect();
    caller.send({ type: "agent_spawn", id: "x", from: uuid, agent: "worker", task: "[hang]", description: "wait" });
    for (let i = 0; i < 100; i++) {
      const t = (await c.request({ type: "agents_op", from: uuid, action: "list" })).text as string;
      if (t.includes("[running")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    caller.close();
    const done = await c.request({ type: "agents_op", from: uuid, action: "wait", ref: "#1", timeoutMs: 5000 });
    assert.match(done.text, /cancelled the call/);
  });

  it("ctrl-b (the background command) lets go of a foreground call at once and delivers the result later as a message (ticket 212)", async () => {
    harness = await startDaemon({ FAKE_PI_RUN_MS: "1200" });
    const { c, session, uuid } = await parentSession(harness);
    const caller = await harness.connect();
    const call = caller.request({ type: "agent_spawn", from: uuid, agent: "worker", task: "dig", description: "look" });
    for (let i = 0; i < 100; i++) {
      if (((await c.request({ type: "agents_op", from: uuid, action: "list" })).text as string).includes("[running")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const started = Date.now();
    await c.request({ type: "background", session });
    const answer = await call;
    assert.ok(Date.now() - started < 1000, "the call answered before the subagent finished");
    assert.equal(answer.state, "running");
    assert.match(answer.text, /moved subagent #1 \(worker\) to the background.*arrives later as a message/);
    const notice = await c.waitFor((m) => m.type === "notice" && /moved to the background: subagent #1 \(worker\)/.test(m.text));
    assert.equal(notice.durable, true);
    assert.match(((await c.request({ type: "agents_op", from: uuid, action: "list" })).text as string), /background/);
    const got = await c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && JSON.stringify(m.event.message).includes("Subagent #1 (worker: look) finished"));
    assert.match(JSON.stringify(got.event.message), /echo: dig/);
  });

  it("moves a foreground spawn still waiting for a free slot to the background with ctrl-b (ticket 436)", async () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-cfg-"));
    fs.mkdirSync(path.join(config, "toriel"), { recursive: true });
    fs.writeFileSync(path.join(config, "toriel", "settings.yaml"), "subagentMaxConcurrent: 1\n");
    try {
      harness = await startDaemon({ XDG_CONFIG_HOME: config });
      const a = await parentSession(harness);
      await spawn(a.c, a.uuid, { task: "[hang] holder", background: true });
      const b = await parentSession(harness);
      const caller = await harness.connect();
      const call = caller.request({ type: "agent_spawn", from: b.uuid, agent: "worker", task: "dig", description: "look" });
      await until(() => b.c.sessions().some((s) => s.spawnsQueued === 1));
      const slotWait = () => b.c.sessions().find((s) => s.id === b.session)?.subagentSlotWait;
      await until(() => slotWait() !== undefined);
      assert.deepEqual(slotWait(), { place: 1, total: 1 }, "the strip's queued-slot wording gets the spawn's place in the line");
      await b.c.request({ type: "background", session: b.session });
      const answer = await call;
      assert.equal(answer.state, "waiting");
      assert.equal(answer.ref, "#q1");
      assert.match(answer.text, /moved this worker subagent to the background while it waited for a free slot/);
      assert.match(answer.text, /#q1/, "the model reads only the text, so the move names the ref there too");
      // the move cut both close listeners: a caller that hangs up after the answer still gets its spawn run
      caller.close();
      await until(() => slotWait() === undefined);
      assert.equal(slotWait(), undefined, "the moved spawn no longer holds a call the strip would call a wait");
      const notice = await b.c.waitFor((m) => m.type === "notice" && /moved to the background: subagent #q1 \(worker\)/.test(m.text));
      assert.equal(notice.durable, true);
      const listed = await listText(b.c, b.uuid);
      assert.match(listed, /^#q1 \(waiting\) worker: look /m, "the spawn has not started; it still waits");
      assert.doesNotMatch(listed, /^#2 /m);
      await a.c.request({ type: "agents_op", from: a.uuid, action: "stop", ref: "#1" });
      const got = await b.c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && JSON.stringify(m.event.message).includes("Subagent #2 (worker: look) finished"));
      assert.match(JSON.stringify(got.event.message), /echo: dig/);
      assert.match(await listText(b.c, b.uuid), /#2 worker: look \[(done|running), background/, "the moved spawn counts as background");
    } finally {
      fs.rmSync(config, { recursive: true, force: true });
    }
  });

  it("a spawn moved while queued is background from its record on, and survives its parent stopping while it starts (ticket 436)", async () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-cfg-"));
    fs.mkdirSync(path.join(config, "toriel"), { recursive: true });
    fs.writeFileSync(path.join(config, "toriel", "settings.yaml"), "subagentMaxConcurrent: 1\n");
    try {
      harness = await startDaemon({ XDG_CONFIG_HOME: config, FAKE_PI_STARTUP_MS: "700" });
      const a = await parentSession(harness);
      await spawn(a.c, a.uuid, { task: "[hang] holder", background: true });
      const b = await parentSession(harness);
      const caller = await harness.connect();
      const call = caller.request({ type: "agent_spawn", from: b.uuid, agent: "worker", task: "dig", description: "moved" });
      await until(() => b.c.sessions().some((s) => s.spawnsQueued === 1));
      await b.c.request({ type: "background", session: b.session });
      assert.match((await call).text, /#q1/);
      caller.close();
      // the freed slot starts the moved spawn; its child takes the fake pi's start-up to come up, so the record sits
      // there a while first
      await a.c.request({ type: "agents_op", from: a.uuid, action: "stop", ref: "#1" });
      let list = "";
      for (let i = 0; i < 100 && !list.includes("#2 worker: moved"); i++) {
        await new Promise((r) => setTimeout(r, 50));
        list = await listText(b.c, b.uuid);
      }
      assert.match(list, /#2 worker: moved \[running, background/, "a moved spawn is a background subagent from the record on");
      // the parent stops while the child is still starting: a background one is not stopped with it
      await b.c.request({ type: "deactivate", session: b.session });
      const done = await b.c.request({ type: "agents_op", from: b.uuid, action: "wait", ref: "#2", timeoutMs: 8000 });
      assert.doesNotMatch(done.text, /stopped/, "the parent stop did not stop it");
      assert.match(await listText(b.c, b.uuid), /#2 worker: moved \[done, background/, "the moved spawn ran to its end anyway (ticket 436)");
      // its result's delivery wakes the stopped parent; the delivered message means that start is over, so the directory can go
      await b.c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && JSON.stringify(m.event.message).includes("Subagent #2 (worker: moved) finished"));
      await until(() => pids(harness as Harness).filter(alive).length <= 1);
    } finally {
      fs.rmSync(config, { recursive: true, force: true });
    }
  });

  it("a ctrl-b press moves only its own session's queued spawns, and a stop after the move stays silent (ticket 436)", async () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-cfg-"));
    fs.mkdirSync(path.join(config, "toriel"), { recursive: true });
    fs.writeFileSync(path.join(config, "toriel", "settings.yaml"), "subagentMaxConcurrent: 1\n");
    try {
      harness = await startDaemon({ XDG_CONFIG_HOME: config });
      const a = await parentSession(harness);
      await spawn(a.c, a.uuid, { task: "[hang] holder", background: true });
      const b = await parentSession(harness);
      const c2 = await parentSession(harness);
      const caller = await harness.connect();
      const callB = caller.request({ type: "agent_spawn", from: b.uuid, agent: "worker", task: "dig", description: "one" });
      await until(() => b.c.sessions().some((s) => s.spawnsQueued === 1));
      // sent after B's landed, so the ids say who is who: B's is the first in the line, C's the second
      const callC = caller.request({ type: "agent_spawn", from: c2.uuid, agent: "worker", task: "dig", description: "two" });
      await until(() => c2.c.sessions().some((s) => s.spawnsQueued === 1));
      await b.c.request({ type: "background", session: b.session });
      const answerB = await callB;
      assert.match(answerB.text, /#q1/);
      assert.match(await listText(c2.c, c2.uuid), /^#q\d+ \(waiting\) worker: two /m, "the press took B's spawn only");
      await c2.c.request({ type: "background", session: c2.session });
      const answerC = await callC;
      assert.match(answerC.text, /#q2/, "each session's press names its own spawn");
      // a stop after the move: the line entry goes, and the parent that was answered hears nothing more
      const stopped = await c2.c.request({ type: "agents_op", from: c2.uuid, action: "stop", ref: "#q2" });
      assert.equal(stopped.state, "cancelled");
      await until(() => c2.c.sessions().every((s) => s.id !== c2.session || s.spawnsQueued === undefined));
      assert.doesNotMatch(await listText(c2.c, c2.uuid), /#q2|worker: two/, "it left the line and never started");
      // the holder's stop frees the slot: B's moved spawn starts and finishes; C's stays gone
      await a.c.request({ type: "agents_op", from: a.uuid, action: "stop", ref: "#1" });
      const got = await b.c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && JSON.stringify(m.event.message).includes("Subagent #2 (worker: one) finished"));
      assert.match(JSON.stringify(got.event.message), /echo: dig/);
      const log = fs.readFileSync(path.join(harness.dir, "daemon.log"), "utf8");
      assert.doesNotMatch(log, /two\) did not start/, "a stop after the move was answered there, not by a message to the parent (ticket 436)");
    } finally {
      fs.rmSync(config, { recursive: true, force: true });
    }
  });

  it("answers a background spawn at once and delivers the result to the parent as a message", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { task: "dig", background: true });
    assert.equal(r.state, "running");
    assert.match(r.text, /Started subagent #1/);
    const got = await c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && JSON.stringify(m.event.message).includes("Subagent #1 (worker: look) finished"));
    assert.match(JSON.stringify(got.event.message), /echo: dig/);
  });

  it("waits for, reads and stops subagents by id, and only for the session that started them", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    await spawn(c, uuid, { task: "[hang]", background: true });
    const timedOut = await c.request({ type: "agents_op", from: uuid, action: "wait", ref: "#1", timeoutMs: 200 });
    assert.match(timedOut.text, /Timed out; still running/);
    const stopped = await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
    assert.equal(stopped.state, "stopped");
    assert.match(stopped.text, /stopped by its parent/);
    await assert.rejects(c.request({ type: "agents_op", from: "00000000-0000-4000-8000-000000000000", action: "result", ref: "#1" }), /you have no subagent #1/);
    await assert.rejects(c.request({ type: "agents_op", from: uuid, action: "status", ref: "#9" }), /no subagent #9 \(yours: #1\)/);
  });

  it("reports an unknown agent type and an unsaved caller as refusals", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    await assert.rejects(spawn(c, uuid, { agent: "nope" }), /no agent called "nope"/);
    await assert.rejects(spawn(c, "00000000-0000-4000-8000-000000000000"), /not running here/);
  });

  it("stops a foreground subagent when its parent's process stops, but lets a background one run", async () => {
    harness = await startDaemon();
    const { c, session, uuid } = await parentSession(harness);
    const caller = await harness.connect();
    await spawn(c, uuid, { task: "[hang]", background: true, description: "bg" });
    caller.send({ type: "agent_spawn", id: "x", from: uuid, agent: "worker", task: "[hang]", description: "fg" });
    for (let i = 0; i < 100 && !((await c.request({ type: "agents_op", from: uuid, action: "list" })).text as string).includes("#2"); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await c.request({ type: "deactivate", session });
    // the parent's stop ends its foreground subagent asynchronously (abort, last text, process stop)
    await c.request({ type: "agents_op", from: uuid, action: "wait", ref: "#2", timeoutMs: 5000 });
    const list = (await c.request({ type: "agents_op", from: uuid, action: "list" })).text as string;
    assert.match(list, /#2 worker: fg \[stopped/, list);
    assert.match(list, /#1 worker: bg \[running, background/, list);
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
    // the stopped subagent's process may still be coming up: let every start finish before the harness removes the directory
    await until(() => pids(harness as Harness).length >= 3 && pids(harness as Harness).filter(alive).length <= 1);
  });

  it("gives the tools to a session the user started, with the agent types, and not to a subagent", async () => {
    harness = await startDaemon();
    const { c, session, uuid } = await parentSession(harness);
    const file = (n: number) => c.sessions().find((x) => x.id === n)?.sessionFile as string;
    const parentEnv = JSON.parse(fs.readFileSync(`${file(session)}.env.json`, "utf8"));
    assert.equal(parentEnv.TORIEL_CAN_SPAWN, "1");
    assert.match(parentEnv.TORIEL_AGENT_TYPES, /- worker: test agent worker/);
    assert.match(fs.readFileSync(`${file(session)}.argv.json`, "utf8"), /\+toriel_agent,\+toriel_agents/);
    await spawn(c, uuid, { task: "[hang]", background: true });
    const child = c.sessions().find((x) => x.sessionName?.startsWith("worker: look"));
    const childEnv = JSON.parse(fs.readFileSync(`${child?.sessionFile}.env.json`, "utf8"));
    assert.equal(childEnv.TORIEL_CAN_SPAWN, null);
    assert.doesNotMatch(fs.readFileSync(`${child?.sessionFile}.argv.json`, "utf8"), /toriel_agent/);
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
  });

  it("spawns the subagent at the requested cwd, seeds its grants, inherits the parent's and drops them when the child is deleted", async () => {
    harness = await startDaemon();
    const h = harness;
    const { c, uuid } = await parentSession(h);
    const otherDir = fs.mkdtempSync(path.join(h.dir, "worktree-"));
    // give the parent a grant worth inheriting (a command-source dialog grant)
    await c.request({ type: "permission_add", uuid, surface: "bash", pattern: "cargo build*", source: "command" });
    await spawn(c, uuid, { task: "[hang]", background: true, cwd: otherDir });
    const child = () => c.sessions().find((x) => x.sessionName?.startsWith("worker: look"));
    const childEnv = JSON.parse(fs.readFileSync(`${child()?.sessionFile}.env.json`, "utf8"));
    assert.equal(childEnv.TORIEL_SCOPE_ROOT, fs.realpathSync(otherDir), "the child is scoped to its own cwd, not the parent's");
    const grants = () => {
      const store = JSON.parse(fs.readFileSync(path.join(h.dir, "permissions.json"), "utf8")) as { grants: Array<{ session: string; surface: string; pattern: string; source: string }> };
      return store.grants.filter((g) => g.session === child()?.sessionId);
    };
    until(() => child()?.sessionId !== undefined && grants().some((g) => g.pattern === "git status*"));
    const childGrants = grants();
    assert.equal(childGrants.find((g) => g.pattern === "git status*")?.source, "spawn");
    assert.ok(!childGrants.some((g) => g.pattern.startsWith("git commit")), "no mutating git grant is seeded");
    assert.ok(childGrants.some((g) => g.pattern === "cargo build*" && g.source === "command"), "the parent's grants are copied (copySession keeps the original source)");
    await c.request({ type: "delete", session: child()?.id });
    until(() => c.sessions().every((s) => s.id !== child()?.id));
    assert.equal(grants().length, 0, "the child's grants go with the session");
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
  });

  it("refuses a spawn whose cwd does not exist, naming the directory", async () => {
    harness = await startDaemon();
    const h = harness;
    const { c, uuid } = await parentSession(h);
    const gone = path.join(h.dir, "no-such-dir");
    await assert.rejects(spawn(c, uuid, { cwd: gone }), (err: Error) => err.message.includes(gone));
  });

  it("starts a subagent in a worktree of the parent's trusted repo project-trusted, and no other session (ticket 430)", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-trust-agent-"));
    harness = await startDaemon({ PI_CODING_AGENT_DIR: agentDir });
    const h = harness;
    const saveTrust = (decision: boolean) => fs.writeFileSync(path.join(agentDir, "trust.json"), JSON.stringify({ [fs.realpathSync(h.dir)]: decision }));
    saveTrust(true);
    // the parent's own directory is the main checkout of a repo, so a linked worktree of it is a valid subagent cwd
    fs.mkdirSync(path.join(h.dir, ".git"), { recursive: true });
    const { c, uuid } = await parentSession(h);
    // a fresh worktree outside the parent's directory, registered as `git worktree add` does, with no trust decision of its own
    const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "toriel-trust-wt-")));
    const gitdir = path.join(h.dir, ".git", "worktrees", "wt");
    fs.mkdirSync(gitdir, { recursive: true });
    fs.writeFileSync(path.join(gitdir, "commondir"), `${fs.realpathSync(path.join(h.dir, ".git"))}\n`);
    fs.writeFileSync(path.join(gitdir, "gitdir"), `${path.join(wt, ".git")}\n`);
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${gitdir}\n`);
    const subdir = fs.realpathSync(fs.mkdtempSync(path.join(h.dir, "inside-")));
    const argvOf = (session: number): string[] =>
      JSON.parse(fs.readFileSync(`${c.sessions().find((x) => x.id === session)?.sessionFile}.argv.json`, "utf8")) as string[];
    const named = (what: string): Msg => c.sessions().find((x) => (x.sessionName as string | undefined)?.startsWith(`worker: ${what}`)) as Msg;
    const approved = async (dir: string, what: string): Promise<boolean> => {
      const r = await spawn(c, uuid, { description: what, cwd: dir });
      assert.equal(r.state, "done");
      await until(() => named(what)?.id !== undefined);
      return argvOf(named(what).id as number).includes("--approve");
    };
    try {
      assert.ok(await approved(wt, "worktree"), "a subagent in a worktree starts project-trusted");
      assert.ok(!(await approved(subdir, "subdir")), "a nested directory does not");
      saveTrust(false);
      assert.ok(!(await approved(wt, "declined")), "a declined trust is not overridden");
      saveTrust(true);
      fs.mkdirSync(path.join(wt, ".pi"));
      assert.ok(!(await approved(wt, "dotpi")), "a tree with .pi is left to pi's own trust flow");
      fs.rmSync(path.join(wt, ".pi"), { recursive: true });
      const mine = await c.request({ type: "spawn", cwd: wt });
      await c.waitFor((m) => m.type === "history" && m.session === mine.sessionId);
      assert.ok(!argvOf(mine.sessionId as number).includes("--approve"), "a session the user starts is untouched");
      const parent = c.sessions().find((x) => x.sessionId === uuid);
      assert.ok(!argvOf(parent?.id as number).includes("--approve"), "nor is the parent that spawned them");
    } finally {
      fs.rmSync(wt, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("runs a subagent spawned at `link/..` in the directory the kernel resolves, and judges trust there", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-trust-agent-"));
    harness = await startDaemon({ PI_CODING_AGENT_DIR: agentDir });
    const h = harness;
    const dir = fs.realpathSync(h.dir);
    fs.writeFileSync(path.join(agentDir, "trust.json"), JSON.stringify({ [dir]: true }));
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    const { c, uuid } = await parentSession(h);
    // the text of `<dir>/link/..` names the clean, trusted checkout; the kernel lands in `<dir>/evil`
    const evil = path.join(dir, "evil");
    fs.mkdirSync(path.join(evil, "sub"), { recursive: true });
    fs.symlinkSync(path.join(evil, "sub"), path.join(dir, "link"));
    try {
      const r = await spawn(c, uuid, { description: "dotdot", cwd: `${dir}/link/..` });
      assert.equal(r.state, "done");
      const named = () => c.sessions().find((x) => x.sessionName?.startsWith("worker: dotdot"));
      await until(() => named()?.id !== undefined);
      assert.equal(named()?.cwd, evil);
      const argv = JSON.parse(fs.readFileSync(`${named()?.sessionFile}.argv.json`, "utf8")) as string[];
      assert.ok(!argv.includes("--approve"));
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("marks a finished subagent delivered, then deletes it after the grace window: file in the trash, link cut, result still readable", async () => {
    harness = await startDaemon({ TORIEL_SUBAGENT_KEEP_MS: "1500" });
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { task: "short job" });
    assert.equal(r.state, "done");
    const named = () => c.sessions().find((x) => x.sessionName?.startsWith("worker: look"));
    for (let i = 0; i < 40 && !named()?.subagent?.delivered; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(named()?.subagent, { state: "done", delivered: true, parent: uuid, tokens: 10, budget: 150000, turns: 1 });
    const file = named()?.sessionFile as string;
    assert.ok(fs.existsSync(file));
    for (let i = 0; i < 100 && named(); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(named(), undefined, "the session left the switcher");
    assert.equal(fs.existsSync(file), false);
    assert.ok(fs.readdirSync(path.join(harness.dir, "trash")).length > 0, "the file is in the trash");
    assert.equal(Object.values(lineage(harness)).filter((e) => e.kind === "subagent").length, 0, "the subagent link is gone");
    assert.equal((await c.request({ type: "agents_op", from: uuid, action: "result", ref: "#1" })).text, "echo: short job");
    assert.ok(c.sessions().some((x) => x.sessionId === uuid), "the parent stays");
  });

  it("does not delete a subagent that is still running", async () => {
    harness = await startDaemon({ TORIEL_SUBAGENT_KEEP_MS: "300" });
    const { c, uuid } = await parentSession(harness);
    await spawn(c, uuid, { task: "[hang]", background: true });
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(c.sessions().some((x) => x.sessionName?.startsWith("worker: look")));
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
  });

  it("keeps a waiting subagent's dialog pending, tells its parent's controllers, and takes the answer without an attach", async () => {
    harness = await startDaemon({ FAKE_PI_ASK_MS: "0" });
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { task: "/ask", background: true });
    assert.equal(r.state, "running");
    const asked = await c.waitFor((m) => m.type === "ui_request" && m.request?.method === "confirm");
    const child = c.sessions().find((x) => x.sessionName?.startsWith("worker: look"));
    assert.equal(asked.session, child?.id);
    assert.equal(child?.subagent?.parent, uuid, "the meta says whose subagent it is, so the parent's controller can show the dialog");
    for (let i = 0; i < 40 && !c.sessions().find((x) => x.id === child?.id)?.pendingDialog; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(c.sessions().find((x) => x.id === child?.id)?.pendingDialog, true, "the badge");
    assert.equal(c.sessions().find((x) => x.id === child?.id)?.attachedToYou, false);
    // a controller that connects later is shown the dialog too, and nothing was denied meanwhile
    const late = await harness.connect();
    await late.request({ type: "list" });
    const again = await late.waitFor((m) => m.type === "ui_request" && m.session === child?.id);
    assert.equal(again.request.id, asked.request.id);
    await late.request({ type: "ui_response", session: child?.id, response: { type: "extension_ui_response", id: asked.request.id, confirmed: true } });
    for (let i = 0; i < 40 && c.sessions().find((x) => x.id === child?.id)?.pendingDialog; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(c.sessions().find((x) => x.id === child?.id)?.pendingDialog, false);
    await c.request({ type: "agents_op", from: uuid, action: "stop", ref: "#1" });
  });

  it("does not bring a swept subagent back to life when a controller that still shows it sends a prompt", async () => {
    // a short window, not 0: the sweep must not delete the session before the test has read its file path
    harness = await startDaemon({ TORIEL_SUBAGENT_KEEP_MS: "800" });
    const { c, uuid } = await parentSession(harness);
    await spawn(c, uuid, { task: "short job" });
    const named = () => c.sessions().find((x) => x.sessionName?.startsWith("worker: look"));
    const file = named()?.sessionFile as string;
    for (let i = 0; i < 100 && named(); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(fs.existsSync(file), false);
    const before = c.sessions().length;
    await assert.rejects(c.request({ type: "prompt", sessionFile: file, cwd: harness.dir, message: "still there?" }), /was deleted \(its file is gone\)/);
    assert.equal(c.sessions().length, before, "no ghost session was created");
  });

  it("does not count the cached context a turn re-reads against the budget", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { agent: "tiny", task: "[turns 3] dig" });
    assert.equal(r.state, "done", "two tool turns of 10 fresh tokens each are under the budget of 25, however much cache they re-read");
    assert.equal(r.text, "echo: [turns 3] dig");
  });

  it("reports a budget stop as a limit with its reason even when the abort makes the run settle first", async () => {
    harness = await startDaemon({ FAKE_PI_ABORT_SETTLES_FIRST: "1" });
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { agent: "tiny", task: "[turns 9] dig" });
    assert.equal(r.state, "limit");
    assert.match(r.text, /over its budget of 25/);
    assert.match(r.text, /Partial result:\nstep \d/, "the empty error message does not hide what it had said");
  });

  it("tells its parent when a subagent is aborted from outside (esc on its view)", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    await spawn(c, uuid, { task: "[hang]", background: true });
    const child = () => c.sessions().find((x) => x.sessionName?.startsWith("worker: look"));
    for (let i = 0; i < 60 && !child()?.streaming; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 300)); // past the fake pi's start-up, where it would reset an abort
    await c.request({ type: "abort", session: child()?.id });
    const done = await c.request({ type: "agents_op", from: uuid, action: "wait", ref: "#1", timeoutMs: 5000 });
    assert.match(done.text, /^Subagent #1 was aborted mid-run; no stop was requested/);
    const got = await c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && JSON.stringify(m.event.message).includes("Subagent #1 (worker: look) was cut short (aborted mid-run; no stop was requested)"));
    assert.match(JSON.stringify(got.event.message), /aborted mid-run/);
  });

  it("tells its parent how a subagent's process died, not just that it was stopped", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    await spawn(c, uuid, { task: "[hang]", background: true });
    const child = () => c.sessions().find((x) => x.sessionName?.startsWith("worker: look"));
    for (let i = 0; i < 60 && !child()?.streaming; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const h = harness;
    const newest = fs
      .readdirSync(h.sessionsDir)
      .filter((f) => f.endsWith(".env.json"))
      .map((f) => ({ f, t: fs.statSync(path.join(h.sessionsDir, f)).mtimeMs, pid: (JSON.parse(fs.readFileSync(path.join(h.sessionsDir, f), "utf8")) as { pid: number }).pid }))
      .sort((a, b) => b.t - a.t)[0];
    process.kill((newest as { pid: number }).pid, "SIGKILL");
    const done = await c.request({ type: "agents_op", from: uuid, action: "wait", ref: "#1", timeoutMs: 5000 });
    assert.match(done.text, /^Subagent #1 failed: its process exited \(signal SIGKILL\)/);
    await c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && JSON.stringify(m.event.message).includes("Subagent #1 (worker: look) failed (its process exited (signal SIGKILL))"));
  });

  it("cleans up a subagent that was stopped while it was still starting: no leftover process, session or lineage", async () => {
    harness = await startDaemon({ FAKE_PI_STARTUP_MS: "700" });
    const { c, session, uuid } = await parentSession(harness);
    const before = c.sessions().length;
    const caller = await harness.connect();
    caller.send({ type: "agent_spawn", id: "x", from: uuid, agent: "worker", task: "[hang]", description: "early" });
    for (let i = 0; i < 100; i++) {
      const t = (await c.request({ type: "agents_op", from: uuid, action: "list" })).text as string;
      if (t.includes("[running")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    // the parent's process stops while the subagent's is still coming up: that stops the foreground subagent mid-start
    await c.request({ type: "deactivate", session });
    const done = await c.request({ type: "agents_op", from: uuid, action: "wait", ref: "#1", timeoutMs: 5000 });
    assert.match(done.text, /parent session stopped/);
    await new Promise((r) => setTimeout(r, 1800)); // the start finishes, then the process must be stopped again
    assert.equal(c.sessions().length, before, "no session was left behind");
    const file = path.join(harness.dir, "data", "toriel", "lineage.json");
    assert.equal(fs.existsSync(file) ? Object.values(lineage(harness)).filter((e) => e.kind === "subagent").length : 0, 0);
  });

  it("refuses an unknown model before anything is started, naming the near ones", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const count = c.sessions().length;
    await assert.rejects(spawn(c, uuid, { model: "fake/fake-bigg" }), /no model "fake\/fake-bigg" \(did you mean fake\/fake-big/);
    await assert.rejects(spawn(c, uuid, { agent: "ghostmodel" }), /no model "fake\/ghost"/);
    assert.equal(c.sessions().length, count, "no session was created for either");
    assert.equal((await c.request({ type: "agents_op", from: uuid, action: "list" })).text, "No subagents started by this session.");
  });

  it("starts a subagent on a model pi knows, from the call or from its profile", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    assert.equal((await spawn(c, uuid, { model: "fake/fake-big", task: "one" })).state, "done");
    assert.equal((await spawn(c, uuid, { agent: "goodmodel", task: "two" })).state, "done");
  });

  it("reports a run that fails on its own as failed, with the error and what it had said, counting only real turns", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { task: "[turns 3] [error] dig" });
    assert.equal(r.state, "failed");
    assert.match(r.text, /failed: ended with an error: provider exploded/);
    assert.match(r.text, /Partial result:\nstep 2/);
    assert.match((await c.request({ type: "agents_op", from: uuid, action: "status", ref: "#1" })).text, /\[failed, 2 turn\(s\)/);
  });

  it("masks the credential in a failed subagent's error text before it reaches the parent or the session meta", async () => {
    harness = await startDaemon();
    const { c, uuid } = await parentSession(harness);
    const r = await spawn(c, uuid, { task: "[secret-error] dig" });
    assert.equal(r.state, "failed");
    assert.doesNotMatch(r.text, /ghp_[A-Za-z0-9]{20,}/);
    assert.match(r.text, /failed: ended with an error: provider exploded: gh\*\*\* rejected the request/);
    const named = () => c.sessions().find((x) => x.sessionName?.startsWith("worker: look"));
    await until(() => !!named()?.subagent?.note);
    const note = named()?.subagent?.note ?? "";
    assert.doesNotMatch(note, /ghp_[A-Za-z0-9]{20,}/, "the session meta never shows the raw token");
    assert.match(note, /gh\*\*\*/, "the record's masked failure reaches the session meta");
  });

  it("stops every pi process when the daemon shuts down: live sessions, a background subagent and one still starting", async () => {
    harness = await startDaemon({ FAKE_PI_STARTUP_MS: "1200", FAKE_PI_STAY: "1" });
    const h = harness;
    const { c, uuid } = await parentSession(h);
    await spawn(c, uuid, { task: "[hang]", background: true, description: "bg" });
    const caller = await h.connect();
    caller.send({ type: "agent_spawn", id: "x", from: uuid, agent: "worker", task: "[hang]", description: "starting" });
    await until(() => pids(h).length >= 3); // the third process is spawned and still inside its start-up delay
    const all = pids(h);
    assert.ok(all.every(alive));
    await h.stop();
    harness = undefined;
    await until(() => all.every((p) => !alive(p)), 5000);
    assert.deepEqual(all.filter(alive), [], "no pi process outlives the daemon");
  });
});
