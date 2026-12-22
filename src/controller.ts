// toriel controller: a TUI over the daemon socket. Dumb by design - it
// renders, switches, and prompts; the daemon owns everything else.
//
// Session view: left-arrow on an empty editor opens the switcher; /abort and
// /exit are intercepted here (never forwarded to the child); everything else
// goes to the child. No ctrl chords in the session view.
// Switcher: up/down select, enter/right open, esc closes, ctrl-n/x/r/g
// manage, command box takes /new /kill /rename /group /exit /help.
//
// Run: node controller.ts
import * as fs from "node:fs";
import {
  isKeyRelease,
  Key,
  matchesKey,
  ScrollView,
  Text,
  truncateToWidth,
  TuiAltScreen,
  type EditorTheme,
  type VStack,
} from "@earendil-works/pi-tui";
import { loadLineage, type Lineage } from "./lineage.ts";
import { bannerText, childCost, relationOf } from "./session-tree.ts";
import { uniqueName } from "./session-id.ts";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "./commands.ts";
import { MacroLibrary } from "./macros.ts";
import { loadAgents } from "./agents.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildInfo } from "./build-id.ts";
import { explainMcpFailure } from "./mcp.ts";
import { performanceReviewSeed } from "./session-commands.ts";
import { PermissionNotifier, notifySend } from "./permission-notify.ts";
import { getTiming } from "./timing.ts";
import { DIALOG_METHODS, HISTORY_FILE, KEY_LOG, LITELLM_CACHE_FILE, PROFILE } from "./config.ts";
import { DaemonLink } from "./daemon-link.ts";
import { buildLayouts } from "./layout.ts";

import { dialogOwner } from "./dialog-route.ts";
import { DEFAULT_GRANT_DURATIONS, type DialogRequest, DialogPanel, isTextDialog, resolvedDialogNote, withOrigin, withOwnLayout } from "./dialogs.ts";
import { configureEditorKeys, type EditorDraft, InputEditor } from "./editor.ts";
import { type ImageBlock, lastLine } from "./format.ts";
import { RewindPicker } from "./rewind-picker.ts";
import { CommandAutocomplete } from "./autocomplete.ts";
import { HistorySearch } from "./history-search.ts";
import { SecretPrompt } from "./secret-prompt.ts";
import { loadSettings, resolveChildConfig, settingsMtime } from "./settings.ts";
import { PasteTldr, TLDR_PROMPT, TLDR_TIMEOUT_MS } from "./paste-tldr.ts";
import { runSummarizer, summaryModel } from "./summarize.ts";
import { loadCommands, mergeHistory, recordCommand, trimCommands } from "./history.ts";
import { rewindTargets } from "./rewind.ts";
import { guardClicks } from "./click-guard.ts";
import { autocompleteMaxVisible, hideThinkingBlock, wheelScrollLines } from "./pi-settings.ts";
import { SessionActions } from "./session-actions.ts";
import type { GoalEvent, GoalSummary } from "./goals.ts";
import { changedGoals, goalLineText, placeGoalLines, sameGoalEvents } from "./goal-lines.ts";
import { SwitcherActions } from "./switcher-actions.ts";
import { killServer } from "./lifecycle.ts";
import { compareDaemon, describeDaemon, type DaemonVerdict, type Hello } from "./version-check.ts";
import { selectListTheme } from "./pi-theme.ts";
import { STALE_AFTER_MS, stripLines as taskStripLines } from "../pi/extensions/lib/tasks.ts";
import {
  displayName,
  sessionKey,
  type LocalSession,
} from "./session-list.ts";
import { AUTO_ANSWERED_NOTICE, AUTO_DENIED_NOTICE, SKILL_LOADED_NOTICE, type ClientCommand, type DaemonMessage, type DistributiveOmit, GRANT_ANSWERED_NOTICE, type SessionMeta } from "./shared.ts";
import { drifted } from "./drift.ts";
import { MOUSE_OFF, MOUSE_ON, mouseNotice, nextMouse, parseMouseArg } from "./mouse.ts";
import { openUrl } from "./open-url.ts";
import { collectFindings } from "./doctor.ts";
import { summarizeFindings } from "./resources.ts";
import { clearTransient, viewFromHistory } from "./resync.ts";
import { buildStatusLine, fleetStats, bridgeNotice, settingsNotice } from "./status.ts";
import { ActivityLine, floorActivity, queuedActivity } from "./activity.ts";
import { Dimmed } from "./components.ts";
import { WindowedContainer } from "./windowed-container.ts";
import { ChoicePanel } from "./choice-panel.ts";
import { Attachments } from "./attachments.ts";
import { ClipboardActions } from "./clipboard-actions.ts";
import { CompletionSources } from "./completion-sources.ts";
import { ClipboardTerminal } from "./clipboard-terminal.ts";
import { InfoPanel } from "./info-panel.ts";
import { decorateMatch, type Match, TranscriptSearch } from "./transcript-search.ts";
import type { ToolRun } from "./tool-run.ts";
import { accent, assertTruecolor, attention, dim, OSC_RESET_BG, OSC_SET_BG, streaming, themeProblem } from "./theme.ts";
import { Switcher, } from "./switcher.ts";
import {
  applyEvent,
  dropEcho,
  echoUser,
  type Item,
  itemsFromFile,
  itemsFromMessages,
  newView,
  attachCallNote,
  noteRow,
  stagedRow,
  type SessionView,
  showRawError,
} from "./transcript.ts";
import { mayWake, WakeOnType } from "./wake-on-type.ts";
import { errText, fireAndReport } from "./util.ts";
import { log } from "./log.ts";
import { showTip } from "./tip-command.ts";

configureEditorKeys();
const editorTheme: EditorTheme = {
  borderColor: dim,
  selectList: selectListTheme,
};

/** Only the newest tool run advertises ctrl-o; the hint on every line is noise. */
function markLatestRun(view: SessionView): void {
  const runs = view.items.filter((i) => i.kind === "tools");
  runs.forEach((run, i) => {
    (run.component as ToolRun).showHint = i === runs.length - 1;
  });
}

const SWITCHER_HISTORY = "<switcher>";
// How long a reason typed on the select waits for the chained input dialog.
const REASON_FRESH_MS = 10_000;
const timing = getTiming("controller");

class Controller {
  tui: TuiAltScreen;
  chatRoot = new WindowedContainer();
  chatLayout: VStack;
  switcherLayout: VStack;
  scroll: ScrollView;
  statusLine = new Text("", 0, 0);
  /** "FORK of X" above the chat box while viewing a child session; empty otherwise. */
  banner = new Text("", 0, 0);
  scheduleStrip = new Text("", 0, 0);
  /** The task and schedule rows of scheduleStrip; the paste tl;dr rows (ticket 394) are added under them. */
  private stripBase: string[] = [];
  /** A one-line tl;dr per large paste in the box, from the summary model, in the background. */
  private readonly pasteTldr = new PasteTldr(
    async (text, signal) => {
      const settings = loadSettings().settings;
      return await runSummarizer({ piCli: resolveChildConfig(settings).piCli, model: summaryModel(), transcript: text, prompt: TLDR_PROMPT, timeoutMs: TLDR_TIMEOUT_MS, signal });
    },
    () => {
      this.drawStrip();
      this.tui.requestRender();
    },
  );
  /** The `pasteTldr` setting, re-read only when the settings file changes (it is asked on every keystroke while a paste is in the box). */
  private tldrSetting: { mtime: number | null | undefined; on: boolean } = { mtime: undefined, on: true };
  /** Viewing an agent-started session: its chat box gets the accent border. */
  private childBorder = false;
  private lineageCache: { at: number; data: Lineage } = { at: 0, data: {} };
  activityLine = new ActivityLine();
  dialogPanel = new DialogPanel();
  /** Pings the desktop for a prompt in a session that is not on screen; tests replace the sender. */
  permissionNotifier = new PermissionNotifier(notifySend((line) => (KEY_LOG ? fs.appendFileSync(KEY_LOG, `${line}\n`) : undefined)));
  infoPanel = new InfoPanel();
  choicePanel = new ChoicePanel();
  rewindPicker = new RewindPicker();
  historySearch = new HistorySearch();
  /** ctrl-f in a session: find text anywhere in the transcript (ticket 363). */
  transcriptSearch = new TranscriptSearch();
  /** Where the view was when the transcript search opened, for ctrl-g to go back to. */
  private searchReturn?: { top: number; following: boolean };
  /** The prompt for a secret (askSecret); while it is open it owns every key. */
  private secretPrompt = new SecretPrompt();
  private secretDraft: EditorDraft | undefined;
  private secretDone: ((value: string | undefined) => void) | undefined;
  /** Show full tool blocks instead of one summary line per run. */
  toolsExpanded = false;
  /** Session whose messages currently back the editor's up-arrow history. */
  private historyFor: string | null = null;
  /** Hide assistant thinking blocks (ctrl-t); starts from pi's setting. */
  thinkingHidden = hideThinkingBlock();
  private activityTimer?: ReturnType<typeof setInterval>;
  editor: InputEditor;
  switcher = new Switcher();
  private readonly link: DaemonLink;

  /** Daemon-known sessions by daemon id. */
  sessions = new Map<number, SessionMeta>();
  /** A goal summary per session UUID, from the daemon's session lists (ticket 258): rows without a live meta fall back to it. */
  goalSummaries: Record<string, GoalSummary> = {};
  /** Each session's goal events by UUID, as last fetched (ticket 348): laid into a view at once when it is built, then fetched again. */
  private goalLogs = new Map<string, GoalEvent[]>();
  /** Sessions from the filesystem (listAll), by session file path. */
  local = new Map<string, LocalSession>();
  /** Transcript state by canonical key (session file path, or daemon:N). */
  views = new Map<string, SessionView>();
  /** Last message text per session key, for the switcher description. */
  summaries = new Map<string, string>();
  readonly attachments = new Attachments();
  private readonly clip: ClipboardActions;
  private readonly completions: CompletionSources;
  /** Path key of the session on screen; null = none (switcher behind). A change is where a "switch" begins for `toriel --timing` (ticket 225). */
  private _viewing: string | null = null;
  get viewing(): string | null {
    return this._viewing;
  }
  /** Every assignment (switcher, fork, spawn resolve, key migration) begins the switch here, so its whole work span is timed, keyed or not. */
  set viewing(key: string | null) {
    if (timing.enabled && key !== this._viewing) {
      timing.begin("switch", { session: key ?? undefined, ...this.timingFields(key) });
    }
    this._viewing = key;
  }

  switching: SwitcherActions;
  session: SessionActions;
  /** Spawn/adopt resolved by the daemon's next session list: enter it then. */
  pendingEnterId: number | null = null;
  /** Prompt to send once pendingEnterId resolves, with a generated command, if any (ticket 302). */
  pendingPrompt: { text: string; command?: string } | null = null;
  /** The last subagentSlotWait each session's meta carried (ticket 436): pi carries no meta, so events between two broadcasts take the wait from here for the strip's wording. */
  private readonly slotWaits = new Map<string, { place: number; total: number }>();
  /** pi's slash commands for the viewed session (from the daemon). */
  piCommands: Array<{ name: string; description?: string }> = [];
  private commandsFor: string | null = null;
  private readonly wakeOnType = new WakeOnType({
    text: () => this.editor.getText(),
    allowed: () => {
      const meta = this.viewing ? this.metaForPath(this.viewing) : undefined;
      const ok = mayWake(this.viewing ?? undefined, meta, this.switching.isOpen);
      log(`wake-on-type: fire check allowed=${ok} viewing=${this.viewing ?? "none"} switcherOpen=${this.switching.isOpen} meta=${meta ? `id=${meta.id} active=${String(meta.active)} subagent=${String(meta.subagent)}` : "none"}`);
      return ok;
    },
    wake: () => void this.session.wakeForTyping(),
  });
  /** Editor text from before ctrl-r, restored on cancel. */
  private searchDraft: EditorDraft | undefined;
  /** The daemon's initial session list has arrived (false while connecting or reconnecting). */
  private sessionsLoaded = false;
  /** Views still to be replaced by the daemon's replay after a reconnect. */
  private staleViews = new Set<string>();
  /** toriel has the mouse (reporting on); /mouse off hands it to the terminal. */
  private mouseOn = true;
  /** Required toriel resources missing from the pi agent dir; re-checked with the session list. */
  private resourceNotice = "";
  /** This controller's own code and the daemon's, as last compared (on every connect). */
  private readonly build = buildInfo();
  readonly macros = new MacroLibrary({ switcher: SWITCHER_COMMANDS, session: SESSION_COMMANDS });
  private daemonVerdict: DaemonVerdict = { level: "ok" };
  /** The startup tip (ticket 300) is asked for once, at the first daemon that checks out; a reconnect shows none. */
  private tipAsked = false;
  private daemonHello?: Hello;
  private flash = "";
  private flashTimer?: ReturnType<typeof setTimeout>;
  private listTimer?: ReturnType<typeof setInterval>;

  constructor() {
    this.switching = new SwitcherActions(this);
    this.session = new SessionActions(this);
    this.link = new DaemonLink({
      message: (msg) => this.handleDaemonMessage(msg),
      loaded: () => this.sessionsLoaded,
      lost: () => this.onDaemonLost(),
      retrying: () => {
        this.sessionsLoaded = false;
      },
      reconnected: () => {
        this.renderChrome();
        this.notify("reconnected to the toriel daemon");
      },
      gaveUp: () => {
        process.stdout.write("\ntoriel daemon disconnected and did not come back; exiting.\n");
        this.dispose();
      },
      notify: (text) => this.notify(text),
      daemonChecked: (verdict, hello) => this.onDaemonChecked(verdict, hello),
    }, this.build);
    this.clip = new ClipboardActions(this, {
      canPaste: () => this.canPaste(),
      secretTurn: () => this.secretPrompt.turn,
      pasteSecret: (text) => this.pasteSecret(text),
    });
    this.completions = new CompletionSources(this);
    this.tui = guardClicks(
      new TuiAltScreen(new ClipboardTerminal(() => this.clip.onMiddleClick()), true, undefined, {
        wheelScrollLines: wheelScrollLines(),
        copySelection: (text) => this.clip.copyText(text),
        openUrl: (url) => openUrl(url, (text) => this.notify(text)),
      }),
    );
    if (timing.enabled) {
      this.instrumentTiming();
    }
    this.scroll = new ScrollView(this.chatRoot, { follow: "end", primary: true, overscroll: "chain", scrollbar: "auto" });
    // the transcript draws only what is in view (ticket 225); ScrollView knows where that is from the previous frame
    this.chatRoot.viewport = () => ({ top: this.scroll.scrollTop, height: this.scroll.viewportHeight, following: this.scroll.isFollowingEnd });
    this.chatRoot.onShift = (lines) => this.scroll.scrollBy(lines);
    this.chatRoot.screenRows = () => this.tui.terminal.rows;
    // the transcript search's match, in reverse video while the search is open
    this.chatRoot.decorate = (child, lines) => {
      const m = this.transcriptSearch.isOpen ? this.transcriptSearch.shown() : undefined;
      return m && m.component === child ? decorateMatch(lines, m) : lines;
    };
    this.editor = new InputEditor(this.tui, editorTheme, { paddingX: 1 });
    this.editor.setAutocompleteMaxVisible(autocompleteMaxVisible());
    // looked up at every redraw: a leading `!` (a shell command, not a message) turns the border to the warning colour as it is typed
    this.editor.borderColor = (s) => {
      if (!this.switching.isOpen && /^\s*!/.test(this.editor.getText())) {
        return streaming(s);
      }
      return this.childBorder ? accent(s) : dim(s);
    };
    this.editor.setAutocompleteProvider(
      new CommandAutocomplete(() => ({
        switcher: this.switching.isOpen,
        headerSelected: this.switching.isOpen && this.switcher.currentIsHeader(),
        piCommands: this.piCommands,
        macros: this.macros.specs(this.switching.isOpen ? "switcher" : "session"),
        cwd: (this.viewing && (this.metaForPath(this.viewing)?.cwd ?? this.local.get(this.viewing)?.cwd)) || process.cwd(),
        sources: {
          models: () => this.completions.models(),
          thinkingLevels: () => this.completions.thinkingLevels(),
          groups: () => this.switching.groups.groups,
          mcpServers: () => this.completions.mcpServers(),
          presets: () => this.completions.presets(),
          agents: () => loadAgents(process.cwd()).agents,
        },
      })),
    );
    this.editor.debugLog = KEY_LOG;
    this.editor.onSubmit = (text) => {
      this.wakeOnType.cancel();
      this.submit(text);
    };
    // one hook owns the box's changes: the ctrl-f filter while it is live, else wake-on-type.
    // Setting onChange here only - the switcher filter must not swap it, or a switcher visit
    // would leave the hook undefined and silence wake-on-type until restart.
    this.editor.onChange = (text) => {
      this.syncPastes();
      if (this.switching.filter.live) {
        this.switching.filter.liveText(text);
        return;
      }
      this.wakeOnType.onText(text);
    };
    this.editor.onPastesChanged = () => this.syncPastes();
    this.editor.onKey = (data) => this.keys(data);
    // the page keys of an open info panel scroll it, not the transcript behind it (ticket 385)
    this.editor.capturesViewport = () => this.infoPanel.isOpen && !this.dialogOpen();
    // the raw-input debug log would record the secret itself while the prompt is open
    this.editor.redactLog = () => this.secretPrompt.isOpen;
    const layouts = buildLayouts(this);
    this.chatLayout = layouts.chat;
    this.switcherLayout = layouts.switcher;
    this.tui.setLayoutRoot(this.chatLayout);
    this.tui.setFocus(this.editor);

    this.switcher.heightProvider = () => this.tui.terminal.rows || 24;
    this.dialogPanel.heightProvider = () => this.tui.terminal.rows || 24;
    this.switcher.debugLog = KEY_LOG;
    this.switcher.onShiftSession = (delta, s) => fireAndReport(this.switching.moveSession(delta, s), "moving the session", (t) => this.notify(t));
    this.switcher.onShiftGroup = (delta, title) => fireAndReport(this.switching.moveGroup(delta, title), "moving the group", (t) => this.notify(t));
  }

  async run(): Promise<void> {
    trimCommands(HISTORY_FILE);
    await this.link.open();
    await this.loadLocal();
    this.renderChrome();
    try {
      this.tui.start();
      // Make the terminal's own background the page color, so rows no
      // component draws into (below short transcripts, around boxes) match.
      process.stdout.write(OSC_SET_BG);
      process.on("exit", () => process.stdout.write(OSC_RESET_BG));
      this.switching.open(false); // loadLocal ran just above
      // The scan parses every session file on disk, and only the switcher shows what it finds: scan while it is open (and once on each open).
      this.listTimer = setInterval(() => {
        if (!this.switching.isOpen) {
          return;
        }
        void this.loadLocal().then(() => {
          if (this.switching.isOpen) {
            this.switching.refresh();
            this.renderChrome(); // picks up a changed settings file
          }
        });
      }, 10_000);
      this.listTimer.unref?.();
      this.switching.startAutoSummary();
      // park the process; the TUI owns the loop from here
      await new Promise<never>(() => {});
    } finally {
      this.tui.stop();
    }
  }

  /** The daemon of a new connection has been compared with this controller: keep the result for the status line and /doctor, and say it once. */
  private onDaemonChecked(verdict: DaemonVerdict, hello: Hello | undefined): void {
    this.daemonVerdict = verdict;
    this.daemonHello = hello;
    if (verdict.level !== "ok") {
      this.notify(verdict.text);
    } else if (!this.tipAsked) {
      this.tipAsked = true;
      void showTip(this, true);
    }
    this.renderChrome();
  }

  /** The "Daemon" block of /doctor: what runs where and what differs. */
  daemonReport(): string {
    return describeDaemon(this.build, this.daemonHello, compareDaemon(this.build, this.daemonHello));
  }

  /** Always-visible tags before the status line: an isolated instance, and a daemon that is not this toriel's code. */
  private statusTags(): string {
    const tags: string[] = [];
    if (PROFILE) {
      tags.push(`[isolated: ${PROFILE}]`);
    }
    if (this.daemonVerdict.level === "blocked") {
      tags.push("[daemon protocol differs: nothing is sent, see /doctor]");
    } else if (this.daemonVerdict.level === "warn") {
      tags.push("[daemon runs other code, see /doctor]");
    }
    return tags.length > 0 ? `${attention(tags.join(" "))} ` : "";
  }

  /** The connection dropped: keep the UI and the editor text; views are replaced by the daemon's replay on reconnect. */
  private onDaemonLost(): void {
    for (const [key, view] of this.views) {
      clearTransient(view);
      this.staleViews.add(key);
    }
    this.syncActivity(true);
    this.renderChrome();
  }

  /** /mouse: report (no argument), turn on, off or toggle mouse reporting by writing the codes pi-tui wrote at start; pi-tui's own flag stays set so stop still resets the terminal. */
  setMouse(arg: string): void {
    const choice = parseMouseArg(arg);
    if (!choice) {
      this.notify(`mouse: "${arg.trim()}" is not on, off or toggle`);
      return;
    }
    const next = nextMouse(this.mouseOn, choice);
    const changed = next !== this.mouseOn;
    if (changed) {
      this.tui.terminal.write(next ? MOUSE_ON : MOUSE_OFF);
      this.mouseOn = next;
    }
    this.notify(mouseNotice(next, changed));
  }

  /** The strip above the box: the tasks and schedules, then the tl;dr of each large paste that has one (ticket 394). */
  private drawStrip(): void {
    const width = this.tui.terminal.columns || process.stdout.columns || 80;
    const tldr = this.switching.isOpen || !this.pasteTldrOn() ? [] : this.pasteTldr.rows(this.editor.pasteMarkers()).map((l) => dim(truncateToWidth(` ${l}`, width)));
    this.scheduleStrip.setText([...this.stripBase, ...tldr].join("\n"));
  }

  /** The box changed: ask for a tl;dr of any new paste, drop the calls for pastes that are gone, redraw the strip. Never waits. */
  private syncPastes(): void {
    // switched off (the setting or TORIEL_PASTE_TLDR=0): no calls, and none is remembered as failed, so turning it back on works
    this.pasteTldr.sync(this.pasteTldrOn() ? this.editor.pasteMarkers() : []);
    this.drawStrip();
  }

  private pasteTldrOn(): boolean {
    if (process.env.TORIEL_PASTE_TLDR === "0") {
      return false;
    }
    const mtime = settingsMtime();
    if (mtime !== this.tldrSetting.mtime) {
      this.tldrSetting = { mtime, on: loadSettings().settings.pasteTldr !== false };
    }
    return this.tldrSetting.on;
  }

  dispose(): void {
    this.pasteTldr.dispose();
    this.link.close(); // first: a closing socket must not start a reconnect
    this.session.dispose();
    process.stdout.write(OSC_RESET_BG);
    try {
      this.tui.stop();
    } catch {
      // best effort
    }
    process.exit(0);
  }

  send(msg: Record<string, unknown>): void {
    this.link.send(msg);
  }

  request(cmd: DistributiveOmit<ClientCommand, "id">, timeoutMs?: number): Promise<unknown> {
    return this.link.request(cmd, timeoutMs);
  }

  handleDaemonMessage(msg: DaemonMessage): void {
    switch (msg.type) {
      case "sessions": {
        const goals = msg.goals ?? {};
        // the first list after connecting is no news: every goal in it would look new
        const announce = this.sessionsLoaded;
        const changed = changedGoals(this.goalSummaries, goals);
        this.goalSummaries = goals;
        this.onSessions(msg.sessions);
        for (const uuid of changed) {
          const key = this.keyForUuid(uuid);
          if (key !== undefined && this.views.has(key)) {
            void this.fetchGoalLog(uuid, announce);
          }
        }
        return;
      }
      case "history":
        this.onHistory(msg.session, msg.messages);
        return;
      case "event": {
        const key = this.keyById(msg.session);
        if (key) {
          this.applyEvent(key, this.viewFor(key), msg.event);
        }
        return;
      }
      case "digest": {
        const key = this.keyById(msg.session);
        if (key && drifted(this.views.get(key)?.messages, msg)) {
          this.send({ type: "resync", session: msg.session, seen: this.views.get(key)?.messages });
        }
        return;
      }
      case "ui_request":
        this.onUiRequest(msg.session, msg.request as unknown as DialogRequest);
        return;
      case "ui_resolved":
        this.onUiResolved(msg.session, msg.id, msg.by, msg.source);
        return;
      case "notice": {
        const meta = this.sessions.get(msg.session);
        if (meta && msg.durable) {
          this.noteInTranscript(meta, msg.text, msg.toolCallId);
          // a skill load arrives as one notice (ticket 317): the transcript note is where it is kept, so the viewed session also gets the flash
          if (msg.text.startsWith(SKILL_LOADED_NOTICE) && this.keyFor(meta) === this.viewing) {
            this.notify(msg.text);
          }
        } else if (meta && this.keyFor(meta) === this.viewing) {
          this.notify(msg.text);
        }
        return;
      }
      case "exited": {
        const meta = this.sessions.get(msg.session);
        if (meta) {
          this.noteInTranscript(meta, msg.reason ? `child exited - ${msg.reason}` : "child exited");
        }
        return;
      }
    }
  }

  private onSessions(metas: SessionMeta[]): void {
    this.sessionsLoaded = true;
    const stagedBefore = this.viewing ? this.metaForPath(this.viewing)?.stagedContext : undefined;
    const wasStreaming = new Set([...this.sessions.values()].filter((m) => m.streaming).map((m) => m.id));
    this.sessions.clear();
    for (const meta of metas) {
      this.sessions.set(meta.id, meta);
      // Migrate item keys once a session gains its file path.
      const tmpKey = `daemon:${meta.id}`;
      if (meta.sessionFile) {
        const tmpView = this.views.get(tmpKey);
        if (tmpView && !this.views.has(meta.sessionFile)) {
          this.views.set(meta.sessionFile, tmpView);
          this.views.delete(tmpKey);
        }
        if (this.viewing === tmpKey) {
          this.viewing = meta.sessionFile;
        }
      }
    }
    // Resolved spawn: enter the session we just created.
    if (this.pendingEnterId !== null && this.sessions.has(this.pendingEnterId)) {
      const meta = this.sessions.get(this.pendingEnterId)!;
      this.pendingEnterId = null;
      const queuedPrompt = this.pendingPrompt;
      this.pendingPrompt = null;
      this.viewing = this.keyFor(meta);
      if (queuedPrompt) {
        void this.session.prompt(queuedPrompt.text, queuedPrompt.command);
      }
      this.switching.close();
    }
    // a session that left the list keeps no stale wait: the broadcast always carries every session, so rebuild from it
    this.slotWaits.clear();
    for (const meta of metas) {
      this.syncDialog(meta);
      const view = this.views.get(this.keyFor(meta));
      floorActivity(view, meta, wasStreaming.has(meta.id), Date.now());
      queuedActivity(view, meta);
      // remember the daemon's wait word: the events until the next broadcast reapply it (ticket 436)
      const key = this.keyFor(meta);
      if (meta.subagentSlotWait) {
        this.slotWaits.set(key, meta.subagentSlotWait);
      } else {
        this.slotWaits.delete(key);
      }
    }
    if (this.switching.isOpen) {
      this.switching.refresh();
    }
    // staged, delivered or dropped while on screen
    if (stagedBefore !== (this.viewing ? this.metaForPath(this.viewing)?.stagedContext : undefined)) {
      this.rebuildChat();
    }
    this.renderChrome();
  }

  /**
   * Keep the open dialog in step with the daemon's record of it: one the child
   * has settled itself (timeout, abort, turn over) is dropped, and one the
   * daemon holds for us but we never saw (it arrived before we knew the
   * session) is asked for again.
   */
  private syncDialog(meta: SessionMeta): void {
    const key = this.keyFor(meta);
    const view = this.views.get(key);
    if (!meta.pendingDialog && view?.dialog) {
      view.dialog = undefined;
    } else if (meta.pendingDialog && meta.attachedToYou && !view?.dialog) {
      this.send({ type: "attach", session: meta.id });
    }
  }

  private onHistory(sessionId: number, messages: unknown[]): void {
    const key = this.keyById(sessionId);
    if (!key) {
      return;
    }
    timing.time("history", { messages: messages.length, session: key, viewed: key === this.viewing }, () => {
      const old = this.views.get(key);
      const items = itemsFromMessages(messages, this.tui, this.metaForPath(key)?.cwd ?? "");
      const afterReconnect = this.staleViews.delete(key);
      const fresh = viewFromHistory(old, items, afterReconnect, messages.length);
      this.views.set(key, fresh);
      // a reconnect replay rebuilds the view clean, so a run still in flight would sit without its strip; the daemon's
      // word gives it its spinner back (ticket 352)
      if (afterReconnect) {
        floorActivity(fresh, { streaming: this.metaForPath(key)?.streaming }, false, Date.now());
      }
      this.goalLines(key);
      if (key === this.viewing) {
        this.rebuildChat();
      }
    });
  }

  /** What the timing log (`toriel --timing`) records about the screen with each event. */
  private timingFields(viewing: string | null = this._viewing): Record<string, unknown> {
    const view = viewing ? this.views.get(viewing) : undefined;
    const meta = viewing ? this.metaForPath(viewing) : undefined;
    return { session: viewing ?? undefined, items: view?.items.length ?? 0, sessions_loaded: this.views.size, streaming: meta?.streaming === true };
  }

  /** `--timing`: close the events the user caused when the frame they led to is drawn, and stamp key presses as where those began. */
  private instrumentTiming(): void {
    // pi-tui's doRender (protected abstract) and handleTerminalInput (private) are runtime-private, so this reaches them through a cast that
    // nothing checks at build time. If an upgrade renames either, the diagnostic turns off with a line in the log instead of failing startup.
    const tui = this.tui as unknown as { doRender?(): void; handleTerminalInput?(data: string): void };
    if (typeof tui.doRender === "function") {
      const render = tui.doRender.bind(tui);
      tui.doRender = () => {
        const start = performance.now();
        render();
        timing.rendered(performance.now() - start, this.timingFields());
      };
    } else {
      log("timing: pi-tui has no doRender any more; frames and what they close are not timed");
    }
    if (typeof tui.handleTerminalInput === "function") {
      const input = tui.handleTerminalInput.bind(tui);
      tui.handleTerminalInput = (data) => {
        timing.stamp();
        input(data);
      };
    } else {
      log("timing: pi-tui has no handleTerminalInput any more; events start at their own begin, not at the key press");
    }
  }

  /**
   * A dialog was ended by something other than this controller's own answer (which already closed its box): another client answered
   * it, pi's timeout or the deny-after timer ended it, or the session stopped. Close the box at once instead of waiting for the next
   * session list (ticket 270), and say why when the session is on screen.
   */
  private onUiResolved(sessionId: number, id: string, by: string, source: string | undefined): void {
    const key = this.keyById(sessionId);
    const view = key ? this.views.get(key) : undefined;
    const why = resolvedDialogNote(view?.dialog, id, by, source);
    if (!key || !view || why === undefined) {
      return;
    }
    view.dialog = undefined;
    if (key === this.viewing) {
      this.notify(`the question was ${why}`);
    }
    this.renderChrome();
  }

  private onUiRequest(sessionId: number, request: DialogRequest | undefined): void {
    const key = this.keyById(sessionId);
    if (!key) {
      return;
    }
    const view = this.viewFor(key);
    if (request && DIALOG_METHODS.has(request.method)) {
      const reason = view.pendingReason;
      view.pendingReason = undefined;
      if (reason && isTextDialog(request) && Date.now() - reason.at < REASON_FRESH_MS) {
        this.send({
          type: "ui_response",
          session: sessionId,
          response: { type: "extension_ui_response", id: request.id, value: reason.text },
        });
      } else {
        // Name the session that is blocked, so the dialog says who is asking.
        const settings = loadSettings().settings;
        view.dialog = withOwnLayout(withOrigin(request, sessionId, this.sessions.get(sessionId)?.sessionName, this.sessions.get(sessionId)?.subagent ? "Subagent" : "Session"), settings.permissionGrantDurations ?? DEFAULT_GRANT_DURATIONS);
        // a prompt in a session nobody is looking at waits for ever otherwise (ticket 234)
        const meta = this.sessions.get(sessionId);
        const name = meta?.sessionName || `session ${sessionId}`;
        this.permissionNotifier.consider(request, {
          focused: key === this.viewing || this.dialogOwnerKey(this.viewing) === key,
          session: sessionId,
          who: meta?.subagent ? `Subagent: ${name}` : name,
          enabled: settings.permissionNotifications !== false,
          critical: settings.permissionNotificationsCritical === true,
        });
      }
    } else if (request && request.method === "notify") {
      const message = String(request.message ?? "notification");
      const explained = explainMcpFailure(message);
      if (explained) {
        // a panel, not the one-line flash: the explanation and what to check do not fit on the status line
        this.infoPanel.show(explained);
        this.tui.requestRender();
        this.notify("MCP sign-in failed (details in the panel)");
      } else {
        this.notify(message);
      }
    }
    if (key === this.viewing || this.dialogOwnerKey(this.viewing) === key) {
      this.renderChrome();
    }
  }

  /** Whether a paste has somewhere to go: not while a panel or dialog is waiting for its own keys. */
  private canPaste(): boolean {
    return !(this.choicePanel.isOpen || this.infoPanel.isOpen || this.historySearch.isOpen || this.transcriptSearch.isOpen || this.openDialog(this.viewing));
  }

  copyText(text: string): Promise<boolean | string> {
    return this.clip.copyText(text);
  }

  keyById(sessionId: number): string | null {
    const meta = this.sessions.get(sessionId);
    return meta ? this.keyFor(meta) : null;
  }

  keyFor(meta: SessionMeta): string {
    return sessionKey(meta);
  }

  metaForPath(key: string): SessionMeta | undefined {
    return [...this.sessions.values()].find((m) => this.keyFor(m) === key);
  }

  cwdFor(key: string): string {
    return this.metaForPath(key)?.cwd ?? this.local.get(key)?.cwd ?? process.cwd();
  }

  private uuidForKey(key: string): string | undefined {
    return this.metaForPath(key)?.sessionId ?? this.local.get(key)?.id;
  }

  private keyForUuid(uuid: string): string | undefined {
    const meta = [...this.sessions.values()].find((m) => m.sessionId === uuid);
    return meta ? this.keyFor(meta) : [...this.local.values()].find((l) => l.id === uuid)?.path;
  }

  goalLines(key: string): void {
    this.placeGoals(key);
    const uuid = this.uuidForKey(key);
    if (uuid !== undefined) {
      void this.fetchGoalLog(uuid, false);
    }
  }

  /** Lay the session's cached goal events into its view as rows; true when the items changed. */
  private placeGoals(key: string): boolean {
    const view = this.views.get(key);
    const uuid = this.uuidForKey(key);
    if (!view || uuid === undefined) {
      return false;
    }
    const events = this.goalLogs.get(uuid) ?? [];
    if (events.length === 0 && !view.items.some((i) => i.goalLine)) {
      return false;
    }
    view.items = placeGoalLines(view.items, events, (e) => noteRow(goalLineText(e)));
    return true;
  }

  /**
   * Ask the daemon for a session's goal events and lay them into its view (ticket 348). With `announce` (a change the sessions
   * list just showed), a goal the agent marked done also flashes on the viewed session; the user's own /goal already said what it did.
   */
  private async fetchGoalLog(uuid: string, announce: boolean): Promise<void> {
    let events: GoalEvent[];
    try {
      const data = await this.request({ type: "goal", action: "history", sessionId: uuid }, 5000);
      events = Array.isArray(data) ? (data as GoalEvent[]) : [];
    } catch (err) {
      const key = this.keyForUuid(uuid);
      if (key !== undefined && key === this.viewing) {
        this.notify(`goal lines: ${errText(err)}`);
      }
      return;
    }
    const before = this.goalLogs.get(uuid) ?? [];
    this.goalLogs.set(uuid, events);
    const key = this.keyForUuid(uuid);
    if (key === undefined) {
      return;
    }
    // every view build places the cached log first (goalLines), so a fetch that repeats it has nothing new: no re-place, no rebuild
    const alreadyPlaced = sameGoalEvents(before, events) && (this.views.get(key)?.items.some((i) => i.goalLine) ?? false);
    if (!alreadyPlaced && this.placeGoals(key) && key === this.viewing) {
      this.rebuildChat();
    }
    const newest = events.at(-1);
    if (announce && key === this.viewing && newest?.by === "agent" && newest.kind !== "set" && newest.kind !== "cleared" && !before.some((e) => e.kind === newest.kind && e.at === newest.at)) {
      this.notify(goalLineText(newest));
    }
  }

  reloadView(key: string): void {
    this.views.set(key, { ...newView(), items: itemsFromFile(key, this.tui, this.cwdFor(key)) });
    this.goalLines(key);
    this.summaries.delete(key);
    this.rebuildChat();
    this.syncHistory(true); // the dropped messages are no longer history
  }

  viewFor(key: string): SessionView {
    let view = this.views.get(key);
    if (!view) {
      view = newView();
      this.views.set(key, view);
    }
    return view;
  }

  async loadLocal(): Promise<void> {
    this.resourceNotice = summarizeFindings(collectFindings({ permissionSystem: loadSettings().settings.warnNoPermissionSystem !== false, startup: [], litellmCacheFile: LITELLM_CACHE_FILE })) ?? "";
    try {
      const infos = await SessionManager.listAll();
      this.local.clear();
      for (const info of infos) {
        this.local.set(info.path, {
          path: info.path,
          id: info.id,
          name: info.name,
          cwd: info.cwd,
          firstMessage: info.firstMessage ?? "",
          lastActivity: lastLine(info.allMessagesText ?? ""),
          modified: info.modified instanceof Date ? info.modified.getTime() : Date.parse(String(info.modified)) || 0,
        });
      }
    } catch (err) {
      console.error(`listAll failed: ${err}`);
    }
  }

  /**
   * Host.openReviewSession: seed a session file whose opening message frames
   * the session, then spawn a session on it. The report follows later as a
   * delivered message (the seed asks the session to wait for it), so the view
   * can enter the session immediately - the switch happens at command time,
   * not after the analysis.
   */
  async openReviewSession(cwd: string, name: string): Promise<{ name: string; uuid?: string }> {
    const mgr = SessionManager.create(cwd);
    mgr.appendMessage({ role: "user", content: performanceReviewSeed(), timestamp: Date.now() });
    const file = mgr.getSessionFile();
    if (!file || !fs.existsSync(file)) {
      throw new Error("could not create the review session's file");
    }
    const unique = this.uniqueSessionName(name);
    // ready: only report success once the child is actually up (startViewed waits the same way)
    let uuid: string | undefined;
    try {
      const r = (await this.request({ type: "spawn", cwd, sessionFile: file, name: unique, ready: true })) as { sessionId?: number; sessionUuid?: string };
      uuid = r?.sessionUuid;
      // Enter the session right away (the /fork flow): switch now when the
      // child's meta is loaded, otherwise the next sessions message enters it.
      const id = r?.sessionId;
      const meta = typeof id === "number" ? this.sessions.get(id) : undefined;
      if (meta) {
        this.viewing = this.keyFor(meta);
        this.rebuildChat();
      } else if (typeof id === "number") {
        this.pendingEnterId = id;
      }
    } catch (err) {
      // No child means no session: remove the seeded file or it lingers in pi's
      // session dir as an unnamed ghost in the switcher list.
      fs.rmSync(file, { force: true });
      throw err;
    }
    return { name: unique, uuid };
  }

  // ---------------- switcher ----------------


  // ---------------- key + submit routing ----------------

  /** Editor key hook: dialog answers first, then the active view's keys. */
  keys(data: string): boolean {
    if (isKeyRelease(data)) {
      return true;
    }
    if (this.secretPrompt.isOpen) {
      if (matchesKey(data, Key.ctrl("v"))) {
        void this.clip.paste();
        return true;
      }
      return this.secretKeys(data);
    }
    // a dialog owns the keys (and the screen): panels opened before it, e.g. a /btw answer, wait behind it
    const dialogUp = this.dialogOpen();
    if (this.choicePanel.isOpen && !dialogUp) {
      const handled = this.choicePanel.keys(data);
      this.tui.requestRender();
      return handled;
    }
    if (this.infoPanel.isOpen && !dialogUp) {
      if (this.infoPanel.act(data)) {
        this.tui.requestRender();
        return true;
      }
      // arrows, page keys, home and end scroll text taller than the screen
      if (this.infoPanel.scrollKey(data)) {
        this.tui.requestRender();
        return true;
      }
      // any other key dismisses command output; esc/enter are only for that
      this.infoPanel.close();
      this.tui.requestRender();
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
        return true;
      }
    }
    const ownerKey = this.dialogOwnerKey(this.viewing);
    const view = ownerKey ? this.views.get(ownerKey) : undefined;
    if (ownerKey && view?.dialog && dialogUp && this.session.dialogKeys(view, data, ownerKey)) {
      return true;
    }
    if (this.historySearch.isOpen) {
      return this.searchKeys(data);
    }
    if (this.transcriptSearch.isOpen) {
      return this.transcriptSearchKeys(data);
    }
    if (matchesKey(data, Key.ctrl("f")) && this.viewing && !this.rewindPicker.isOpen && !this.switching.isOpen) {
      this.openTranscriptSearch();
      return true;
    }
    if (matchesKey(data, Key.ctrl("v"))) {
      void this.clip.paste();
      return true;
    }
    if (matchesKey(data, Key.ctrl("r")) && !this.rewindPicker.isOpen && !this.switching.isOpen) {
      this.searchDraft = this.editor.saveDraft();
      this.historySearch.open(this.currentHistory());
      this.editor.setText(this.historySearch.promptText());
      this.notify("ctrl-r older - ctrl-s newer - enter use - esc cancel");
      this.tui.requestRender();
      return true;
    }
    if (this.switching.isOpen) {
      return this.switching.keys(data);
    }
    if (this.rewindPicker.isOpen) {
      return this.session.pickerKeys(data);
    }
    if (matchesKey(data, Key.ctrl("o"))) {
      this.toggleTools();
      return true;
    }
    if (matchesKey(data, Key.ctrl("t"))) {
      this.toggleThinking();
      return true;
    }
    // a dialog this controller cannot answer (a subagent's, shown through the parent) must not turn Esc into "clear the draft"
    // (ticket 392): every other Esc consumer above had its shot, so what is left is dropped. A ! command under such a dialog
    // also loses its esc-abort while the box holds text; the empty-box esc still reaches the abort in session keys.
    if (dialogUp && matchesKey(data, Key.escape) && this.editor.getText().length > 0) {
      return true;
    }
    return this.session.keys(data);
  }

  submit(text: string): void {
    if (KEY_LOG) {
      try {
        fs.appendFileSync(KEY_LOG, `SUBMIT ${JSON.stringify(text)} open=${this.switching.isOpen}\n`);
      } catch {
        // debug only
      }
    }
    const command = text.trim();
    // a `!command` is remembered too (up-arrow), even when it cannot run yet
    if (command.length > 1 && (command.startsWith("/") || (command.startsWith("!") && !this.switching.isOpen))) {
      recordCommand(HISTORY_FILE, command);
      this.editor.addToHistory(command);
    }
    if (this.switching.isOpen) {
      this.switching.submit(text.trim());
    } else {
      this.session.submit(text);
    }
  }

  applyEvent(key: string, view: SessionView, ev: Record<string, unknown>): void {
    const effects = applyEvent(view, ev, {
      tui: this.tui,
      cwd: this.cwdFor(key),
      addItem: (item) => this.addItem(view, key, item),
    });
    // a tool event rewrites the strip's label after a broadcast reworded it (another call started, a sibling tool ended):
    // put the daemon's queued-slot wording on again while a spawn still waits (ticket 436)
    const wait = this.slotWaits.get(key);
    if (wait !== undefined) {
      queuedActivity(view, { subagentSlotWait: wait });
    }
    if (effects.summary) {
      this.summaries.set(key, effects.summary);
    }
    const info = this.local.get(key);
    if (effects.messageEnded && info) {
      info.modified = Date.now();
    }
    if (key === this.viewing) {
      if (effects.rebuild) {
        this.rebuildChat();
      }
      this.syncActivity();
      this.tui.requestRender();
    }
  }

  /**
   * Point the activity strip at the viewed session and run the animation
   * timer only while there is something to animate (no idle redraws).
   */
  syncActivity(opened = false): void {
    const view = this.viewing ? this.views.get(this.viewing) : undefined;
    if (opened && view && !view.activity && this.viewing && this.metaForPath(this.viewing)?.streaming) {
      // opened mid-run: the start event predates us. Only on open - the
      // daemon's streaming flag lags behind events and would resurrect a
      // spinner after agent_settled.
      view.activity = { label: "working", since: Date.now() };
    }
    this.activityLine.state = view ?? { queue: [] };
    // the transcript spinner, or (switcher open) the spinner on streaming rows
    const switcherBusy = this.switching.isOpen && [...this.sessions.values()].some((m) => m.streaming || m.starting);
    const animate = (Boolean(view?.activity) && !this.switching.isOpen) || switcherBusy;
    if (animate && !this.activityTimer) {
      this.activityTimer = setInterval(() => this.tui.requestRender(), 100);
    } else if (!animate && this.activityTimer) {
      clearInterval(this.activityTimer);
      this.activityTimer = undefined;
    }
  }

  echoPrompt(key: string, text: string, images: ImageBlock[] = []): void {
    const view = this.viewFor(key);
    echoUser(view, text, { addItem: (item) => this.addItem(view, key, item) }, images, this.metaForPath(key)?.stagedContext);
    if (key === this.viewing) {
      this.scroll.scrollToEnd();
      this.syncActivity();
      this.tui.requestRender();
    }
  }

  uniqueSessionName(wanted: string, selfKey?: string): string {
    const taken: string[] = [];
    for (const m of this.sessions.values()) {
      if (m.sessionName && this.keyFor(m) !== selfKey) {
        taken.push(m.sessionName);
      }
    }
    for (const [key, info] of this.local) {
      if (info.name && key !== selfKey) {
        taken.push(info.name);
      }
    }
    return uniqueName(wanted, taken);
  }

  dropEcho(key: string, text: string): void {
    const view = this.views.get(key);
    if (view && dropEcho(view, text)) {
      if (key === this.viewing) {
        this.rebuildChat();
      }
    }
  }

  /**
   * Something the daemon did that the user should be able to read back later (a grant answered a prompt, a child died): a dim
   * row in that session's transcript, next to the tool call it explains, not a flash. Kept on the view so a history reload
   * does not lose it. A session whose transcript was never loaded here has nothing to attach it to, and must not get a view
   * made just for the note: an existing view is what stops the switcher replaying that session's file when it is opened.
   */
  private noteInTranscript(meta: SessionMeta, text: string, toolCallId?: string): void {
    const key = this.keyFor(meta);
    const view = this.views.get(key);
    if (!view) {
      if (key === this.viewing) {
        this.notify(text);
      }
      return;
    }
    // a notice that names its call docks under that call by id (a skill's load, ticket 317); a grant's or auto mode's answer reads under the call it allowed; only then does it become a row of its own
    const docks = toolCallId !== undefined
      ? attachCallNote(view, text, toolCallId)
      : (text.startsWith(GRANT_ANSWERED_NOTICE) || text.startsWith(AUTO_ANSWERED_NOTICE) || text.startsWith(AUTO_DENIED_NOTICE)) && attachCallNote(view, text);
    if (docks) {
      if (key === this.viewing) {
        this.renderChrome();
      }
      return;
    }
    const item = noteRow(text);
    view.notes = [...(view.notes ?? []), item];
    this.addItem(view, key, item);
    if (key === this.viewing) {
      this.renderChrome();
    }
  }

  /** Mount new items immediately on the viewed session; rebuildChat() mounts the rest. */
  addItem(view: SessionView, key: string, item: Item): void {
    item.at ??= Date.now();
    this.applyDisplay(item);
    view.items.push(item);
    if (item.kind === "tools") {
      markLatestRun(view);
    }
    if (key === this.viewing) {
      this.chatRoot.addChild(item.component);
    }
  }

  /** Apply the global display toggles (tools expanded, thinking hidden) to one item. */
  private applyDisplay(item: Item): void {
    if (item.kind === "tools") {
      item.component.expanded = this.toolsExpanded;
    } else if (item.kind === "compaction") {
      item.component.setExpanded(this.toolsExpanded);
    } else if (item.kind === "assistant") {
      // Blank label: the working indicator already says "thinking", so a hidden block leaves no line behind.
      item.component.setHiddenThinkingLabel("");
      item.component.setHideThinkingBlock(this.thinkingHidden);
      item.component.setShowRawError(this.toolsExpanded);
    } else if (item.kind === "bash") {
      item.component.setExpanded(this.toolsExpanded);
    } else if (item.kind === "other") {
      showRawError(item, this.toolsExpanded);
    }
  }

  /** Re-apply the display toggles everywhere without moving the scroll position. */
  private redisplay(): void {
    for (const view of this.views.values()) {
      for (const item of view.items) {
        this.applyDisplay(item);
      }
    }
    this.chatRoot.invalidate();
    this.tui.requestRender(true);
  }

  /** Show/hide thinking blocks (ctrl-t); applies to all sessions. */
  toggleThinking(): void {
    timing.begin("toggle_thinking", this.timingFields());
    this.thinkingHidden = !this.thinkingHidden;
    this.redisplay();
  }

  /** Expand/collapse every tool run (ctrl-o); applies to all sessions. */
  toggleTools(): void {
    timing.begin("toggle_tools", this.timingFields());
    this.toolsExpanded = !this.toolsExpanded;
    this.redisplay();
  }

  /**
   * Ask for a secret in the masked prompt: while it is open it owns every key (pastes included, ticket 388), the chat box shows a
   * dot per character and nothing but the final value leaves the prompt. Resolves undefined when one is already open or the user
   * cancels.
   */
  askSecret(label: string): Promise<string | undefined> {
    if (this.secretPrompt.isOpen) {
      return Promise.resolve(undefined);
    }
    // with its pastes: the setText calls in between empty the editor's paste store (ticket 288)
    this.secretDraft = this.editor.saveDraft();
    this.secretPrompt.open(label);
    this.editor.setText("");
    this.notify(`${label}: type or paste it (enter saves, esc cancels; it is not shown or stored anywhere else)`);
    this.tui.requestRender();
    return new Promise((resolve) => {
      this.secretDone = resolve;
    });
  }

  /** Put the input box back as a search or prompt found it, pastes and all (empty when nothing was saved). */
  private restoreSaved(draft: EditorDraft | undefined): void {
    if (draft) {
      this.editor.restoreDraft(draft);
    } else {
      this.editor.setText("");
    }
  }

  /** Keys while a secret is being typed: they feed the prompt and never reach the chat box. */
  private secretKeys(data: string): boolean {
    const label = this.secretPrompt.label;
    const result = this.secretPrompt.key(data);
    if (result.kind === "refused") {
      this.notify(`${label}: that paste is not one line of plain text, so it was left out`);
    } else if (result.kind === "more") {
      this.showSecret(label);
    } else {
      this.restoreSaved(this.secretDraft);
      this.secretDraft = undefined;
      const done = this.secretDone;
      this.secretDone = undefined;
      done?.(result.kind === "done" ? result.value : undefined);
    }
    this.tui.requestRender();
    return true;
  }

  /** The chat box while a secret is typed: a dot per character, never the text. */
  private showSecret(label: string): void {
    this.editor.setText(this.secretPrompt.masked());
    this.notify(`${label}: ${this.secretPrompt.length} characters (enter saves, esc cancels)`);
  }

  /** A ctrl-v or middle-click paste while the secret prompt is open goes into it, never into the chat box (ticket 388). */
  private pasteSecret(text: string): void {
    if (this.secretPrompt.paste(text)) {
      this.showSecret(this.secretPrompt.label);
    } else {
      this.notify(`${this.secretPrompt.label}: that paste is not one line of plain text, so it was left out`);
    }
  }

  /** Keys while the ctrl-r search line is open; it swallows everything. */
  private searchKeys(data: string): boolean {
    const result = this.historySearch.handleKey(data);
    if (result === "none") {
      this.editor.setText(this.historySearch.promptText());
    } else {
      if (result === "accept") {
        this.editor.setText(this.historySearch.current() ?? "");
      } else {
        this.restoreSaved(this.searchDraft);
        this.searchDraft = undefined;
      }
      this.historySearch.close();
    }
    this.tui.requestRender();
    return true;
  }

  /** ctrl-f: the search line takes the input box (its text comes back when the search closes). */
  private openTranscriptSearch(): void {
    this.searchDraft = this.editor.saveDraft();
    this.searchReturn = { top: this.scroll.scrollTop, following: this.scroll.isFollowingEnd };
    this.transcriptSearch.open();
    this.editor.setText(this.transcriptSearch.promptText());
    this.notify("enter/up older - down newer - esc stay here - ctrl-g go back; collapsed output is searched once ctrl-o shows it");
    this.tui.requestRender();
  }

  /** Close the transcript search: the input box gets its text back; `back` returns the view to where it was when the search opened. */
  closeTranscriptSearch(back: boolean): void {
    if (!this.transcriptSearch.isOpen) {
      return;
    }
    this.transcriptSearch.close();
    this.restoreSaved(this.searchDraft);
    this.searchDraft = undefined;
    const ret = this.searchReturn;
    this.searchReturn = undefined;
    if (back && ret) {
      if (ret.following) {
        this.scroll.scrollToEnd();
      } else {
        this.scroll.scrollTo(ret.top, { disableFollow: true });
      }
    }
    this.tui.requestRender();
  }

  /** Scroll so the match's line sits a third of the way down the window. */
  private showMatch(m: Match): void {
    const third = Math.floor(this.scroll.viewportHeight / 3);
    // the items between the new top and the match get their real heights first, or unseen ones' estimates could put it off screen
    this.chatRoot.measureBefore(m.component, third, this.transcriptWidth());
    const start = this.chatRoot.lineOffsetOf(m.component);
    if (start !== undefined) {
      const top = Math.max(0, start + m.line - third);
      this.scroll.scrollTo(top, { disableFollow: true });
    }
    this.editor.setText(this.transcriptSearch.promptText());
    this.tui.requestRender();
  }

  /** The width the transcript's items render at (the last frame's; the terminal's before the first). */
  private transcriptWidth(): number {
    return this.chatRoot.lastWidth || this.tui.terminal.columns;
  }

  /** Keys while the transcript search line is open; it swallows everything. */
  private transcriptSearchKeys(data: string): boolean {
    const search = this.transcriptSearch;
    const result = search.handleKey(data);
    switch (result) {
      case "close":
      case "cancel":
        this.closeTranscriptSearch(result === "cancel");
        return true;
      case "search": {
        if (search.query === "") {
          break;
        }
        // from the item at the bottom of the window: the search goes back from what the user can see
        const from = this.chatRoot.indexAtLine(this.scroll.scrollTop + Math.max(0, this.scroll.viewportHeight - 1));
        void search.search(
          { children: () => this.chatRoot.children, width: () => this.transcriptWidth() },
          from,
          (m) => this.showMatch(m),
          () => {
            this.editor.setText(search.promptText());
            this.tui.requestRender();
          },
        );
        break;
      }
      case "older":
      case "newer": {
        const m = search.step(result);
        if (m) {
          this.showMatch(m);
          return true;
        }
        break;
      }
      case "none":
        break;
      default:
        result satisfies never;
    }
    this.editor.setText(search.promptText());
    this.tui.requestRender();
    return true;
  }

  /** History texts (oldest first) for what is on screen. */
  private currentHistory(): string[] {
    let prompts: Array<{ ts: number; text: string }> = [];
    const key = this.viewing;
    if (!this.switching.isOpen && key && fs.existsSync(key)) {
      try {
        // `!command` runs are in the command log already (as typed); their results in the file are not history
        prompts = rewindTargets(key).filter((t) => !t.local);
      } catch {
        // unreadable file: commands only
      }
    }
    return mergeHistory(prompts, loadCommands(HISTORY_FILE));
  }

  syncHistory(force = false): void {
    const token = this.switching.isOpen ? SWITCHER_HISTORY : this.viewing;
    if (!force && token === this.historyFor) {
      return;
    }
    this.editor.setHistory(this.currentHistory());
    this.historyFor = token;
  }

  /** Fetch pi's slash commands for the viewed session, once per session on screen. */
  private syncCommands(): void {
    const key = this.viewing;
    if (!key || key === this.commandsFor) {
      return;
    }
    this.commandsFor = key;
    const session = this.metaForPath(key)?.id;
    this.request({ type: "commands", session })
      .then((list) => {
        if (key === this.commandsFor && Array.isArray(list)) {
          this.piCommands = list as Array<{ name: string; description?: string }>;
          if (list.length === 0) {
            this.commandsFor = null; // no child to ask yet; try again next time
          }
        }
      })
      .catch(() => {
        this.commandsFor = null; // retry on the next view change
      });
  }

  refreshPiCommands(): void {
    this.commandsFor = null;
    this.syncCommands();
  }

  rebuildChat(): void {
    this.wakeOnType.cancel();
    // another session (or a rebuilt one): the search's matches point at items that are gone
    this.closeTranscriptSearch(false);
    this.syncHistory();
    this.syncCommands();
    this.chatRoot.clear();
    const view = this.viewing ? this.views.get(this.viewing) : undefined;
    const meta = this.viewing ? this.metaForPath(this.viewing) : undefined;
    const staged = meta?.stagedContext;
    // an echo already shows the context as part of the prompt
    if (staged !== undefined && !view?.echoes.length) {
      this.chatRoot.addChild(stagedRow(staged, meta?.stagedUntrusted === true).component);
    }
    if (view) {
      markLatestRun(view);
      for (const item of view.items) {
        this.applyDisplay(item);
        this.chatRoot.addChild(item.dimmed ? new Dimmed(item.component) : item.component);
      }
    }
    this.scroll.scrollToEnd();
    this.syncActivity(true);
    this.tui.requestRender(true);
  }

  notify(message: string, ms = 4000): void {
    this.flash = message;
    this.renderChrome();
    if (this.flashTimer) {
      clearTimeout(this.flashTimer);
    }
    this.flashTimer = setTimeout(() => {
      this.flash = "";
      this.renderChrome();
    }, ms);
  }

  forgetLineage(): void {
    this.lineageCache = { at: 0, data: {} };
    this.renderChrome();
  }

  presetsChanged(): void {
    this.completions.presetsChanged();
  }

  /** lineage.json, re-read at most every two seconds (the status line renders often). */
  private lineage(): Lineage {
    if (Date.now() - this.lineageCache.at > 2000) {
      this.lineageCache = { at: Date.now(), data: loadLineage() };
    }
    return this.lineageCache.data;
  }

  /** Display name of the session with this UUID, when we know it. */
  nameOfSession(uuid: string): string | undefined {
    const live = [...this.sessions.values()].find((m) => m.sessionId === uuid);
    const file = [...this.local.values()].find((l) => l.id === uuid);
    return live?.sessionName ?? file?.name ?? (file ? displayName(live, file) : undefined);
  }

  /** The dialog waiting in the session on screen; none while the switcher is up (it stays pending, and is shown again on re-entering). */
  private openDialog(key: string | null): DialogRequest | undefined {
    const owner = this.dialogOwnerKey(key);
    return owner && !this.switching.isOpen ? this.views.get(owner)?.dialog : undefined;
  }

  /** The view holding the dialog shown with `key` on screen: its own, else one a subagent it started is waiting on (dialog-route.ts). */
  private dialogOwnerKey(key: string | null): string | undefined {
    return dialogOwner(key, this.views, this.sessions.values(), (m) => this.keyFor(m));
  }

  /** Whether a dialog is waiting in the session on screen. */
  dialogOpen = (): boolean => this.openDialog(this.viewing) !== undefined;

  renderChrome(): void {
    this.syncActivity();
    this.dialogPanel.sync(this.openDialog(this.viewing));
    const width = this.tui.terminal.columns || process.stdout.columns || 80;
    const key = this.viewing;
    const stats = fleetStats(this.sessions.values());
    this.switcher.counts = { running: stats.running, waiting: stats.waiting };
    this.switcher.budget = { cost: stats.cost, tokens: stats.tokens };
    this.switcher.height = this.tui.terminal.rows || 24;
    const meta = key ? this.metaForPath(key) : undefined;
    const lineage = this.lineage();
    const uuid = meta?.sessionId ?? (key ? this.local.get(key)?.id : undefined);
    const rel = relationOf(lineage, uuid);
    const parentName = rel ? this.nameOfSession(rel.parentId) ?? rel.parentName : undefined;
    this.banner.setText(rel && parentName && !this.switching.isOpen ? accent(truncateToWidth(` ${bannerText(rel, parentName)}`, width)) : "");
    // the agent's task list (ticket 228) over the schedules: the header and what is queued dim, the task under way in the accent
    // a list that has not changed for a while the session has been working is drawn without the accent (ticket 251)
    const staleMs = meta?.tasksStaleSince ? Date.now() - meta.tasksStaleSince : 0;
    const taskRows = meta?.tasks && !this.switching.isOpen ? taskStripLines(meta.tasks, 6, staleMs).map((l) => (l.startsWith("▸") && staleMs < STALE_AFTER_MS ? accent : dim)(truncateToWidth(` ${l}`, width))) : [];
    const scheduleRows = meta?.scheduleLines?.length && !this.switching.isOpen ? meta.scheduleLines.map((l) => dim(truncateToWidth(` ${l}`, width))) : [];
    this.stripBase = [...taskRows, ...scheduleRows];
    this.drawStrip();
    this.childBorder = !!rel && !this.switching.isOpen;
    const costOf = (id: string): number => [...this.sessions.values()].find((m) => m.sessionId === id)?.cost ?? 0;
    const status = buildStatusLine({
      relation: rel && parentName ? { kind: rel.kind, parentName } : undefined,
      childCost: childCost(lineage, uuid, costOf),
      switcherOpen: this.switching.isOpen,
      selectedName: this.switcher.current()?.name,
      viewing: key,
      meta: key ? this.metaForPath(key) : undefined,
      info: key ? this.local.get(key) : undefined,
      stats,
      flash: this.flash,
      dialog: this.openDialog(key),
      mouseOff: !this.mouseOn,
      activity: key ? this.views.get(key)?.activity?.label : undefined,
      width,
      // a clipboard problem is worth a standing note while the switcher is up; it is not an error
      notice: (this.link.down ? "daemon connection lost - reconnecting (your input is kept)" : "") || this.resourceNotice || themeProblem() || settingsNotice(this.sessions.values(), settingsMtime()) || bridgeNotice(this.sessions.values()) || (this.clip.clipboard.problem ? `clipboard: ${this.clip.clipboard.problem}` : ""),
    });
    this.statusLine.setText(truncateToWidth(`${this.statusTags()}${status}`, width));
    this.tui.requestRender();
  }
}

function main(): void {
  if (process.argv[2] === "kill-server") {
    void killServer();
    return;
  }
  try {
    assertTruecolor();
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
  const controller = new Controller();
  process.on("SIGINT", () => controller.dispose());
  process.on("SIGTERM", () => controller.dispose());
  // A promise nobody awaited that rejects (a failed save, a dead socket) is reported, not fatal: node's default would
  // turn it into an uncaught exception and take the whole TUI down.
  process.on("unhandledRejection", (reason) => {
    controller.notify(`something went wrong: ${errText(reason)}`);
  });
  process.on("uncaughtException", (err) => {
    try {
      controller.tui.stop();
    } catch {
      // best effort
    }
    throw err;
  });
  controller.run().catch((err) => {
    process.stderr.write(`${errText(err)}\n`);
    process.exit(1);
  });
}

main();
