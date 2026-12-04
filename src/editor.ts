// The chat box: pi-tui's Editor plus a key interceptor, and the keybinding
// setup it needs.
import { appendFileSync } from "node:fs";
import { Editor, Key, KeybindingsManager, matchesKey, setKeybindings, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { type PasteMarker, pasteMarkers } from "./paste-tldr.ts";

/**
 * Left-arrow that carries no modifiers beyond caps/numlock lock bits: legacy
 * \x1b[D / \x1bOD, kitty/csi-u \x1b[1;<mods>D or \x1b[1;<mods>:<event>D.
 */
export function isPlainLeft(data: string): boolean {
  if (data === "\x1b[D" || data === "\x1bOD") {
    return true;
  }
  const m = /^\x1b\[1;(\d+)(?::(\d+))?D$/.exec(data);
  if (!m) {
    return false;
  }
  if (m[2] === "3") {
    return false; // key release
  }
  const mods = Number.parseInt(m[1], 10) - 1;
  return (mods & ~(64 | 128)) === 0;
}

/**
 * Key setup for the editor. Up/down are handled in InputEditor.handleInput, so
 * pi-tui's always-browse historyPrevious/Next actions stay unbound. Undo answers
 * to ctrl+z as well as pi-tui's own ctrl+- (ticket 393): the terminal is in raw
 * mode, so ctrl+z reaches the editor as a key instead of suspending toriel.
 */
export function editorKeybindings(): KeybindingsManager {
  return new KeybindingsManager(TUI_KEYBINDINGS, { "tui.editor.undo": ["ctrl+-", "ctrl+z"] });
}

export function configureEditorKeys(): void {
  setKeybindings(editorKeybindings());
}

/** The input box's text with its large pastes, to put back later (ticket 288). */
export interface EditorDraft {
  text: string;
  pastes: Map<number, string>;
  pasteCounter: number;
}

/** pi-tui keeps a large paste as a "[paste #N +M lines]" marker in the text and its content here; setText empties both. */
type PasteState = { pastes: Map<number, string>; pasteCounter: number };

export class InputEditor extends Editor {
  /** Return true to consume the key before the editor sees it. */
  onKey?: (data: string) => boolean;
  /**
   * True while something toriel draws over the transcript wants pgup/pgdn (an open info panel). pi-tui's fullscreen layer
   * scrolls the transcript on those keys before the focused component sees them, unless it says it captures them (ticket 385).
   */
  capturesViewport?: () => boolean;
  /** Return true to keep a raw-input debug-log line from being written: a secret prompt's keys are the secret (ticket 388). */
  redactLog?: () => boolean;
  /** Runs when restoreDraft has put a draft's pastes back, which onChange (fired by its setText) runs too early to see. */
  onPastesChanged?: () => void;
  debugLog?: string;

  /** The open autocomplete menu's claim (pi-tui's own), or toriel's. */
  override get capturesViewportInput(): boolean {
    return super.capturesViewportInput || (this.capturesViewport?.() ?? false);
  }

  /**
   * The box as it is, pastes included. getText() alone would keep only the markers, and the setText a restore needs empties
   * the paste store, so a restored "[paste #1 +13 lines]" would point at nothing (the copy is what pi-tui's own undo keeps).
   */
  saveDraft(): EditorDraft {
    const inner = this as unknown as PasteState;
    return { text: this.getText(), pastes: new Map(inner.pastes), pasteCounter: inner.pasteCounter };
  }

  /** Put a saved draft back, its pastes still markers in the box; `before` goes in front of it (restored queued messages). */
  restoreDraft(draft: EditorDraft, before = ""): void {
    this.setText(before + draft.text);
    const inner = this as unknown as PasteState;
    inner.pastes = new Map(draft.pastes);
    inner.pasteCounter = draft.pasteCounter;
    this.onPastesChanged?.();
  }

  /** The large pastes in the box now, as markers with their content (ticket 394). */
  pasteMarkers(): PasteMarker[] {
    return pasteMarkers(this.getText(), (this as unknown as PasteState).pastes);
  }

  /** Replace the up/down history with `texts` (oldest first). */
  setHistory(texts: string[]): void {
    // Editor keeps history in private fields and only exposes addToHistory.
    const inner = this as unknown as { history: string[]; historyIndex: number };
    inner.history = [];
    inner.historyIndex = -1;
    for (const text of texts) {
      this.addToHistory(text);
    }
  }

  /**
   * Up moves through the text, and from the top line goes to the previous
   * history entry (a typed draft is kept and comes back on down). Down is the
   * stock behavior: through the text, and from the bottom line to the next
   * entry while browsing history.
   */
  private historyOnUp(data: string): boolean {
    if (!matchesKey(data, Key.up) || this.isShowingAutocomplete()) {
      return false;
    }
    const inner = this as unknown as { isOnFirstVisualLine(): boolean; navigateHistory(direction: number): void };
    if (!inner.isOnFirstVisualLine()) {
      return false;
    }
    inner.navigateHistory(-1);
    return true;
  }

  /** Insert text as if it had been pasted by the terminal (large pastes collapse into a marker). */
  pasteText(text: string): void {
    super.handleInput(`\x1b[200~${text}\x1b[201~`);
  }

  handleInput(data: string): void {
    if (this.debugLog) {
      try {
        const line = this.redactLog?.() === true ? "<redacted: a secret prompt is open>" : JSON.stringify(data);
        appendFileSync(this.debugLog, `${line}\n`);
      } catch {
        // debug only
      }
    }
    // an open completion popup owns esc: closing it must not also abort the run or leave the view
    if (matchesKey(data, Key.escape) && this.isShowingAutocomplete()) {
      super.handleInput(data);
      return;
    }
    if (this.onKey?.(data)) {
      return;
    }
    if (this.historyOnUp(data)) {
      return;
    }
    super.handleInput(data);
  }
}
