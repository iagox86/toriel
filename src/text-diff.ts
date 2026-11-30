// Line diffs for /diff (ticket 313): the edit script between two texts (Myers), cut into unified-diff hunks with context. Pure: the
// caller reads the files and paints the lines.

/** One line of a hunk: kept (" "), removed ("-") or added ("+"). */
export interface DiffLine {
  op: " " | "-" | "+";
  text: string;
  /** The last line of its text, with no newline after it (diff prints "\ No newline at end of file" under it). */
  noEol?: true;
}

export interface Hunk {
  /** First line of the hunk in the old and new text (1-based; 0 with a length of 0 for an empty side, as diff prints it). */
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface TextDiff {
  hunks: Hunk[];
  added: number;
  removed: number;
  /** The change was too large to compare line by line: the differing middle shows as removed, then added. */
  coarse: boolean;
}

/** Marks a last line with no newline after it while the lines are compared. */
const NO_EOL = "\u0000no-eol";

/** Edit distance past which the middle of a change is shown as one block out and one block in (memory and time grow with its square). */
const MAX_EDIT = 2000;

/** The lines of a text, without the empty string after a final newline. */
export function splitLines(text: string): string[] {
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

/** The edit script turning `a` into `b`, or undefined when it is longer than `limit` (Myers, keeping each round's furthest points). */
function editScript(a: readonly string[], b: readonly string[], limit: number): DiffLine[] | undefined {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, limit);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v[off + k - 1] as number) < (v[off + k + 1] as number)) ? (v[off + k + 1] as number) : (v[off + k - 1] as number) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) {
    return undefined;
  }
  // walk back from the end through each round's snapshot
  const out: DiffLine[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d] as Int32Array;
    const k = x - y;
    const down = k === -d || (k !== d && (prev[off + k - 1] as number) < (prev[off + k + 1] as number));
    const pk = down ? k + 1 : k - 1;
    const px = prev[off + pk] as number;
    const py = px - pk;
    while (x > (down ? px : px + 1) && y > (down ? py + 1 : py)) {
      out.push({ op: " ", text: a[x - 1] as string });
      x--;
      y--;
    }
    if (down) {
      out.push({ op: "+", text: b[y - 1] as string });
      y--;
    } else {
      out.push({ op: "-", text: a[x - 1] as string });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    out.push({ op: " ", text: a[x - 1] as string });
    x--;
    y--;
  }
  return out.reverse();
}

/** Every line of the change from `a` to `b`, kept lines included. */
export function diffLines(a: readonly string[], b: readonly string[]): { lines: DiffLine[]; coarse: boolean } {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) {
    head++;
  }
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
    tail++;
  }
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const script = editScript(midA, midB, MAX_EDIT);
  const middle = script ?? [...midA.map((text) => ({ op: "-" as const, text })), ...midB.map((text) => ({ op: "+" as const, text }))];
  const kept = (text: string): DiffLine => ({ op: " ", text });
  return { lines: [...a.slice(0, head).map(kept), ...middle, ...a.slice(a.length - tail).map(kept)], coarse: script === undefined };
}

/** The unified diff of two texts: hunks with `context` kept lines around each change, and the counts. */
export function unifiedDiff(oldText: string, newText: string, context = 3): TextDiff {
  // a last line without its newline differs from the same text with one, as in diff (the marker cannot be in a text line: a NUL
  // makes a file binary, and binary files are not diffed)
  const marked = (text: string): string[] => {
    const out = splitLines(text);
    if (out.length > 0 && !text.endsWith("\n")) {
      out[out.length - 1] += NO_EOL;
    }
    return out;
  };
  const diffed = diffLines(marked(oldText), marked(newText));
  const coarse = diffed.coarse;
  const lines = diffed.lines.map((l): DiffLine => (l.text.endsWith(NO_EOL) ? { op: l.op, text: l.text.slice(0, -NO_EOL.length), noEol: true } : l));
  const hunks: Hunk[] = [];
  let added = 0;
  let removed = 0;
  // old and new line numbers (0-based) of each entry
  const at: Array<{ o: number; n: number }> = [];
  let o = 0;
  let nn = 0;
  for (const l of lines) {
    at.push({ o, n: nn });
    if (l.op !== "+") {
      o++;
    }
    if (l.op !== "-") {
      nn++;
    }
    if (l.op === "+") {
      added++;
    } else if (l.op === "-") {
      removed++;
    }
  }
  let i = 0;
  while (i < lines.length) {
    if ((lines[i] as DiffLine).op === " ") {
      i++;
      continue;
    }
    const start = Math.max(0, i - context);
    let end = i;
    // extend while at most two contexts of kept lines separate the next change from the last one (diff -u merges hunks whose
    // context would touch)
    let last = i;
    for (let j = i; j < lines.length; j++) {
      if ((lines[j] as DiffLine).op !== " ") {
        if (j - last - 1 > 2 * context) {
          break;
        }
        last = j;
      }
    }
    end = Math.min(lines.length, last + context + 1);
    const slice = lines.slice(start, end);
    const first = at[start] as { o: number; n: number };
    const oldLines = slice.filter((l) => l.op !== "+").length;
    const newLines = slice.filter((l) => l.op !== "-").length;
    hunks.push({ oldStart: oldLines === 0 ? first.o : first.o + 1, oldLines, newStart: newLines === 0 ? first.n : first.n + 1, newLines, lines: slice });
    i = end;
  }
  return { hunks, added, removed, coarse };
}

/** "@@ -1,3 +1,4 @@" for a hunk. */
export const hunkHeader = (h: Hunk): string => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`;
