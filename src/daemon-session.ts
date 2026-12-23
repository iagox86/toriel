// The daemon's record of one session, and the registry that owns them all.
import type * as net from "node:net";
import type { RpcClient } from "@earendil-works/pi-coding-agent";
import type { Suggestion } from "./permissions.ts";
import type { AgentProfile } from "./agents.ts";
import type { DecisionBase } from "./decision-log.ts";
import type { ScopeAssignment } from "./scope-root.ts";
import type { PromptImage } from "./shared.ts";
import type { Todo } from "../pi/extensions/lib/tasks.ts";

export interface DaemonSession {
  id: number;
  cwd: string;
  sessionFile?: string;
  /** Live child process; undefined = inactive. */
  child?: RpcClient;
  /** Settings-file mtime (null = no file) and problems when the child started. */
  settingsMtime?: number | null;
  settingsProblem?: string;
  /** The child answered get_commands with the session bridge's inject command. */
  sessionBridge?: boolean;
  /** Socket holding the exclusive input attach; undefined = nobody. */
  attachedTo?: net.Socket;
  sessionId?: string;
  /** The name the registry shows: `wantedName` when there is one, else what pi last reported. */
  sessionName?: string;
  /** The name toriel decided this session has (claimed, unique); pi's own report is only an observation of it. docs/design.md "Naming". */
  wantedName?: string;
  /** Who set `wantedName`: a user's choice outranks the auto-namer's. */
  nameSource?: "user" | "fork" | "spawn" | "subagent" | "auto";
  /** When pi last had to be told the wanted name again, and how many times in a row without it sticking. */
  nameAssertAt?: number;
  nameAsserts?: number;
  /** Re-asserting stopped after too many tries; reset when the name converges or is set again. */
  nameGaveUp?: boolean;
  model: string;
  provider?: string;
  thinkingLevel?: string;
  ctxTokens?: number | null;
  ctxMax?: number;
  messageCount: number;
  totalTokens: number;
  totalCost: number;
  streaming: boolean;
  /** Context a spawn handed over to hold (toriel's MCP server): the first prompt to reach the session carries it first, stage_clear drops it. In memory only. */
  stagedContext?: string;
  /** The staged context holds a prompt a caller is holding for human review (spawn's `untrustedContext`); the daemon refuses an mcp-sourced prompt while it holds. In memory only. */
  stagedUntrusted?: boolean;
  /** Opaque pairs the creator stamped on the session (spawn's `meta`, toriel's MCP server). In memory only. */
  meta?: Record<string, string>;
  /** Runs settled so far, when the latest did, and whether it was an abort (SessionMeta.settles). In memory only. */
  settles?: number;
  lastSettledAt?: number;
  lastSettleAborted?: boolean;
  /** A compaction is running in the child (manual ones run outside any agent run). */
  compacting: boolean;
  dead: boolean;
  pendingDialog: boolean;
  /** When the open dialog arrived, whatever kind it is, kept in sync with pendingDialog: the sleep grace timestamps it (ticket 435; memory only). */
  dialogAt?: number;
  /** When a prompt was last handed to the child, cleared when a run starts or settles: a prompt in flight is busy (ticket 371). */
  promptSentAt?: number;
  /** A spawn is in flight; prompts arriving meanwhile wait on `starting`. */
  spawning: boolean;
  starting?: Promise<void>;
  /** Last unanswered dialog request, re-sent to newly attached controllers. */
  lastDialog?: Record<string, unknown>;
  /** The grant pi would record for the ask the toriel-grants link last reported (and found uncovered); the next matching dialog carries it. */
  suggestion?: Suggestion;
  /** Set while a manual compaction runs (pi refuses prompts then): messages wait here, in order. */
  held?: HeldPrompt[];
  /** A `!command` the user is running in this session; abort() stops it. */
  localCommand?: AbortController;
  /** The agent profile this session launches with (its tools, prompt, model); undefined = a plain session. */
  agent?: AgentProfile;
  /** A restart under another profile (ticket 396) is in flight: a second load_profile for it is refused (in memory only). */
  restartingProfile?: boolean;
  /** Whether the current model takes images (from pi's model entry); undefined = unknown. */
  acceptsImages?: boolean;
  /** Auto mode (ticket 213): undefined = off, null = on until switched off, a number = on until then (epoch ms). In memory only, never stored. */
  autoUntil?: number | null;
  /** Ends a timed auto mode. */
  autoTimer?: NodeJS.Timeout;
  /** This session's own deny-after (ticket 88), in ms: undefined follows the permissionDenyAfter setting, null is off. */
  denyAfter?: number | null;
  /** Fires when the open permission prompt has waited too long. */
  denyTimer?: NodeJS.Timeout;
  /** The agent's task list (ticket 228), as its toriel-tasks extension last reported it; in memory only, the session file is the record. */
  tasks?: Todo[];
  /** When the list was last reported (ticket 251), and when the run in progress began; memory only. */
  tasksAt?: number;
  runSince?: number;
  /** Plan mode (ticket 229), as the daemon last set it or the toriel-plan extension reported it; the marker file is the truth. */
  plan?: boolean;
  /** The skills this session has read (ticket 317): the load notice fires once per session and per skill, and /clear resets it; memory only, dies with the daemon. */
  loadedSkills?: Set<string>;
  /** Reads of skill files that are still running (ticket 317): the read call's toolCallId -> the skill name, remembered at the call's start so only a successful end announces. A call whose start was seen but that never ends leaves its entry behind (bounded: one per pending read). Memory only. */
  pendingSkillReads?: Map<string, string>;
  /** The write scope this session's child started with (undefined = unscoped), kept for the permission decision log and the feedback snapshot (ticket 239). */
  scope?: ScopeAssignment;
  /** The permission prompt now shown to a controller, with when it arrived and what the decision log will say about it once someone answers (ticket 239). */
  dialogInfo?: { at: number; base: DecisionBase };
}

/** Whether auto mode is on for `s` now. */
export function autoOn(s: Pick<DaemonSession, "autoUntil">, now = Date.now()): boolean {
  return s.autoUntil !== undefined && (s.autoUntil === null || s.autoUntil > now);
}

/** A message sent while a compaction ran, with whatever images came along. */
export interface HeldPrompt {
  text: string;
  images?: PromptImage[];
  /** A message from another session (delivered through the session bridge when released); the rest are the user's own prompts and stay user messages. */
  injected?: boolean;
  /** A message a command generated (ticket 302): released the same way the live path delivers it - never as the user's own prompt. */
  command?: string;
  /** The staged context already inside `text`: staged again if the release fails. */
  staged?: string;
  /** That context came back as an untrusted hold: it is staged again with the marking that says so. */
  stagedUntrusted?: boolean;
}

/** The texts a queue strip shows for held prompts: a command's command (what was typed), the text for everything else. */
export function heldQueueTexts(held: readonly HeldPrompt[]): string[] {
  return held.map((h) => h.command ?? h.text);
}

export type LiveSession = DaemonSession & { child: RpcClient };

/** How a command names a session: by daemon id, or by session file. */
export interface SessionRef {
  session?: number;
  path?: string;
}

/**
 * Refuses an operation that restarts or rewrites a session while it is busy.
 * A manual compaction is not an agent run (no agent_start), but restarting
 * or rewinding under it loses it, so it counts as busy too.
 */
export function requireIdle(s: DaemonSession): void {
  if (s.held) {
    throw new Error("session is compacting; wait for it to finish");
  }
  if (s.streaming) {
    throw new Error("session is working; abort it first");
  }
}

export class SessionRegistry {
  private readonly sessions = new Map<number, DaemonSession>();
  private nextId = 1;

  /** A new, inactive session record; registered immediately. */
  create(cwd: string, sessionFile?: string): DaemonSession {
    const s: DaemonSession = {
      id: this.nextId++,
      cwd,
      sessionFile,
      model: "loading",
      messageCount: 0,
      totalTokens: 0,
      totalCost: 0,
      streaming: false,
      compacting: false,
      dead: false,
      pendingDialog: false,
      spawning: false,
    };
    this.sessions.set(s.id, s);
    return s;
  }

  get(id: number): DaemonSession | undefined {
    return this.sessions.get(id);
  }

  byFile(file: string): DaemonSession | undefined {
    return this.all().find((s) => s.sessionFile === file);
  }

  /** The session a command refers to, by id first, else by file path. */
  find(ref: SessionRef): DaemonSession | undefined {
    if (ref.session !== undefined) {
      return this.sessions.get(ref.session);
    }
    return ref.path ? this.byFile(ref.path) : undefined;
  }

  /** The session with a running child; throws when it is unknown or stopped. */
  live(id: number): LiveSession {
    const s = this.sessions.get(id);
    if (!s?.child) {
      throw new Error("session is not active");
    }
    return s as LiveSession;
  }

  delete(id: number): void {
    this.sessions.delete(id);
  }

  /** A snapshot, so callers may add or remove sessions while looping. */
  all(): DaemonSession[] {
    return [...this.sessions.values()];
  }
}
