import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { configureEditorKeys, InputEditor } from "../src/editor.ts";
import type { Host } from "../src/host.ts";
import { selectListTheme } from "../src/pi-theme.ts";
import { SessionActions } from "../src/session-actions.ts";

const KEY = "/tmp/fake/session.jsonl";
const ESC = "\x1b";

function setup(opts: { streaming?: boolean; text?: string } = {}) {
  configureEditorKeys();
  const editor = new InputEditor({ requestRender() {}, terminal: { rows: 24, columns: 80 } } as never, { borderColor: (s: string) => s, selectList: selectListTheme }, { paddingX: 1 });
  editor.setText(opts.text ?? "");
  const host = {
    viewing: KEY,
    editor,
    views: new Map([[KEY, { echoes: [], queue: [] }]]),
    metaForPath: () => ({ id: 1, streaming: opts.streaming ?? false, attachedToYou: false }),
    notify: () => undefined,
    tui: { requestRender: () => undefined },
    send: () => undefined,
    request: () => Promise.resolve({}),
  };
  const sa = new SessionActions(host as unknown as Host);
  let rewinds = 0;
  (sa as unknown as { openRewind: () => void }).openRewind = () => {
    rewinds++;
  };
  return { sa, editor, rewinds: () => rewinds };
}

describe("esc on an idle session with text in the box (ticket 392)", () => {
  it("clears the box", () => {
    const t = setup({ text: "a very long draft" });
    assert.equal(t.sa.keys(ESC), true);
    assert.equal(t.editor.getText(), "");
  });

  it("can be undone with ctrl+z", () => {
    const t = setup({ text: "a very long draft" });
    t.sa.keys(ESC);
    t.editor.handleInput("\x1a");
    assert.equal(t.editor.getText(), "a very long draft");
  });

  it("does not open the rewind picker on the second esc of a quick pair: rewind needs its own pair", () => {
    const t = setup({ text: "draft" });
    t.sa.keys(ESC);
    t.sa.keys(ESC);
    assert.equal(t.rewinds(), 0);
    assert.equal(t.editor.getText(), "");
  });

  it("still opens rewind on an esc pair once the box is empty", () => {
    const t = setup({ text: "draft" });
    t.sa.keys(ESC);
    t.sa.keys(ESC);
    t.sa.keys(ESC);
    assert.equal(t.rewinds(), 1, "the second esc armed it, the third completed the pair");
  });

  it("opens rewind on a quick esc pair over an empty box, as before", () => {
    const t = setup();
    t.sa.keys(ESC);
    assert.equal(t.rewinds(), 0);
    t.sa.keys(ESC);
    assert.equal(t.rewinds(), 1);
  });

  it("leaves the text alone while the agent is working: esc only interrupts then", () => {
    const t = setup({ streaming: true, text: "queued thought" });
    assert.equal(t.sa.keys(ESC), true);
    assert.equal(t.editor.getText(), "queued thought");
  });
});

describe("esc with the autocomplete menu open (ticket 392)", () => {
  it("is the menu's: the chat keys never see it, and the text stays", () => {
    const t = setup({ text: "/he" });
    (t.editor as unknown as { isShowingAutocomplete: () => boolean }).isShowingAutocomplete = () => true;
    let seen = 0;
    t.editor.onKey = (data) => {
      seen++;
      return t.sa.keys(data);
    };
    t.editor.handleInput(ESC);
    assert.equal(seen, 0);
    assert.equal(t.editor.getText(), "/he");
  });

  it("clears once the menu is closed", () => {
    const t = setup({ text: "/he" });
    t.editor.onKey = (data) => t.sa.keys(data);
    t.editor.handleInput(ESC);
    assert.equal(t.editor.getText(), "");
  });
});
