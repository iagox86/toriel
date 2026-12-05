import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { configureEditorKeys, InputEditor } from "../src/editor.ts";
import { PasteTldr, pasteMarkers, TLDR_INPUT_CHARS } from "../src/paste-tldr.ts";
import { selectListTheme } from "../src/pi-theme.ts";
import { runSummarizer } from "../src/summarize.ts";

/** A summarizer the test answers by hand, call by call. */
function fake() {
  const calls: Array<{ text: string; signal: AbortSignal; resolve: (s: string) => void; reject: (e: Error) => void }> = [];
  const summarize = (text: string, signal: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      calls.push({ text, signal, resolve, reject });
    });
  return { calls, summarize };
}

const tick = () => new Promise<void>((r) => setImmediate(r));
const marker = (id: number, content: string, size = "+12 lines") => ({ id, size, content });

describe("pasteMarkers", () => {
  it("pairs each marker in the text with the content stored for it", () => {
    const pastes = new Map([
      [1, "one"],
      [2, "two"],
    ]);
    assert.deepEqual(pasteMarkers("a [paste #1 +12 lines] b [paste #2 1500 chars]", pastes), [
      { id: 1, size: "+12 lines", content: "one" },
      { id: 2, size: "1500 chars", content: "two" },
    ]);
  });

  it("leaves out a marker whose content is not stored, and text with no markers", () => {
    assert.deepEqual(pasteMarkers("[paste #3 +12 lines]", new Map([[1, "x"]])), []);
    assert.deepEqual(pasteMarkers("nothing here", new Map([[1, "x"]])), []);
  });
});

describe("a paste's tl;dr (ticket 394)", () => {
  it("is asked for once per distinct paste, however often the box changes", () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    t.sync([marker(1, "same text")]);
    t.sync([marker(1, "same text")]);
    t.sync([marker(1, "same text"), marker(2, "same text")]);
    assert.equal(f.calls.length, 1);
  });

  it("shows a loading line at once, replaced in place by the answer (ticket 402)", async () => {
    const f = fake();
    let redraws = 0;
    const t = new PasteTldr(f.summarize, () => redraws++);
    const m = [marker(1, "log output", "+37 lines")];
    t.sync(m);
    assert.deepEqual(t.rows(m), ["paste #1 (+37 lines): Loading..."]);
    f.calls[0]?.resolve("an nginx error log");
    await tick();
    assert.deepEqual(t.rows(m), ["paste #1 (+37 lines): an nginx error log"]);
    assert.equal(redraws, 1);
  });

  it("shows no loading line for a paste that is not being asked about, nor for one that has an answer already (ticket 402)", async () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    assert.deepEqual(t.rows([marker(1, "never synced")]), [], "the feature is off: sync() got no markers");
    t.sync([marker(1, "text")]);
    f.calls[0]?.resolve("a note");
    await tick();
    t.sync([]);
    t.sync([marker(1, "text")]);
    assert.deepEqual(t.rows([marker(1, "text")]), ["paste #1 (+12 lines): a note"], "undo restores straight to the answer");
  });

  it("sends the model a capped copy, not the whole paste", () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    t.sync([marker(1, "x".repeat(50_000))]);
    assert.ok((f.calls[0]?.text.length ?? 0) <= TLDR_INPUT_CHARS + 100);
  });

  it("drops the call for a paste that left the box, and shows nothing when its answer lands anyway", async () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    t.sync([marker(1, "gone soon")]);
    t.sync([]);
    assert.equal(f.calls[0]?.signal.aborted, true);
    f.calls[0]?.resolve("too late");
    await tick();
    assert.deepEqual(t.rows([marker(1, "gone soon")]), []);
  });

  it("draws no loading line once the paste has left the box (ticket 402)", () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    t.sync([marker(1, "gone")]);
    t.sync([]);
    assert.deepEqual(t.rows([]), []);
    assert.deepEqual(t.rows([marker(1, "gone")]), [], "and a marker that comes back is not shown as loading before its call restarts");
  });

  it("keeps the call for a paste that is still there when another one leaves", () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    t.sync([marker(1, "a"), marker(2, "b")]);
    t.sync([marker(1, "a")]);
    assert.equal(f.calls[0]?.signal.aborted, false);
    assert.equal(f.calls[1]?.signal.aborted, true);
  });

  it("follows the content when pi-tui renumbers markers after one is deleted", async () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    t.sync([marker(1, "first"), marker(2, "second")]);
    f.calls[1]?.resolve("about the second");
    await tick();
    assert.deepEqual(t.rows([marker(1, "second")]), ["paste #1 (+12 lines): about the second"]);
  });

  it("turns the line into an error when the model fails, redraws, and does not ask again for the same text (ticket 402)", async () => {
    const f = fake();
    let redraws = 0;
    const t = new PasteTldr(f.summarize, () => redraws++);
    t.sync([marker(1, "text")]);
    f.calls[0]?.reject(new Error("no such model"));
    await tick();
    assert.equal(redraws, 1, "the error line is drawn without waiting for the next keystroke");
    t.sync([marker(1, "text")]);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(t.rows([marker(1, "text")]), ["paste #1 (+12 lines): tl;dr failed"]);
  });

  it("does not redraw for a call that was aborted because its paste left the box (ticket 402)", async () => {
    const f = fake();
    let redraws = 0;
    const t = new PasteTldr(f.summarize, () => redraws++);
    t.sync([marker(1, "text")]);
    t.sync([]);
    f.calls[0]?.reject(new Error("aborted"));
    await tick();
    assert.equal(redraws, 0);
    assert.deepEqual(t.rows([marker(1, "text")]), []);
  });

  it("remembers a paste by the text the model saw, and forgets old failures too", async () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    const huge = "y".repeat(200_000);
    t.sync([marker(1, huge)]);
    assert.ok((f.calls[0]?.text.length ?? 0) < 5000);
    f.calls[0]?.resolve("a note");
    await tick();
    assert.equal(t.rows([marker(1, huge)]).length, 1);
    for (let i = 0; i < 35; i++) {
      t.sync([marker(1, `fail ${i}`)]);
      f.calls.at(-1)?.reject(new Error("no"));
      await tick();
    }
    t.sync([marker(1, "fail 0")]);
    assert.equal(f.calls.length, 37, "the oldest failure fell out of the cap, so that text is asked about again");
  });

  it("remembers an answer, so a paste that comes back (undo) is not asked about again", async () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    t.sync([marker(1, "text")]);
    f.calls[0]?.resolve("a note");
    await tick();
    t.sync([]);
    t.sync([marker(1, "text")]);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(t.rows([marker(1, "text")]), ["paste #1 (+12 lines): a note"]);
  });

  it("shows one line for a paste that is in the box twice", async () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    const m = [marker(1, "same"), marker(2, "same")];
    t.sync(m);
    f.calls[0]?.resolve("dup");
    await tick();
    assert.equal(t.rows(m).length, 1);
  });

  it("kills every pending call on dispose", () => {
    const f = fake();
    const t = new PasteTldr(f.summarize, () => {});
    t.sync([marker(1, "a"), marker(2, "b")]);
    t.dispose();
    assert.deepEqual(
      f.calls.map((c) => c.signal.aborted),
      [true, true],
    );
  });
});

describe("the chat box with large pastes (ticket 394)", () => {
  function box(): InputEditor {
    configureEditorKeys();
    return new InputEditor({ requestRender() {}, terminal: { rows: 24, columns: 80 } } as never, { borderColor: (s: string) => s, selectList: selectListTheme }, { paddingX: 1 });
  }
  const big = (tag: string) => Array.from({ length: 20 }, (_, i) => `${tag} ${i}`).join("\n");
  const paste = (e: InputEditor, text: string) => e.handleInput(`\x1b[200~${text}\x1b[201~`);

  it("reports the paste with its content, and nothing once the box is cleared", () => {
    const e = box();
    paste(e, big("a"));
    assert.deepEqual(
      e.pasteMarkers().map((m) => m.content),
      [big("a")],
    );
    e.setText("");
    assert.deepEqual(e.pasteMarkers(), []);
  });

  it("tells the controller when a paste changes the box, so it can ask for the tl;dr", () => {
    const e = box();
    const seen: number[] = [];
    e.onChange = () => seen.push(e.pasteMarkers().length);
    paste(e, big("a"));
    assert.equal(seen.at(-1), 1, "the marker and its content are both there when onChange runs");
  });

  it("reports a restored draft's pastes through onPastesChanged, which onChange runs too early for", () => {
    const e = box();
    paste(e, big("a"));
    const draft = e.saveDraft();
    e.setText("");
    let after = -1;
    e.onPastesChanged = () => {
      after = e.pasteMarkers().length;
    };
    e.restoreDraft(draft);
    assert.equal(after, 1);
  });

  it("brings the paste back with ctrl+z after a clear, with its content", () => {
    const e = box();
    paste(e, big("a"));
    e.setText("");
    e.handleInput("\x1a");
    assert.equal(e.pasteMarkers().length, 1);
  });
});

describe("runSummarizer with a signal", () => {
  function slowPi(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-tldr-"));
    const file = path.join(dir, "cli.js");
    fs.writeFileSync(file, "setTimeout(() => {}, 60000);\n");
    return file;
  }

  it("kills the run and rejects when the signal aborts", async () => {
    const ctl = new AbortController();
    const started = Date.now();
    const run = runSummarizer({ piCli: slowPi(), model: "x/y", transcript: "text", timeoutMs: 30_000, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 100);
    await assert.rejects(run, /cancelled/);
    assert.ok(Date.now() - started < 5000);
  });

  it("does not start work for a signal that is already aborted: nothing is spawned", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-tldr-"));
    const marker = path.join(dir, "ran");
    const file = path.join(dir, "cli.js");
    fs.writeFileSync(file, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
    const ctl = new AbortController();
    ctl.abort();
    await assert.rejects(runSummarizer({ piCli: file, model: "x/y", transcript: "text", timeoutMs: 30_000, signal: ctl.signal }), /cancelled/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.existsSync(marker), false);
  });

  it("replaces control characters in the model's answer, so an escape sequence never reaches the terminal", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-tldr-"));
    const file = path.join(dir, "cli.js");
    fs.writeFileSync(file, `process.stdout.write("a log \\x1b]0;pwned\\x07 of errors\\x1b[2J");\n`);
    const out = await runSummarizer({ piCli: file, model: "x/y", transcript: "text", timeoutMs: 30_000 });
    assert.doesNotMatch(out, /[\x00-\x1f\x7f-\x9f]/);
    assert.match(out, /^a log/);
  });
});
