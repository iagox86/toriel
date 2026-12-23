// toriel daemon: owns pi sessions and their child processes, bridges them to
// controllers over a unix socket. Killing a controller never touches a child.
//
// Session model:
//   active/streaming - live child, run in flight
//   active/idle      - live child, settled
//   inactive         - no child; session file only, lazily respawned
//   dead             - child exited unexpectedly; respawnable
//
// Input on a live session is exclusively attached to one controller socket;
// event streams fan out to every connected controller (viewing is never
// exclusive). Deletes never unlink: files move to the toriel trash dir with a
// restore manifest, because the session file is the only copy of a session.
//
// Run: node daemon.ts   (from a shell where `node` is >= 22.18; children inherit
// this env, including pi settings/auth/extensions.)
import { PostTurnChecks } from "./daemon-checks.ts";
import "./migrate-on-start.ts";
import * as fs from "node:fs";
import { buildInfo } from "./build-id.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { checkGatewaysAtStart } from "./litellm-models.ts";
import { piAgentDir } from "./pi-dir.ts";
import { GOALS_FILE, TIPS_FILE, LITELLM_CACHE_FILE, LOG, PERMISSIONS_FILE, PID_FILE, PROFILE, PUBLISHED_FILE, SCHEDULES_FILE, SANDBOX_TMP_DIR, SHARED_DIR, SOCK, TRASH_DIR } from "./config.ts";
import { BridgeTracker } from "./daemon-bridge.ts";
import { ChildManager } from "./daemon-children.ts";
import type { DaemonContext } from "./daemon-context.ts";
import { acquireDaemonLock, releaseDaemonLock } from "./daemon-lock.ts";
import { ClientHub } from "./daemon-hub.ts";
import { announceExpired } from "./daemon-permissions.ts";
import { sessionMetas } from "./daemon-meta.ts";
import { schedulerHost } from "./daemon-schedule.ts";
import { WatchManager, watchHeldReason } from "./daemon-watch.ts";
import { FileWatcher } from "./file-watch.ts";
import { createServer } from "./daemon-server.ts";
import { SessionRegistry } from "./daemon-session.ts";
import { log } from "./log.ts";
import { DEFAULT_GRANT_LIMITS, GrantStore } from "./permissions.ts";
import { Presence } from "./presence.ts";
import { registerPublished } from "./daemon-published.ts";
import { PublishedStore } from "./published.ts";
import { GoalStore } from "./goals.ts";
import { ChatSupervisor } from "./daemon-chat.ts";
import { DEFAULT_LIMITS, Scheduler } from "./scheduler.ts";
import { SubagentManager } from "./daemon-subagents.ts";
import { pruneSessionState } from "./state-prune.ts";
import { pruneTrash } from "./trash.ts";
import { keepMsFrom, subagentKeepMs, subagentLimitsFrom } from "./subagents.ts";
import { dialogGraceMs, dialogWaitedPastGrace, needsAwake, SleepInhibitor } from "./sleep-inhibit.ts";
import { collectFindings } from "./doctor.ts";
import { DEFAULT_TRASH_RETENTION_DAYS, loadSettings } from "./settings.ts";
import { ensureSettingsFile } from "./settings-file.ts";
import { PROTOCOL, type UsageReport } from "./shared.ts";
import { AutoNamer } from "./daemon-autoname.ts";
import { TipService } from "./daemon-tips.ts";
import { realPeerIo } from "./socket-peer.ts";
import { DaemonNaming } from "./daemon-naming.ts";
import { errText, rotateLog } from "./util.ts";
import { GoalIdleReminders, goalIdleDelay } from "./daemon-goal-idle.ts";
import { PresetBook } from "./permission-presets.ts";

/** Wire the daemon's collaborators together; `shutdown` is late-bound because they need each other first. */
/** A whole number of milliseconds from an env var; anything else (unset, negative, not a number) is undefined. */
function wholeMs(v: string | undefined): number | undefined {
  return v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined;
}

function createContext(shutdown: () => void): DaemonContext {
  const registry = new SessionRegistry();
  const presence = new Presence();
  const usage = new Map<string, UsageReport>();
  const hub = new ClientHub((socket) => sessionMetas(registry, presence, usage, socket, ctx.scheduler, ctx.grants, ctx.subagents, (id) => watchHeldReason(ctx.watches?.problem(id)), ctx.published, ctx.goals), () => ctx.goals.summary(), {
    type: "hello",
    protocol: PROTOCOL,
    build: buildInfo(),
    pid: process.pid,
    sock: SOCK,
    profile: PROFILE,
  });
  // the shared directory every sandboxed command may write (board 190); private to this user. A failure is logged, not fatal: the sandbox then simply has no shared directory
  try {
    fs.mkdirSync(SHARED_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(SHARED_DIR, 0o700);
  } catch (err) {
    log(`could not create the shared directory ${SHARED_DIR}: ${errText(err)}`);
  }
  // the directory sandboxed commands see as /tmp (ticket 204); same handling as the shared directory: without it the sandbox falls back to an empty per-command /tmp
  try {
    fs.mkdirSync(SANDBOX_TMP_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(SANDBOX_TMP_DIR, 0o700);
  } catch (err) {
    log(`could not create the sandbox tmp directory ${SANDBOX_TMP_DIR}: ${errText(err)}`);
  }
  // a new install has no settings file, and without one nothing shows which defaults can be changed
  try {
    const made = ensureSettingsFile();
    if (made !== undefined) {
      log(`created the settings file ${made} with the defaults`);
    }
  } catch (err) {
    log(`could not create the settings file: ${errText(err)}`);
  }
  const startSettings = loadSettings().settings;
  const fromSettings = subagentLimitsFrom(startSettings);
  // the environment wins over the settings (mainly for tests, which cannot wait out minutes)
  const subagentLimits = { ...fromSettings, idleMs: keepMsFrom(process.env.TORIEL_SUBAGENT_IDLE_MS, fromSettings.idleMs), noticeMs: keepMsFrom(process.env.TORIEL_SUBAGENT_IDLE_NOTICE_MS, fromSettings.noticeMs), maxMs: keepMsFrom(process.env.TORIEL_SUBAGENT_MAX_MS, fromSettings.maxMs) };
  const bridges = new BridgeTracker();
  const grants = new GrantStore(PERMISSIONS_FILE, Date.now, { perSession: loadSettings().settings.permissionGrantLimit ?? DEFAULT_GRANT_LIMITS.perSession });
  // presets by reference (tickets 364-367): read once now, then changed only by user commands; a session on a preset has its grants live
  const presetBook = new PresetBook();
  presetBook.load();
  if (presetBook.problem) {
    log(`permission presets: ${presetBook.problem}`);
  }
  grants.setPresetSource((name) => presetBook.get(name));
  const children = new ChildManager(hub, usage, bridges, subagentLimits, grants);
  // the scheduler's host reads the context lazily, so it can be built inside it
  // every scheduler event may have changed the set of schedules, so the file watches ("on change" schedules, board 98) follow it
  const host = schedulerHost(() => ctx, usage);
  const scheduler = new Scheduler(
    {
      ...host,
      event: (e) => {
        host.event(e);
        ctx.watches?.sync();
      },
    },
    SCHEDULES_FILE,
    {
      ...DEFAULT_LIMITS,
      dailyFires: loadSettings().settings.scheduleDailyLimit ?? DEFAULT_LIMITS.dailyFires,
      // tests only: a shorter floor for --until / --while checks, so a test need not wait out 10 s
      minCheckIntervalMs: wholeMs(process.env.TORIEL_SCHEDULE_MIN_CHECK_MS) ?? DEFAULT_LIMITS.minCheckIntervalMs,
    },
  );
  const naming = new DaemonNaming(registry, hub);
  const ctx: DaemonContext = { registry, hub, children, presence, bridges, scheduler, watches: new WatchManager(scheduler, new FileWatcher()), grants, presets: presetBook, published: new PublishedStore(PUBLISHED_FILE), goals: new GoalStore(GOALS_FILE), tips: new TipService({ file: TIPS_FILE, log, busy: () => registry.all().some((s) => s.streaming) }), subagents: new SubagentManager(() => ctx, subagentLimits, subagentKeepMs(startSettings, process.env.TORIEL_SUBAGENT_KEEP_MS)), naming, peers: realPeerIo, shutdown };
  // a session going idle is what a waiting schedule is looking for, and what starts a gap loop's countdown
  const autoNamer = new AutoNamer(naming, { log });
  // the idle goal reminder (ticket 361): held by the same usage budget as scheduled runs; timers live in memory only
  ctx.goalIdle = new GoalIdleReminders(() => ctx, { delayMs: goalIdleDelay(), budget: (uuid) => host.budget?.(uuid), log });
  ctx.checks = new PostTurnChecks(() => ctx, { log });
  children.onToolEvent = (s, event) => ctx.checks?.noteTool(s, event);
  children.onSettled = (s, info) => {
    s.promptSentAt = undefined;
    void ctx.checks?.onSettled(s, info);
    ctx.subagents.onSettled(s);
    ctx.goalIdle?.onSettled(s, info);
    void autoNamer.onSettled(s);
    if (s.sessionId) {
      ctx.scheduler.runFinished(s.sessionId);
    }
    ctx.scheduler.poke();
  };
  children.onAssistantMessage = (s, message) => {
    ctx.subagents.onMessage(s, message);
    ctx.goalIdle?.noteAssistant(s, message?.stopReason);
  };
  children.onActivity = (s) => ctx.subagents.onActivity(s);
  children.onRunStart = (s) => {
    s.promptSentAt = undefined;
    ctx.checks?.onRunStart(s);
    ctx.goalIdle?.onRunStart(s);
    if (s.sessionId && ctx.published.takeResume(s.sessionId)) {
      log(`session ${s.id} is in use again: published to chat again (it was published when parked)`);
      ctx.hub.broadcastSessions();
    }
  };
  children.onStopped = (s, crash) => {
    ctx.checks?.forget(s);
    ctx.goalIdle?.forget(s);
    ctx.subagents.onStopped(s, crash);
  };
  children.onNameObserved = (s, observed) => naming.noteObserved(s, observed);
  return ctx;
}

async function pruneStartupState(): Promise<void> {
  try {
    const infos = await SessionManager.listAll();
    // trash first, so a profile whose trash entry just expired is dropped in the same pass
    const expired = pruneTrash(TRASH_DIR, loadSettings().settings.trashRetentionDays ?? DEFAULT_TRASH_RETENTION_DAYS);
    if (expired > 0) {
      log(`trash: removed ${expired} file(s) older than the retention period`);
    }
    const trashed = fs.existsSync(TRASH_DIR) ? fs.readdirSync(TRASH_DIR).filter((f) => f.endsWith(".jsonl")) : [];
    const dropped = pruneSessionState({ files: infos.map((i) => ({ path: i.path, id: i.id })), trashed });
    if (dropped.agents > 0 || dropped.handled > 0) {
      log(`pruned stale state: ${dropped.agents} session profile(s), ${dropped.handled} handled path(s)`);
    }
  } catch (err) {
    log(`pruning stale state failed: ${errText(err)}`);
  }
}

async function main(): Promise<void> {
  let shuttingDown = false;
  const ctx = createContext(() => shutdown());
  const server = createServer(ctx);

  function shutdown(): void {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log("daemon shutting down");
    server.close();
    ctx.scheduler.stop();
    ctx.watches?.stop();
    inhibitor.stop();
    chat.stop();
    ctx.children.stopAll(ctx.registry.all());
    fs.rmSync(SOCK, { force: true });
    releaseDaemonLock(PID_FILE);
    process.exit(0);
  }

  const chat = new ChatSupervisor(ctx);
  const inhibitor = new SleepInhibitor({ log });
  const keepAwake = (): void => {
    const { settings } = loadSettings();
    if (process.env.TORIEL_NO_INHIBIT === "1" || settings.preventSleep === false) {
      inhibitor.update(false);
      return;
    }
    const graceMs = dialogGraceMs(settings.sleepDialogGrace);
    const sessions = ctx.registry.all();
    const now = Date.now();
    // what each session is still waiting on beyond itself: the subagents it parented, started or queued, as the sleep logic reads them (ticket 435)
    const subagent = ctx.subagents.book;
    const waits = [
      ...subagent.running().map((r) => ({ parent: r.parent, session: r.session, background: r.background, state: r.state })),
      ...subagent.waitingSpawns().map((q) => ({ parent: q.parent, background: false, state: "queued" })),
    ];
    const awake = needsAwake(sessions, ctx.scheduler.list(), now, graceMs, waits);
    if (awake) {
      inhibitor.update(true);
      return;
    }
    // ticket 435: say so when a dialog that outstayed its grace is what let the machine sleep
    inhibitor.update(false, inhibitor.held && dialogWaitedPastGrace(sessions, now, graceMs) ? "a dialog has waited past the sleepDialogGrace window" : undefined);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const lock = acquireDaemonLock(PID_FILE);
  if (!lock.acquired) {
    // the socket (and with it the running daemon's clients) must not be taken over
    const msg = `a toriel daemon is already running (pid ${lock.pid}, lock ${PID_FILE}); not starting another`;
    log(msg);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  }
  log("daemon starting");
  fs.rmSync(SOCK, { force: true });
  // The socket is an unauthenticated command channel (spawn, prompt, ...), so it
  // must be owner-only from the moment it exists: the umask covers the bind,
  // the chmod covers a umask that was looser than we asked for.
  const prevMask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(SOCK, resolve);
    });
  } catch (err) {
    // the daemon runs detached with no stdio, so the log is the only place this shows
    log(`cannot listen on ${SOCK}: ${errText(err)}`);
    releaseDaemonLock(PID_FILE);
    process.exit(1);
  } finally {
    process.umask(prevMask);
  }
  fs.chmodSync(SOCK, 0o600);
  log(`listening on ${SOCK} (pid ${process.pid})`);
  ctx.scheduler.start();
  ctx.watches?.sync(); // re-arm the file watches of the schedules the file brought back
  ctx.grants.load();
  ctx.published.load();
  ctx.goals.load();
  // published sessions nobody has opened since this daemon started still get their channel
  registerPublished(ctx).catch((err: unknown) => log(`registering the published sessions failed: ${errText(err)}`));
  chat.start(); // after the socket serves: the bridge is a controller of this daemon
  // timed grants lapse by themselves (the store never matches an expired one); this only says so
  const grantKeeper = setInterval(() => announceExpired(ctx, ctx.grants.sweep()), 30_000);
  grantKeeper.unref();
  // tips (ticket 300): a refill is never on the startup path; the first look waits two minutes, then one every half hour (each does nothing unless one is due and no session works)
  const tipKeeper = setInterval(() => void ctx.tips?.maybeRefill(), 30 * 60_000);
  tipKeeper.unref();
  setTimeout(() => void ctx.tips?.maybeRefill(), 2 * 60_000).unref();
  // finished subagents leave the switcher after a grace window; the sweep reads lineage and file times, so it needs no state of its own
  const sweepSubagents = (): void => {
    ctx.subagents.sweep().catch((err: unknown) => log(`subagent sweep failed: ${errText(err)}`));
  };
  const subagentKeeper = setInterval(sweepSubagents, Math.max(100, Math.min(30_000, ctx.subagents.keepMs / 2)));
  subagentKeeper.unref();
  sweepSubagents();
  // a subagent wedged inside one tool call never ends a message, so the turn and token limits cannot see it
  const watchdogEvery = [ctx.subagents.limits.idleMs, ctx.subagents.limits.noticeMs, ctx.subagents.limits.maxMs].filter((ms) => ms > 0);
  if (watchdogEvery.length > 0) {
    const watchdog = setInterval(() => ctx.subagents.checkWatchdog(), Math.max(100, Math.min(30_000, Math.min(...watchdogEvery) / 4)));
    watchdog.unref();
  }
  const awakeKeeper = setInterval(keepAwake, 5_000);
  awakeKeeper.unref();
  // the start-up self-check: every finding is logged, the controller's notice line shows the ones that matter most
  const startupAudit = { permissionSystem: loadSettings().settings.warnNoPermissionSystem !== false, startup: [], litellmCacheFile: LITELLM_CACHE_FILE };
  for (const f of collectFindings(startupAudit)) {
    log(`${f.advisory ? "NOTE" : "WARNING"} [${f.level}]: ${f.message}`);
  }
  // ticket 221: ask litellm once about its routes, after the socket is serving and off the event loop; the answer is cached, the controller's
  // notice line and /doctor read it from there (once per daemon start: models.json changes are caught by the next start or `toriel doctor`)
  checkGatewaysAtStart(piAgentDir(), LITELLM_CACHE_FILE)
    .then((cached) => {
      for (const f of cached ? collectFindings(startupAudit).filter((x) => x.id === "litellm-models" || x.id === "bifrost-models") : []) {
        log(`${f.advisory ? "NOTE" : "WARNING"} [${f.level}]: ${f.message}`);
      }
    })
    .catch((err: unknown) => log(`litellm check failed: ${errText(err)}`));

  // Prune external presence registrations whose pi exited, whose session
  // file was deleted (e.g. via pi's resume picker), or that stopped
  // heartbeating.
  const pruner = setInterval(() => {
    const dropped = ctx.presence.prune();
    for (const { file, reason } of dropped) {
      log(`external presence dropped (${reason}): ${file}`);
    }
    if (dropped.length > 0) {
      ctx.hub.broadcastSessions();
    }
  }, 3_000);
  pruner.unref();

  // the log lives for as long as the daemon does; keep it bounded
  rotateLog(LOG);
  // drop state keyed by sessions that no longer exist (profiles, handled paths): once per start, a while after it, so the
  // scan of every session file never competes with the first attach
  setTimeout(() => void pruneStartupState(), 30_000).unref();
  setInterval(() => void pruneStartupState(), 24 * 3_600_000).unref();
  const logKeeper = setInterval(() => rotateLog(LOG), 10 * 60_000);
  logKeeper.unref();

  // Orphaning check: if our socket file is deleted (rm -rf of the runtime dir),
  // no controller can ever reach us again, so exit instead of haunting.
  // (A crashed child is noticed by its exit event, not by polling it.)
  const poller = setInterval(() => {
    if (!fs.existsSync(SOCK)) {
      log("socket file removed - orphaned daemon exiting");
      shutdown();
    }
  }, 15_000);
  poller.unref();
}

await main();
