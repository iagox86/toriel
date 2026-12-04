import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { configureEditorKeys, editorKeybindings, InputEditor, isPlainLeft } from "../src/editor.ts";
import { selectListTheme } from "../src/pi-theme.ts";

describe("isPlainLeft", () => {
  it("accepts the legacy left-arrow encodings", () => {
    assert.equal(isPlainLeft("\x1b[D"), true);
    assert.equal(isPlainLeft("\x1bOD"), true);
  });

  it("accepts kitty/csi-u left with only lock bits set", () => {
    assert.equal(isPlainLeft("\x1b[1;1D"), true);
    assert.equal(isPlainLeft("\x1b[1;65D"), true); // caps lock
    assert.equal(isPlainLeft("\x1b[1;129D"), true); // num lock
  });

  it("rejects left with a real modifier", () => {
    assert.equal(isPlainLeft("\x1b[1;2D"), false); // shift
    assert.equal(isPlainLeft("\x1b[1;5D"), false); // ctrl
  });

  it("rejects key-release events and other keys", () => {
    assert.equal(isPlainLeft("\x1b[1;1:3D"), false);
    assert.equal(isPlainLeft("\x1b[C"), false);
    assert.equal(isPlainLeft("a"), false);
  });
});

describe("ctrl+z in the chat box (ticket 393)", () => {
  const CTRL_Z = "\x1a";
  const CTRL_DASH = "\x1f";
  const KITTY_CTRL_Z = "\x1b[122;5u";

  function box(): InputEditor {
    configureEditorKeys();
    const tui = { requestRender() {}, terminal: { rows: 24, columns: 80 } };
    return new InputEditor(tui as never, { borderColor: (s: string) => s, selectList: selectListTheme }, { paddingX: 1 });
  }

  function type(e: InputEditor, text: string): void {
    for (const ch of text) {
      e.handleInput(ch);
    }
  }

  it("is one of the keys the editor's undo action answers to, next to pi-tui's own ctrl+-", () => {
    const kb = editorKeybindings();
    assert.equal(kb.matches(CTRL_Z, "tui.editor.undo"), true);
    assert.equal(kb.matches(KITTY_CTRL_Z, "tui.editor.undo"), true);
    assert.equal(kb.matches(CTRL_DASH, "tui.editor.undo"), true);
    assert.equal(kb.matches("a", "tui.editor.undo"), false);
  });

  it("takes back what was just typed", () => {
    const e = box();
    type(e, "hello");
    e.handleInput(CTRL_Z);
    assert.equal(e.getText(), "");
  });

  it("goes back one step at a time", () => {
    const e = box();
    type(e, "one two");
    e.handleInput(CTRL_Z);
    assert.equal(e.getText(), "one");
    e.handleInput(CTRL_Z);
    assert.equal(e.getText(), "");
  });

  it("does nothing on an untouched box", () => {
    const e = box();
    e.handleInput(CTRL_Z);
    assert.equal(e.getText(), "");
  });

  it("brings back a box that was cleared by setText (what Esc does)", () => {
    const e = box();
    type(e, "a long draft");
    e.setText("");
    assert.equal(e.getText(), "");
    e.handleInput(CTRL_Z);
    assert.equal(e.getText(), "a long draft");
  });

  it("brings a cleared large paste back with its content, so it still expands", () => {
    const e = box();
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    e.handleInput(`\x1b[200~${lines.join("\n")}\x1b[201~`);
    assert.match(e.getText(), /^\[paste #1 \+\d+ lines\]$/);
    e.setText("");
    e.handleInput(CTRL_Z);
    assert.match(e.getText(), /^\[paste #1 \+\d+ lines\]$/);
    assert.equal(e.getExpandedText(), lines.join("\n"));
  });

  it("is gone after a submit: the sent message cannot be undone back into the box", () => {
    const e = box();
    let sent = "";
    e.onSubmit = (t) => {
      sent = t;
    };
    type(e, "sent");
    e.handleInput("\r");
    assert.equal(sent, "sent");
    e.handleInput(CTRL_Z);
    assert.equal(e.getText(), "");
  });
});
