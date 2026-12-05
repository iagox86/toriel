import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { Host } from "../src/host.ts";
import { QUICK_REWIND_MS, SessionActions } from "../src/session-actions.ts";

const ESC = "\x1b";
const UP = "\x1b[A";

/** A session file holding `entries` as user (text) and assistant messages. */
function sessionFile(entries: Array<{ id: string; role: "user" | "assistant"; text: string }>): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "toriel-quick-")), "s.jsonl");
  const lines = [{ type: "session", id: "sid", version: 3 }, ...entries.map((e) => ({ type: "message", id: e.id, parentId: null, message: { role: e.role, content: e.text } }))];
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return file;
}

/** A host whose daemon answers clear_queue with `queued`, and records everything it is asked, in order. */
function setup(file: string, opts: { queued?: string[]; failAbort?: boolean; typed?: string } = {}) {
  const order: string[] = [];
  const notices: string[] = [];
  let text = opts.typed ?? "";
  const meta = { id: 7, streaming: false, attachedToYou: true };
  const view = { echoes: [] as Array<{ text: string }>, queue: [] as string[] };
  const host = {
    viewing: file,
    editor: {
      getText: () => text,
      setText: (t: string) => (text = t),
      saveDraft: () => ({ text, pastes: new Map(), pasteCounter: 0 }),
      restoreDraft: (d: { text: string }, before = "") => (text = before + d.text),
      addToHistory: () => undefined,
    },
    attachments: { take: (t: string) => ({ text: t, images: [] }), put: () => "[image #1]" },
    views: new Map([[file, view]]),
    metaForPath: () => meta,
    notify: (m: string) => notices.push(m),
    tui: { requestRender: () => undefined },
    echoPrompt: (_key: string, t: string) => view.echoes.push({ text: t }),
    dropEcho: () => undefined,
    reloadView: () => order.push("reload"),
    rebuildChat: () => order.push("rebuild"),
    loadLocal: () => Promise.resolve(),
    send: (cmd: { type: string }) => order.push(`send:${cmd.type}`),
    request: (cmd: { type: string; entryId?: string }) => {
      order.push(cmd.entryId ? `${cmd.type}:${cmd.entryId}` : cmd.type);
      if (cmd.type === "abort" && opts.failAbort) {
        return Promise.reject(new Error("daemon went away"));
      }
      return Promise.resolve(cmd.type === "clear_queue" ? { steering: opts.queued ?? [], followUp: [] } : {});
    },
  };
  const sa = new SessionActions(host as unknown as Host);
  const send = async (message: string) => {
    assert.equal(await sa.prompt(message), true);
    meta.streaming = true; // the run starts
    order.length = 0; // what follows is what the key does, not the send
  };
  const settle = () => new Promise((r) => setTimeout(r, 15));
  return { sa, order, notices, send, settle, meta, text: () => text };
}

describe("esc or up soon after sending takes the message back (ticket 404)", () => {
  it("esc cuts the message out of the file and puts it in the box", async () => {
    const file = sessionFile([
      { id: "u1", role: "user", text: "earlier" },
      { id: "a1", role: "assistant", text: "ok" },
      { id: "u2", role: "user", text: "fix the bug" },
    ]);
    const t = setup(file);
    await t.send("fix the bug");
    assert.equal(t.sa.keys(ESC), true);
    await t.settle();
    assert.deepEqual(t.order.slice(-4), ["clear_queue", "abort", "rewind:u2", "reload"]);
    assert.equal(t.text(), "fix the bug");
    assert.match(t.notices.at(-1) ?? "", /^unsent/);
  });

  it("up does the same when the box is empty", async () => {
    const file = sessionFile([{ id: "u1", role: "user", text: "hello there" }]);
    const t = setup(file);
    await t.send("hello there");
    assert.equal(t.sa.keys(UP), true);
    await t.settle();
    assert.ok(t.order.includes("rewind:u1"));
    assert.equal(t.text(), "hello there");
  });

  it("leaves up to the history when the box has text, so only an empty box takes the message back", async () => {
    const file = sessionFile([{ id: "u1", role: "user", text: "hello there" }]);
    const t = setup(file, { typed: "typing" });
    await t.send("hello there");
    assert.equal(t.sa.keys(UP), false);
    assert.ok(!t.order.includes("abort"));
  });

  it("restarts the child instead when pi never wrote the message to the file, and starts the view over when there is no file", async () => {
    const file = sessionFile([{ id: "u1", role: "user", text: "earlier" }]);
    const t = setup(file);
    await t.send("brand new");
    t.sa.keys(ESC);
    await t.settle();
    assert.ok(t.order.includes("deactivate"), "the in-memory message goes with the process");
    assert.ok(!t.order.some((o) => o.startsWith("rewind")), "the file is left as it was");
    assert.equal(t.text(), "brand new");
    const none = setup(path.join(os.tmpdir(), "toriel-quick-no-such-file.jsonl"));
    await none.send("first ever");
    none.sa.keys(ESC);
    await none.settle();
    assert.deepEqual(none.order.slice(-3), ["abort", "deactivate", "rebuild"]);
    assert.equal(none.text(), "first ever");
  });

  it("brings the messages queued behind it back too", async () => {
    const file = sessionFile([{ id: "u1", role: "user", text: "one" }]);
    const t = setup(file, { queued: ["and two"] });
    await t.send("one");
    t.sa.keys(ESC);
    await t.settle();
    assert.equal(t.text(), "one\n\nand two");
    assert.match(t.notices.at(-1) ?? "", /it and 1 queued message are back/);
  });

  it("is only a plain abort once the window is over, and history gets up back", async () => {
    const file = sessionFile([{ id: "u1", role: "user", text: "one" }]);
    const t = setup(file);
    await t.send("one");
    const realNow = Date.now;
    Date.now = () => realNow() + QUICK_REWIND_MS + 1;
    try {
      assert.equal(t.sa.keys(UP), false);
      assert.equal(t.sa.keys(ESC), true);
      await t.settle();
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(t.order, ["clear_queue", "send:abort"], "no rewind, no restart");
    assert.equal(t.text(), "", "the message stays in the transcript");
  });

  it("does not take back a message queued behind a run, or a slash line: both have no echo", async () => {
    const file = sessionFile([{ id: "u1", role: "user", text: "one" }]);
    const t = setup(file);
    t.meta.streaming = true; // a run is going: the send is queued, with no echo
    assert.equal(await t.sa.prompt("queued thought"), true);
    t.order.length = 0;
    t.sa.keys(ESC);
    await t.settle();
    assert.deepEqual(t.order, ["clear_queue", "send:abort"]);
    const slash = setup(file);
    assert.equal(await slash.sa.prompt("/compact"), true);
    slash.meta.streaming = true;
    slash.order.length = 0;
    slash.sa.keys(ESC);
    await slash.settle();
    assert.deepEqual(slash.order, ["clear_queue", "send:abort"]);
  });

  it("takes a message back once: a second esc is an ordinary abort", async () => {
    const file = sessionFile([{ id: "u1", role: "user", text: "one" }]);
    const t = setup(file);
    await t.send("one");
    t.sa.keys(ESC);
    await t.settle();
    t.order.length = 0;
    t.sa.keys(ESC);
    await t.settle();
    assert.deepEqual(t.order, ["clear_queue", "send:abort"]);
  });

  it("leaves the file and the message alone when the run cannot be stopped", async () => {
    const file = sessionFile([{ id: "u1", role: "user", text: "one" }]);
    const t = setup(file, { failAbort: true });
    await t.send("one");
    t.sa.keys(ESC);
    await t.settle();
    assert.ok(!t.order.includes("rewind:u1") && !t.order.includes("deactivate"));
    assert.match(t.notices.at(-1) ?? "", /could not stop the run/);
  });
});
