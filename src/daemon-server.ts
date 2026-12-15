// The unix-socket server: turns connections into controllers, lines into
// commands, and closed sockets into released attaches.
import * as net from "node:net";
import type { DaemonContext } from "./daemon-context.ts";
import { makeResponder } from "./daemon-context.ts";
import { dispatch } from "./daemon-dispatch.ts";
import { historyOf } from "./daemon-history.ts";
import { log } from "./log.ts";
import { type ClientCommand, LineSplitter } from "./shared.ts";
import { scopeOf } from "./daemon-schedule.ts";
import { classifyPeer, type PeerVerdict } from "./socket-peer.ts";
import { errText } from "./util.ts";

/** Commands that change permission grants: only a connection that has already announced itself as a controller may send them. */
const GRANT_CHANGES: ReadonlySet<string> = new Set(["permission_add", "permission_revoke", "permission_restore", "permission_preset"]);

/**
 * What toriel's own pi extensions send (toriel-agents, toriel-grants, toriel-goal, toriel-presence) plus `list` (`toriel doctor`'s
 * probe): a connection from inside a session may send these and nothing else (ticket 375). Anything else (answering a permission
 * dialog, a grant change, a prompt to a session, a setting) needs the peer check to say the connection comes from outside every session.
 */
export const SESSION_COMMANDS: ReadonlySet<string> = new Set(["list", "external_register", "message", "permission_check", "agent_spawn", "agents_op", "goal", "schedule_add", "schedule_list", "schedule_op", "watch_add"]);

/**
 * The session a command changes or fires into, for the commands of SESSION_COMMANDS that name one (ticket 379): from inside a
 * session they must name that same session, so an agent cannot schedule prompts into, watch for, set the goal of, or spend the
 * subagents of another, nor plant the grant rows of another's next permission prompt (a `permission_check` that is not a `probe`
 * remembers its suggestion for that session's dialog). `null`: this command does not act on a session (a read: a goal
 * `get`/`history`, a probe, `schedule_list`, and the other session commands), so it needs no peer check. `undefined`: it names
 * none it can be pinned to (a schedule op over every session), which only a peer outside the sessions may send.
 */
export function boundSession(ctx: DaemonContext, cmd: ClientCommand): string | undefined | null {
  switch (cmd.type) {
    case "goal":
      return cmd.action === "get" || cmd.action === "history" ? null : cmd.sessionId;
    case "permission_check":
      return cmd.probe === true ? null : typeof cmd.uuid === "string" ? cmd.uuid : undefined;
    case "agent_spawn":
    case "agents_op":
      return cmd.from;
    case "schedule_add":
    case "schedule_op":
    case "watch_add":
      try {
        return scopeOf(ctx, cmd);
      } catch {
        return undefined;
      }
    default:
      return null;
  }
}

/** Why `cmd` is refused from a peer with verdict `v`, or undefined when it may run. */
export function peerRefusal(ctx: DaemonContext, cmd: ClientCommand, v: PeerVerdict): string | undefined {
  if (v.kind !== "session" && v.kind !== "gone") {
    return undefined;
  }
  const where = v.kind === "gone" ? "its process could not be found" : v.why;
  if (!SESSION_COMMANDS.has(cmd.type)) {
    return `"${cmd.type}" comes only from a toriel controller, and this connection comes from inside a session (${where}); the user types the command in toriel instead`;
  }
  const target = boundSession(ctx, cmd);
  if (target === null || (v.kind === "session" && v.sessionId !== undefined && target === v.sessionId)) {
    return undefined;
  }
  return `"${cmd.type}" from inside a session acts only on that session, and this one names ${target === undefined ? "no single session" : `session ${target}`} (${where})`;
}

/** A new controller's initial sync: its own session view, then the transcript of every live child. */
function syncController(ctx: DaemonContext, socket: net.Socket): void {
  ctx.hub.addController(socket);
  ctx.hub.sendHello(socket);
  ctx.hub.sendSessions(socket);
  for (const s of ctx.registry.all()) {
    if (!s.child) {
      continue;
    }
    if (s.pendingDialog && s.lastDialog) {
      ctx.hub.send(socket, { type: "ui_request", session: s.id, request: s.lastDialog });
    }
    void historyOf(s)
      .then((messages) => ctx.hub.send(socket, { type: "history", session: s.id, messages }))
      .catch((err: unknown) => log(`history session ${s.id} failed: ${err}`));
  }
  log(`controller attached (${ctx.hub.controllerCount} connected)`);
}

/** Release every attach a gone controller held. */
function releaseAttaches(ctx: DaemonContext, socket: net.Socket): void {
  const released = [...ctx.registry.all()].filter((s) => s.attachedTo === socket);
  for (const s of released) {
    s.attachedTo = undefined;
  }
  if (released.length > 0) {
    ctx.hub.broadcastSessions();
  }
  // a dialog raised while attached went only there; unattached, anyone may answer it
  for (const s of released) {
    if (s.pendingDialog && s.lastDialog) {
      ctx.hub.sendToBystanders({ type: "ui_request", session: s.id, request: s.lastDialog }, socket);
    }
  }
}

export function createServer(ctx: DaemonContext): net.Server {
  return net.createServer((socket) => {
    const splitter = new LineSplitter();
    // the peer check (ticket 375) runs once, at the first command a session may not send or that must name the caller's own session
    // (ticket 379); until it settles, later lines wait behind it
    let verdict: Promise<PeerVerdict> | undefined;
    let queue: Promise<void> = Promise.resolve();
    let waiting = 0;
    // setEncoding keeps a multi-byte character that straddles two chunks whole (a per-chunk toString would corrupt it)
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      for (const line of splitter.push(chunk)) {
        let cmd: ClientCommand;
        try {
          cmd = JSON.parse(line) as ClientCommand;
        } catch (err) {
          log(`bad client line: ${err}`);
          continue;
        }
        // free: a session command that acts on no session, which needs no peer check
        const free = SESSION_COMMANDS.has(cmd.type) && boundSession(ctx, cmd) === null;
        if (waiting === 0 && free) {
          handleLine(ctx, socket, cmd);
          continue;
        }
        if (!free) {
          verdict ??= peerVerdict(ctx, socket);
        }
        const check = free ? undefined : verdict;
        waiting++;
        queue = queue.then(async () => {
          const v = check ? await check : undefined;
          waiting--;
          const refusal = v ? peerRefusal(ctx, cmd, v) : undefined;
          if (refusal !== undefined) {
            log(`refused ${cmd.type} from a socket peer: ${refusal}`);
            makeResponder(ctx.hub, socket, cmd.id)(false, refusal);
            return;
          }
          handleLine(ctx, socket, cmd);
        }).catch((err: unknown) => {
          // a throw must not leave a rejected chain behind: later lines would never run, and the unhandled rejection would end the daemon
          log(`queued command ${cmd.type} failed: ${errText(err)}`);
        });
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (ctx.hub.remove(socket) === "controller") {
        releaseAttaches(ctx, socket);
        log(`controller detached (${ctx.hub.controllerCount} connected)`);
      }
    });
  });
}

/** The verdict on a connection's peer, logged when it refuses or cannot be had; a context without a peer check trusts every peer. */
async function peerVerdict(ctx: DaemonContext, socket: net.Socket): Promise<PeerVerdict> {
  if (!ctx.peers) {
    return { kind: "outside" };
  }
  const hosted = { childPids: new Map<number, string | undefined>(), sessionIds: new Set<string>() };
  for (const s of ctx.registry.all()) {
    if (s.sessionId !== undefined) {
      hosted.sessionIds.add(s.sessionId);
    }
    const pid = (s.child as unknown as { process?: { pid?: number } } | undefined)?.process?.pid;
    if (typeof pid === "number") {
      hosted.childPids.set(pid, s.sessionId);
    }
  }
  const fd = (socket as unknown as { _handle?: { fd?: number } })._handle?.fd;
  const v = await classifyPeer(ctx.peers, typeof fd === "number" && fd >= 0 ? fd : undefined, hosted).catch((err: unknown): PeerVerdict => ({ kind: "unchecked", why: errText(err) }));
  if (v.kind !== "outside") {
    log(v.kind === "session" ? `socket peer is inside a session: ${v.why}` : v.kind === "gone" ? "socket peer process not found; refusing its controller commands" : `socket peer check skipped: ${v.why}`);
  }
  return v;
}

function handleLine(ctx: DaemonContext, socket: net.Socket, cmd: ClientCommand): void {
  const res = makeResponder(ctx.hub, socket, cmd.id);
  // Grant changes come from a controller that has announced itself (the real one sends `list` first), so a connection whose
  // first line is a grant change is refused, unsynced. That stops an accidental self-grant; the peer check above is what stops a
  // session's own process from sending one after a `list`.
  if (GRANT_CHANGES.has(cmd.type) && !ctx.hub.isController(socket)) {
    res(false, "grant changes come from a toriel controller, and this connection has not announced itself (send list first)");
    return;
  }
  // one-shot callers (presence heartbeats, the agents and grants extensions) are not controllers: no sync, no attaches
  if ((cmd.type === "external_register" || cmd.type === "message" || cmd.type === "permission_check" || cmd.type === "agent_spawn" || cmd.type === "agents_op") && !ctx.hub.isController(socket)) {
    ctx.hub.addPresenceOnly(socket);
  } else if (!ctx.hub.isKnown(socket)) {
    syncController(ctx, socket);
  }
  void dispatch(ctx, cmd, socket, res).catch((err: unknown) => {
    const msg = errText(err);
    log(`command ${cmd.type} failed: ${msg}`);
    res(false, msg);
  });
}
