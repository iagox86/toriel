// Session-side actions of the controller: keys in the chat view, permission
// dialog answers, and prompting (including the fork-confirm and adopt flows).
import * as fs from "node:fs";
import * as path from "node:path";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { isCappedSurface } from "./permissions.ts";
import { answerValue, type DialogRequest, dialogAnswer, editablePattern, expandProfiles, grantGuarded, grantRowFor, isMoreRow, profileRowFor, isTextDialog, isTypingKey, optionTakesReason } from "./dialogs.ts";
import { restartCostWarning } from "./profile-suggest.ts";
import { isPlainLeft } from "./editor.ts";
import { firstMessageLabel, fmtAge } from "./format.ts";
import { TRASH_DIR } from "./config.ts";
import { log } from "./log.ts";
import { latestClearBackup, type RewindTarget, rewindTargets } from "./rewind.ts";
import { type CodeSummary, codePlanFor, summarize } from "./rewind-code.ts";
import { messagesFromFile, newView } from "./transcript.ts";
import type { Host } from "./host.ts";
import type { SessionMeta } from "./shared.ts";
import { SessionCommands } from "./session-commands.ts";
import { SESSION_COMMANDS } from "./commands.ts";
import { checkSlash } from "./unknown-command.ts";
import type { SessionView } from "./transcript.ts";
import { editorSafe, errText } from "./util.ts";

const DOUBLE_ESC_MS = 600;
/**
 * Ticket 404: esc or up within this long of sending a message to an idle session takes it back, as if it was never sent. A fixed
 * window, not "until pi adopts the message", which varies with model startup. Chosen by feel (Ron: roughly 2-3 s); Claude Code's own
 * constant is not known here.
 */
export const QUICK_REWIND_MS = 3000;
/** How long a quick rewind waits out its send while still in flight (a sleeping session takes seconds to spawn) before deciding it delivered (ticket 404). */
const SEND_SETTLE_MS = 30_000;

/** What quick rewind remembers about an echoing send (ticket 404). */
interface QuickRewindMemo {
  key: string;
  at: number;
  message: string;
  images: Outgoing["images"];
  /** The staged context that went ahead of the message: the daemon has used it up, so it comes back with the text. */
  context?: string;
  targetsBefore: number;
  /** The daemon request while the send is still in flight: quickRewind waits it out before acting. */
  sending?: Promise<unknown>;
}
/** How long after "More profiles..." opened a profile pick is refused once: the press that opened it would otherwise land on the first row it opened (ticket 396). */
const EXPAND_PICK_GUARD_MS = 300;

/** A prompt as it goes to the daemon. */
interface Outgoing {
  /** The text without image markers. */
  message: string;
  images: ReturnType<Host["attachments"]["take"]>["images"];
  /** What is sent (a placeholder when only an image was pasted). */
  sent: string;
  /** Show it in the transcript at once. */
  echo: boolean;
  /** The command that generated the text (ticket 302): sent along, so the daemon delivers it as a command prompt. */
  command?: string;
}
/** The daemon stops a command after 10 minutes; wait a little longer than that for its answer. */
const BANG_TIMEOUT_MS = 11 * 60_000;

/** A key that would answer a prompt: enter or a row number, and y/n only on a confirm (on a select they are just typing). */
const isAnswerKey = (dialog: DialogRequest, data: string): boolean => matchesKey(data, Key.enter) || /^[1-9]$/.test(data) || (dialog.method === "confirm" && /^[yn]$/.test(data));

export class SessionActions {
  /** Armed: prompting a recently-modified external session (fork warning). */
  armedFork: string | null = null;
  /** What was armed with it (L1): the enter that confirms the fork re-sends the same text, and a generated prompt's command comes back with it. */
  private armedSend: { text: string; command?: string } | null = null;
  /** Prompts sent to sleeping sessions (by file) whose answer is still pending, with the text sent. */
  private readonly startingPrompts = new Map<string, string>();
  /** Session whose `!command` is running, so esc can stop it. */
  private bangSession: number | undefined;

  private readonly h: Host;
  private readonly commands: SessionCommands;
  private lastEsc = 0;
  /** The last message sent to an idle session (one that shows an echo), for the quick rewind (ticket 404). */
  private lastSend: QuickRewindMemo | undefined;
  /** Counts quick rewinds, so a send that finishes after one knows not to clear the box it just refilled. */
  private takenBack = 0;
  /** The session a quick rewind is taking back, or undefined while none runs. While one runs esc is ignored, and up in that session is swallowed (ticket 416); another session's keys are left alone (ticket 440). */
  private quickRewindingKey: string | undefined;
  /** Dialogs that already got a ui_response; an in-flight grant store must not answer one a second time. */
  private readonly answersSent = new WeakSet<DialogRequest>();
  /** Dialogs whose grant is being stored right now: a second press waits for the first (ticket 249). */
  private readonly storing = new WeakSet<DialogRequest>();

  constructor(host: Host) {
    this.h = host;
    this.commands = new SessionCommands(host);
  }

  /** Shutdown: drop a pending mode notice (ticket 236). */
  dispose(): void {
    this.commands.modeNotice.cancel();
  }

  /** Start the viewed session because a /command or !command is being typed into it (ticket 68). */
  wakeForTyping(): Promise<void> {
    return this.commands.wakeForTyping();
  }

  resetArmed(): void {
    this.armedFork = null;
    this.armedSend = null;
  }

  /** Keys in the chat view (the switcher is closed). */
  keys(data: string): boolean {
    if (matchesKey(data, Key.escape)) {
      // esc = interrupt the running agent (pi muscle memory); also
      // cancels an armed fork-confirm
      this.armedFork = null;
      this.armedSend = null;
      const meta = this.h.viewing ? this.h.metaForPath(this.h.viewing) : undefined;
      const view = this.h.viewing ? this.h.views.get(this.h.viewing) : undefined;
      // A prompt just sent is working before the daemon reports streaming
      const working = Boolean(meta?.streaming) || (view?.echoes.length ?? 0) > 0;
      const now = Date.now();
      if (this.bangSession !== undefined && !working) {
        this.h.send({ type: "abort_bash", session: this.bangSession });
        return true;
      }
      if (working) {
        // esc while working only ever interrupts; it never arms the rewind double-tap
        this.lastEsc = 0;
        if (meta?.id !== undefined && meta.attachedToYou) {
          if (this.quickRewindable()) {
            void this.quickRewind(meta.id);
          } else if (!this.quickRewindingKey) {
            void this.abortRestoringQueue(meta.id);
          }
        }
        return true;
      }
      // esc on an idle session with text in the box clears it (ticket 392). setText leaves an undo snapshot, so ctrl+z (ticket 393)
      // brings the text back. It resets the double-tap: rewind needs its own esc pair, not the second half of this one.
      if (this.h.editor.getText().length > 0) {
        this.lastEsc = 0;
        this.h.editor.setText("");
        return true;
      }
      // esc esc on an idle session with an empty editor = rewind
      if (now - this.lastEsc < DOUBLE_ESC_MS) {
        this.lastEsc = 0;
        this.openRewind();
        return true;
      }
      this.lastEsc = now;
      return true;
    }
    // ctrl-b = move the running command to the background. Only while the agent
    // works (or a prompt was just sent): when idle it stays the editor's cursor-left.
    if (matchesKey(data, Key.ctrl("b"))) {
      const meta = this.h.viewing ? this.h.metaForPath(this.h.viewing) : undefined;
      const view = this.h.viewing ? this.h.views.get(this.h.viewing) : undefined;
      if (this.bangSession !== undefined) {
        this.h.notify("a ! command cannot move to the background (esc stops it)");
        return true;
      }
      if (meta?.streaming || (view?.echoes.length ?? 0) > 0) {
        this.commands.background();
        return true;
      }
      return false;
    }
    // ctrl-s = send the queued messages now (ticket 222): stop the running step and deliver them as the next prompt. Only while
    // messages are queued (nothing to send otherwise); history search owns the key while it is open (the controller routes it first)
    if (matchesKey(data, Key.ctrl("s"))) {
      const meta = this.h.viewing ? this.h.metaForPath(this.h.viewing) : undefined;
      const view = this.h.viewing ? this.h.views.get(this.h.viewing) : undefined;
      if (meta?.id !== undefined && meta.attachedToYou && (view?.queue.length ?? 0) > 0) {
        void this.sendQueuedNow(meta.id);
        return true;
      }
      return false;
    }
    // shift+tab = the mode key, like Claude Code's: normal -> auto -> plan -> normal (tickets 213, 233); a completion popup keeps the key
    if (matchesKey(data, Key.shift("tab")) && !this.h.editor.isShowingAutocomplete()) {
      const meta = this.h.viewing ? this.h.metaForPath(this.h.viewing) : undefined;
      const open = this.h.viewing ? this.h.views.get(this.h.viewing)?.dialog : undefined;
      // not while a prompt is open: it is already showing, and the key should not change what answers the next one by accident
      if (meta?.id !== undefined && !open) {
        void this.commands.cycleMode();
        return true;
      }
      return false;
    }
    if (matchesKey(data, Key.up) && this.h.editor.getText().length === 0) {
      const meta = this.h.viewing ? this.h.metaForPath(this.h.viewing) : undefined;
      const view = this.h.viewing ? this.h.views.get(this.h.viewing) : undefined;
      // up in the quick-rewind window takes the message just sent back, like esc (ticket 404); after it, history as always
      if (meta?.id !== undefined && meta.attachedToYou && this.quickRewindable() && (meta.streaming || (view?.echoes.length ?? 0) > 0)) {
        void this.quickRewind(meta.id);
        return true;
      }
      // a take-back of this same session is already settling (a send still in flight): swallow the press, so it does not fall
      // through to editor history and pull the just-sent message into the box while the take-back puts it back too, leaving the
      // text twice, and so it does not reach the unqueue below, which would take the queued messages out from under the take-back
      // and announce them as its own (ticket 416). Only the session being taken back is swallowed (ticket 440): one still settling
      // on another session leaves this view's history-up and unqueue alone. esc's guard is global.
      if (this.quickRewindingKey === this.h.viewing) {
        return true;
      }
      if (meta?.id !== undefined && meta.attachedToYou && (view?.queue.length ?? 0) > 0) {
        void this.unqueue(meta.id);
        return true;
      }
      return false; // history
    }
    if (isPlainLeft(data) && this.h.editor.getText().trim().length === 0) {
      this.h.switching.open();
      return true;
    }
    return false;
  }


  /** The message sent to the viewed session is young enough to take back (ticket 404). Not while a `!command` runs: esc stops that; not while the session compacts, whose daemon-held messages cannot be taken back (esc's plain abort is what a compacting session wants). */
  private quickRewindable(): boolean {
    const s = this.lastSend;
    if (s === undefined) {
      return false;
    }
    return (
      !this.quickRewindingKey &&
      this.bangSession === undefined &&
      s.key === this.h.viewing &&
      Date.now() - s.at < QUICK_REWIND_MS &&
      !this.h.metaForPath(s.key)?.compacting
    );
  }

  /**
   * Ticket 404: take back the message just sent, as if it was never sent. Stops the run, cuts the first user message the file gained
   * since the send (and everything after it) out of the session file, which goes to the trash like any rewind, and puts the text
   * back in the box with any messages queued behind it or delivered after it. A message pi never wrote to the file is dropped by
   * restarting the child instead. Files the agent changed meanwhile are not touched (the rewind list can undo them). It starts from
   * esc or up only while the agent works, and it waits out a send still in flight first: if that send was refused meanwhile (its
   * own path put the text back), there is nothing to take.
   */
  private async quickRewind(session: number): Promise<void> {
    const sent = this.lastSend;
    const key = this.h.viewing;
    if (!sent || !key) {
      return;
    }
    let queued: string[] = [];
    let restore: string | undefined;
    const ahead = sent.context === undefined ? "" : `${editorSafe(sent.context, true)}\n\n`;
    const withImages = () => ahead + [sent.message, ...sent.images.map((image) => this.h.attachments.put(image))].join(" ");
    try {
      // inside the try, so even a throw here leaves no flag set behind: the finally must be the only way the key goes away
      this.quickRewindingKey = key;
      // say so at once: a send still in flight makes the take-back wait out (up to SEND_SETTLE_MS) before it acts, and silence
      // meanwhile reads as a dropped press (ticket 416).
      this.h.notify("taking the message back...");
      // The send may still be in flight (a sleeping session takes seconds to spawn, and only then delivers): wait for it, so the
      // file read below shows what the delivery changed, and a child that is about to receive the message is not deactivated.
      if (sent.sending) {
        let clearSlow: (() => void) | undefined;
        try {
          const outcome = await Promise.race([
            sent.sending.then(
              () => "settled" as const,
              () => "refused" as const,
            ),
            new Promise<"slow">((r) => {
              const t = setTimeout(() => r("slow"), SEND_SETTLE_MS);
              clearSlow = () => clearTimeout(t); // a settled send must not keep the 30s timer holding the process
            }),
          ]);
          await new Promise((r) => setTimeout(r, 0)); // let the send's own end (refusal: dropEcho, give-back; the fork hand) finish first
          if (outcome === "slow") {
            // The send never settled: acting would guess at what it changed. The memo goes (the window is gone too); the send
            // behaves as one esc never touched, whenever it finally lands.
            if (this.lastSend === sent) {
              this.lastSend = undefined;
            }
            this.h.notify(`could not take the message back: the send never settled in ${Math.round(SEND_SETTLE_MS / 1000)}s`);
            return;
          }
          if (outcome === "refused" || this.lastSend !== sent) {
            // Refused (nothing runs; its failure path put the text back) or superseded by a newer send while esc waited: this esc
            // then works like a plain one, so it is not swallowed.
            if (this.h.metaForPath(key)?.streaming || (this.h.views.get(key)?.echoes.length ?? 0) > 0) {
              void this.abortRestoringQueue(session);
            }
            return;
          }
        } finally {
          clearSlow?.();
        }
      }
      this.takenBack++;
      this.lastSend = undefined;
      queued = await this.takeQueue(session);
      try {
        await this.h.request({ type: "abort", session }, 15_000);
      } catch (err) {
        this.restoreQueued([withImages(), ...queued].filter((t) => t.trim()), `could not stop the run (${errText(err)}) - the text is back in the editor`, "\n\n");
        queued = [];
        return;
      }
      // what the file gained since the send, found by position, not by text (pi may have changed the text, a steering message may
      // have been delivered after it); a message pi never wrote is not in it, and the restart drops it with the process
      const added = fs.existsSync(key) ? rewindTargets(key).slice(sent.targetsBefore) : [];
      const first = added[0];
      // an entry older than the send cannot be it (pi had not written the message yet, and this is an earlier one it lags behind on)
      const mine = first !== undefined && (first.ts === 0 || first.ts >= sent.at - 2000) ? first : undefined;
      await this.whenIdle(() => (mine ? this.h.request({ type: "rewind", session, entryId: mine.entryId }) : this.h.request({ type: "deactivate", session })));
      if (fs.existsSync(key)) {
        this.h.reloadView(key);
      } else {
        this.h.views.set(key, newView());
        this.h.rebuildChat();
      }
      // images come back under fresh markers, so the message can be sent again
      restore = withImages();
      const later = (mine ? added.slice(1) : []).map((t) => t.text);
      const more = [...later, ...queued];
      const lead = [restore, ...more].filter((t) => t.trim()).join("\n\n");
      this.putBack(lead, more.length > 0 ? `unsent - it and ${more.length} more message${more.length === 1 ? "" : "s"} are back in the editor` : "unsent - back in the editor", "\n\n");
    } catch (err) {
      this.putBack([restore ?? withImages(), ...queued].filter((t) => t.trim()).join("\n\n"), `could not take the message back: ${errText(err)} - the text is in the editor, and the transcript still holds it`, "\n\n");
    } finally {
      this.quickRewindingKey = undefined;
    }
    void this.h.loadLocal();
  }

  /** Run `act` once the daemon no longer calls the session working: an abort can answer a moment before the run settles. */
  private async whenIdle(act: () => Promise<unknown>): Promise<void> {
    for (let tries = 0; ; tries++) {
      try {
        await act();
        return;
      } catch (err) {
        if (tries >= 20 || !/working|compacting/.test(errText(err))) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  /**
   * Abort the run. Messages still queued are pulled back into the editor
   * first (pi's own Esc behavior) - an abort alone would go on to deliver them.
   */
  private async abortRestoringQueue(session: number): Promise<void> {
    const queued = await this.takeQueue(session);
    this.h.send({ type: "abort", session });
    this.restoreQueued(queued, "aborted", "\n\n");
  }

  /**
   * Ticket 222: deliver the queued messages now instead of at the next step. pi has no urgent delivery, so this is an abort that
   * hands the texts straight back: take them out of pi's queue (so nothing is delivered twice), stop the run the way esc does (the
   * partial answer stays, a running tool is killed), then send them together as the next prompt. If the run already moved on and
   * the queue is empty there is nothing to do. If the abort or the send fails the texts go back in the editor, never lost.
   */
  private async sendQueuedNow(session: number): Promise<void> {
    const queued = await this.takeQueue(session);
    const view = this.h.viewing ? this.h.views.get(this.h.viewing) : undefined;
    if (queued.length === 0) {
      this.h.notify("nothing queued: it was already delivered");
      return;
    }
    if (view) {
      view.queue = [];
    }
    // made safe before the send: a refused one puts the text back in the box
    const text = editorSafe(queued.join("\n\n"));
    try {
      await this.h.request({ type: "abort", session }, 15_000);
    } catch (err) {
      this.restoreQueued(queued, `could not stop the run (${errText(err)})`, "\n\n");
      return;
    }
    this.h.notify(`stopped the running step - sending ${queued.length} queued message${queued.length === 1 ? "" : "s"}`);
    if (!(await this.prompt(text))) {
      // prompt() says why on screen; the text is not lost
      if (this.h.editor.getText().trim() === "") {
        this.h.editor.setText(text);
        this.h.tui.requestRender();
      }
    }
  }

  /** Up in an empty box with messages queued: pull them back into the editor. */
  private async unqueue(session: number): Promise<void> {
    const queued = await this.takeQueue(session);
    if (queued.length > 0) {
      this.restoreQueued(queued, "unqueued", "\n");
    }
  }

  /** Drop pi's queued steering/follow-up messages and return their text. */
  private async takeQueue(session: number): Promise<string[]> {
    try {
      const q = (await this.h.request({ type: "clear_queue", session })) as { steering?: string[]; followUp?: string[] };
      return [...(q.steering ?? []), ...(q.followUp ?? [])];
    } catch {
      return []; // queue state unknown
    }
  }

  private restoreQueued(queued: string[], verb: string, separator: string): void {
    const view = this.h.viewing ? this.h.views.get(this.h.viewing) : undefined;
    if (view) {
      view.queue = [];
    }
    if (queued.length > 0) {
      this.putBack(queued.filter((t) => t.trim()).join(separator), `${verb} - ${queued.length} queued message${queued.length === 1 ? "" : "s"} back in the editor`, separator);
    } else {
      this.h.notify(verb);
      this.h.tui.requestRender();
    }
  }

  /** Put `lead` in the box ahead of whatever is typed there now, and say `notice`. */
  private putBack(text: string, notice: string, separator: string): void {
    const lead = editorSafe(text); // queued and later messages may be another app's
    // the draft keeps its pastes as markers (setText alone would empty the paste store they point into, ticket 288)
    const draft = this.h.editor.saveDraft();
    if (draft.text.trim()) {
      this.h.editor.restoreDraft(draft, lead ? `${lead}${separator}` : "");
    } else {
      this.h.editor.setText(lead);
    }
    this.h.notify(notice);
    this.h.tui.requestRender();
  }

  /** Open the rewind list for the viewed session. */
  private openRewind(): void {
    const key = this.h.viewing;
    if (!key || !fs.existsSync(key)) {
      this.h.notify("nothing to rewind yet");
      return;
    }
    this.syncWithFile(key);
    let targets = rewindTargets(key);
    if (targets.length === 0) {
      // an emptied session offers to undo its /clear instead
      const backup = latestClearBackup(TRASH_DIR, key);
      if (!backup) {
        this.h.notify("nothing to rewind yet");
        return;
      }
      targets = [
        {
          entryId: "",
          text: `Restore the ${backup.entries} entries cleared from this session`,
          ts: 0,
          restore: { entries: backup.entries, trashedAt: backup.trashedAt },
        },
      ];
    }
    this.h.rewindPicker.open(targets, (t) => summarize(codePlanFor(key, t.ts)));
    this.h.tui.requestRender();
  }

  /**
   * The picker lists the file, but a live view shows what its own child streamed, so another instance that appended to
   * the same session file leaves entries the transcript never showed, and rewinding to one destroys messages nobody
   * saw (ticket 127). Idle, with more messages in the file than the view holds: re-read the view from the file first, so
   * what the picker offers is what is on screen. A running session is left alone (its file lags the stream).
   */
  private syncWithFile(key: string): void {
    const view = this.h.views.get(key);
    const meta = this.h.metaForPath(key);
    if (!view || view.messages === undefined || view.activity || view.streaming || view.echoes.length > 0 || meta?.streaming) {
      return;
    }
    let inFile: number;
    try {
      inFile = messagesFromFile(key).length;
    } catch {
      return;
    }
    if (inFile > view.messages) {
      this.h.reloadView(key);
      this.h.notify(`the session file holds ${inFile - view.messages} message${inFile - view.messages === 1 ? "" : "s"} this transcript had not shown (another toriel instance wrote to it?) - reloaded from the file`);
    }
  }

  /** Keys while the rewind list is open; it swallows everything. */
  pickerKeys(data: string): boolean {
    const picker = this.h.rewindPicker;
    if (matchesKey(data, Key.escape)) {
      picker.close();
    } else if (matchesKey(data, Key.up)) {
      picker.move(-1);
    } else if (matchesKey(data, Key.down)) {
      picker.move(1);
    } else if (matchesKey(data, Key.enter)) {
      const target = picker.current();
      const code = target ? picker.codeOf(target) : undefined;
      picker.close();
      if (target?.restore) {
        void this.restoreCleared();
      } else if (target && code !== undefined) {
        this.askCode(target, code);
      } else if (target) {
        void this.rewindTo(target.entryId);
      }
    }
    this.h.tui.requestRender();
    return true;
  }

  private async restoreCleared(): Promise<void> {
    const key = this.h.viewing;
    if (!key) {
      return;
    }
    const meta = this.h.metaForPath(key);
    try {
      await this.h.request(meta ? { type: "restore_clear", session: meta.id } : { type: "restore_clear", path: key });
      this.h.reloadView(key);
      this.h.notify("restored the cleared conversation");
      void this.h.loadLocal();
    } catch (err) {
      this.h.notify(`restore failed: ${errText(err)}`);
    }
  }

  /**
   * The agent changed files since the message picked: ask whether to undo them too (ticket 11). The question says what the undo does
   * (how many files, how many lines), and the files it would leave alone; the conversation choices keep the usual meaning.
   */
  private askCode(target: RewindTarget, code: CodeSummary): void {
    const what = code.files > 0 ? `${code.files} file${code.files === 1 ? "" : "s"} (+${code.added} -${code.removed})` : "nothing: no changed file can be put back";
    const left = code.leftAlone > 0 ? ` and ${code.leftAlone} stay${code.leftAlone === 1 ? "s" : ""}` : "";
    const both = "Conversation and code";
    const conversation = "Conversation only";
    const codeOnly = "Code only";
    const choices = code.files > 0 ? [both, conversation, codeOnly, "Cancel"] : [conversation, "Cancel"];
    this.h.choicePanel.open(`Rewind to before "${firstMessageLabel(target.text, 30) || "(empty message)"}": also undo ${what}${left}?`, choices, undefined, (choice) => {
      if (choice === both) {
        void this.rewindTo(target.entryId, true);
      } else if (choice === conversation) {
        void this.rewindTo(target.entryId, false);
      } else if (choice === codeOnly) {
        void this.restoreCodeOnly(target.entryId);
      }
    });
    this.h.notify("only changes made by the write and edit tools are undone: a command's (sed -i, a build, git) is not tracked, and a file changed since stays as it is");
    this.h.tui.requestRender();
  }

  /** A sentence for the files a restore put back and the ones it left alone (never their contents). */
  private codeNotice(code: { restored: string[]; left: Array<{ path: string; why: string }> } | undefined): string {
    if (code === undefined) {
      return "";
    }
    const home = process.env.HOME ?? "";
    const short = (p: string) => (home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);
    const restored = code.restored.length > 0 ? `${code.restored.length} file${code.restored.length === 1 ? "" : "s"} put back` : "no file put back";
    const left = code.left.length > 0 ? `; left alone: ${code.left.map((l) => `${short(l.path)} (${l.why})`).join("; ")}` : "";
    return ` - ${restored}${left}`;
  }

  private async restoreCodeOnly(entryId: string): Promise<void> {
    const key = this.h.viewing;
    if (!key) {
      return;
    }
    const meta = this.h.metaForPath(key);
    try {
      const r = (await this.h.request(meta ? { type: "restore_code", session: meta.id, entryId } : { type: "restore_code", path: key, entryId })) as { code?: { restored: string[]; left: Array<{ path: string; why: string }> } };
      this.h.notify(`code restored${this.codeNotice(r.code)} (the conversation is unchanged)`);
    } catch (err) {
      this.h.notify(`restoring the code failed: ${errText(err)}`);
    }
  }

  private async rewindTo(entryId: string, code = false): Promise<void> {
    const key = this.h.viewing;
    if (!key) {
      return;
    }
    const meta = this.h.metaForPath(key);
    try {
      const r = (await this.h.request(
        meta ? { type: "rewind", session: meta.id, entryId, ...(code ? { code } : {}) } : { type: "rewind", path: key, entryId, ...(code ? { code } : {}) },
      )) as { text: string; removed: number; code?: { restored: string[]; left: Array<{ path: string; why: string }> } };
      this.h.reloadView(key);
      this.h.editor.setText(editorSafe(r.text));
      this.h.notify(`rewound - ${r.removed} entries moved to trash${this.codeNotice(r.code)}`);
      void this.h.loadLocal();
    } catch (err) {
      this.h.notify(`rewind failed: ${errText(err)}`);
    }
  }

  /** Returns true when the key was consumed as a dialog answer. */
  dialogKeys(view: SessionView, data: string, ownerKey = this.h.viewing): boolean {
    const dialog = view.dialog!;
    if (!this.h.viewing || !ownerKey) {
      return false;
    }
    const meta = this.h.metaForPath(ownerKey);
    // a subagent's dialog shown in its parent's view is answered without attaching to the subagent, but only by the controller
    // attached to the parent (tickets 121, 122: two controllers on one parent must not both answer)
    const speaker = ownerKey === this.h.viewing ? meta : this.h.metaForPath(this.h.viewing);
    if (!meta || !speaker?.attachedToYou) {
      if (isAnswerKey(dialog, data)) {
        this.refused(dialog, "this controller is not attached to the session", "this prompt can only be answered from the controller attached to its session");
      }
      return false;
    }
    if (isTextDialog(dialog)) {
      const skip = matchesKey(data, Key.escape);
      if (!skip && !matchesKey(data, Key.enter)) {
        return matchesKey(data, Key.tab); // typing goes to the input box, completion does not
      }
      // expanded: a large paste sits in the box as a "[paste #1 +13 lines]" marker, and getText() would answer with the marker alone (ticket 288)
      const text = skip ? "" : this.h.editor.getExpandedText().trim();
      this.h.editor.setText("");
      this.answerDialog(meta.id, view, dialog, text ? { value: text } : { cancelled: true });
      return true;
    }
    const panel = this.h.dialogPanel;
    if (dialog.method === "select" && this.inlineReason(view, meta.id, data)) {
      return true;
    }
    if (dialog.method === "select" && (matchesKey(data, Key.up) || matchesKey(data, Key.down))) {
      panel.move(matchesKey(data, Key.up) ? -1 : 1);
      this.h.renderChrome();
      return true;
    }
    // normalize enter/esc across keyboard protocols to what dialogAnswer expects
    let raw = data;
    if (matchesKey(data, Key.enter)) {
      raw = "\r";
    } else if (matchesKey(data, Key.escape)) {
      raw = "\x1b";
    }
    const fields = dialogAnswer(dialog, raw, panel.highlighted);
    if (!fields) {
      if (isAnswerKey(dialog, data)) {
        const rows = (dialog.options ?? []).length;
        const digit = /^[1-9]$/.test(data);
        this.refused(
          dialog,
          digit ? `key ${data} but the prompt has ${rows} rows` : `enter with row ${panel.highlighted + 1} highlighted but the prompt has ${rows} rows`,
          digit ? `there is no row ${data} (this prompt has ${rows})` : "nothing is highlighted: move with up/down, then enter",
        );
      }
      // modal: typing and completion must not reach the message box while a permission is pending
      return isTypingKey(data) || matchesKey(data, Key.enter) || matchesKey(data, Key.tab);
    }
    if (grantGuarded(dialog, fields)) {
      this.refused(dialog, "arrival guard", "answers that allow something are held for a moment after a prompt appears: press again");
      return true;
    }
    if (isMoreRow(dialog, fields.value)) {
      // the rest of the covering profiles take the row's place; the prompt itself stays open and unanswered
      view.dialog = this.expandedProfiles(dialog);
      this.h.renderChrome();
      return true;
    }
    const profileRow = profileRowFor(dialog, fields.value);
    if (profileRow) {
      const expandedAt = this.expandedAt.get(dialog);
      if (expandedAt !== undefined && Date.now() - expandedAt < EXPAND_PICK_GUARD_MS) {
        this.refused(dialog, "just expanded", "the More row opened the other profiles: press again");
        return true;
      }
      this.restartAsProfile(meta.id, dialog, profileRow.profile, meta.ctxTokens ?? undefined);
      return true;
    }
    const row = grantRowFor(dialog, fields.value);
    if (row) {
      this.answerWithGrant(meta.id, view, dialog, row.for, undefined, row.preset);
      return true;
    }
    this.answerDialog(meta.id, view, dialog, { ...fields, ...("value" in fields ? { value: answerValue(dialog, fields.value) } : {}) });
    return true;
  }

  /** The profile row a big session has picked once and been warned about (ticket 396): a second pick of the same row goes ahead. */
  private warnedProfile: { dialogId: string; profile: string } | undefined;
  /** Dialogs whose restart is already on its way: the prompt stays open meanwhile, and a second press must not send a second request. */
  private readonly restarting = new Set<string>();
  /** The dialogs whose "More profiles..." row was just opened, and when: for the next moment a profile pick is refused, since the same press lands on the first row it opened (ticket 396). */
  private readonly expandedAt = new WeakMap<DialogRequest, number>();

  /** `expandProfiles`, carrying any answer already sent or being stored for the un-expanded copy (identity-keyed state), and remembering when it happened. */
  private expandedProfiles(dialog: DialogRequest): DialogRequest {
    const opened = expandProfiles(dialog);
    if (this.answersSent.has(dialog)) {
      this.answersSent.add(opened);
    }
    if (this.storing.has(dialog)) {
      this.storing.add(opened);
    }
    this.expandedAt.set(opened, Date.now());
    return opened;
  }

  /**
   * "Restart this session as profile X" (ticket 396): the daemon aborts the run that raised the prompt and starts the same file again
   * under the profile, so the prompt goes with it and the message is sent again. A big session is warned first, because the restart
   * sends its whole history again uncached: the same row picked a second time goes ahead. A refusal leaves the prompt open.
   */
  private restartAsProfile(session: number, dialog: DialogRequest, profile: string, ctxTokens: number | undefined): void {
    if (this.restarting.has(dialog.id)) {
      this.h.notify("still restarting as a profile: one moment");
      return;
    }
    const warning = restartCostWarning(ctxTokens, profile);
    if (warning !== undefined && !(this.warnedProfile?.dialogId === dialog.id && this.warnedProfile.profile === profile)) {
      this.warnedProfile = { dialogId: dialog.id, profile };
      this.h.notify(warning, 12_000);
      return;
    }
    this.warnedProfile = undefined;
    this.restarting.add(dialog.id);
    this.h.notify(`restarting this session as profile ${profile}...`);
    void this.h
      .request({ type: "load_profile", session, profile })
      .then(() => this.h.notify(`this session now runs as profile ${profile}: the call that was waiting was dropped, so send your message again`, 12_000))
      .catch((err: unknown) => {
        log(`controller: load_profile ${profile} failed: ${errText(err)}`);
        this.h.notify(`could not restart as profile ${profile}: ${errText(err)}`, 10_000);
      })
      .finally(() => this.restarting.delete(dialog.id));
  }

  /**
   * An answer key that did nothing says why, on the status line and in the log (ticket 249: a prompt that ignored every press
   * for a minute left no trace of which check swallowed them).
   */
  private refused(dialog: DialogRequest, why: string, hint: string): void {
    log(`controller: answer key not applied on dialog ${dialog.id}: ${why}`);
    this.h.notify(hint, 6000);
  }

  /** Send one ui_response for `dialog`, recording it so no second send ever happens for the same dialog:
   *  an in-flight grant store that completes after the panel moved on still answers pi (the user's press was an
   *  answer), a dialog already answered some other way is left alone, and only a panel still showing the dialog
   *  is cleared. */
  private answerDialog(session: number, view: SessionView, dialog: DialogRequest, fields: Record<string, unknown>): void {
    this.answersSent.add(dialog);
    this.h.send({
      type: "ui_response",
      session,
      response: { type: "extension_ui_response", id: dialog.id, ...fields },
    });
    if (view.dialog === dialog) {
      view.dialog = undefined;
    }
    this.h.renderChrome();
  }

  /**
   * toriel's "allow for ..." rows answer pi with its plain "Yes" and keep the grant (with `pattern` in place of the suggested one,
   * when it was edited). A file-path grant is stored first, because the daemon makes it only while the prompt is still open, and pi is
   * answered only once that worked; the other kinds answer at once and store after.
   */
  private answerWithGrant(session: number, view: SessionView, dialog: DialogRequest, life: string, pattern?: string, preset?: string): void {
    if (this.storing.has(dialog)) {
      this.refused(dialog, "a grant store is already in flight", "still keeping the permission grant: one moment");
      return;
    }
    const answer = (): void => {
      if (this.answersSent.has(dialog)) {
        return; // answered meanwhile: a second in-flight store completed, or another answer won the dialog
      }
      this.answerDialog(session, view, dialog, { value: "Yes" });
    };
    // a save to a preset is stored before pi hears the answer, like a file-path grant: a refused save (the preset changed, the file is
    // broken) must leave the prompt open rather than run the command on a promise that was not kept
    if (preset === undefined && !(dialog.toriel?.grants ?? []).some((g) => isCappedSurface(g.surface))) {
      answer();
      this.rememberGrants(session, dialog, life, pattern);
      return;
    }
    this.storing.add(dialog);
    void this.storeGrants(session, dialog, life, pattern, preset)
      .then((ok) => (ok ? answer() : undefined))
      .finally(() => this.storing.delete(dialog));
  }

  /** Store the grant(s) the dialog suggested, lasting `life`; failures are said, not swallowed. */
  private rememberGrants(session: number, dialog: DialogRequest, life: string, pattern?: string): void {
    void this.storeGrants(session, dialog, life, pattern);
  }

  /** `rememberGrants`, saying whether every grant was kept. A file-path grant names the prompt it comes from. */
  private async storeGrants(session: number, dialog: DialogRequest, life: string, pattern?: string, preset?: string): Promise<boolean> {
    let ok = true;
    for (const g of (dialog.toriel?.grants ?? []).map((x) => (pattern === undefined ? x : { ...x, pattern }))) {
      try {
        const r = await this.h.request({ type: "permission_add", session, surface: g.surface, pattern: g.pattern, for: life, source: "dialog", ...(isCappedSurface(g.surface) ? { dialog: dialog.id } : {}), ...(preset ? { preset } : {}) });
        this.h.notify((r as { echo: string }).echo);
      } catch (err) {
        ok = false;
        log(`controller: permission_add for dialog ${dialog.id} failed: ${errText(err)}`);
        this.h.notify(`could not keep the permission grant: ${errText(err)} - the prompt is still open, press enter to try again`, 10_000);
      }
    }
    return ok;
  }

  /**
   * Tab on a "provide reason" option types the reason inline. The reason is
   * held on the view and answers the input dialog the package chains after the
   * select. Returns true when the key was consumed.
   */
  private inlineReason(view: SessionView, session: number, data: string): boolean {
    const panel = this.h.dialogPanel;
    const dialog = view.dialog!;
    const text = panel.editing;
    if (text === null) {
      if (matchesKey(data, Key.tab)) {
        const option = panel.highlightedOption;
        const pattern = editablePattern(dialog, option);
        if (pattern !== undefined) {
          // a toriel "allow for ..." row: type the pattern to store instead of the suggested one
          panel.edit(pattern);
        } else if (optionTakesReason(dialog, option)) {
          panel.edit("");
        } else {
          return false;
        }
        this.h.renderChrome();
        return true;
      }
      return false;
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.escape)) {
      panel.edit(null);
    } else if (matchesKey(data, Key.enter)) {
      const value = panel.highlightedOption;
      const reason = text.trim();
      if (value === undefined) {
        return true;
      }
      const row = grantRowFor(dialog, value);
      if (row) {
        // editing a grant pattern: pi just hears "Yes"; the grant is toriel's own record, consulted by the grants link on later asks
        if (reason === "") {
          this.h.notify("a grant pattern cannot be empty - type one, or esc to go back");
          return true;
        }
        panel.edit(null);
        this.answerWithGrant(session, view, dialog, row.for, reason, row.preset);
        return true;
      }
      view.pendingReason = reason ? { text: reason, at: Date.now() } : undefined;
      panel.edit(null);
      this.answerDialog(session, view, dialog, { value: answerValue(dialog, value) });
    } else if (matchesKey(data, Key.backspace)) {
      panel.erase();
    } else if (matchesKey(data, Key.delete)) {
      panel.erase(true);
    } else if (matchesKey(data, Key.left)) {
      panel.moveCursor(-1);
    } else if (matchesKey(data, Key.right)) {
      panel.moveCursor(1);
    } else if (matchesKey(data, Key.home)) {
      panel.moveCursor(Number.NEGATIVE_INFINITY);
    } else if (matchesKey(data, Key.end)) {
      panel.moveCursor(Number.POSITIVE_INFINITY);
    } else if (data.length > 0 && !/[\x00-\x1f\x7f]/.test(data) && !data.startsWith("\x1b")) {
      panel.insert(data);
    }
    this.h.renderChrome();
    return true;
  }

  submit(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (trimmed.startsWith("/")) {
      if (this.commands.run(trimmed)) {
        return;
      }
      // not toriel's: pi's skills, templates and extension commands go on to pi, anything else is refused (the line stays in the box)
      const verdict = checkSlash(trimmed, SESSION_COMMANDS.map((c) => c.name), this.h.piCommands?.map((c) => c.name));
      if (!verdict.send) {
        this.h.notify(verdict.message);
        return;
      }
    }
    if (trimmed.startsWith("!")) {
      void this.bang(trimmed);
      return;
    }
    void this.prompt(trimmed);
  }

  /** Put `text` back in the box after a failed send, unless the user has already typed something new (then it stays reachable with up-arrow). */
  private giveBack(text: string): void {
    if (this.h.editor.getText().trim() === "") {
      this.h.editor.setText(text);
    } else {
      this.h.editor.addToHistory(text);
      this.h.notify("not sent - it is in the up-arrow history");
    }
  }

  /**
   * `!command`: the daemon runs it in the session's directory and tells the
   * agent the result at once (see local-command.ts); the command block appears
   * in the transcript when that message does. `!!` (output hidden from the
   * agent) is not offered.
   */
  private async bang(line: string): Promise<void> {
    const command = line.slice(1).trim();
    if (line.startsWith("!!")) {
      this.h.notify("!! is not supported - use ! (the agent sees the output)");
      return;
    }
    if (!this.h.viewing || !command) {
      this.h.notify("!<command> runs a shell command here and shows its output to the agent");
      return;
    }
    // a sleeping session is started first (no message needed), like /model or /compact do
    this.h.editor.setText("");
    const meta = await this.commands.liveMeta();
    if (!meta) {
      this.giveBack(line); // not started: keep the line so it can be retried
      return;
    }
    if (meta.attachedElsewhere || !meta.attachedToYou) {
      this.h.notify("view-only: this session is attached in another controller");
      return;
    }
    this.h.notify(`running: ${command} (esc stops it)`);
    this.bangSession = meta.id;
    try {
      await this.h.request({ type: "bash", session: meta.id, command }, BANG_TIMEOUT_MS);
      this.h.notify("");
    } catch (err) {
      this.h.notify(`!${command}: ${errText(err)}`);
    } finally {
      this.bangSession = undefined;
      this.h.renderChrome();
    }
  }

  /** /adopt the given session file, then deliver `text` to the fork once
   * entered. A generated prompt's command goes with it (ticket 302), so the
   * send stays a command prompt. The prompt replays from pendingPrompt if the
   * session metadata has not arrived yet. */
  private async adoptAndPrompt(key: string, cwd: string, text: string, command?: string): Promise<void> {
    try {
      const data = (await this.h.request({ type: "adopt", path: key, cwd })) as {
        sessionId?: number;
      };
      if (typeof data?.sessionId !== "number") {
        throw new Error("no session id");
      }
      const meta = this.h.sessions.get(data.sessionId);
      if (meta) {
        this.h.viewing = this.h.keyFor(meta);
        await this.prompt(text, command);
      } else {
        this.h.pendingEnterId = data.sessionId;
        this.h.pendingPrompt = { text, command };
      }
    } catch (err) {
      if (command === undefined) {
        this.h.notify(`fork failed: ${errText(err)}`);
        this.h.editor.setText(text);
      } else {
        // a generated prompt is nobody's typing: back in the editor it would be re-posted as a plain prompt (echo and history)
        this.h.notify(`fork failed: ${errText(err)} - the prompt ${command} generated did not send; run ${command} again`);
      }
    }
  }

  /**
   * Send `text` to the viewed session. False when it was not sent (the reason is
   * on screen, and the text is back in the box when the user should retry it).
   * `command` marks `text` as the prompt that command generated (`/init`, `/mcp explore gdb`; ticket 302): it goes to the model as a
   * command prompt, and the up-arrow history and the transcript keep the command (the editor already recorded it), never the prompt.
   */
  async prompt(text: string, command?: string): Promise<boolean> {
    const key = this.h.viewing;
    if (!key) {
      return false;
    }
    // An enter that confirms a fork re-sends what was armed: the editor holds only the text, so a generated prompt's
    // command is read back from the armed record and the confirmed send stays a command prompt (ticket 302)
    if (command === undefined && this.armedFork === key && this.armedSend?.text === text) {
      command = this.armedSend.command;
    }
    const meta = this.h.metaForPath(key);
    const blocked = this.blockedByOtherWriter(key, meta, text, command);
    if (blocked !== undefined) {
      return blocked;
    }
    const out = command !== undefined ? { message: text, images: [], sent: text, echo: false, command } : this.outgoing(text, meta);
    if (!out) {
      return false;
    }
    if (!out.echo) {
      this.lastSend = undefined; // a send with no echo (a slash line, a queued message) is not one esc takes back, and ends the older one's window
    }
    const takenBackBefore = this.takenBack;
    // A session with no live child starts on its first prompt, which takes seconds and answers
    // only then. Another enter meanwhile would be a second delivery (or fail on "spawn in
    // progress" and retract the first one's echo), so one prompt per file is in flight at a time.
    const starting = !meta;
    if (starting && !this.claimStart(key, out)) {
      return false;
    }
    try {
      const sent = meta ? await this.sendToLive(key, meta, out) : await this.sendToSleeping(key, out, text);
      if (!sent) {
        return false;
      }
      if (out.command === undefined) {
        this.h.editor.addToHistory(out.message);
      }
      // starting a sleeping session takes seconds: only clear the box if it still holds what was sent,
      // not something typed meanwhile
      // (and not when a quick rewind put the text back meanwhile, ticket 404)
      if (this.h.editor.getText() === text && this.takenBack === takenBackBefore) {
        this.h.editor.setText("");
      }
      return true;
    } catch (err) {
      this.h.dropEcho(key, out.sent);
      this.lastSend = undefined; // a refused send is not one esc takes back, and it ends the older one's window
      if (out.command === undefined) {
        this.h.notify(`prompt failed: ${errText(err)}`);
        // give the images back, under fresh markers, so the message can be sent again
        this.giveBack([out.message, ...out.images.map((image) => this.h.attachments.put(image))].join(" "));
      } else {
        // a generated prompt must not go back as edit text: the next send would re-post it as a typed plain prompt (echo, history)
        this.h.notify(`the prompt ${out.command} generated failed to send (${errText(err)}) - run ${out.command} again`);
      }
      return false;
    } finally {
      if (starting) {
        this.startingPrompts.delete(key);
      }
    }
  }

  /**
   * Another controller or a plain pi process has the session. Returns what `prompt`
   * should return, or undefined when nothing stands in the way. A generated prompt's
   * command goes with the text into both arming and the confirmed retry (ticket 302).
   */
  private blockedByOtherWriter(key: string, meta: SessionMeta | undefined, text: string, command?: string): boolean | undefined {
    if (meta?.attachedElsewhere) {
      this.h.notify("view-only: this session is attached in another controller");
      return false;
    }
    if (meta?.externallyLive && meta.active) {
      // double-open: toriel owns a live child AND a plain pi has the same
      // file open - forking cannot help, two writers would diverge
      if (command !== undefined) {
        // a generated prompt must not go back as edit text: the next send would re-post it as a typed plain prompt (echo, history)
        this.h.notify("open in both toriel and another pi - close one before prompting here (run the command again)");
        return false;
      }
      this.h.notify("open in both toriel and another pi - close one before prompting here");
      this.h.editor.setText(text);
      return false;
    }
    if (meta?.externallyLive) {
      if (this.armedFork !== key) {
        this.armedFork = key;
        this.armedSend = { text, ...(command === undefined ? {} : { command }) };
        this.h.notify(
          "live in another pi - continuing here FORKS the conversation (pi keeps its copy). enter again to fork and continue here, esc to cancel",
        );
        this.h.editor.setText(text);
        return false;
      }
      this.armedFork = null;
      this.armedSend = null;
      void this.adoptAndPrompt(key, meta.cwd || path.dirname(key), text, command);
      return true;
    }
    return undefined;
  }

  /** What goes to the daemon for `text`: pasted images ride with the message, and the markers that stood for them leave the text. */
  private outgoing(text: string, meta: SessionMeta | undefined): Outgoing | undefined {
    const { text: message, images } = text.startsWith("/") ? { text, images: [] } : this.h.attachments.take(text);
    if (images.length > 0 && meta?.acceptsImages === false) {
      this.h.notify(`${meta.model.split("/").pop()} does not take images - delete the [image] marker or switch model (/model)`);
      this.h.editor.setText(text);
      return undefined;
    }
    return {
      message,
      images,
      sent: message || (images.length > 0 ? "(see the attached image)" : message),
      // Show the prompt now rather than when pi echoes it back. Slash lines may be handled by an
      // extension without ever becoming a message, and a prompt sent mid-run (or while compacting: pi queues it then too)
      // is shown in the queue strip, so an echo as well would show it twice.
      echo: !text.startsWith("/") && !meta?.streaming && !meta?.compacting,
    };
  }

  /** Take the one in-flight slot for a sleeping session's file; false (with a notice) when it is taken. */
  private claimStart(key: string, out: Outgoing): boolean {
    if (!this.startingPrompts.has(key)) {
      this.startingPrompts.set(key, out.sent);
      return true;
    }
    if (this.startingPrompts.get(key) === out.sent) {
      this.h.notify("already sending that - the session is still starting");
    } else {
      this.giveBack([out.message, ...out.images.map((image) => this.h.attachments.put(image))].join(" "));
      this.h.notify("the session is still starting - your new text is kept, send it in a moment");
    }
    return false;
  }

  /** Remember what was just sent, for esc or up within QUICK_REWIND_MS (ticket 404). A message queued behind a run, or a slash line, has no echo and is not taken back this way. */
  private noteSend(key: string, out: Outgoing): QuickRewindMemo | undefined {
    let targetsBefore = 0;
    try {
      targetsBefore = fs.existsSync(key) ? rewindTargets(key).length : 0;
    } catch {
      this.lastSend = undefined; // an unreadable file leaves the older window nothing to compare against: end that window too
      return undefined;
    }
    const context = this.h.views.get(key)?.echoes.at(-1)?.context; // the echo this send just added
    this.lastSend = { key, at: Date.now(), message: out.message, images: out.images, context, targetsBefore };
    return this.lastSend;
  }

  /** Run `act` once the daemon no longer calls the session working: an abort can answer a moment before the run settles. */

  private async sendToLive(key: string, meta: SessionMeta, out: Outgoing): Promise<boolean> {
    let memo: QuickRewindMemo | undefined;
    if (out.echo) {
      this.h.echoPrompt(key, out.sent, out.images);
      memo = this.noteSend(key, out);
    }
    const sending = this.h.request({ type: "prompt", session: meta.id, message: out.sent, images: out.images.length > 0 ? out.images : undefined, command: out.command });
    if (memo) {
      memo.sending = sending; // esc may fire while it is still in flight: quickRewind then waits it out
    }
    await sending;
    return true;
  }

  /** Start a session that has only a file; false when it was not sent (no file, or the fork confirmation is pending). */
  private async sendToSleeping(key: string, out: Outgoing, text: string): Promise<boolean> {
    const info = this.h.local.get(key);
    if (!key.startsWith("/") || !info) {
      // a session deleted while it was on screen (a finished subagent swept, a /delete elsewhere) has neither a daemon entry nor a file
      const gone = key.startsWith("/") ? !fs.existsSync(key) : key.startsWith("daemon:");
      this.h.notify(
        gone
          ? "that session was deleted - /restore brings it back from the trash (nothing was sent)"
          : "cannot start this session (no session file)",
      );
      return false;
    }
    // The file may be open in an external (non-daemon) pi process -
    // undetectable from here, so the daemon decides: it refuses files a
    // presence-covered pi holds, and flags brand-new recently-modified
    // files (a fork risk) with a confirmFork response instead of
    // touching them. Files it has handled before are toriel's own and
    // just continue, whatever their mtime (a resume makes them look
    // freshly written).
    // Echo before sending: the confirmed request can take seconds (it
    // returns after the child spawns), and if pi's own user message
    // lands in that window there is no pending echo to consume, so the
    // text would render twice. dropEcho retracts the echo on a refusal.
    let memo: QuickRewindMemo | undefined;
    if (out.echo) {
      this.h.echoPrompt(key, out.sent, out.images);
      memo = this.noteSend(key, out);
    }
    const sending = this.h.request({
      type: "prompt",
      sessionFile: key,
      cwd: info.cwd || path.dirname(key),
      message: out.sent,
      images: out.images.length > 0 ? out.images : undefined,
      command: out.command,
      confirmFork: this.armedFork === key,
    });
    if (memo) {
      memo.sending = sending; // esc may fire while it is still in flight: quickRewind then waits it out
    }
    const data = (await sending) as { confirmFork?: boolean; ageMs?: number } | undefined;
    if (data?.confirmFork) {
      this.h.dropEcho(key, out.sent);
      this.lastSend = undefined; // the send was refused: not one esc takes back, and it ends the older one's window
      this.armedFork = key;
      this.armedSend = { text, ...(out.command === undefined ? {} : { command: out.command }) };
      this.h.notify(
        `changed ${fmtAge(data.ageMs ?? 0)} ago - may be open in another pi; enter again to continue here (the conversation may fork), esc to cancel`,
      );
      this.h.editor.setText(text);
      return false;
    }
    this.armedFork = null;
    this.armedSend = null;
    // the request above already delivered; after a confirmed fork it only
    // returns once the child is up, so the box is cleared late (by prompt) rather
    // than sending again
    return true;
  }
}
