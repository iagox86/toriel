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
