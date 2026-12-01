import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { configureEditorKeys, InputEditor } from "../src/editor.ts";
import { selectListTheme } from "../src/pi-theme.ts";

function editor(): InputEditor {
  configureEditorKeys();
  const tui = { requestRender() {}, terminal: { rows: 24, columns: 80 } };
  return new InputEditor(tui as never, { borderColor: (s: string) => s, selectList: selectListTheme }, { paddingX: 1 });
}

const UP = "\x1b[A";
const DOWN = "\x1b[B";

describe("editor history", () => {
  it("recalls seeded messages newest first with up", () => {
    const e = editor();
    e.setHistory(["first", "second", "third"]);
    e.handleInput(UP);
    assert.equal(e.getText(), "third");
    e.handleInput(UP);
    assert.equal(e.getText(), "second");
  });

  it("replaces, not appends to, earlier history", () => {
    const e = editor();
    e.setHistory(["old"]);
    e.setHistory(["new"]);
    e.handleInput(UP);
    assert.equal(e.getText(), "new");
    e.handleInput(UP);
    assert.equal(e.getText(), "new", "nothing older remains");
  });

  it("keeps messages submitted afterwards on top", () => {
    const e = editor();
    e.setHistory(["seeded"]);
    e.addToHistory("typed later");
    e.handleInput(UP);
    assert.equal(e.getText(), "typed later");
  });

  it("moves up through multi-line text before going to history", () => {
    const e = editor();
    e.setHistory(["old message"]);
    e.setText("line one\nline two\nline three");
    e.handleInput(UP);
    assert.equal(e.getCursor().line, 1);
    e.handleInput(UP);
    assert.equal(e.getCursor().line, 0);
    assert.equal(e.getText(), "line one\nline two\nline three", "still the draft");
    e.handleInput(UP);
    assert.equal(e.getText(), "old message", "from the top line, up goes to the previous message");
  });

  it("brings the draft back with down after browsing history", () => {
    const e = editor();
    e.setHistory(["old message"]);
    e.setText("my draft");
    e.handleInput(UP);
    assert.equal(e.getText(), "old message");
    e.handleInput(DOWN);
    assert.equal(e.getText(), "my draft");
  });

  it("moves down through a recalled multi-line message, then on to the next entry", () => {
    const e = editor();
    e.setHistory(["first", "a\nb"]);
    e.handleInput(UP);
    assert.equal(e.getText(), "a\nb");
    assert.equal(e.getCursor().line, 0);
    e.handleInput(DOWN);
    assert.equal(e.getCursor().line, 1, "down moved within the message");
    assert.equal(e.getText(), "a\nb");
    e.handleInput(DOWN);
    assert.equal(e.getText(), "", "from the bottom line, down leaves history for the draft");
  });

  it("does not browse history with down when not already browsing", () => {
    const e = editor();
    e.setHistory(["old"]);
    e.setText("draft");
    e.handleInput(DOWN);
    assert.equal(e.getText(), "draft");
  });
});

describe("editor drafts (ticket 288)", () => {
  it("a saved draft comes back with its large paste still a marker that expands to the pasted text", () => {
    const e = editor();
    const pasted = Array.from({ length: 13 }, (_, i) => `log line ${i + 1}`).join("\n");
    e.handleInput("see: ");
    e.handleInput(`\x1b[200~${pasted}\x1b[201~`);
    const draft = e.saveDraft();
    e.setText("(ctrl-r) search:");
    assert.equal(e.getExpandedText(), "(ctrl-r) search:", "setText emptied the paste store");
    e.restoreDraft(draft, "queued one\n");
    assert.match(e.getText(), /^queued one\nsee: \[paste #1 \+13 lines\]$/);
    assert.equal(e.getExpandedText(), `queued one\nsee: ${pasted}`);
  });

  it("a paste after a restore takes the next id, so the restored pair (map and counter) is complete", () => {
    const e = editor();
    const first = Array.from({ length: 13 }, (_, i) => `one ${i + 1}`).join("\n");
    const second = Array.from({ length: 13 }, (_, i) => `two ${i + 1}`).join("\n");
    e.handleInput("first: ");
    e.handleInput(`\x1b[200~${first}\x1b[201~`);
    const draft = e.saveDraft();
    e.setText("");
    e.restoreDraft(draft);
    e.handleInput(" second: ");
    e.handleInput(`\x1b[200~${second}\x1b[201~`);
    assert.match(e.getText(), /\[paste #2 \+13 lines\]$/, "the new paste got a fresh id, not 1 again");
    assert.match(e.getExpandedText(), /second: two/, "the new paste expands with its own content");
  });
});

describe("editor viewport keys (ticket 385)", () => {
  it("claims pgup/pgdn while toriel says so, and otherwise leaves them to the transcript", () => {
    const e = editor();
    assert.equal(e.capturesViewportInput, false, "no hook: the transcript scrolls");
    let panelOpen = false;
    e.capturesViewport = () => panelOpen;
    assert.equal(e.capturesViewportInput, false);
    panelOpen = true;
    assert.equal(e.capturesViewportInput, true, "an open panel gets the page keys");
  });

  it("pi-tui's fullscreen layer hands pgup/pgdn to the editor only while it claims them", () => {
    configureEditorKeys();
    // a terminal that does nothing: only the input path is under test
    const terminal = new Proxy({ columns: 80, rows: 24 } as Record<string | symbol, unknown>, {
      get: (t, k) => (k in t ? t[k] : () => undefined),
    });
    const tui = new TuiAltScreen(terminal as never, false);
    const e = new InputEditor(tui, { borderColor: (s: string) => s, selectList: selectListTheme }, { paddingX: 1 });
    tui.addChild(e);
    tui.setFocus(e);
    const seen: string[] = [];
    e.onKey = (data) => {
      seen.push(data);
      return true;
    };
    const send = (data: string) => (tui as unknown as { handleTerminalInput(d: string): void }).handleTerminalInput(data);
    const PGUP = "\x1b[5~";
    const PGDN = "\x1b[6~";
    send(PGUP);
    assert.deepEqual(seen, [], "no claim: the transcript scrolls and the editor never sees the key");
    e.capturesViewport = () => true;
    send(PGUP);
    send(PGDN);
    assert.deepEqual(seen, [PGUP, PGDN]);
    tui.stop();
  });
});
