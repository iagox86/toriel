// What toriel's MCP server can ask of a spawn (tickets 419-422): plan mode from the first turn, opaque meta, a settle signal in
// the session's meta, and a profile supplied by the caller. A real daemon against fake-pi, plus the pure profile rules.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parseAgent, suppliedAgent } from "../src/agents.ts";
import { META_MAX_KEYS, metaProblem } from "../src/shared.ts";
import { type Client, type Harness, type Msg, startDaemon, until } from "./helpers.ts";

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

const isSettled = (m: Msg) => m.type === "event" && m.event?.type === "agent_settled";
const metaOf = (c: Client, session: number) => c.sessions().find((s) => s.id === session);

const profile = (extra: string, name = "supplied-one", body = "Be brief."): string => `---\nname: ${name}\ndescription: A supplied profile.\n${extra}---\n${body}\n`;

describe("daemon: plan mode at spawn (ticket 419)", () => {
  it("starts the session in plan mode before any prompt: marker file, session list and a notice", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId, uuid } = await c.request({ type: "spawn", cwd: harness.dir, ready: true, plan: true });
    assert.ok(uuid, "the reply names the session");
    assert.ok(fs.existsSync(path.join(harness.dir, "plan-mode", uuid)), "the marker is there before the first prompt");
    await c.waitFor((m) => m.type === "notice" && /^plan mode ON: this session was started/.test(m.text));
    await c.waitFor((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === sessionId && s.plan === true));
  });

  it("leaves a session without plan: true out of plan mode", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId, uuid } = await c.request({ type: "spawn", cwd: harness.dir, ready: true });
    assert.equal(fs.existsSync(path.join(harness.dir, "plan-mode", uuid)), false);
    await c.request({ type: "list" });
    assert.equal(metaOf(c, sessionId)?.plan, undefined);
  });

  it("is already on when staged context is delivered, and /plan off still ends it", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId, uuid } = await c.request({ type: "spawn", cwd: harness.dir, ready: true, plan: true, context: "CTX" });
    const marker = path.join(harness.dir, "plan-mode", uuid);
    assert.ok(fs.existsSync(marker), "on while the context is still only staged");
    await c.request({ type: "prompt", session: sessionId, message: "hi" });
    const reply = await c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && m.event.message?.role === "assistant");
    assert.equal(reply.event.message.content[0].text, "echo: CTX\n\nhi");
    assert.ok(fs.existsSync(marker), "the first prompt did not end plan mode");
    assert.equal((await c.request({ type: "plan_mode", session: sessionId, on: false })).on, false);
    assert.equal(fs.existsSync(marker), false);
  });

  it("fails the spawn, and leaves nothing running, when plan mode cannot be switched on", async () => {
    // the plan directory is a plain file, so the marker cannot be written
    const blocker = path.join(os.tmpdir(), `toriel-plan-blocker-${process.pid}`);
    fs.writeFileSync(blocker, "not a directory");
    try {
      harness = await startDaemon({ TORIEL_PLAN_DIR: blocker });
      const c = await harness.connect();
      await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, ready: true, plan: true, context: "CTX", runContext: true }), /plan mode could not be switched on/);
      await c.request({ type: "list" });
      assert.ok(c.sessions().every((s) => s.active !== true), "no live child is left without plan mode");
    } finally {
      fs.rmSync(blocker, { force: true });
    }
  });

  it("refuses a plan value that is not a boolean instead of ignoring it", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, plan: "true" }), /plan must be true or false/);
  });

  it("refuses plan mode for a session that resumes a file", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, sessionFile: path.join(harness.dir, "x.jsonl"), plan: true }), /only taken by a new session/);
  });
});

describe("daemon: an untrusted context hold (ticket 429)", () => {
  it("marks the held context at spawn, keeps the marking through a refused prompt, and drops it once the text is sent", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId } = await c.request({ type: "spawn", cwd: harness.dir, ready: true, context: "CTX", untrustedContext: true });
    await c.request({ type: "list" });
    assert.equal(metaOf(c, sessionId)?.staged, true);
    assert.equal(metaOf(c, sessionId)?.stagedContext, "CTX");
    assert.equal(metaOf(c, sessionId)?.stagedUntrusted, true, "the session says the hold is untrusted");

    await assert.rejects(c.request({ type: "prompt", session: sessionId, message: "reject-prompt" }), /prompt rejected/);
    // the spawn already broadcast this session as staged, so a waitFor would match that one: a fresh list is the current state
    await c.request({ type: "list" });
    assert.equal(metaOf(c, sessionId)?.staged, true, "the context came back when the prompt was refused");
    assert.equal(metaOf(c, sessionId)?.stagedUntrusted, true, "the context came back with its marking");

    await c.request({ type: "prompt", session: sessionId, message: "hi" });
    const reply = await c.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && m.event.message?.role === "assistant");
    assert.equal(reply.event.message.content[0].text, "echo: CTX\n\nhi");
    await c.waitFor((m) => m.type === "sessions" && !m.sessions.some((s: Msg) => s.id === sessionId && s.staged === true));
    assert.equal(metaOf(c, sessionId)?.stagedUntrusted, undefined, "nothing is held any more, so nothing to review");
  });

  it("brings the marking back when a prompt that carried the hold is refused on release", async () => {
    harness = await startDaemon({ FAKE_PI_COMPACT_MS: "600" });
    const c = await harness.connect();
    const { sessionId } = await c.request({ type: "spawn", cwd: harness.dir, ready: true, context: "CTX", untrustedContext: true });
    void c.request({ type: "compact", session: sessionId }).catch(() => {});
    await c.waitFor((m) => m.type === "event" && m.session === sessionId && m.event?.type === "compaction_start");
    // the user's prompt arrives during the compaction: it queues, carrying the hold
    assert.equal((await c.request({ type: "prompt", session: sessionId, message: "reject-prompt" })).disposition, "queued");
    const end = await c.waitFor((m) => m.type === "event" && m.session === sessionId && m.event?.type === "compaction_end");
    // the queued prompt already took the hold off the session, so a session listed after the compaction ends can only be the failed release putting it back
    await until(
      () =>
        c.messages
          .slice(c.messages.indexOf(end))
          .some((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === sessionId && s.staged === true && s.stagedUntrusted === true)),
      20_000,
    );
    await c.request({ type: "list" });
    assert.equal(metaOf(c, sessionId)?.staged, true, "the hold came back when the release failed");
    assert.equal(metaOf(c, sessionId)?.stagedUntrusted, true, "still marked untrusted, not ordinary staged context");
  });

  it("drops the marking with the context on stage_clear", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId } = await c.request({ type: "spawn", cwd: harness.dir, ready: true, context: "CTX", untrustedContext: true });
    assert.equal((await c.request({ type: "stage_clear", session: sessionId })).cleared, true);
    await c.request({ type: "list" });
    assert.equal(metaOf(c, sessionId)?.staged, undefined);
    assert.equal(metaOf(c, sessionId)?.stagedUntrusted, undefined);
  });

  it("carries no marking on a context that runs at once, or on one nobody marked", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId: run } = await c.request({ type: "spawn", cwd: harness.dir, ready: true, context: "CTX", runContext: true, untrustedContext: true });
    const { sessionId: plain } = await c.request({ type: "spawn", cwd: harness.dir, ready: true, context: "CTX" });
    await c.request({ type: "list" });
    assert.equal(metaOf(c, run)?.staged, undefined, "it ran instead of being held");
    assert.equal(metaOf(c, run)?.stagedUntrusted, undefined);
    assert.equal(metaOf(c, plain)?.staged, true);
    assert.equal(metaOf(c, plain)?.stagedUntrusted, undefined);
  });
});

describe("daemon: opaque session meta (ticket 421)", () => {
  it("echoes the pairs in the session list and leaves the name alone", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId } = await c.request({ type: "spawn", cwd: harness.dir, ready: true, name: "handoff", meta: { node: "a3", handoff: "h14" } });
    await c.request({ type: "list" });
    assert.deepEqual(metaOf(c, sessionId)?.meta, { node: "a3", handoff: "h14" });
    assert.match(String(metaOf(c, sessionId)?.sessionName), /^handoff/);
    assert.doesNotMatch(String(metaOf(c, sessionId)?.sessionName), /a3|h14/);
  });

  it("has the meta from the moment the session is listed, without waiting for ready", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId } = await c.request({ type: "spawn", cwd: harness.dir, meta: { k: "v" } });
    await c.request({ type: "list" });
    assert.deepEqual(metaOf(c, sessionId)?.meta, { k: "v" });
  });

  it("has no meta on a session that was given none", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId } = await c.request({ type: "spawn", cwd: harness.dir, ready: true });
    await c.request({ type: "list" });
    assert.equal(metaOf(c, sessionId)?.meta, undefined);
  });

  it("refuses meta that is too big or not strings, starting nothing", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const many = Object.fromEntries(Array.from({ length: META_MAX_KEYS + 1 }, (_, i) => [`k${i}`, "v"]));
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, meta: many }), /at most 16/);
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, meta: { a: "x".repeat(5000) } }), /bytes/);
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, meta: { a: 1 } }), /strings/);
    await c.request({ type: "list" });
    assert.equal(c.sessions().length, 0, "no half-started session");
  });

  it("metaProblem accepts a small map and rejects anything else", () => {
    assert.equal(metaProblem({ a: "b" }), undefined);
    assert.match(metaProblem(["a"]) ?? "", /object/);
    assert.match(metaProblem(null) ?? "", /object/);
    assert.match(metaProblem({ "": "x" }) ?? "", /non-empty/);
    assert.match(metaProblem({ a: "b\nc" }) ?? "", /control characters/);
    assert.match(metaProblem({ "a\tb": "c" }) ?? "", /control characters/);
  });
});

describe("daemon: settle signal in the session meta (ticket 420)", () => {
  it("counts settled runs and stamps the latest, with the streaming flag back to false", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const { sessionId } = await c.request({ type: "spawn", cwd: harness.dir, ready: true });
    await c.request({ type: "list" });
    assert.equal(metaOf(c, sessionId)?.settles, undefined, "nothing has settled yet");
    assert.equal(metaOf(c, sessionId)?.lastSettledAt, undefined);

    const before = Date.now();
    await c.request({ type: "prompt", session: sessionId, message: "one" });
    await c.waitFor(isSettled);
    await c.waitFor((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === sessionId && s.settles === 1 && s.streaming === false));
    const first = metaOf(c, sessionId)?.lastSettledAt as number;
    assert.ok(first >= before, "stamped at the settle");
    assert.equal(metaOf(c, sessionId)?.lastSettleAborted, undefined);

    await new Promise((r) => setTimeout(r, 20));
    await c.request({ type: "prompt", session: sessionId, message: "two" });
    await c.waitFor((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === sessionId && s.settles === 2));
    assert.ok((metaOf(c, sessionId)?.lastSettledAt as number) > first, "the latest settle wins");
  });
});

describe("daemon: a profile supplied at spawn (ticket 422)", () => {
  const argvOf = (c: Client, session: number): string[] => JSON.parse(fs.readFileSync(`${metaOf(c, session)?.sessionFile}.argv.json`, "utf8")) as string[];
  const toolsOf = (argv: string[]): string => argv[argv.indexOf("--tools") + 1] as string;

  async function started(h: Harness, cmd: Record<string, unknown>): Promise<{ c: Client; session: number }> {
    const c = await h.connect();
    const { sessionId } = await c.request({ type: "spawn", cwd: h.dir, ready: true, ...cmd });
    await c.request({ type: "prompt", session: sessionId, message: "hi" });
    await c.waitFor(isSettled);
    return { c, session: sessionId };
  }

  it("starts a session as a profile given inline, with its tools and prompt, and keeps it across a respawn", async () => {
    harness = await startDaemon({ TORIEL_AGENTS_DIR: path.join(os.tmpdir(), "toriel-no-user-agents") });
    const { c, session } = await started(harness, { agentProfile: profile("tools: read, grep\n", "ext-agent", "From outside.") });
    const argv = argvOf(c, session);
    assert.match(toolsOf(argv), /^read,grep/);
    assert.equal(argv[argv.indexOf("--append-system-prompt") + 1], "From outside.");
    assert.equal(metaOf(c, session)?.agent, "ext-agent");
    await c.request({ type: "deactivate", session });
    await c.request({ type: "prompt", session, message: "again" });
    await c.waitFor(isSettled);
    assert.equal(metaOf(c, session)?.agent, "ext-agent", "the snapshot is kept, so a respawn needs no file");
  });

  it("reads a profile from an absolute path", async () => {
    harness = await startDaemon();
    const file = path.join(harness.dir, "ext-profile.md");
    fs.writeFileSync(file, profile("tools: read\n", "from-file"));
    const { c, session } = await started(harness, { agentPath: file });
    assert.equal(metaOf(c, session)?.agent, "from-file");
    assert.match(toolsOf(argvOf(c, session)), /^read/);
  });

  it("refuses a relative path, a missing file, a bad profile, and both forms at once, starting nothing", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentPath: "rel.md" }), /absolute/);
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentPath: path.join(harness.dir, "nope.md") }), /could not be read/);
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentProfile: "no frontmatter" }), /no frontmatter/);
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentProfile: profile(""), agentPath: "/x.md" }), /not both/);
    await c.request({ type: "list" });
    assert.equal(c.sessions().length, 0);
  });

  it("reads only a regular file of sane size, and does not quote a file that is not a profile", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const big = path.join(harness.dir, "big.md");
    fs.writeFileSync(big, profile("") + "x".repeat(70_000));
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentPath: big }), /not a regular file of at most/);
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentPath: harness.dir }), /not a regular file/);
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentPath: "/dev/zero" }), /not a regular file/);
    const other = path.join(harness.dir, "compose.yml");
    fs.writeFileSync(other, "---\n  - SECRET_TOKEN=hunter2\n");
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentPath: other }), (err: Error) => /not a valid agent profile/.test(err.message) && !/hunter2/.test(err.message));
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentProfile: "x".repeat(70_000) }), /longer than/);
  });

  it("refuses a standalone profile that drops the scope or the permission gate", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentProfile: profile("scope: none\n") }), /scope: none/);
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agentProfile: profile("extensions: false\n") }), /extensions: false/);
  });

  it("with a named base, narrows its tools and refuses to widen them", async () => {
    harness = await startDaemon({ TORIEL_AGENTS_DIR: path.join(os.tmpdir(), "toriel-no-user-agents") });
    const { c, session } = await started(harness, { agent: "explore", agentProfile: profile("tools: read\n", "narrower", "Only read.") });
    assert.equal(metaOf(c, session)?.agent, "explore", "it is still the base profile, narrowed");
    assert.match(toolsOf(argvOf(c, session)), /^read,/);
    await assert.rejects(c.request({ type: "spawn", cwd: harness.dir, agent: "explore", agentProfile: profile("tools: read, write\n") }), /does not allow: write/);
  });
});

describe("suppliedAgent", () => {
  const base = parseAgent("---\nname: base\ndescription: b\ntools: read, grep, mcp__git__*\nmaxTurns: 20\n---\nBase prompt.", "user", "/b.md");

  it("takes a standalone profile as written", () => {
    const p = suppliedAgent(profile("tools: read, write\nmodel: cheap\n"), "/s.md");
    assert.deepEqual(p.tools, ["read", "write"]);
    assert.equal(p.source, "supplied");
    assert.equal(p.file, "/s.md");
  });

  it("narrows a base: tools covered by its patterns are kept, its prompt comes first", () => {
    const p = suppliedAgent(profile("tools: read, mcp__git__git_diff\nmaxTurns: 5\n", "x", "Extra."), "/s.md", base);
    assert.deepEqual(p.tools, ["read", "mcp__git__git_diff*"]);
    assert.equal(p.name, "base");
    assert.equal(p.prompt, "Base prompt.\n\nExtra.");
    assert.equal(p.maxTurns, 5);
  });

  it("never widens: more tools, a higher turn limit, canSpawn or a tool list on a base without one", () => {
    assert.throws(() => suppliedAgent(profile("tools: read, bash\n"), "/s.md", base), /does not allow: bash/);
    assert.equal(suppliedAgent(profile("maxTurns: 50\n"), "/s.md", base).maxTurns, 20);
    assert.equal(suppliedAgent(profile("canSpawn: true\n"), "/s.md", base).canSpawn, false);
    const pinned = parseAgent("---\nname: pinned\ndescription: p\ntools: read\nmodel: cheap\nthinking: low\n---\n", "user", "/p.md");
    const asked = suppliedAgent(profile("model: expensive\nthinking: high\n"), "/s.md", pinned);
    assert.equal(asked.model, "cheap", "a pinned model is a limit the supplied profile cannot override");
    assert.equal(asked.thinking, "low");
    const open = parseAgent("---\nname: open\ndescription: o\n---\n", "user", "/o.md");
    assert.throws(() => suppliedAgent(profile("tools: read\n"), "/s.md", open), /no tool list to narrow/);
    assert.deepEqual(suppliedAgent(profile(""), "/s.md", base).tools, base.tools, "no tools listed: the base's stay");
  });
});
