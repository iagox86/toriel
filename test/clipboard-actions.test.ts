// Where ctrl-v and middle-click pastes go (ticket 388): the open secret prompt takes them, and nothing pasted then reaches the
// chat box in clear text.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClipboardActions, type PasteRoute } from "../src/clipboard-actions.ts";
import { Clipboard, type Runner } from "../src/clipboard.ts";
import type { Host } from "../src/host.ts";

const WAYLAND = { WAYLAND_DISPLAY: "wayland-0" } as NodeJS.ProcessEnv;

function setup(opts: { primary?: string; clipboard?: string; image?: boolean; secret?: boolean; canPaste?: boolean } = {}) {
  const state = { secret: (opts.secret ? 1 : undefined) as number | undefined, canPaste: opts.canPaste ?? true };
  const editor: string[] = [];
  const secret: string[] = [];
  const notices: string[] = [];
  const run: Runner = async (_cmd, args) => {
    if (args.includes("--list-types")) {
      return Buffer.from(opts.image ? "image/png\n" : opts.clipboard ? "text/plain\n" : "");
    }
    if (args[0] === "--type" && args[1] === "image/png") {
      return Buffer.from("PNG");
    }
    const text = args.includes("--primary") ? opts.primary : opts.clipboard;
    if (text === undefined) {
      throw new Error("empty");
    }
    return Buffer.from(text);
  };
  const host = {
    editor: { pasteText: (t: string) => editor.push(t) },
    tui: { requestRender: () => undefined },
    notify: (m: string) => notices.push(m),
    switching: { isOpen: false },
    viewing: "s1",
    metaForPath: () => undefined,
    attachments: { add: () => "[image #1]" },
  } as unknown as Host;
  const route: PasteRoute = {
    canPaste: () => state.canPaste,
    secretTurn: () => state.secret,
    pasteSecret: (t) => secret.push(t),
  };
  const clip = new ClipboardActions(host, route, new Clipboard(WAYLAND, run, () => true));
  return { clip, state, editor, secret, notices };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("ClipboardActions paste routing", () => {
  it("a middle click while the secret prompt is open pastes into the prompt, not the chat box", async () => {
    const t = setup({ primary: "sk-live-123", secret: true, canPaste: false });
    assert.equal(t.clip.onMiddleClick(), true);
    await settle();
    assert.deepEqual(t.secret, ["sk-live-123"]);
    assert.deepEqual(t.editor, []);
  });

  it("ctrl-v while the secret prompt is open pastes into the prompt", async () => {
    const t = setup({ clipboard: "sk-live-456", secret: true });
    await t.clip.paste();
    assert.deepEqual(t.secret, ["sk-live-456"]);
    assert.deepEqual(t.editor, []);
  });

  it("an image is never pasted into the secret prompt", async () => {
    const t = setup({ image: true, secret: true });
    await t.clip.paste();
    assert.deepEqual(t.secret, []);
    assert.deepEqual(t.editor, []);
    assert.match(t.notices.join("\n"), /only text/);
  });

  it("a secret prompt that opens while the selection is read still gets the text, not the chat box", async () => {
    const t = setup({ primary: "sk-live-789" });
    t.clip.onMiddleClick();
    t.state.secret = 1;
    await settle();
    assert.deepEqual(t.secret, ["sk-live-789"]);
    assert.deepEqual(t.editor, []);
  });

  it("without a secret prompt a paste goes to the chat box, and nowhere while a panel holds the keys", async () => {
    const t = setup({ primary: "hello", clipboard: "copied" });
    t.clip.onMiddleClick();
    await settle();
    await t.clip.paste();
    assert.deepEqual(t.editor, ["hello", "copied"]);
    t.state.canPaste = false;
    t.clip.onMiddleClick();
    await settle();
    await t.clip.paste();
    assert.deepEqual(t.editor, ["hello", "copied"]);
    assert.deepEqual(t.secret, []);
  });

  it("a paste started in the secret prompt is dropped, not put in the chat box, when the prompt closes before it arrives", async () => {
    const t = setup({ clipboard: "sk-live-closed", secret: true });
    const pending = t.clip.paste();
    t.state.secret = undefined; // enter on an empty prompt, or esc
    await pending;
    assert.deepEqual(t.editor, [], "the key never reaches the chat box");
    assert.deepEqual(t.secret, []);
    assert.match(t.notices.join("\n"), /prompt closed before the paste arrived/);
  });

  it("a paste started in one secret prompt does not land in the next one, and says so", async () => {
    const t = setup({ primary: "sk-live-first", secret: true });
    t.clip.onMiddleClick();
    t.state.secret = 2;
    await settle();
    assert.deepEqual(t.secret, []);
    assert.deepEqual(t.editor, []);
    assert.match(t.notices.join("\n"), /a different prompt is on screen now, so the paste was left out/);
  });

  it("a paste started at the chat box is dropped with a notice when a panel opens before it arrives", async () => {
    const t = setup({ clipboard: "sk-live-panel" });
    const pending = t.clip.paste();
    t.state.canPaste = false; // a panel opened while the read was out
    await pending;
    assert.deepEqual(t.editor, []);
    assert.match(t.notices.join("\n"), /a panel opened before the paste arrived/);
  });

  it("an image goes in as a marker when nothing holds the keys", async () => {
    const t = setup({ image: true });
    await t.clip.paste();
    assert.deepEqual(t.editor, ["[image #1]"]);
  });
});
