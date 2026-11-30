import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Component } from "@earendil-works/pi-tui";
import { caseSensitive, findAll, highlight, plainText, scanOrder, TranscriptSearch } from "../src/transcript-search.ts";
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
