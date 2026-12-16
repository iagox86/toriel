// toriel's own MCP server: the transport (src/mcp-rpc.ts) and the tools over
// the daemon socket (src/mcp-toriel.ts), against a real daemon and fake-pi.
import * as assert from "node:assert/strict";
import { describe, it, after } from "node:test";
import { handleRpcMessage, type RpcHandler } from "../src/mcp-rpc.ts";
import { createTorielHandler } from "../src/mcp-toriel.ts";
import { connectDaemon, type DaemonPort } from "../src/bridge/daemon-client.ts";
import { loadGroups } from "../src/groups.ts";
import { startDaemon, type Harness, type Msg } from "./helpers.ts";

describe("mcp-rpc", () => {
  const info = { name: "test", version: "0.0.0" };
  const handler: RpcHandler = (method) => {
    if (method === "tools/list") {
      return { tools: [] };
    }
    if (method === "tools/call") {
      return { ok: true };
    }
    throw new Error("not reached");
  };

  it("answers initialize with its protocol version and server info", async () => {
    const res = await handleRpcMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }), handler, info) as Msg;
    assert.equal(res.result.protocolVersion, "2025-06-18");
    assert.equal(res.result.serverInfo.name, "test");
  });

  it("drops notifications quietly and answers unparseable lines with a parse error", async () => {
    assert.equal(await handleRpcMessage(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), handler, info), null);
    const res = await handleRpcMessage("{not json", handler, info) as Msg;
    assert.equal(res.error.code, -32768);
  });

  it("routes tools/list and tools/call to the handler", async () => {
    const list = await handleRpcMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), handler, info) as Msg;
    assert.deepEqual(list.result, { tools: [] });
    const call = await handleRpcMessage(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x" } }), handler, info) as Msg;
    assert.deepEqual(call.result, { ok: true });
  });

  it("answers an unknown method with method-not-found", async () => {
    const res = await handleRpcMessage(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/list" }), handler, info) as Msg;
    assert.equal(res.error.code, -32601);
  });
});

describe("toriel mcp tools", () => {
  let harness: Harness;
  let port: DaemonPort;
  let handler: (method: string, params: unknown) => Promise<unknown>;
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Msg> => {
    const result = await handler("tools/call", { name, arguments: args }) as Msg;
    return result;
  };

  after(async () => {
    port?.close();
    if (harness) {
      await harness.stop();
    }
  });

  it("creates a session with staged context, delivers it with the first prompt, and clears it", async () => {
    harness = await startDaemon({ FAKE_PI_COMPACT_MS: "600" });
    port = await connectDaemon(harness.sock, 30_000);
    handler = createTorielHandler(port);
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-test", context: "CTX" })).content[0].text);
    assert.equal(made.staged, true);
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    let meta = watcher.sessions().find((s) => s.id === made.sessionId);
    if (!meta?.staged) {
      await watcher.waitFor((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === made.sessionId && s.staged === true));
      meta = watcher.sessions().find((s) => s.id === made.sessionId);
    }
    assert.equal(meta?.staged, true, "the session holds its context staged");
    assert.equal(meta?.stagedContext, "CTX", "controllers get the text to show");

    await call("toriel_send_prompt", { session: made.sessionId, message: "hi" });
    const reply = await watcher.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && m.event.message?.role === "assistant");
    assert.equal(reply.event.message.content[0].text, "echo: CTX\n\nhi", "the first prompt carries the staged context");
    await watcher.waitFor((m) => m.type === "sessions" && !m.sessions.some((s: Msg) => s.id === made.sessionId && s.staged === true));
  });

  it("runs the context at once with run: true", async () => {
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-run", context: "CTX", run: true })).content[0].text);
    assert.equal(made.staged, false);
    const reply = await watcher.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && m.event.message?.role === "assistant");
    assert.equal(reply.event.message.content[0].text, "echo: CTX");
    await watcher.waitFor((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === made.sessionId && !s.staged));
  });

  it("sends context and prompt together as the first message", async () => {
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-ask", context: "CTX", prompt: "why?" })).content[0].text);
    assert.equal(made.staged, false);
    const reply = await watcher.waitFor((m) => m.type === "event" && m.session === made.sessionId && m.event?.type === "message_end" && m.event.message?.role === "assistant");
    assert.equal(reply.event.message.content[0].text, "echo: CTX\n\nwhy?");
  });

  it("refuses prompt together with run: true without creating a session", async () => {
    const before = (await call("toriel_list_sessions")).content[0].text;
    const res = await call("toriel_create_session", { cwd: harness.dir, context: "CTX", prompt: "why?", run: true });
    assert.equal(res.isError, true);
    assert.equal((await call("toriel_list_sessions")).content[0].text, before);
  });

  it("keeps the context for a retry when the prompt fails, and names the session that was created", async () => {
    const res = await call("toriel_create_session", { cwd: harness.dir, name: "mcp-fail", context: "CTX", prompt: "reject-prompt" });
    assert.equal(res.isError, true);
    const id = Number(/session (\d+) was created but the prompt failed: .*prompt rejected/.exec(res.content[0].text)?.[1]);
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    await call("toriel_send_prompt", { session: id, message: "hi" });
    const reply = await watcher.waitFor((m) => m.type === "event" && m.session === id && m.event?.type === "message_end" && m.event.message?.role === "assistant");
    assert.equal(reply.event.message.content[0].text, "echo: CTX\n\nhi");
  });

  it("stages the context again when a prompt held during a compaction is refused on release", async () => {
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-held-fail", context: "CTX" })).content[0].text);
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    void port.request({ type: "compact", session: made.sessionId }).catch(() => {});
    await watcher.waitFor((m) => m.type === "event" && m.session === made.sessionId && m.event?.type === "compaction_start");
    const queued = await call("toriel_send_prompt", { session: made.sessionId, message: "reject-prompt" });
    assert.equal(JSON.parse(queued.content[0].text).disposition, "queued");
    await watcher.waitFor((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === made.sessionId && !s.staged));
    await watcher.waitFor((m) => m.type === "event" && m.session === made.sessionId && m.event?.type === "compaction_end");
    await watcher.waitFor((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === made.sessionId && s.staged === true));
  });

  it("leaves the context staged when the first prompt is a slash command", async () => {
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-slash", context: "CTX", prompt: "/tasks-clear" })).content[0].text);
    assert.equal(made.staged, true);
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    await call("toriel_send_prompt", { session: made.sessionId, message: "hi" });
    const reply = await watcher.waitFor((m) => m.type === "event" && m.session === made.sessionId && m.event?.type === "message_end" && m.event.message?.role === "assistant");
    assert.equal(reply.event.message.content[0].text, "echo: CTX\n\nhi");
  });

  it("does not keep the input attach, so another controller can type", async () => {
    const watcher = await harness.connect();
    const attachedElsewhere = async (id: number): Promise<boolean> => {
      await watcher.request({ type: "list" });
      return watcher.sessions().find((s) => s.id === id)?.attachedElsewhere;
    };
    const plain = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-free" })).content[0].text);
    assert.equal(await attachedElsewhere(plain.sessionId), false);
    const asked = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-free-ask", prompt: "why?" })).content[0].text);
    assert.equal(await attachedElsewhere(asked.sessionId), false);
    await call("toriel_send_prompt", { session: plain.sessionId, message: "hi" });
    assert.equal(await attachedElsewhere(plain.sessionId), false);
  });

  it("refuses an oversized context or a prompt that is not a string", async () => {
    const before = (await call("toriel_list_sessions")).content[0].text;
    const big = await call("toriel_create_session", { cwd: harness.dir, context: "x".repeat(256 * 1024 + 1) });
    assert.equal(big.isError, true);
    assert.match(big.content[0].text, /context is too large/);
    const bad = await call("toriel_create_session", { cwd: harness.dir, prompt: 7 });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /prompt must be a string/);
    assert.equal((await call("toriel_list_sessions")).content[0].text, before);
  });

  it("drops staged context on request", async () => {
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-clear", context: "CTX" })).content[0].text);
    const dropped = await call("toriel_clear_staged_context", { session: made.sessionId });
    assert.equal(dropped.content[0].text, "staged context dropped");
    await call("toriel_send_prompt", { session: made.sessionId, message: "hi" });
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    const reply = await watcher.waitFor((m) => m.type === "event" && m.event?.type === "message_end" && m.event.message?.role === "assistant");
    assert.equal(reply.event.message.content[0].text, "echo: hi", "the dropped context never reached the session");
  });

  it("holds an untrusted prompt for review instead of running it", async () => {
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-untrusted", context: "CTX", prompt: "why?", untrustedPrompt: true })).content[0].text);
    assert.equal(made.staged, true, "the caller's prompt is held, not run");
    await watcher.waitFor((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === made.sessionId && s.staged === true));
    const meta = watcher.sessions().find((s) => s.id === made.sessionId);
    assert.equal(meta?.stagedUntrusted, true, "the session says the hold came in as untrusted");
    assert.equal(meta?.stagedContext, "CTX\n\nwhy?", "what is held is the text delivery would have merged");
    assert.equal(meta?.settles, undefined, "nothing has run");
    assert.deepEqual(
      watcher.messages.filter((m) => m.session === made.sessionId && m.type === "event" && m.event?.type === "message_end"),
      [],
      "no prompt reached the agent",
    );

    // an MCP prompt may not fire a hold: a human does, with an ordinary prompt (no mcp source)
    const refused = await call("toriel_send_prompt", { session: made.sessionId, message: "ok" });
    assert.equal(refused.isError, true, "the hold is not released by an MCP prompt");
    assert.match(refused.content[0].text as string, /untrusted/);
    await watcher.request({ type: "prompt", session: made.sessionId, message: "ok" });
    const reply = await watcher.waitFor((m) => m.type === "event" && m.session === made.sessionId && m.event?.type === "message_end" && m.event.message?.role === "assistant");
    assert.equal(reply.event.message.content[0].text, "echo: CTX\n\nwhy?\n\nok", "the user's first prompt sends what was held");
    await watcher.waitFor((m) => m.type === "sessions" && !m.sessions.some((s: Msg) => s.id === made.sessionId && s.staged === true));

    // a hold with no context holds the prompt alone
    const only = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-untrusted-only", prompt: "why?", untrustedPrompt: true })).content[0].text);
    assert.equal(only.staged, true);
    await watcher.request({ type: "list" });
    assert.equal(watcher.sessions().find((s) => s.id === only.sessionId)?.stagedContext, "why?");

    // a hold with no prompt holds the context alone, still marked
    const ctxOnly = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-untrusted-ctx", context: "CTX", untrustedPrompt: true })).content[0].text);
    assert.equal(ctxOnly.staged, true);
    await watcher.request({ type: "list" });
    const ctxMeta = watcher.sessions().find((s) => s.id === ctxOnly.sessionId);
    assert.equal(ctxMeta?.stagedContext, "CTX");
    assert.equal(ctxMeta?.stagedUntrusted, true);
  });

  it("refuses untrustedPrompt with run: true, with nothing to hold, and when it is not a boolean", async () => {
    const before = (await call("toriel_list_sessions")).content[0].text;
    const withRun = await call("toriel_create_session", { cwd: harness.dir, context: "CTX", prompt: "why?", untrustedPrompt: true, run: true });
    assert.equal(withRun.isError, true);
    assert.equal(withRun.content[0].text, "untrustedPrompt holds the prompt; not with run: true");
    const empty = await call("toriel_create_session", { cwd: harness.dir, untrustedPrompt: true });
    assert.equal(empty.isError, true);
    assert.equal(empty.content[0].text, "untrustedPrompt: nothing to hold - give a prompt or a context");
    const bad = await call("toriel_create_session", { cwd: harness.dir, context: "CTX", untrustedPrompt: "true" });
    assert.equal(bad.isError, true);
    assert.equal(bad.content[0].text, "untrustedPrompt must be true or false");
    // a hold starting with / would run as a command when the user fires it: refused before any session exists
    const slash = await call("toriel_create_session", { cwd: harness.dir, prompt: "/compact", untrustedPrompt: true });
    assert.equal(slash.isError, true);
    assert.match(slash.content[0].text as string, /cannot start with \//);
    assert.equal((await call("toriel_list_sessions")).content[0].text, before, "no session was created for any of them");
  });

  it("places the session in a group and lists it", async () => {
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-group", group: "MCPSandbox" })).content[0].text);
    assert.equal(loadGroups().assignments[made.uuid], "MCPSandbox");
    const groups = await call("toriel_list_groups");
    assert.ok((groups.content[0].text as string).includes("MCPSandbox"));
    const list = await call("toriel_list_sessions");
    assert.ok((list.content[0].text as string).includes("group MCPSandbox"));
  });

  it("reports status and reads history", async () => {
    const list = await call("toriel_list_sessions");
    const id = Number(/#(\d+)/.exec(list.content[0].text as string)?.[1]);
    const status = JSON.parse((await call("toriel_session_status", { session: id })).content[0].text);
    assert.equal(status.id, id);
    const history = await call("toriel_read_history", { session: id });
    assert.ok((history.content[0].text as string).includes("[user]"), "the history has user turns");
    assert.ok((history.content[0].text as string).includes("echo:"), "the history has assistant turns");
  });

  it("carries staged context in a prompt held during a compaction", async () => {
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-held", context: "CTX" })).content[0].text);
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    await watcher.waitFor((m) => m.type === "history" && m.session === made.sessionId);
    // start a manual compaction, then type while it runs: the prompt is held, and must carry the context when released
    await port.request({ type: "compact", session: made.sessionId });
    await watcher.waitFor((m) => m.type === "event" && m.event?.type === "compaction_start");
    // fire, do not await: the compact request only answers once the compaction is over, and the prompt must land inside it
    void port.request({ type: "compact", session: made.sessionId }).catch(() => {});
    const queued = await call("toriel_send_prompt", { session: made.sessionId, message: "hi" });
    assert.equal(JSON.parse(queued.content[0].text).disposition, "queued");
    const reply = await watcher.waitFor(
      (m) => m.type === "event" && m.event?.type === "message_end" && m.event.message?.role === "assistant" && (m.event.message.content?.[0]?.text ?? "").includes("hi"),
      30_000,
    );
    assert.equal(reply.event.message.content[0].text, "echo: CTX\n\nhi", "the released prompt carries the staged context");
  });

  it("refuses context for a session that resumes a file", async () => {
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-resume" })).content[0].text);
    // a never-prompted session has no file yet: prompt once so one exists to resume
    await call("toriel_send_prompt", { session: made.sessionId, message: "seed" });
    const watcher = await harness.connect();
    await watcher.request({ type: "list" });
    await watcher.waitFor((m) => m.type === "sessions" && m.sessions.some((s: Msg) => s.id === made.sessionId && typeof s.sessionFile === "string"));
    const file = watcher.sessions().find((s) => s.id === made.sessionId)?.sessionFile as string;
    await assert.rejects(port.request({ type: "spawn", cwd: harness.dir, sessionFile: file, context: "CTX" }), /context is only taken by a new session/);
  });

  it("says so when stage_clear finds nothing staged", async () => {
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-nostage" })).content[0].text);
    const reply = await call("toriel_clear_staged_context", { session: made.sessionId });
    assert.equal(reply.content[0].text, "the session had no staged context");
  });

  it("creates a plan-mode session with meta, and status and list echo the meta and the settle signal", async () => {
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-plan", plan: true, meta: { node: "a3", handoff: "h14" } })).content[0].text);
    const before = JSON.parse((await call("toriel_session_status", { session: made.sessionId })).content[0].text);
    assert.equal(before.plan, true);
    assert.deepEqual(before.meta, { node: "a3", handoff: "h14" });
    assert.equal(before.settles, undefined, "no run has settled yet");
    await call("toriel_send_prompt", { session: made.sessionId, message: "hi" });
    let after: Msg = before;
    for (let i = 0; i < 100 && !(after.settles === 1 && after.streaming === false); i++) {
      await new Promise((r) => setTimeout(r, 50));
      after = JSON.parse((await call("toriel_session_status", { session: made.sessionId })).content[0].text);
    }
    assert.equal(after.settles, 1);
    assert.equal(typeof after.lastSettledAt, "number");
    const line = ((await call("toriel_list_sessions")).content[0].text as string).split("\n").find((l) => l.startsWith(`#${made.sessionId} `)) ?? "";
    assert.ok(line.includes(`meta {"node":"a3","handoff":"h14"}`), line);
    assert.ok(line.includes("settled 1x"), line);
  });

  it("returns a tool error for bad meta or both profile forms, before asking the daemon", async () => {
    const bad = await call("toriel_create_session", { cwd: harness.dir, meta: { a: 5 } });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text as string, /strings/);
    const notBool = await call("toriel_create_session", { cwd: harness.dir, plan: "true" });
    assert.equal(notBool.isError, true, "a safety flag that is not a boolean is refused, not ignored");
    const empty = await call("toriel_create_session", { cwd: harness.dir, agent_profile: "" });
    assert.equal(empty.isError, true, "an empty profile is not a plain session");
    const both = await call("toriel_create_session", { cwd: harness.dir, agent_path: "/a.md", agent_profile: "x" });
    assert.equal(both.isError, true);
    assert.match(both.content[0].text as string, /not both/);
  });

  it("starts a session as a supplied agent profile", async () => {
    const made = JSON.parse((await call("toriel_create_session", { cwd: harness.dir, name: "mcp-agent", agent_profile: "---\nname: mcp-supplied\ndescription: d\ntools: read\n---\nHi." })).content[0].text);
    const status = JSON.parse((await call("toriel_session_status", { session: made.sessionId })).content[0].text);
    assert.equal(status.agent, "mcp-supplied");
    const widens = await call("toriel_create_session", { cwd: harness.dir, agent_profile: "---\nname: loose\ndescription: d\nscope: none\n---\n" });
    assert.equal(widens.isError, true);
    assert.match(widens.content[0].text as string, /scope: none/);
  });

  it("stops a session", async () => {
    const list = await call("toriel_list_sessions");
    const id = Number(/#(\d+)/.exec(list.content[0].text as string)?.[1]);
    const stopped = await call("toriel_stop_session", { session: id });
    assert.match(stopped.content[0].text as string, /stopped session/);
  });

  it("returns tool errors as isError results, not crashes", async () => {
    const res = await call("toriel_session_status", { session: 999999 });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text as string, /unknown session/);
    const bad = await call("no_such_tool");
    assert.equal(bad.isError, true);
  });
});
