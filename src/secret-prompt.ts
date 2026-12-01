// A one-line prompt for a secret (an API key, a bearer token). The text typed or pasted is held here and nowhere else: the chat box
// shows only a dot per character, nothing goes to the command history, the transcript, the daemon or its log, and the secret leaves
// this object only through `onDone`. Pure: the controller feeds it keys and draws `masked()`.
import { Key, matchesKey } from "@earendil-works/pi-tui";

export const MASK_CHAR = "•";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** What a key did: `more` (keep prompting), `done` (the secret is in `value`), `cancel`, or `refused` (pasted text that cannot be part of a secret, dropped with a notice). */
export type SecretKeyResult = { kind: "more" } | { kind: "done"; value: string } | { kind: "cancel" } | { kind: "refused" };

export class SecretPrompt {
  private buffer = "";
  private active = false;
  private opens = 0;
  /** What is being asked for, in words ("API key for litellm"). */
  label = "";

  get isOpen(): boolean {
    return this.active;
  }

  /** Which opening this is, while open: a paste begun in one prompt must not land in a later one, or anywhere else (ticket 388). */
  get turn(): number | undefined {
    return this.active ? this.opens : undefined;
  }

  open(label: string): void {
    this.opens++;
    this.active = true;
    this.label = label;
    this.buffer = "";
  }

  /** Forget everything typed and close. */
  close(): void {
    this.buffer = "";
    this.active = false;
    this.label = "";
  }

  /** A dot per character typed, for the chat box. */
  masked(): string {
    return MASK_CHAR.repeat(this.buffer.length);
  }

  get length(): number {
    return this.buffer.length;
  }

  /** Feed one key (or one chunk of pasted text). Printable text is appended, backspace removes, enter finishes, esc cancels; any other key is ignored. */
  key(data: string): SecretKeyResult {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.close();
      return { kind: "cancel" };
    }
    if (matchesKey(data, Key.enter)) {
      const value = this.buffer.trim();
      this.close();
      return value === "" ? { kind: "cancel" } : { kind: "done", value };
    }
    if (matchesKey(data, Key.backspace)) {
      this.buffer = this.buffer.slice(0, -1);
      return { kind: "more" };
    }
    if (matchesKey(data, Key.ctrl("u"))) {
      this.buffer = "";
      return { kind: "more" };
    }
    if (data.startsWith(PASTE_START)) {
      // pi hands a complete paste over as one chunk; a partial one (no closing marker yet) is not text to take
      if (!data.includes(PASTE_END)) {
        return { kind: "more" };
      }
      const body = data.slice(PASTE_START.length).replace(PASTE_END, "");
      return this.paste(body) ? { kind: "more" } : { kind: "refused" };
    }
    this.paste(data);
    return { kind: "more" };
  }

  /**
   * Pasted text (ctrl-v, a middle click, a terminal bracketed paste): appended, never read as a key, so a pasted newline cannot
   * finish the prompt. Returns false when it was refused, so the caller can say so: one line of printable text, with leading and
   * trailing whitespace trimmed away (clipboard copies pick those up) - control sequences and inner newlines are not part of a
   * secret.
   */
  paste(text: string): boolean {
    const line = text.replace(/^\s+/, "").replace(/\s+$/, "");
    if (line === "" || /[\x00-\x1f\x7f]/.test(line)) {
      return false;
    }
    this.buffer += line;
    return true;
  }
}
