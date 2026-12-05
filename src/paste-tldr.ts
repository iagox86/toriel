// A one-line tl;dr under the chat box for each large paste in it (ticket 394). Display only: the message that is sent keeps the
// whole paste. pi-tui treats "[paste #N +M lines]" as one atomic unit only when the marker matches its own pattern exactly, so the
// marker text is left alone and the tl;dr is drawn beside the box instead.
import { clipMiddle } from "./util.ts";

/** A paste has to be answered quickly to be worth showing: the model sees a few thousand characters. */
export const TLDR_TIMEOUT_MS = 45_000;
export const TLDR_INPUT_CHARS = 4000;
export const TLDR_PROMPT = "The text on stdin was pasted into a chat box. Reply with one line of at most 90 characters saying what it is (its kind) and what it is about. No quotes, no preamble.";
/** The tail of a paste's line while its call is in flight, and after it failed (ticket 402). */
export const TLDR_LOADING = "Loading...";
export const TLDR_FAILED = "tl;dr failed";
/** Finished answers kept, so a paste that comes back (undo, a restored draft) is not asked about twice. */
const MAX_REMEMBERED = 30;

/** A large paste as the box holds it: pi-tui's marker text and the content it stands for. */
export interface PasteMarker {
  id: number;
  /** "+37 lines" or "1234 chars". */
  size: string;
  content: string;
}

/** The large-paste markers in `text`, with their content from `pastes`; a marker whose content is not stored is left out. */
export function pasteMarkers(text: string, pastes: ReadonlyMap<number, string>): PasteMarker[] {
  if (!text.includes("[paste #")) {
    return [];
  }
  const out: PasteMarker[] = [];
  for (const m of text.matchAll(/\[paste #(\d+)(?: (\+\d+ lines|\d+ chars))?\]/g)) {
    const id = Number(m[1]);
    const content = pastes.get(id);
    if (content !== undefined) {
      out.push({ id, size: m[2] ?? "", content });
    }
  }
  return out;
}

/** The text the model is given for a paste, and the key its answer is remembered under. */
const keyOf = (content: string): string => clipMiddle(content, TLDR_INPUT_CHARS);

/**
 * Asks for a tl;dr of each distinct paste that is in the box, in the background, once. Nothing here blocks typing or sending: the
 * marker itself is never touched, and a call that fails shows an error line beside it instead of leaving the box silent.
 */
export class PasteTldr {
  private readonly summarize: (text: string, signal: AbortSignal) => Promise<string>;
  private readonly changed: () => void;
  private readonly done = new Map<string, string>();
  private readonly failed = new Set<string>();
  private readonly pending = new Map<string, AbortController>();

  /** `changed` runs when an answer lands, so the strip can be redrawn. */
  constructor(summarize: (text: string, signal: AbortSignal) => Promise<string>, changed: () => void) {
    this.summarize = summarize;
    this.changed = changed;
  }

  /** The box changed: start a call for each paste in it that has no answer yet, and drop the calls for pastes that left it. */
  sync(markers: readonly PasteMarker[]): void {
    const present = new Set(markers.map((m) => keyOf(m.content)));
    for (const [content, ctl] of this.pending) {
      if (!present.has(content)) {
        ctl.abort();
        this.pending.delete(content);
      }
    }
    for (const content of present) {
      if (!this.done.has(content) && !this.failed.has(content) && !this.pending.has(content)) {
        this.start(content);
      }
    }
  }

  /**
   * What to draw under the box: a line per distinct paste, in box order. The answer when there is one, a placeholder while the model
   * is thinking, an error line when the call failed (ticket 402). A paste that is not being asked about (the feature is off, so
   * sync() was given no markers) gets no line.
   */
  rows(markers: readonly PasteMarker[]): string[] {
    const rows: string[] = [];
    const seen = new Set<string>();
    for (const m of markers) {
      const key = keyOf(m.content);
      if (seen.has(key)) {
        continue;
      }
      const tail = this.done.get(key) ?? (this.pending.has(key) ? TLDR_LOADING : this.failed.has(key) ? TLDR_FAILED : undefined);
      if (tail !== undefined) {
        seen.add(key);
        rows.push(`paste #${m.id}${m.size ? ` (${m.size})` : ""}: ${tail}`);
      }
    }
    return rows;
  }

  /** The box went away (shutdown): no call outlives it. */
  dispose(): void {
    for (const ctl of this.pending.values()) {
      ctl.abort();
    }
    this.pending.clear();
  }

  /** `content` is already the capped copy (keyOf): what is asked about is what is remembered, so no multi-MB paste is held here. */
  private start(content: string): void {
    const ctl = new AbortController();
    this.pending.set(content, ctl);
    this.summarize(content, ctl.signal).then(
      (tldr) => {
        if (this.pending.get(content) !== ctl) {
          return; // the paste left the box while the model was thinking
        }
        this.pending.delete(content);
        this.done.set(content, tldr);
        if (this.done.size > MAX_REMEMBERED) {
          this.done.delete(this.done.keys().next().value as string);
        }
        this.changed();
      },
      () => {
        if (this.pending.get(content) === ctl) {
          this.pending.delete(content);
          this.failed.add(content); // shown as an error line, and not asked again for the same text
          if (this.failed.size > MAX_REMEMBERED) {
            this.failed.delete(this.failed.values().next().value as string);
          }
          this.changed();
        }
      },
    );
  }
}
