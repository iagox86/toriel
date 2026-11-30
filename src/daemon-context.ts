// What every command handler works with: the daemon's collaborators, passed
// explicitly instead of read from module-level state.
import type { PostTurnChecks } from "./daemon-checks.ts";
import type * as net from "node:net";
import type { PeerIo } from "./socket-peer.ts";
import type { BridgeTracker } from "./daemon-bridge.ts";
import type { DaemonNaming } from "./daemon-naming.ts";
import type { ChildManager } from "./daemon-children.ts";
import type { ClientHub } from "./daemon-hub.ts";
import type { WatchManager } from "./daemon-watch.ts";
import type { SessionRegistry } from "./daemon-session.ts";
import type { GrantStore } from "./permissions.ts";
import type { Presence } from "./presence.ts";
import type { PublishedStore } from "./published.ts";
import type { GoalStore } from "./goals.ts";
import type { TipService } from "./daemon-tips.ts";
import type { Scheduler } from "./scheduler.ts";
import type { SubagentManager } from "./daemon-subagents.ts";
import type { ClientCommand } from "./shared.ts";
import type { GoalIdleReminders } from "./daemon-goal-idle.ts";
import type { PresetBook } from "./permission-presets.ts";

export interface DaemonContext {
  registry: SessionRegistry;
  hub: ClientHub;
  children: ChildManager;
  /** Session files currently open in EXTERNAL pi processes (presence extension). */
  presence: Presence;
  /** Injects handed to session bridges and not yet seen in a transcript. */
  bridges: BridgeTracker;
  /** Timed prompts (docs/design.md item 10). */
  scheduler: Scheduler;
  /** File watches behind the "on change" schedules (board 98); absent in a context built without them. */
  watches?: WatchManager;
  /** Sessions published to chat (ticket 269). */
  published: PublishedStore;
  /** One goal per session (ticket 258). */
  goals: GoalStore;
  /** Startup tips and /tip (ticket 300); absent in a context built without them. */
  tips?: TipService;
  /** The idle goal reminder (ticket 361); absent in a context built without it. */
  goalIdle?: GoalIdleReminders;
  /** The checks after edits (ticket 314); absent in contexts that run none. */
  checks?: PostTurnChecks;
  /** Permission grants (docs/permissions.md). */
  grants: GrantStore;
  /** The permission presets, held in memory and written by the daemon alone (by-reference presets, tickets 364-367). */
  presets: PresetBook;
  /** Subagents started by the toriel_agent tool (docs/design.md item 9). */
  subagents: SubagentManager;
  /** The one authority on session names (docs/design.md "Naming"). */
  naming: DaemonNaming;
  /** Finds who is on the other end of a socket connection (ticket 375); absent in a context built without it, which trusts every peer. */
  peers?: PeerIo;
  shutdown(): void;
}

export type Responder = (ok: boolean, error?: string, data?: unknown) => void;

export function makeResponder(hub: ClientHub, socket: net.Socket, id: string | undefined): Responder {
  return (ok, error, data) => {
    if (id !== undefined) {
      hub.send(socket, { type: "response", id, ok, error, data });
    }
  };
}

/** One command type's shape, e.g. Cmd<"prompt">. */
export type Cmd<T extends ClientCommand["type"]> = Extract<ClientCommand, { type: T }>;

/** Refuses to touch a session file that another pi process has open. */
export function requireNotInPi(ctx: DaemonContext, file: string): void {
  if (ctx.presence.has(file)) {
    throw new Error("session is open in another pi process; close it first");
  }
}
