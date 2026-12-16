// toriel's own MCP server (Vikunja #3): tools over the daemon socket, so an
// external app can list sessions and create one pre-populated with context
// (a "send to Toriel" button), prompt it, watch it and stop it. The server is
// a plain client like the chat bridge: no reconnect logic, one DaemonPort per
// process. There is no auth beyond the unix socket: anything that can run
// this server controls toriel.
import { loadGroups, saveGroups } from "./groups.ts";
import { applySpawnGroup } from "./spawn-placement.ts";
import type { DaemonPort } from "./bridge/daemon-client.ts";
import { RpcError } from "./mcp-rpc.ts";
import { META_MAX_BYTES, META_MAX_KEYS, metaProblem, type DaemonMessage, type SessionMeta } from "./shared.ts";
import { errText } from "./util.ts";

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

const SESSION_PARAM = {
  type: "object",
  properties: {
    session: { type: "number", description: "toriel session id, as list_sessions reports it." },
  },
  required: ["session"],
  additionalProperties: false,
} as const;

export const TORIEL_TOOLS: ToolSpec[] = [
  {
    name: "toriel_list_sessions",
    description:
      "List toriel's sessions: id, name, group, state, model, working directory, whether context is staged, any `meta` it was created with, and when its latest run settled. Call this first to find a session id.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "toriel_list_groups",
    description: "List the session groups toriel's switcher shows, for picking a `group` when creating a session.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "toriel_create_session",
    description:
      "Create a new toriel session. With `prompt`, the agent starts on it at once. With `context` and no `prompt`, the context is held staged (the user sees it) and is delivered with the first prompt anyone sends to the session. With both, the agent gets the context followed by the prompt right away (a prompt starting with / runs as a command and leaves the context staged). run: true instead starts the agent on the context alone. untrustedPrompt: true holds a prompt you do not vouch for instead of running it: the prompt (with the context, when both are given) is held for human review and runs with the user's first prompt; nothing runs until then. Optionally name it, place it in a group, and choose an agent profile, model or permission preset; start it in plan mode (it can only look until a plan is approved); stamp it with opaque `meta`; or supply the agent profile itself.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Working directory for the session (absolute path; it must exist)." },
        name: { type: "string", description: "Display name for the session (optional; toriel makes it unique)." },
        group: { type: "string", description: "Session group to place it in (see toriel_list_groups; created when new)." },
        agent: { type: "string", description: "Installed agent profile to start the session as (optional). With agent_path or agent_profile it is the base the supplied profile may only narrow." },
        agent_path: { type: "string", description: "Absolute path of an agent profile file (markdown with frontmatter, see agents/README.md) to start the session as, for an app that ships its own profile (optional). Not with agent_profile." },
        agent_profile: { type: "string", description: "An agent profile as text (the file's whole content), instead of agent_path (optional). A supplied profile cannot drop toriel's directory scope or permission gate; with `agent` it may only narrow that profile's tools." },
        plan: { type: "boolean", description: "Start the session in plan mode: it can only look (no writes, read-only commands) until a human approves a plan (default false)." },
        meta: { type: "object", additionalProperties: { type: "string" }, description: `Opaque string pairs echoed back by toriel_session_status and toriel_list_sessions, to match a session to the thing that made it (optional; at most ${META_MAX_KEYS} keys and ${META_MAX_BYTES} bytes; kept in the daemon's memory, so a daemon restart drops them).` },
        model: { type: "string", description: "Model as provider/id (optional)." },
        preset: { type: "string", description: "Permission preset to start the session on (optional)." },
        context: { type: "string", description: "Context to pre-populate the session with (optional)." },
        prompt: { type: "string", description: "First prompt, sent as soon as the session is up, after any `context` (optional)." },
        run: { type: "boolean", description: "Run the context immediately instead of holding it staged (default false; not with `prompt`)." },
        untrustedPrompt: { type: "boolean", description: "Hold the prompt for human review instead of running it (default false): the prompt, with `context` when both are given, is held staged and runs with the user's first prompt; nothing runs until then. Not with `run: true`." },
      },
      required: ["cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "toriel_session_status",
    description:
      "One session's full status: state, model, tokens, cost, staged context, goal, meta and more. To wait for an answer, poll this: a run is done when `streaming` is false and `settles` has gone up (or `lastSettledAt` changed) since you last looked; then read it with toriel_read_history. `settles` counts runs settled since the daemon first saw the session; `lastSettleAborted` is set when the latest settle was an abort.",
    inputSchema: SESSION_PARAM,
    annotations: { readOnlyHint: true },
  },
  {
    name: "toriel_send_prompt",
    description:
      "Send a prompt to a session (starts it if it is sleeping). If the session holds staged context (from toriel_create_session), this first prompt carries it (not a / command, which leaves it staged). A session holding an untrusted prompt refuses prompts from here: that hold waits for a person to review and send it.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "number", description: "toriel session id." },
        message: { type: "string", description: "The prompt text." },
      },
      required: ["session", "message"],
      additionalProperties: false,
    },
  },
  {
    name: "toriel_read_history",
    description: "Read a session's conversation as a digest: role and text per turn, no tool output.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "number", description: "toriel session id." },
        last: { type: "number", description: "How many turns back (default 40)." },
      },
      required: ["session"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "toriel_abort",
    description: "Abort the run a session is in.",
    inputSchema: SESSION_PARAM,
    annotations: { destructiveHint: true },
  },
  {
    name: "toriel_stop_session",
    description: "Stop a session's process (the session stays on disk and is woken by the next prompt).",
    inputSchema: SESSION_PARAM,
    annotations: { destructiveHint: true },
  },
  {
    name: "toriel_clear_staged_context",
    description: "Drop a session's staged context without ever sending it.",
    inputSchema: SESSION_PARAM,
  },
];

function text(result: unknown, isError = false): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
  return {
    content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

/** A one-line summary of a session for list output. */
function sessionLine(m: SessionMeta, groups: Record<string, string | null>): string {
  const state = m.compacting ? "compacting" : m.streaming ? "streaming" : m.dead ? "dead" : m.active ? "idle" : m.starting ? "starting" : "inactive";
  const group = m.sessionId ? groups[m.sessionId] : undefined;
  const bits = [
    `#${m.id}`,
    m.sessionName ?? "(unnamed)",
    state,
    m.model,
    `cwd ${m.cwd}`,
    group ? `group ${group}` : undefined,
    m.staged ? (m.stagedUntrusted === true ? "untrusted prompt held" : "staged context") : undefined,
    m.meta ? `meta ${JSON.stringify(m.meta)}` : undefined,
    m.lastSettledAt !== undefined ? `settled ${m.settles ?? 0}x, last ${new Date(m.lastSettledAt).toISOString()}${m.lastSettleAborted ? " (aborted)" : ""}` : undefined,
    m.goal ? `goal: ${m.goal}` : undefined,
  ].filter((x) => x !== undefined);
  return bits.join(" | ");
}

export type TorielHandler = (method: string, params: unknown) => Promise<unknown>;

export function createTorielHandler(port: DaemonPort, onMessage?: (msg: DaemonMessage) => void): TorielHandler {
  // The daemon answers `list` by broadcasting a `sessions` message (the bridge does the same dance): keep the latest and let a
  // caller wait for the one a fresh `list` triggers.
  let latest: SessionMeta[] = [];
  const waiting: Array<() => void> = [];
  port.onMessage((msg) => {
    if (msg.type !== "sessions") {
      return;
    }
    latest = msg.sessions;
    for (const wake of waiting.splice(0)) {
      wake();
    }
    onMessage?.(msg);
  });

  async function freshSessions(timeoutMs = 5000): Promise<SessionMeta[]> {
    // the waker is armed before the request goes out, so the broadcast the `list` triggers can never slip past it
    const saw = latest;
    const sawIt = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref();
      waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    await port.request({ type: "list" });
    await sawIt;
    if (latest === saw) {
      throw new Error("the daemon did not send its session list");
    }
    return latest;
  }

  const str = (args: Record<string, unknown>, key: string): string | undefined => (typeof args[key] === "string" && args[key] !== "" ? (args[key] as string) : undefined);
  const num = (args: Record<string, unknown>, key: string): number | undefined => (typeof args[key] === "number" ? (args[key] as number) : undefined);

  // The daemon gives a spawn or a prompt the input attach; this server never types, so holding it would lock the user out
  // and send permission dialogs where nobody answers them.
  const detach = (session: number) => port.request({ type: "detach", session }).catch(() => undefined);

  async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "toriel_list_sessions": {
        const metas = await freshSessions();
        return text(metas.map((m) => sessionLine(m, loadGroups().assignments)).join("\n") || "no sessions");
      }
      case "toriel_list_groups": {
        return text(loadGroups().groups.join("\n") || "no groups");
      }
      case "toriel_create_session": {
        const cwd = str(args, "cwd");
        if (!cwd) {
          return text("cwd is required", true);
        }
        if (args.plan !== undefined && typeof args.plan !== "boolean") {
          return text("plan must be true or false", true);
        }
        for (const key of ["agent_path", "agent_profile"]) {
          if (args[key] !== undefined && (typeof args[key] !== "string" || args[key] === "")) {
            return text(`${key} must be a non-empty string`, true);
          }
        }
        const meta = args.meta;
        if (meta !== undefined) {
          const bad = metaProblem(meta);
          if (bad) {
            return text(bad, true);
          }
        }
        if (str(args, "agent_path") !== undefined && str(args, "agent_profile") !== undefined) {
          return text("give agent_path or agent_profile, not both", true);
        }
        if (args.prompt !== undefined && typeof args.prompt !== "string") {
          return text("prompt must be a string", true);
        }
        if (args.context !== undefined && typeof args.context !== "string") {
          return text("context must be a string", true);
        }
        if (args.untrustedPrompt !== undefined && typeof args.untrustedPrompt !== "boolean") {
          return text("untrustedPrompt must be true or false", true);
        }
        const prompt = str(args, "prompt");
        const context = str(args, "context");
        const untrusted = args.untrustedPrompt === true;
        if (untrusted) {
          if (prompt === undefined && context === undefined) {
            return text("untrustedPrompt: nothing to hold - give a prompt or a context", true);
          }
          if (args.run === true) {
            return text("untrustedPrompt holds the prompt; not with run: true", true);
          }
        }
        // what the session holds: an untrusted hold is the text delivery would have merged into one prompt, staged for review
        const held = untrusted ? [context, prompt].filter((x) => x !== undefined).join("\n\n") : context;
        if (untrusted && held?.startsWith("/")) {
          // the hold goes out ahead of the user's prompt, so a leading / would let held text pick the command pi runs
          return text("an untrusted hold cannot start with / - it would run as a command; strip it or send it yourself", true);
        }
        if (prompt !== undefined && args.run === true) {
          return text("give either prompt or run: true, not both", true);
        }
        const reply = (await port.request({
          type: "spawn",
          cwd,
          ready: true,
          ...(str(args, "name") ? { name: str(args, "name") } : {}),
          ...(str(args, "agent") ? { agent: str(args, "agent") } : {}),
          ...(str(args, "agent_path") ? { agentPath: str(args, "agent_path") } : {}),
          ...(str(args, "agent_profile") ? { agentProfile: str(args, "agent_profile") } : {}),
          ...(args.plan === true ? { plan: true } : {}),
          ...(meta !== undefined ? { meta: meta as Record<string, string> } : {}),
          ...(str(args, "model") ? { model: str(args, "model") } : {}),
          ...(str(args, "preset") ? { preset: str(args, "preset") } : {}),
          ...(held !== undefined ? { context: held, runContext: args.run === true, ...(untrusted ? { untrustedContext: true } : {}) } : {}),
        })) as { sessionId: number; uuid?: string };
        const group = str(args, "group");
        if (group !== undefined && reply.uuid) {
          const g = loadGroups();
          applySpawnGroup(g, reply.uuid, group);
          saveGroups(g);
        }
        if (prompt !== undefined && !untrusted) {
          // the ordinary prompt path puts a staged context ahead of it, so both arrive as one message
          try {
            await port.request({ type: "prompt", session: reply.sessionId, message: prompt, source: "mcp" });
          } catch (err) {
            // the session exists now: name it, so the caller retries the prompt rather than creating another
            return text(`session ${reply.sessionId} was created but the prompt failed: ${errText(err)}`, true);
          } finally {
            await detach(reply.sessionId);
          }
        } else {
          await detach(reply.sessionId);
        }
        // a slash prompt leaves the context staged (the daemon does not merge into a command); an untrusted hold always is
        const staged = held !== undefined && args.run !== true && (untrusted || prompt === undefined || prompt.startsWith("/"));
        return text({ sessionId: reply.sessionId, uuid: reply.uuid ?? null, staged });
      }
      case "toriel_session_status": {
        const wantId = num(args, "session");
        if (wantId === undefined) {
          return text("session must be a number", true);
        }
        const metas = await freshSessions();
        const m = metas.find((x) => x.id === wantId);
        if (!m) {
          return text(`unknown session ${String(wantId)}`, true);
        }
        return text({ ...m, group: m.sessionId ? (loadGroups().assignments[m.sessionId] ?? null) : null });
      }
      case "toriel_send_prompt": {
        const session = num(args, "session");
        if (session === undefined || typeof args.message !== "string" || args.message.length === 0) {
          return text("session (number) and message are required", true);
        }
        try {
          const reply = (await port.request({
            type: "prompt",
            session,
            message: args.message,
            source: "mcp",
          })) as Record<string, unknown>;
          return text(reply);
        } finally {
          await detach(session);
        }
      }
      case "toriel_read_history": {
        const session = num(args, "session");
        if (session === undefined) {
          return text("session must be a number", true);
        }
        const reply = (await port.request({
          type: "read_history",
          session,
          ...(typeof args.last === "number" ? { last: args.last } : {}),
        })) as { turns: Array<{ role: string; text: string }>; total: number };
        const lines = reply.turns.map((t) => `[${t.role}] ${t.text}`);
        return text(`${lines.join("\n\n")}\n\n(${reply.total} turns total)`);
      }
      case "toriel_abort": {
        const session = num(args, "session");
        if (session === undefined) {
          return text("session must be a number", true);
        }
        await port.request({ type: "abort", session });
        return text(`aborted session ${session}`);
      }
      case "toriel_stop_session": {
        const session = num(args, "session");
        if (session === undefined) {
          return text("session must be a number", true);
        }
        await port.request({ type: "deactivate", session });
        return text(`stopped session ${session}`);
      }
      case "toriel_clear_staged_context": {
        const session = num(args, "session");
        if (session === undefined) {
          return text("session must be a number", true);
        }
        const reply = (await port.request({ type: "stage_clear", session })) as { cleared: boolean };
        return text(reply.cleared ? "staged context dropped" : "the session had no staged context");
      }
      default:
        return text(`unknown tool: ${name}`, true);
    }
  }

  return async (method: string, params: unknown) => {
    if (method === "tools/list") {
      return {
        tools: TORIEL_TOOLS.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        })),
      };
    }
    if (method !== "tools/call") {
      throw new RpcError(-32601, `method not found: ${method}`);
    }
    const { name, arguments: callParams } = (params ?? {}) as { name?: unknown; arguments?: unknown };
    const spec = TORIEL_TOOLS.find((tool) => tool.name === name);
    if (!spec) {
      return text(`unknown tool: ${String(name)}`, true);
    }
    if (callParams !== undefined && (typeof callParams !== "object" || callParams === null || Array.isArray(callParams))) {
      return text("parameters must be an object", true);
    }
    try {
      return await callTool(spec.name, (callParams ?? {}) as Record<string, unknown>);
    } catch (err) {
      return text(errText(err), true);
    }
  };
}
