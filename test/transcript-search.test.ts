import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Component } from "@earendil-works/pi-tui";
import { caseSensitive, decorateMatch, findAll, highlight, type Match, plainText, scanOrder, TranscriptSearch } from "../src/transcript-search.ts";
import { WindowedContainer } from "../src/windowed-container.ts";

/** A transcript item that renders fixed lines and counts its renders. */
class Lines implements Component {
  renders = 0;
  readonly lines: string[];
  constructor(lines: string[]) {
    this.lines = lines;
  }
  render(): string[] {
    this.renders++;
    return this.lines;
  }
  invalidate(): void {}
}

const items = (...texts: string[][]): Lines[] => texts.map((t) => new Lines(t));
const noYield = () => Promise.resolve();

describe("transcript search (ticket 363)", () => {
  it("matches smart-case: any case for a lower-case query, exactly once the query has a capital", () => {
    assert.equal(caseSensitive("foo"), false);
    assert.equal(caseSensitive("Foo"), true);
    assert.deepEqual(findAll("Foo foo FOO", "foo"), [0, 4, 8]);
    assert.deepEqual(findAll("Foo foo FOO", "Foo"), [0]);
    assert.deepEqual(findAll("anything", ""), []);
    assert.deepEqual(findAll("a.b axb", "a.b"), [0], "the query is text, not a pattern");
  });

  it("gives columns of the line itself even where lower-casing would change its length", () => {
    // "İ" (I with a dot) lower-cases to two code units: a column found in a lower-cased copy would be one too far
    assert.deepEqual(findAll("xİy foo", "foo"), [4]);
    assert.deepEqual(findAll("xİy FOO", "foo"), [4]);
  });

  it("lights a match only while its line still holds the matched text, so a changed item is not lit in the wrong place", () => {
    const m: Match = { index: 0, component: new Lines([]), line: 1, col: 2, text: "Need" };
    assert.deepEqual(decorateMatch(["zero", "a Needle"], m), ["zero", "a \x1b[7mNeed\x1b[27mle"]);
    assert.deepEqual(decorateMatch(["zero", "streamed on"], m), ["zero", "streamed on"]);
    assert.deepEqual(decorateMatch(["zero"], m), ["zero"]);
  });

  it("keeps the match reversed across a reset that comes with other attributes", () => {
    assert.equal(highlight("ab\x1b[0;1mcd", 1, 2), "a\x1b[7mb\x1b[0;1m\x1b[7mc\x1b[27md");
    assert.equal(highlight("ab\x1b[1;27mcd", 1, 2), "a\x1b[7mb\x1b[1;27m\x1b[7mc\x1b[27md");
    assert.equal(highlight("ab\x1b[31mcd", 1, 2), "a\x1b[7mb\x1b[31mc\x1b[27md", "a plain colour change leaves it alone");
  });

  it("reads a rendered line without its colours and links, and reverses only the matched text, keeping the colours around it", () => {
    const line = "\x1b[31mred \x1b]8;;http://x\x07link\x1b]8;;\x07 text\x1b[0m";
    assert.equal(plainText(line), "red link text");
    const lit = highlight(line, 4, 4);
    assert.equal(plainText(lit), "red link text", "the text is unchanged");
    assert.match(lit, /\x1b\[7mlink\x1b\[27m/, "reverse video on just the match");
    assert.equal(highlight("\x1b[1mab\x1b[0mcd", 1, 2), "\x1b[1ma\x1b[7mb\x1b[0m\x1b[7mc\x1b[27md", "a reset inside the match turns it back on");
  });

  it("looks at items from where the user is back to the start, then from the end back down", () => {
    assert.deepEqual(scanOrder(5, 2), [2, 1, 0, 4, 3]);
    assert.deepEqual(scanOrder(3, 9), [2, 1, 0]);
    assert.deepEqual(scanOrder(0, 0), []);
  });

  it("jumps to the nearest match above the view at once, then knows every match in transcript order and steps round the ends", async () => {
    const children = items(["alpha needle"], ["nothing"], ["needle one", "needle two"], ["beta"], ["needle after"]);
    const search = new TranscriptSearch(noYield);
    search.open();
    for (const ch of "needle") {
      assert.equal(search.handleKey(ch), "none");
    }
    assert.equal(search.handleKey("\r"), "search", "a new query searches");
    const firsts: Array<[number, number]> = [];
    let done = false;
    await search.search({ children: () => children, width: () => 80 }, 3, (m) => firsts.push([m.index, m.line]), () => {
      done = true;
    });
    assert.deepEqual(firsts, [[2, 1]], "the first jump is the closest match at or above where the user looks");
    assert.ok(done);
    assert.deepEqual(
      search.matches.map((m) => [m.index, m.line]),
      [
        [0, 0],
        [2, 0],
        [2, 1],
        [4, 0],
      ],
    );
    assert.match(search.promptText(), /\[3 of 4\]$/);
    assert.equal(search.handleKey("\r"), "older", "enter again steps instead of searching again");
    assert.deepEqual([search.step("older")?.index, search.step("older")?.index], [2, 0]);
    assert.equal(search.step("older")?.index, 4, "older from the first match wraps to the newest");
    assert.match(search.promptText(), /4 of 4, wrapped/);
    assert.equal(search.step("newer")?.index, 0, "and newer from the newest wraps to the first");
  });

  it("says when nothing matches, and that a changed query needs enter", async () => {
    const search = new TranscriptSearch(noYield);
    search.open();
    search.handleKey("z");
    assert.match(search.promptText(), /enter to search/);
    await search.search({ children: () => items(["a"], ["b"]), width: () => 80 }, 1, () => assert.fail("no match expected"), () => {});
    assert.match(search.promptText(), /\[no match\]$/);
    assert.equal(search.step("older"), undefined);
    search.handleKey("\x7f");
    assert.equal(search.query, "");
    assert.equal(search.handleKey("\x1b"), "close");
    assert.equal(search.handleKey("\x07"), "cancel", "ctrl-g goes back");
  });

  it("stops a running scan when a new search starts or the search closes", async () => {
    const children = items(...Array.from({ length: 50 }, (_, i) => [`line ${i} needle`]));
    let release: () => void = () => {};
    const search = new TranscriptSearch(() => new Promise((r) => (release = r)));
    search.open();
    search.query = "needle";
    // every render looks slow, so the scan yields after the first item
    const slow = children.map((c) => ({ render: () => {
      const until = Date.now() + 15;
      while (Date.now() < until) {
        // busy
      }
      return c.render();
    }, invalidate() {} }));
    let finished = false;
    const running = search.search({ children: () => slow, width: () => 80 }, 49, () => {}, () => {
      finished = true;
    });
    search.close();
    release();
    await running;
    assert.equal(finished, false, "a closed search never reports done");
  });

  it("counts the matches found so far while it scans", async () => {
    const children = items(["needle needle"], ["x"], ["needle"]);
    let release: () => void = () => {};
    let yielded = false;
    // the first yield holds the scan until the test looks; later ones go straight on
    const search = new TranscriptSearch(() => {
      if (yielded) {
        return Promise.resolve();
      }
      yielded = true;
      return new Promise((r) => (release = r));
    });
    search.open();
    search.query = "needle";
    const slow = children.map((c) => ({ render: () => {
      const until = Date.now() + 15;
      while (Date.now() < until) {
        // busy
      }
      return c.render();
    }, invalidate() {} }));
    const running = search.search({ children: () => slow, width: () => 80 }, 0, () => {}, () => {});
    assert.ok(yielded);
    assert.match(search.promptText(), /\[2 so far, searching\.\.\.\]/);
    release();
    await running;
    assert.match(search.promptText(), /\[2 of 3\]/);
  });
});

describe("windowed container: where items are, for the search", () => {
  it("gives each item's first line by the same layout it renders with, and finds the item at a line", () => {
    const c = new WindowedContainer();
    const kids = items(["a", "b"], ["c"], ["d", "e", "f"]);
    for (const k of kids) {
      c.addChild(k);
    }
    c.render(40);
    assert.deepEqual(kids.map((k) => c.lineOffsetOf(k)), [0, 2, 3]);
    assert.equal(c.lineOffsetOf(new Lines([])), undefined);
    assert.deepEqual([0, 1, 2, 3, 5, 99].map((l) => c.indexAtLine(l)), [0, 0, 1, 2, 2, 2]);
  });

  it("measures the items just above one before a jump, so the line it scrolls to is the real one", () => {
    const c = new WindowedContainer();
    const kids = items(["a"], Array.from({ length: 20 }, () => "tall"), Array.from({ length: 30 }, () => "taller"), ["target"]);
    for (const k of kids) {
      c.addChild(k);
    }
    c.viewport = () => ({ top: 0, height: 2, following: false });
    c.render(40);
    // the window drew the items at the top; the 30-line one and the target are still estimates
    assert.notEqual(c.lineOffsetOf(kids[3]!), 51);
    c.measureBefore(kids[3]!, 25, 40);
    assert.equal(c.lineOffsetOf(kids[3]!), 51, "the target and the items above it covering 25 lines are measured");
    assert.equal(kids[1]!.renders, 1, "an item above the lines it needs is not rendered again");
  });

  it("lets a decorator change a drawn item's lines, windowed or not", () => {
    const c = new WindowedContainer();
    const kids = items(["one"], ["two"]);
    for (const k of kids) {
      c.addChild(k);
    }
    c.decorate = (child, lines) => (child === kids[1] ? lines.map((l) => l.toUpperCase()) : lines);
    assert.deepEqual(c.render(40), ["one", "TWO"]);
    c.viewport = () => ({ top: 0, height: 5, following: true });
    assert.deepEqual(c.render(40), ["one", "TWO"]);
    assert.equal(c.lastWidth, 40);
  });
});
