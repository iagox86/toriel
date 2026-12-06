// What the action classes need from the Controller. The Controller satisfies
// this structurally; keeping it as an interface makes the dependency explicit
// and lets the action classes be read (and later tested) on their own.
import type { ImageBlock } from "./format.ts";
import type { GoalSummary } from "./goals.ts";
import type { Attachments } from "./attachments.ts";
import type { InputEditor } from "./editor.ts";
import type { SessionMeta, ClientCommand, DistributiveOmit } from "./shared.ts";
import type { LocalSession } from "./session-list.ts";
import type { Switcher } from "./switcher.ts";
import type { RewindPicker } from "./rewind-picker.ts";
import type { DialogPanel } from "./dialogs.ts";
import type { ChoicePanel } from "./choice-panel.ts";
import type { InfoPanel } from "./info-panel.ts";
import type { SessionView } from "./transcript.ts";
import type { SessionActions } from "./session-actions.ts";
import type { SwitcherActions } from "./switcher-actions.ts";
import type { MacroLibrary } from "./macros.ts";
import type { TuiAltScreen, VStack } from "@earendil-works/pi-tui";

export interface Host {
  tui: TuiAltScreen;
  editor: InputEditor;
  switcher: Switcher;
  chatLayout: VStack;
  switcherLayout: VStack;
  /** Daemon-known sessions by daemon id. */
  sessions: Map<number, SessionMeta>;
  /** A goal summary per session UUID, from the daemon's session lists (ticket 258): rows without a live meta fall back to it. */
  goalSummaries: Record<string, GoalSummary>;
  /** Sessions from the filesystem, by session file path. */
  local: Map<string, LocalSession>;
  views: Map<string, SessionView>;
  summaries: Map<string, string>;
  /** Images pasted into the chat box, waiting for the message that carries them. */
  attachments: Attachments;
  /** Path key of the session on screen; null = none (switcher behind). */
  viewing: string | null;
  /** Spawn/adopt resolved by the daemon's next session list: enter it then. */
  pendingEnterId: number | null;
  /** Prompt to send once pendingEnterId resolves, with a generated command, if any (ticket 302). */
  pendingPrompt: { text: string; command?: string } | null;
  rewindPicker: RewindPicker;
  dialogPanel: DialogPanel;
  infoPanel: InfoPanel;
  choicePanel: ChoicePanel;
  switching: SwitcherActions;
  session: SessionActions;
  /** pi's slash commands for the viewed session (empty until pi has been asked). */
  piCommands: ReadonlyArray<{ name: string }>;
  /** The user's macros (ticket 405); absent in a host that has none. */
  macros?: MacroLibrary;
  request(cmd: DistributiveOmit<ClientCommand, "id">, timeoutMs?: number): Promise<unknown>;
  send(msg: Record<string, unknown>): void;
  keyFor(meta: SessionMeta): string;
  metaForPath(key: string): SessionMeta | undefined;
  loadLocal(): Promise<void>;
  rebuildChat(): void;
  /** Working directory of a session: its daemon meta, else its file's header, else ours. */
  cwdFor(key: string): string;
  /** Re-read a session's transcript from its file after the file changed under it (rewind, restore). */
  reloadView(key: string): void;
  /** Put the goal rows (set/done/cleared, ticket 348) into a freshly built view of the session at `key`, and fetch them again. */
  goalLines(key: string): void;
  syncHistory(force?: boolean): void;
  /** Ask pi for the viewed session's slash commands again (after a sleeping session was started). */
  refreshPiCommands(): void;
  /** The permission presets changed (a save, load or delete replied): the next preset completion refetches instead of serving its cache. */
  presetsChanged(): void;
  /** Show a sent prompt immediately in the session's transcript (and start the spinner). */
  echoPrompt(key: string, text: string, images?: ImageBlock[]): void;
  /** `wanted`, suffixed (" #2") if another session already has that name; `selfKey` is the session being renamed. */
  uniqueSessionName(wanted: string, selfKey?: string): string;
  /** Re-read lineage.json on the next redraw (after the link between two sessions changed). */
  forgetLineage(): void;
  /** Undo echoPrompt when the send failed. */
  dropEcho(key: string, text: string): void;
  /** A one-line message on the status line, for `ms` (default 4 seconds). */
  notify(message: string, ms?: number): void;
  /**
   * Ask for a secret (an API key, a token): the chat box shows a dot per character, the text never reaches the history, the transcript or
   * the daemon. Resolves to what was typed, or undefined when it was cancelled (esc) or left empty.
   */
  askSecret(label: string): Promise<string | undefined>;
  /** The "Daemon" block of /doctor: which code the daemon runs and how it compares with this controller. */
  daemonReport(): string;
  /** Put text on the clipboard (and the primary selection); true or an error message. */
  copyText(text: string): Promise<boolean | string>;
  renderChrome(): void;
  dispose(): void;
  /** /mouse: "on", "off", "toggle", or "" (just report the state); says what happened. */
  setMouse(arg: string): void;
  /**
   * Open a new top-level review session in `cwd` named `name`, seeded so it
   * waits for the report to be delivered as a message. The view enters it
   * right away (switch now, or on the next sessions message). Resolves to the
   * name actually used plus the child's UUID (for the later delivery).
   */
  openReviewSession(cwd: string, name: string): Promise<{ name: string; uuid?: string }>;
}
