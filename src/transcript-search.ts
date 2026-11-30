// ctrl-f in a session (ticket 363): find text in the whole transcript, not only the lines on screen. The transcript renders only
// what is in view (windowed-container.ts), so pi-tui's own search, which reads the rendered lines, cannot see history. This search
// renders the items itself, at the transcript's width, in chunks that yield to the UI, starting where the user is looking and going
// back, so the first jump comes quickly and the count follows. It finds what the transcript shows: collapsed tool output and hidden
// thinking are only searched once ctrl-o / ctrl-t show them. Matching is smart-case: case-insensitive unless the query has a capital.
import type { Component } from "@earendil-works/pi-tui";
import { Key, matchesKey } from "@earendil-works/pi-tui";

/** A match: the item (a child of the transcript), the line within its rendered lines, and the column in that line's plain text. */
export interface Match {
  index: number;
  component: Component;
  line: number;
  col: number;
}

const ANSI = /\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x1b]*\x1b\\/g;

/** A rendered line without its escape sequences (colours, links, image placements). */
export const plainText = (line: string): string => line.replace(ANSI, "");

/** Whether the query matches case-sensitively: it has a capital letter (smart case, as in less and vim). */
export const caseSensitive = (query: string): boolean => query !== query.toLowerCase();

/** The columns where `query` occurs in `plain`. */
export function findAll(plain: string, query: string): number[] {
  if (query === "") {
    return [];
  }
  const hay = caseSensitive(query) ? plain : plain.toLowerCase();
  const needle = caseSensitive(query) ? query : query.toLowerCase();
  const out: number[] = [];
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) {
    out.push(at);
  }
  return out;
}

/** `line` with the plain-text columns [col, col + len) in reverse video; the escapes around them are kept. */
export function highlight(line: string, col: number, len: number): string {
  let out = "";
  let visible = 0;
  let i = 0;
  const on = "\x1b[7m";
  const off = "\x1b[27m";
  let lit = false;
  while (i < line.length) {
    const rest = line.slice(i);
    const esc = /^(?:\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x1b]*\x1b\\)/.exec(rest);
    if (esc) {
      out += esc[0];
      // a reset inside the match would end the reverse video: turn it back on
      if (lit && /^\x1b\[0?m$|^\x1b\[27m$/.test(esc[0])) {
        out += on;
      }
      i += esc[0].length;
      continue;
    }
    if (visible === col && len > 0) {
      out += on;
      lit = true;
    }
    const ch = String.fromCodePoint(line.codePointAt(i) as number);
    out += ch;
    i += ch.length;
    visible += ch.length;
    if (lit && visible === col + len) {
      out += off;
      lit = false;
    }
  }
  return lit ? out + off : out;
}

/** Item indexes in the order a search looks at them: from `from` back to the first, then from the last back to just after `from`. */
export function scanOrder(count: number, from: number): number[] {
  const start = Math.min(Math.max(0, from), count - 1);
  const out: number[] = [];
  for (let i = start; i >= 0; i--) {
    out.push(i);
  }
  for (let i = count - 1; i > start; i--) {
    out.push(i);
  }
  return out;
}

export interface ScanSource {
  children(): readonly Component[];
  width(): number;
}

/** Milliseconds of rendering between two yields to the event loop, so typing and drawing stay smooth during a long scan. */
const SLICE_MS = 12;

export type SearchKeyResult = "none" | "search" | "older" | "newer" | "close" | "cancel";

export class TranscriptSearch {
  private active = false;
  query = "";
  /** The query the matches are for (a changed query needs enter to search again). */
  private searched = "";
  /** Every match found so far, in transcript order (oldest first). */
  matches: Match[] = [];
  /** Index into `matches` of the one shown. */
  current = -1;
  scanning = false;
  /** The last step went round the end. */
  wrapped = false;
  private generation = 0;
  private readonly yieldNow: () => Promise<void>;

  constructor(yieldNow: () => Promise<void> = () => new Promise((resolve) => setImmediate(resolve))) {
    this.yieldNow = yieldNow;
  }

  get isOpen(): boolean {
    return this.active;
  }

  open(): void {
    this.active = true;
    this.query = "";
    this.reset();
  }

  close(): void {
    this.active = false;
    this.reset();
  }

  private reset(): void {
    this.generation++;
    this.searched = "";
    this.matches = [];
    this.current = -1;
    this.scanning = false;
    this.wrapped = false;
  }

  /** The match on screen, if any. */
  shown(): Match | undefined {
    return this.matches[this.current];
  }

  /** Whether enter would start a new search (the query changed since the last one). */
  get stale(): boolean {
    return this.query !== this.searched;
  }

  /** Feed a key while the search line is open; it swallows everything. */
  handleKey(data: string): SearchKeyResult {
    if (matchesKey(data, Key.escape)) {
      return "close";
    }
    if (matchesKey(data, Key.ctrl("c")) || matchesKey(data, Key.ctrl("g"))) {
      return "cancel";
    }
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.ctrl("f")) || matchesKey(data, Key.ctrl("r")) || matchesKey(data, Key.up)) {
      return this.stale ? "search" : "older";
    }
    if (matchesKey(data, Key.ctrl("s")) || matchesKey(data, Key.down)) {
      return this.stale ? "search" : "newer";
    }
    if (matchesKey(data, Key.backspace)) {
      this.query = this.query.slice(0, -1);
      return "none";
    }
    if (data.length > 0 && !data.includes("\x1b") && !/[\x00-\x1f\x7f]/.test(data)) {
      this.query += data;
    }
    return "none";
  }

  /**
   * Search the transcript for the query, starting at item `from` (the one the user is looking at) and going back. `onFirst` gets
   * the first match found, at once, so the view can jump while the rest of the scan runs; `onDone` when every item was looked at.
   * A new search, or closing, stops a running one.
   */
  async search(src: ScanSource, from: number, onFirst: (m: Match) => void, onDone: () => void): Promise<void> {
    const generation = ++this.generation;
    this.searched = this.query;
    this.matches = [];
    this.current = -1;
    this.wrapped = false;
    this.scanning = true;
    const query = this.query;
    const children = src.children().slice();
    const width = src.width();
    const found: Match[] = [];
    let first: Match | undefined;
    let sliceStart = Date.now();
    for (const index of scanOrder(children.length, from)) {
      if (Date.now() - sliceStart > SLICE_MS) {
        await this.yieldNow();
        if (generation !== this.generation) {
          return;
        }
        sliceStart = Date.now();
      }
      const component = children[index] as Component;
      let lines: string[];
      try {
        lines = component.render(width);
      } catch {
        continue;
      }
      // bottom line first: the search goes back from where the user is
      for (let line = lines.length - 1; line >= 0; line--) {
        const cols = findAll(plainText(lines[line] as string), query);
        for (let c = cols.length - 1; c >= 0; c--) {
          const m: Match = { index, component, line, col: cols[c] as number };
          found.push(m);
          if (!first) {
            first = m;
            this.matches = [m];
            this.current = 0;
            onFirst(m);
          }
        }
      }
    }
    found.sort((a, b) => a.index - b.index || a.line - b.line || a.col - b.col);
    this.matches = found;
    this.current = first ? found.indexOf(first) : -1;
    this.scanning = false;
    onDone();
  }

  /** Step to the next older (or newer) match, round the end; the match to show, or undefined when there is none. */
  step(dir: "older" | "newer"): Match | undefined {
    if (this.matches.length === 0) {
      return undefined;
    }
    const n = this.matches.length;
    const next = this.current + (dir === "older" ? -1 : 1);
    this.wrapped = next < 0 || next >= n;
    this.current = (next + n) % n;
    return this.matches[this.current];
  }

  /** What the input box shows while searching. */
  promptText(): string {
    let state: string;
    if (this.stale) {
      state = this.query ? "enter to search" : "type, then enter";
    } else if (this.scanning) {
      state = this.matches.length > 0 ? `${this.matches.length} so far, searching...` : "searching...";
    } else if (this.matches.length === 0) {
      state = "no match";
    } else {
      state = `${this.current + 1} of ${this.matches.length}${this.wrapped ? ", wrapped" : ""}`;
    }
    return `(transcript search) ${this.query}  [${state}]`;
  }
}
