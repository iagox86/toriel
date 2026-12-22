// The session list as one controller should see it.
import type * as net from "node:net";
import { autoOn, type DaemonSession, type SessionRegistry } from "./daemon-session.ts";
import type { GrantStore } from "./permissions.ts";
import type { Presence } from "./presence.ts";
import type { PublishedStore } from "./published.ts";
import { type GoalStore, goalStamp, stateOf } from "./goals.ts";
import { scheduleStripLines } from "./schedule-format.ts";
import type { Scheduler } from "./scheduler.ts";
import type { SubagentManager } from "./daemon-subagents.ts";
import type { SessionMeta, UsageReport } from "./shared.ts";

function metaFor(s: DaemonSession, socket: net.Socket, presence: Presence, usage: ReadonlyMap<string, UsageReport>, scheduler?: Scheduler, grants?: GrantStore, subagents?: SubagentManager, watchProblem?: (id: number) => string | undefined, published?: PublishedStore, goals?: GoalStore): SessionMeta {
  const isPublished = published?.has(s.sessionId) === true;
  const goal = s.sessionId ? goals?.get(s.sessionId) : undefined;
  const granted = s.sessionId && grants ? grants.effective(s.sessionId).length : 0;
  const saved = s.sessionId && grants ? grants.dormantCount(s.sessionId) : 0;
  const sub = subagents?.book.bySession(s.id);
  const active = s.sessionId && scheduler ? scheduler.list(s.sessionId).filter((x) => x.state === "active") : [];
  return {
    id: s.id,
    cwd: s.cwd,
    sessionName: s.sessionName,
    model: s.model,
    provider: s.provider,
    usage: s.provider ? usage.get(s.provider) : undefined,
    thinkingLevel: s.thinkingLevel,
    ctxTokens: s.ctxTokens,
    ctxMax: s.ctxMax,
    sessionId: s.sessionId,
    sessionFile: s.sessionFile,
    messageCount: s.messageCount,
    tokens: Math.round(s.totalTokens),
    cost: Math.round(s.totalCost * 10000) / 10000,
    streaming: s.streaming,
    compacting: s.compacting,
    dead: s.dead,
    active: s.child !== undefined,
    pendingDialog: s.pendingDialog,
    published: isPublished ? true : undefined,
    chatUp: isPublished ? published?.bridgeUp === true : undefined,
    chatProblem: isPublished ? published?.problem : undefined,
    chatChannel: isPublished && s.sessionId ? published?.channels[s.sessionId] : undefined,
    chatServer: isPublished ? published?.server : undefined,
    goal: goal?.text,
    goalState: goal ? stateOf(goal) : undefined,
    goalAt: goal ? goalStamp(goal) : undefined,
    settingsMtime: s.child ? s.settingsMtime : undefined,
    settingsProblem: s.child ? s.settingsProblem : undefined,
    sessionBridge: s.child ? s.sessionBridge : undefined,
    agent: s.agent?.name,
    acceptsImages: s.acceptsImages,
    attachedToYou: s.attachedTo === socket,
    attachedElsewhere: s.attachedTo !== undefined && s.attachedTo !== socket,
    externallyLive: s.sessionFile !== undefined && presence.has(s.sessionFile),
    schedules: active.length > 0 ? active.length : undefined,
    scheduleLines: active.length > 0 && scheduler ? scheduleStripLines(active, new Date(), (id) => scheduler.heldReason(id) ?? watchProblem?.(id)) : undefined,
    nextFire: s.sessionId && scheduler ? scheduler.soonest(s.sessionId) : undefined,
    auto: autoOn(s) ? true : undefined,
    tasks: s.child ? s.tasks : undefined,
    tasksStaleSince: s.child && s.streaming && s.tasks?.some((t) => t.status !== "completed") ? Math.max(s.tasksAt ?? 0, s.runSince ?? 0) || undefined : undefined,
    plan: s.child && s.plan ? true : undefined,
    autoUntil: autoOn(s) && typeof s.autoUntil === "number" ? s.autoUntil : undefined,
    grants: granted > 0 ? granted : undefined,
    nextGrantExpiry: s.sessionId && grants ? grants.soonestExpiry(s.sessionId) : undefined,
    grantsSaved: saved > 0 ? saved : undefined,
    grantPreset: s.sessionId && grants ? grants.preset(s.sessionId)?.name : undefined,
    spawnsQueued: s.sessionId ? subagents?.book.queuedFor(s.sessionId).length || undefined : undefined,
    subagentSlotWait: s.sessionId ? subagents?.slotWait(s.sessionId) : undefined,
    starting: s.spawning && !s.child ? true : undefined,
    staged: s.stagedContext !== undefined ? true : undefined,
    meta: s.meta,
    settles: s.settles,
    lastSettledAt: s.lastSettledAt,
    lastSettleAborted: s.lastSettledAt !== undefined && s.lastSettleAborted ? true : undefined,
    stagedContext: s.stagedContext,
    stagedUntrusted: s.stagedUntrusted === true ? true : undefined,
    subagent: sub ? { state: sub.state, delivered: sub.deliveredAt !== undefined, parent: sub.parent, tokens: sub.tokens, budget: sub.budget, turns: sub.turns, maxTurns: sub.maxTurns, note: sub.note || undefined } : undefined,
  };
}

/** Daemon-owned sessions plus the ones only seen through external pi processes. */
export function sessionMetas(
  registry: SessionRegistry,
  presence: Presence,
  usage: ReadonlyMap<string, UsageReport>,
  socket: net.Socket,
  scheduler?: Scheduler,
  grants?: GrantStore,
  subagents?: SubagentManager,
  watchProblem?: (id: number) => string | undefined,
  published?: PublishedStore,
  goals?: GoalStore,
): SessionMeta[] {
  const metas = registry.all().map((s) => metaFor(s, socket, presence, usage, scheduler, grants, subagents, watchProblem, published, goals));
  const tracked = new Set(metas.map((m) => m.sessionFile).filter((f): f is string => !!f));
  return [...metas, ...presence.pseudoMetas(tracked)];
}
