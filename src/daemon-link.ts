// The controller's connection to the daemon: the socket, request/response
// matching, and reconnecting with backoff when the daemon goes away. What the
// messages mean, and what to keep on screen during an outage, is the controller's:
// it hears about them through `LinkHooks`.
import * as net from "node:net";
import { SOCK } from "./config.ts";
import { ensureDaemon } from "./lifecycle.ts";
import { log } from "./log.ts";
import { type BuildInfo, type ClientCommand, type DaemonMessage, type DistributiveOmit, encodeLine, LineSplitter } from "./shared.ts";
import { compareDaemon, type DaemonVerdict, type Hello } from "./version-check.ts";

/** What a controller may still say to a daemon it cannot trust. */
const ALLOWED_WHEN_BLOCKED: ReadonlySet<string> = new Set(["list", "shutdown"]);

const RECONNECT_ATTEMPTS = 20;
const FIRST_LIST_TIMEOUT_MS = 3000;

/** How long an ordinary daemon request waits for an answer. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** How long a prompt request waits (ticket 390): it may start a child and hold for its MCP servers first (75s, `MCP_READY_CAP_MS` in
 *  `daemon-children.ts`), and the same request also covers the child start and the history, so 15s more than the wait - past the
 *  daemon's cap, so its own error reaches the caller instead of the request timing out first. `PROMPT_TIMEOUT_MS` is kept a plain
 *  number rather than importing the cap: daemon-link lives in the controller, not in the daemon's module tree. The relation is
 *  pinned by test/daemon-link.test.ts. */
export const PROMPT_TIMEOUT_MS = 90_000;

/** The default wait for a client command: prompts are the slow ones (see `PROMPT_TIMEOUT_MS`). */
export function requestTimeoutMs(type: ClientCommand["type"]): number {
  return type === "prompt" ? PROMPT_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
}

export interface LinkHooks {
  /** A message from the daemon (responses to `request` never get here). */
  message(msg: DaemonMessage): void;
  /** Whether the first session list of this connection has arrived. */
  loaded(): boolean;
  /** The connection dropped (once per outage); the link reconnects on its own. */
  lost(): void;
  /** About to reconnect: the next session list is the first of a new connection. */
  retrying(): void;
  /** Connected again after an outage. */
  reconnected(): void;
  /** Every retry failed. */
  gaveUp(): void;
  notify(text: string): void;
  /** Once per connection, before the first session list is used: how the daemon's code compares with ours. */
  daemonChecked?(verdict: DaemonVerdict, hello: Hello | undefined): void;
}

export class DaemonLink {
  /** The socket closed and a reconnect is under way. */
  down = false;

  private socket?: net.Socket;
  private disposed = false;
  private reqSeq = 0;
  private readonly responses = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly hooks: LinkHooks;
  private readonly local: BuildInfo;
  /** The daemon of this connection has been compared with us (reset on every connect). */
  private checked = false;
  /** Why nothing but `list`/`shutdown` goes out: the daemon speaks another protocol. */
  private blocked?: string;

  /** `local` is the code this controller runs (build-id.ts), to compare with the daemon's. */
  constructor(hooks: LinkHooks, local: BuildInfo) {
    this.hooks = hooks;
    this.local = local;
  }

  /** Connect, starting the daemon first if nothing answers; resolves once the first session list is in. */
  async open(): Promise<void> {
    try {
      await this.connect();
    } catch {
      await ensureDaemon();
      await this.connect();
    }
  }

  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(SOCK);
      socket.once("connect", () => {
        this.socket = socket;
        this.checked = false;
        this.blocked = undefined;
        // Announce ourselves: the daemon classifies connections by their
        // first command (presence heartbeats vs controllers), and its
        // initial sync + broadcast membership are keyed on that. Without
        // this the controller never enters the broadcast set and misses
        // every session update until its first user-driven command.
        this.send({ type: "list" });
        const splitter = new LineSplitter();
        // Resolve only once the first session list has arrived, so the
        // initial switcher render already knows which sessions are live
        // in pi (no [pi] tag popping in a tick later). Timeout = fallback.
        let resolved = false;
        const done = () => {
          if (!resolved) {
            resolved = true;
            resolve();
          }
        };
        setTimeout(done, FIRST_LIST_TIMEOUT_MS).unref?.();
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
          for (const line of splitter.push(chunk)) {
            try {
              this.receive(JSON.parse(line) as DaemonMessage);
            } catch (err) {
              console.error(`bad daemon line: ${err}`);
            }
          }
          if (this.hooks.loaded()) {
            done();
          }
        });
        socket.on("close", () => {
          if (this.socket === socket) {
            this.lose();
          }
        });
        socket.on("error", () => {});
      });
      socket.once("error", (err) => {
        reject(new Error(`cannot reach daemon at ${SOCK} even after auto-start attempt (${err.message})`));
      });
    });
  }

  /** Compare once per connection: on the daemon's hello, or on its first session list when it never sent one (an older daemon). */
  private check(hello: Hello | undefined): void {
    if (this.checked) {
      return;
    }
    this.checked = true;
    const verdict = compareDaemon(this.local, hello);
    this.blocked = verdict.level === "blocked" ? verdict.text : undefined;
    this.hooks.daemonChecked?.(verdict, hello);
  }

  private receive(msg: DaemonMessage): void {
    if (msg.type === "hello") {
      this.check(msg);
      return;
    }
    if (msg.type === "sessions") {
      this.check(undefined);
    }
    if (msg.type !== "response") {
      this.hooks.message(msg);
      return;
    }
    const pending = this.responses.get(msg.id);
    if (pending) {
      this.responses.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.data);
      } else {
        pending.reject(new Error(msg.error ?? "daemon command failed"));
      }
    }
  }

  /** The socket closed: fail what was waiting, tell the controller, and reconnect with backoff. */
  private lose(): void {
    if (this.disposed || this.down) {
      return;
    }
    this.down = true;
    this.socket = undefined;
    for (const [id, pending] of this.responses) {
      this.responses.delete(id);
      pending.reject(new Error("daemon connection lost"));
    }
    this.hooks.lost();
    void this.reconnect();
  }

  private async reconnect(): Promise<void> {
    let delay = 500;
    for (let attempt = 1; attempt <= RECONNECT_ATTEMPTS && !this.disposed; attempt++) {
      try {
        await ensureDaemon();
        this.hooks.retrying();
        await this.connect();
        this.down = false;
        this.hooks.reconnected();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 5000);
      }
    }
    this.hooks.gaveUp();
  }

  send(msg: Record<string, unknown>): boolean {
    if (!this.socket || this.socket.destroyed) {
      if (this.down) {
        this.hooks.notify("daemon is not connected - reconnecting");
      }
      return false;
    }
    if (this.blocked && !ALLOWED_WHEN_BLOCKED.has(String(msg.type))) {
      this.hooks.notify(`not sent: ${this.blocked}`);
      return false;
    }
    this.socket.write(encodeLine(msg));
    return true;
  }

  /** Send a command with response correlation. */
  request(cmd: DistributiveOmit<ClientCommand, "id">, timeoutMs = requestTimeoutMs(cmd.type)): Promise<unknown> {
    if (this.blocked && !ALLOWED_WHEN_BLOCKED.has(cmd.type)) {
      return Promise.reject(new Error(this.blocked));
    }
    const id = `req-${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      this.responses.set(id, { resolve, reject });
      // a request that never left (no socket, a dead one) fails now, not after the timeout, and says so in the log
      if (!this.send({ ...cmd, id })) {
        this.responses.delete(id);
        log(`controller: ${cmd.type} ${id} not sent (${this.socket ? "socket destroyed" : "no socket"})`);
        reject(new Error("the daemon is not connected"));
        return;
      }
      setTimeout(() => {
        if (this.responses.has(id)) {
          this.responses.delete(id);
          log(`controller: ${cmd.type} ${id} timed out after ${timeoutMs}ms`);
          reject(new Error("daemon request timed out"));
        }
      }, timeoutMs).unref?.();
    });
  }

  /** Close for good: no reconnect follows. */
  close(): void {
    this.disposed = true;
    this.socket?.destroy();
  }
}
