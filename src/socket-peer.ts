// Who is on the other end of a daemon socket connection (ticket 375). An agent in an unsandboxed session can reach the socket
// (TORIEL_SOCK is in its environment; toriel's own extensions need it), so a connection that comes from inside a session may send
// only the commands those extensions use. Node has no SO_PEERCRED, so the peer is found the way `ss` finds it: the accepted
// socket's inode (/proc/self/fd), its peer inode and the process holding that (`ss -xnp`, sock_diag), then that process's ancestry
// and environment in /proc. A speed bump, not a wall: an agent that double-forks away from its pi process AND scrubs
// TORIEL_SESSION_ID from its environment is not recognized. The sandbox, which hides the socket, is the wall.
import { execFile } from "node:child_process";
import * as fs from "node:fs";

/** What a connection's peer turned out to be. `unchecked`: the check could not run here (no `ss`, no /proc), so nothing is refused. */
export type PeerVerdict =
  | { kind: "outside" }
  /** `sessionId`: the hosted session the peer belongs to (ticket 379); absent when it is not known yet or the holders disagree. */
  | { kind: "session"; why: string; sessionId?: string }
  | { kind: "gone" }
  | { kind: "unchecked"; why: string };

/** One `ss -xnpH` line: the local and peer inodes and the pids holding the local end. */
export interface SsLine {
  local: number;
  peer: number;
  pids: number[];
}

const SS_LINE = /^\S+\s+\S+\s+\d+\s+\d+\s+.*?\s+(\d+)\s+\S+\s+(\d+)(?:\s+users:\((.*)\))?\s*$/;

/** Parses `ss -xnpH` output; lines it cannot read are skipped. */
export function parseSs(text: string): SsLine[] {
  const out: SsLine[] = [];
  for (const line of text.split("\n")) {
    const m = SS_LINE.exec(line);
    if (!m) {
      continue;
    }
    const pids = [...(m[3] ?? "").matchAll(/pid=(\d+)/g)].map((p) => Number(p[1]));
    out.push({ local: Number(m[1]), peer: Number(m[2]), pids });
  }
  return out;
}

/** The pids holding the other end of the connection whose daemon-side inode is `inode`; undefined when `ss` does not list it. */
export function peerPids(lines: readonly SsLine[], inode: number): number[] | undefined {
  const ours = lines.find((l) => l.local === inode);
  if (!ours) {
    return undefined;
  }
  return lines.find((l) => l.local === ours.peer)?.pids ?? [];
}

/** The side effects the check needs, so tests can fake them. */
export interface PeerIo {
  /** `ss -xnpH` output; throws when it cannot run. */
  ss(): Promise<string>;
  /** The target of /proc/self/fd/N (`socket:[123]`); throws when it cannot be read. */
  selfFd(fd: number): string;
  /** /proc/PID/stat, or undefined when the process is gone. */
  stat(pid: number): string | undefined;
  /** /proc/PID/environ, or undefined when it cannot be read. */
  environ(pid: number): string | undefined;
}

export const realPeerIo: PeerIo = {
  ss: () =>
    new Promise((resolve, reject) => {
      execFile("ss", ["-xnpH"], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    }),
  selfFd: (fd) => fs.readlinkSync(`/proc/self/fd/${fd}`),
  stat: (pid) => readOr(`/proc/${pid}/stat`),
  environ: (pid) => readOr(`/proc/${pid}/environ`),
};

function readOr(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The parent pid from /proc/PID/stat text (the command name, in parentheses, may itself hold spaces and parentheses). */
export function parentOf(stat: string): number | undefined {
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ppid = Number(rest[1]);
  return Number.isInteger(ppid) ? ppid : undefined;
}

/**
 * What the daemon knows about its sessions: its live pi children (pid -> the session's UUID, undefined while pi has not reported
 * it yet) and the ids of every session it hosts.
 */
export interface Hosted {
  childPids: ReadonlyMap<number, string | undefined>;
  sessionIds: ReadonlySet<string>;
}

/** A process found inside a session: why, and which session when that is known. */
export interface SessionSide {
  why: string;
  sessionId?: string;
}

/**
 * Why `pid` is inside a session (an ancestor is one of the daemon's pi children, or it carries a hosted TORIEL_SESSION_ID), or undefined.
 * The ancestry decides first: any process can set TORIEL_SESSION_ID, so one under session A that claims B's id still belongs to A
 * (ticket 379). The environment speaks only for a process that has left every pi child's tree.
 */
export function sessionSide(io: PeerIo, pid: number, hosted: Hosted): SessionSide | undefined {
  let cur: number | undefined = pid;
  for (let i = 0; i < 128 && cur !== undefined && cur > 1; i++) {
    if (hosted.childPids.has(cur)) {
      const owner = hosted.childPids.get(cur);
      return { why: `process ${pid} runs under session process ${cur}`, ...(owner !== undefined ? { sessionId: owner } : {}) };
    }
    const stat = io.stat(cur);
    cur = stat === undefined ? undefined : parentOf(stat);
  }
  const env = io.environ(pid);
  const id = env?.split("\0").find((e) => e.startsWith("TORIEL_SESSION_ID="))?.slice("TORIEL_SESSION_ID=".length);
  if (id !== undefined && hosted.sessionIds.has(id)) {
    return { why: `process ${pid} carries session ${id}'s environment`, sessionId: id };
  }
  return undefined;
}

/** Classifies the peer of a connection whose daemon-side file descriptor is `fd`. */
export async function classifyPeer(io: PeerIo, fd: number | undefined, hosted: Hosted): Promise<PeerVerdict> {
  if (fd === undefined) {
    return { kind: "unchecked", why: "the connection has no file descriptor" };
  }
  let inode: number;
  let text: string;
  try {
    const m = /^socket:\[(\d+)\]$/.exec(io.selfFd(fd));
    if (!m) {
      return { kind: "unchecked", why: `fd ${fd} is not a socket` };
    }
    inode = Number(m[1]);
    text = await io.ss();
  } catch (err) {
    return { kind: "unchecked", why: `cannot look up the peer (${err instanceof Error ? err.message : String(err)})` };
  }
  const pids = peerPids(parseSs(text), inode);
  if (pids === undefined) {
    return { kind: "unchecked", why: "ss does not list the connection" };
  }
  if (pids.length === 0) {
    // a peer that already closed (or one hidden from us): what sent the command cannot be told, so it is not trusted
    return { kind: "gone" };
  }
  if (pids.every((pid) => io.stat(pid) === undefined)) {
    // every holder exited between ss and now (or /proc hides it): what sent the command cannot be told, as for a closed peer
    return { kind: "gone" };
  }
  // every holder counts: one inside a session makes the connection a session's, and holders in two sessions name neither
  const sides = pids.map((pid) => sessionSide(io, pid, hosted)).filter((s): s is SessionSide => s !== undefined);
  if (sides.length === 0) {
    return { kind: "outside" };
  }
  const ids = new Set(sides.map((s) => s.sessionId));
  const only = ids.size === 1 ? sides[0].sessionId : undefined;
  return { kind: "session", why: sides[0].why, ...(only !== undefined ? { sessionId: only } : {}) };
}
