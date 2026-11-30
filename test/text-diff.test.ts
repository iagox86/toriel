import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffLines, hunkHeader, splitLines, unifiedDiff } from "../src/text-diff.ts";

/** Apply a diff's lines to rebuild both sides: the kept and removed lines are the old text, the kept and added the new. */
const sides = (lines: Array<{ op: string; text: string }>) => ({
  old: lines.filter((l) => l.op !== "+").map((l) => l.text),
  new: lines.filter((l) => l.op !== "-").map((l) => l.text),
});

describe("text diff", () => {
  it("finds the smallest change between two line lists, and both sides can be rebuilt from it", () => {
    const a = ["a", "b", "c", "a", "b", "b", "a"];
    const b = ["c", "b", "a", "b", "a", "c"];
    const { lines, coarse } = diffLines(a, b);
    assert.equal(coarse, false);
    assert.deepEqual(sides(lines), { old: a, new: b });
    assert.equal(lines.filter((l) => l.op !== " ").length, 5, "Myers' classic example has an edit distance of 5");
  });

  it("counts added and removed lines and cuts hunks with three lines of context", () => {
    const old = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    const changed = old.replace("line 2\n", "line two\n").replace("line 18\n", "");
    const d = unifiedDiff(`${old}\n`, `${changed}\n`);
    assert.deepEqual([d.added, d.removed], [1, 2]);
    assert.equal(d.hunks.length, 2, "two changes far apart are two hunks");
    assert.equal(hunkHeader(d.hunks[0]!), "@@ -1,5 +1,5 @@");
    assert.equal(hunkHeader(d.hunks[1]!), "@@ -15,6 +15,5 @@");
  });

  it("merges changes close together into one hunk", () => {
    const old = "a\nb\nc\nd\ne\nf\ng\nh\n";
    const d = unifiedDiff(old, old.replace("b", "B").replace("f", "F"));
    assert.equal(d.hunks.length, 1);
  });

  it("merges two changes with exactly two contexts of kept lines between them into one hunk, as diff -u does", () => {
    const old = "a\nb\nc\nd\ne\nf\ng\nh\ni\n";
    const d = unifiedDiff(old, old.replace("a\n", "A\n").replace("h\n", "H\n"));
    assert.equal(d.hunks.length, 1, "six kept lines between the changes: their contexts touch");
    assert.equal(hunkHeader(d.hunks[0]!), "@@ -1,9 +1,9 @@");
    const apart = unifiedDiff(`${old}j\n`, `${old}j\n`.replace("a\n", "A\n").replace("i\n", "I\n"));
    assert.equal(apart.hunks.length, 2, "seven kept lines between them: two hunks");
  });

  it("on random texts, every hunk's header matches its lines and the hunks turn the old text into the new with the fewest changed lines", () => {
    let seed = 42;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const lcs = (a: string[], b: string[]): number => {
      const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
      for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
          t[i]![j] = a[i - 1] === b[j - 1] ? t[i - 1]![j - 1]! + 1 : Math.max(t[i - 1]![j]!, t[i]![j - 1]!);
        }
      }
      return t[a.length]![b.length]!;
    };
    for (let round = 0; round < 400; round++) {
      const a = Array.from({ length: rnd(25) }, () => "abcd"[rnd(4)]!);
      const b = a.slice();
      for (let k = rnd(6); k > 0; k--) {
        if (b.length > 0 && rnd(2) === 0) {
          b.splice(rnd(b.length), 1);
        } else {
          b.splice(rnd(b.length + 1), 0, "xy"[rnd(2)]!);
        }
      }
      const text = (l: string[]): string => (l.length > 0 ? `${l.join("\n")}\n` : "");
      const d = unifiedDiff(text(a), text(b));
      // apply the hunks to the old lines by their headers alone
      const out: string[] = [];
      let at = 0;
      let lastEnd = 0;
      for (const h of d.hunks) {
        const start = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
        assert.ok(start >= lastEnd, "hunks are in order and do not overlap");
        assert.equal(h.lines.filter((l) => l.op !== "+").length, h.oldLines);
        assert.equal(h.lines.filter((l) => l.op !== "-").length, h.newLines);
        assert.equal(h.newLines === 0 ? h.newStart : h.newStart - 1, out.length + (start - at), "the new start is where the hunk lands in the new text");
        out.push(...a.slice(at, start));
        let o = start;
        for (const l of h.lines) {
          if (l.op === "+") {
            out.push(l.text);
          } else {
            assert.equal(a[o], l.text, "kept and removed lines are the old text's at the header's place");
            if (l.op === " ") {
              out.push(l.text);
            }
            o++;
          }
        }
        at = o;
        lastEnd = o;
      }
      out.push(...a.slice(at));
      assert.deepEqual(out, b);
      assert.equal(d.added + d.removed, a.length + b.length - 2 * lcs(a, b), "a shortest edit script");
    }
  });

  it("tells a last line without its newline from the same line with one, as diff does", () => {
    const d = unifiedDiff("a\nb", "a\nb\n");
    assert.deepEqual([d.added, d.removed], [1, 1]);
    assert.deepEqual(d.hunks[0]?.lines, [
      { op: " ", text: "a" },
      { op: "-", text: "b", noEol: true },
      { op: "+", text: "b" },
    ]);
    assert.deepEqual(unifiedDiff("a\nb", "a\nb").hunks, []);
    assert.deepEqual(unifiedDiff("x\nb", "a\nb").hunks[0]?.lines.at(-1), { op: " ", text: "b", noEol: true });
  });

  it("shows a new file and a deleted one as the diff tool does", () => {
    assert.equal(hunkHeader(unifiedDiff("", "x\ny\n").hunks[0]!), "@@ -0,0 +1,2 @@");
    assert.equal(hunkHeader(unifiedDiff("x\n", "").hunks[0]!), "@@ -1,1 +0,0 @@");
    assert.deepEqual(unifiedDiff("same\n", "same\n").hunks, []);
  });

  it("falls back to one block out and one block in when a change is too large to line up", () => {
    const a = Array.from({ length: 1500 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 1500 }, (_, i) => `b${i}`);
    const { lines, coarse } = diffLines(["head", ...a, "tail"], ["head", ...b, "tail"]);
    assert.equal(coarse, true);
    assert.deepEqual(sides(lines), { old: ["head", ...a, "tail"], new: ["head", ...b, "tail"] });
  });

  it("splits text into lines without an empty last line after the final newline", () => {
    assert.deepEqual(splitLines("a\nb\n"), ["a", "b"]);
    assert.deepEqual(splitLines("a\nb"), ["a", "b"]);
    assert.deepEqual(splitLines(""), []);
  });
});
