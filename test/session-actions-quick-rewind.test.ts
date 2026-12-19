import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { Host } from "../src/host.ts";
import { QUICK_REWIND_MS, SessionActions } from "../src/session-actions.ts";

const ESC = "\x1b";
const UP = "\x1b[A";

type Entry = { id: string; role: "user" | "assistant"; text: string };
const line = (e: Entry) => JSON.stringify({ type: "message", id: e.id, parentId: null, timestamp: new Date().toISOString(), message: { role: e.role, content: e.text } });

/** A session file holding `entries` as user (text) and assistant messages. */
function sessionFile(entries: Entry[]): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "toriel-quick-")), "s.jsonl");
  fs.writeFileSync(file, `${[JSON.stringify({ type: "session", id: "sid", version: 3 }), ...entries.map(line)].join("\n")}\n`);
  return file;
}

/** A host whose daemon answers clear_queue with `queued`, and records everything it is asked, in order. With `noMeta` the session is unknown until `setMeta(true)` (a sleeping session while its send is still in flight). */
function setup(file: string, opts: { queued?: string[]; failAbort?: boolean; busyRewinds?: number; failRewind?: boolean; typed?: string; noMeta?: boolean } = {}) {
  const order: string[] = [];
  const notices: string[] = [];
  let text = opts.typed ?? "";
  let busy = opts.busyRewinds ?? 0;
  let withMeta = !opts.noMeta;
  const meta: { id: number; streaming: boolean; attachedToYou: boolean; compacting?: boolean } = { id: 7, streaming: false, attachedToYou: true };
  const view = { echoes: [] as Array<{ text: string; context?: string }>, queue: [] as string[] };
  let staged: string | undefined;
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
    local: new Map([[file, { cwd: os.tmpdir() }]]),
    metaForPath: () => (withMeta ? meta : undefined),
    notify: (m: string) => notices.push(m),
    tui: { requestRender: () => undefined },
    echoPrompt: (_key: string, t: string) => view.echoes.push({ text: t, context: staged }),
    dropEcho: (_key: string, text: string) => {
      const i = view.echoes.findIndex((e) => e.text === text);
      if (i >= 0) {
        view.echoes.splice(i, 1);
      }
    },
    reloadView: () => order.push("reload"),
    rebuildChat: () => order.push("rebuild"),
    loadLocal: () => Promise.resolve(),
    send: (cmd: { type: string }) => order.push(`send:${cmd.type}`),
    request: (cmd: { type: string; entryId?: string }) => {
      order.push(cmd.entryId ? `${cmd.type}:${cmd.entryId}` : cmd.type);
      if (cmd.type === "abort" && opts.failAbort) {
        return Promise.reject(new Error("daemon went away"));
      }
      if (cmd.type === "rewind" && busy > 0) {
        busy--;
        return Promise.reject(new Error("session is working; abort it first"));
      }
      if (cmd.type === "rewind" && opts.failRewind) {
        return Promise.reject(new Error("disk full"));
      }
      return Promise.resolve(cmd.type === "clear_queue" ? { steering: opts.queued ?? [], followUp: [] } : {});
    },
  };
  const sa = new SessionActions(host as unknown as Host);
  /** Send `message` to the idle session; the run starts. */
  const send = async (message: string) => {
    assert.equal(await sa.prompt(message), true);
    meta.streaming = true;
    order.length = 0; // what follows is what the key does, not the send
  };
  /** pi writes these to the file after the send, the way it does once it has the message. */
  const wrote = (...entries: Entry[]) => fs.appendFileSync(file, `${entries.map(line).join("\n")}\n`);
  const settle = () => new Promise((r) => setTimeout(r, 15));
  return { sa, order, notices, send, wrote, settle, meta, setMeta: (v: boolean) => (withMeta = v), stage: (context: string) => (staged = context), text: () => text };
}

describe("esc or up soon after sending takes the message back (ticket 404)", () => {
  it("esc cuts the message out of the file and puts it in the box", async () => {
    const t = setup(
      sessionFile([
        { id: "u1", role: "user", text: "earlier" },
        { id: "a1", role: "assistant", text: "ok" },
      ]),
    );
    await t.send("fix the bug");
    t.wrote({ id: "u2", role: "user", text: "fix the bug" });
    assert.equal(t.sa.keys(ESC), true);
    await t.settle();
    assert.deepEqual(t.order.slice(-4), ["clear_queue", "abort", "rewind:u2", "reload"]);
    assert.equal(t.text(), "fix the bug");
    assert.match(t.notices.at(-1) ?? "", /^unsent/);
  });

  it("cuts the first message the file gained, whatever text pi wrote for it (an image-only send, a rewritten message)", async () => {
    const t = setup(sessionFile([{ id: "u1", role: "user", text: "earlier" }]));
    await t.send("fix the bug");
    t.wrote({ id: "u2", role: "user", text: "[pi's version of it]" }, { id: "a2", role: "assistant", text: "ok" });
    t.sa.keys(ESC);
    await t.settle();
    assert.ok(t.order.includes("rewind:u2"), "by position, not by text");
    assert.equal(t.text(), "fix the bug");
  });

  it("brings back a steering message pi delivered after it, which the cut removes too", async () => {
    const t = setup(sessionFile([{ id: "u1", role: "user", text: "earlier" }]));
    await t.send("first");
    t.wrote({ id: "u2", role: "user", text: "first" }, { id: "a2", role: "assistant", text: "ok" }, { id: "u3", role: "user", text: "second thought" });
    t.sa.keys(ESC);
    await t.settle();
    assert.ok(t.order.includes("rewind:u2"));
    assert.equal(t.text(), "first\n\nsecond thought");
  });

  it("up does the same when the box is empty", async () => {
    const t = setup(sessionFile([]));
    await t.send("hello there");
    t.wrote({ id: "u1", role: "user", text: "hello there" });
    assert.equal(t.sa.keys(UP), true);
    await t.settle();
    assert.ok(t.order.includes("rewind:u1"));
    assert.equal(t.text(), "hello there");
  });

  it("leaves up to the history when the box has text, so only an empty box takes the message back", async () => {
    const t = setup(sessionFile([]), { typed: "typing" });
    await t.send("hello there");
    assert.equal(t.sa.keys(UP), false);
    assert.ok(!t.order.includes("abort"));
  });

  it("restarts the child instead when pi never wrote the message to the file, and starts the view over when there is no file", async () => {
    const t = setup(sessionFile([{ id: "u1", role: "user", text: "earlier" }]));
    await t.send("brand new");
    t.sa.keys(ESC);
    await t.settle();
    assert.ok(t.order.includes("deactivate"), "the in-memory message goes with the process");
    assert.ok(!t.order.some((o) => o.startsWith("rewind")), "the file is left as it was: 'earlier' is not touched");
    assert.equal(t.text(), "brand new");
    const none = setup(path.join(os.tmpdir(), "toriel-quick-no-such-file.jsonl"));
    await none.send("first ever");
    none.sa.keys(ESC);
    await none.settle();
    assert.deepEqual(none.order.slice(-3), ["abort", "deactivate", "rebuild"]);
    assert.equal(none.text(), "first ever");
  });

  it("brings back the staged context that went with the message, made safe to edit", async () => {
    const t = setup(sessionFile([]));
    t.stage("CTX\u001b]52;c;eA==\u0007");
    await t.send("why?");
    t.wrote({ id: "u1", role: "user", text: "CTX\n\nwhy?" });
    t.sa.keys(ESC);
    await t.settle();
    assert.equal(t.text(), "Context:\nCTX\n\nwhy?");
  });

  it("never brings back another app's text as a line that enter would run", async () => {
    const t = setup(sessionFile([]));
    t.stage("!touch /tmp/pwned");
    await t.send("why?");
    t.wrote({ id: "u1", role: "user", text: "why?" });
    t.sa.keys(ESC);
    await t.settle();
    assert.equal(t.text(), "Context:\n!touch /tmp/pwned\n\nwhy?");

    const queued = setup(sessionFile([]), { queued: ["!touch /tmp/pwned"] });
    queued.meta.streaming = true;
    queued.sa.keys(ESC);
    await queued.settle();
    assert.equal(queued.text(), "Context:\n!touch /tmp/pwned");
  });

  it("brings the messages queued behind it back too", async () => {
    const t = setup(sessionFile([]), { queued: ["and two"] });
    await t.send("one");
    t.wrote({ id: "u1", role: "user", text: "one" });
    t.sa.keys(ESC);
    await t.settle();
    assert.equal(t.text(), "one\n\nand two");
    assert.match(t.notices.at(-1) ?? "", /it and 1 more message are back/);
  });

  it("waits out an abort that answered a moment before the run settled, then cuts", async () => {
    const t = setup(sessionFile([]), { busyRewinds: 2 });
    await t.send("one");
    t.wrote({ id: "u1", role: "user", text: "one" });
    t.sa.keys(ESC);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(t.order.filter((o) => o === "rewind:u1").length, 3, "two refusals, then the cut");
    assert.equal(t.text(), "one");
    assert.match(t.notices.at(-1) ?? "", /^unsent/);
  });

  it("keeps the message and the queued ones in the box, and says the transcript still holds it, when the cut fails", async () => {
    const t = setup(sessionFile([]), { failRewind: true, queued: ["queued one"] });
    await t.send("one");
    t.wrote({ id: "u1", role: "user", text: "one" });
    t.sa.keys(ESC);
    await t.settle();
    assert.equal(t.text(), "one\n\nqueued one");
    assert.match(t.notices.at(-1) ?? "", /could not take the message back: disk full.*transcript still holds it/);
  });

  it("is only a plain abort once the window is over, and history gets up back", async () => {
    const t = setup(sessionFile([]));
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
    const t = setup(sessionFile([]));
    t.meta.streaming = true; // a run is going: the send is queued, with no echo
    assert.equal(await t.sa.prompt("queued thought"), true);
    t.order.length = 0;
    t.sa.keys(ESC);
    await t.settle();
    assert.deepEqual(t.order, ["clear_queue", "send:abort"]);
    const slash = setup(sessionFile([]));
    assert.equal(await slash.sa.prompt("/compact"), true);
    slash.meta.streaming = true;
    slash.order.length = 0;
    slash.sa.keys(ESC);
    await slash.settle();
    assert.deepEqual(slash.order, ["clear_queue", "send:abort"]);
  });

  it("forgets an older send when a run with no echo (a slash command) starts inside its window, so esc stops that run and nothing else", async () => {
    const t = setup(sessionFile([]));
    await t.send("answered quickly");
    t.meta.streaming = false; // that run ended
    assert.equal(await t.sa.prompt("/init"), true);
    t.meta.streaming = true; // the command's run
    t.order.length = 0;
    t.sa.keys(ESC);
    await t.settle();
    assert.deepEqual(t.order, ["clear_queue", "send:abort"]);
    assert.equal(t.text(), "", "the older message is not put back to be sent twice");
  });

  it("takes a message back once: a second esc is an ordinary abort", async () => {
    const t = setup(sessionFile([]));
    await t.send("one");
    t.wrote({ id: "u1", role: "user", text: "one" });
    t.sa.keys(ESC);
    await t.settle();
    t.order.length = 0;
    t.sa.keys(ESC);
    await t.settle();
    assert.deepEqual(t.order, ["clear_queue", "send:abort"]);
  });

  it("leaves esc to a running !command inside the window", async () => {
    const file = sessionFile([]);
    const t = setup(file);
    await t.send("one");
    (t.sa as unknown as { bangSession: number }).bangSession = 7;
    t.meta.streaming = false;
    (t.sa as unknown as { h: Host }).h.views.get(file)?.echoes.splice(0); // pi adopted the message
    t.sa.keys(ESC);
    assert.deepEqual(t.order, ["send:abort_bash"]);
  });

  it("leaves the file and the message alone when the run cannot be stopped, and puts the sent text back in the editor", async () => {
    const t = setup(sessionFile([]), { failAbort: true });
    await t.send("one");
    t.wrote({ id: "u1", role: "user", text: "one" });
    t.sa.keys(ESC);
    await t.settle();
    assert.ok(!t.order.includes("rewind:u1") && !t.order.includes("deactivate"));
    assert.match(t.notices.at(-1) ?? "", /could not stop the run/);
    assert.equal(t.text(), "one", "the text is back in the editor");
  });

  it("waits for a send still in flight to land first, then takes the message back", async () => {
    const t = setup(sessionFile([]));
    let release: () => void = () => undefined;
    const slow = (t.sa as unknown as { h: { request: (c: { type: string }) => Promise<unknown> } }).h;
    const real = slow.request;
    slow.request = (c) => (c.type === "prompt" ? new Promise((r) => (release = () => r({}))) : real(c));
    const sending = t.sa.prompt("one");
    await t.settle();
    t.meta.streaming = true;
    t.sa.keys(ESC);
    t.wrote({ id: "u1", role: "user", text: "one" });
    await t.settle();
    assert.equal(t.order.includes("rewind:u1"), false, "nothing was cut while the send was on its way");
    release();
    await t.settle();
    assert.equal(t.order.filter((o) => o === "rewind:u1").length, 1, "then it cuts");
    assert.equal(t.text(), "one");
    await sending;
  });

  it("keeps esc the plain abort while the session is compacting", async () => {
    const t = setup(sessionFile([]));
    await t.send("one");
    t.wrote({ id: "u1", role: "user", text: "one" });
    t.meta.compacting = true;
    t.sa.keys(ESC);
    await t.settle();
    assert.deepEqual(t.order, ["clear_queue", "send:abort"], "a compacting session is not rewound: esc aborts the old way");
  });

  it("aborts the plain way when the send it waited on was superseded by a newer one meanwhile", async () => {
    const t = setup(sessionFile([]));
    let release: () => void = () => undefined;
    const slow = (t.sa as unknown as { h: { request: (c: { type: string; message?: string }) => Promise<unknown> } }).h;
    const real = slow.request;
    slow.request = (c) => (c.type === "prompt" && c.message === "one" ? new Promise((r) => (release = () => r({}))) : real(c));
    const first = t.sa.prompt("one");
    await t.settle();
    t.sa.keys(ESC); // waits on "one", which is still in flight
    await t.settle();
    t.meta.streaming = false; // a momentary idle view lets a second echo send happen while the esc is waiting
    await t.sa.prompt("two");
    t.meta.streaming = true; // and its run is going now
    release();
    await t.settle();
    assert.ok(t.order.includes("clear_queue") && t.order.includes("send:abort"), "the esc aborted the newer run the plain way");
    assert.ok(!t.order.includes("rewind:u1") && !t.order.includes("deactivate"), "no cut for a superseded send");
    await first;
  });

  it("does not take back a send handed the fork question while esc waited (the ask keeps the text)", async () => {
    const file = sessionFile([]);
    const t = setup(file, { noMeta: true });
    let release: (value: unknown) => void = () => undefined;
    const slow = (t.sa as unknown as { h: { request: (c: { type: string; sessionFile?: string }) => Promise<unknown> } }).h;
    const real = slow.request;
    slow.request = (c) => (c.type === "prompt" && c.sessionFile ? new Promise((r) => (release = () => r({ confirmFork: true, ageMs: 1000 }))) : real(c));
    const sending = t.sa.prompt("one");
    await t.settle();
    t.setMeta(true); // the daemon registered the session while the send was in flight
    t.sa.keys(ESC);
    await t.settle();
    release(null);
    await t.settle();
    assert.ok(
      !t.order.includes("deactivate") && !t.order.includes("rewind:u1") && !t.order.includes("abort") && !t.order.includes("clear_queue"),
      "nothing was stopped, cut or restarted for the fork ask",
    );
    assert.equal(t.text(), "one", "the fork hand put the text back in the editor");
    await sending;
  });

  it("does nothing when the send it was waiting out was refused (prompt's give-back keeps the text)", async () => {
    const t = setup(sessionFile([]));
    let reject: (reason: unknown) => void = () => undefined;
    const slow = (t.sa as unknown as { h: { request: (c: { type: string }) => Promise<unknown> } }).h;
    const real = slow.request;
    slow.request = (c) => (c.type === "prompt" ? new Promise((_, rej) => (reject = rej)) : real(c));
    const sending = t.sa.prompt("one");
    await t.settle();
    t.meta.streaming = false;
    t.notices.length = 0;
    t.sa.keys(ESC);
    await t.settle();
    reject(new Error("session is attached to another controller"));
    await t.settle();
    assert.ok(
      !t.order.includes("deactivate") && !t.order.includes("rewind:u1") && !t.order.includes("abort") && !t.order.includes("clear_queue"),
      "nothing was stopped or restarted",
    );
    // the take-back's early notice is followed by the refused send's own notice, and nothing else claims the text (no "unsent")
    assert.deepEqual(t.notices, ["taking the message back...", "prompt failed: session is attached to another controller"], "the refusal was told");
    assert.equal(t.text(), "one", "give-back put the text in the editor");
    await sending;
  });

  it("hands a refused send back to the up-arrow history when the box is not empty, and says so", async () => {
    const t = setup(sessionFile([]), { typed: "mine" });
    let reject: (reason: unknown) => void = () => undefined;
    const slow = (t.sa as unknown as { h: { request: (c: { type: string }) => Promise<unknown> } }).h;
    const real = slow.request;
    slow.request = (c) => (c.type === "prompt" ? new Promise((_, rej) => (reject = rej)) : real(c));
    const sending = t.sa.prompt("one");
    await t.settle();
    t.meta.streaming = false;
    t.notices.length = 0;
    t.sa.keys(ESC);
    await t.settle();
    reject(new Error("session is attached to another controller"));
    await t.settle();
    assert.deepEqual(
      t.notices,
      ["taking the message back...", "prompt failed: session is attached to another controller", "not sent - it is in the up-arrow history"],
      "the refusal's own give-back notice follows the take-back's",
    );
    assert.equal(t.text(), "mine", "what was typed stays in the box");
    await sending;
  });

  it("swallows a second up while the take-back settles, and says so at once (ticket 416)", async () => {
    const t = setup(sessionFile([]));
    let release: () => void = () => undefined;
    const slow = (t.sa as unknown as { h: { request: (c: { type: string }) => Promise<unknown> } }).h;
    const real = slow.request;
    slow.request = (c) => (c.type === "prompt" ? new Promise((r) => (release = () => r({}))) : real(c));
    const sending = t.sa.prompt("one");
    await t.settle();
    t.meta.streaming = true;
    t.order.length = 0;
    t.notices.length = 0;
    assert.equal(t.sa.keys(UP), true, "the first up starts the take-back");
    assert.ok(t.notices.includes("taking the message back..."), "the press is acknowledged at once, before the send settles");
    assert.equal(t.sa.keys(UP), true, "a second up is swallowed: it must not fall through to editor history");
    assert.equal(t.sa.keys(ESC), true, "esc stays quiet while the take-back runs, like up");
    await t.settle();
    assert.deepEqual(t.order, [], "nothing ran again while the send was in flight");
    t.wrote({ id: "u1", role: "user", text: "one" });
    release();
    await t.settle();
    assert.equal(t.order.filter((o) => o === "clear_queue").length, 1, "the queue was taken once, not once per press");
    assert.equal(t.order.filter((o) => o === "rewind:u1").length, 1, "the take-back ran once");
    assert.equal(t.text(), "one", "the text is back once, not duplicated");
    assert.match(t.notices.at(-1) ?? "", /^unsent/);
    await sending;
  });

  it("does not unqueue behind the take-back it follows: the queued message comes back with the text, once (ticket 440)", async () => {
    const file = sessionFile([]);
    const t = setup(file, { queued: ["and two"] });
    let release: () => void = () => undefined;
    const slow = (t.sa as unknown as { h: { views: Map<string, { echoes: Array<{ text: string; context?: string }>; queue: string[] }>; request: (c: { type: string }) => Promise<unknown> } }).h;
    const real = slow.request;
    slow.request = (c) => (c.type === "prompt" ? new Promise((r) => (release = () => r({}))) : real(c));
    const sending = t.sa.prompt("one");
    await t.settle();
    t.meta.streaming = true;
    slow.views.get(file)!.queue = ["and two"]; // a message queued behind the run
    t.order.length = 0;
    t.notices.length = 0;
    assert.equal(t.sa.keys(UP), true, "the first up starts the take-back");
    assert.equal(t.sa.keys(UP), true, "a second up is swallowed, not handed to unqueue");
    await t.settle();
    assert.deepEqual(t.order, [], "neither press ran clear_queue while the send was in flight");
    t.wrote({ id: "u1", role: "user", text: "one" });
    release();
    await t.settle();
    assert.equal(t.order.filter((o) => o === "clear_queue").length, 1, "the take-back took the queue, and only it");
    assert.equal(t.notices.filter((n) => /^unqueued/.test(n)).length, 0, "nothing was unqueued on the way");
    assert.equal(t.text(), "one\n\nand two", "the message and the queued one are back, once each");
    assert.match(t.notices.at(-1) ?? "", /^unsent/);
    await sending;
  });

  it("leaves another session's up to history while a take-back of the first settles (ticket 440)", async () => {
    const file = sessionFile([]);
    const other = sessionFile([]);
    const t = setup(file);
    let release: () => void = () => undefined;
    const slow = (t.sa as unknown as {
      h: { viewing: string; views: Map<string, { echoes: Array<{ text: string; context?: string }>; queue: string[] }>; request: (c: { type: string }) => Promise<unknown> };
    }).h;
    const real = slow.request;
    slow.request = (c) => (c.type === "prompt" ? new Promise((r) => (release = () => r({}))) : real(c));
    const sending = t.sa.prompt("one");
    await t.settle();
    t.meta.streaming = true;
    assert.equal(t.sa.keys(UP), true, "the up on the first session starts its take-back");
    slow.views.set(other, { echoes: [], queue: [] });
    slow.viewing = other;
    assert.equal(t.sa.keys(UP), false, "the second session's up is history, not swallowed by the first session's take-back");
    slow.views.get(other)!.queue = ["queued there"];
    assert.equal(t.sa.keys(UP), true, "and its own queued message is its own to unqueue");
    t.wrote({ id: "u1", role: "user", text: "one" });
    await t.settle();
    release();
    await t.settle();
    assert.equal(t.order.filter((o) => o === "rewind:u1").length, 1, "the first session's take-back ran on its own");
    assert.equal(t.text(), "one");
    await sending;
  });

  it("does not clear the refilled box when the send's own answer arrives after the take-back", async () => {
    const file = sessionFile([]);
    const t = setup(file);
    let release: () => void = () => undefined;
    const slowHost = (t.sa as unknown as { h: { request: (c: { type: string }) => Promise<unknown> } }).h;
    const real = slowHost.request;
    slowHost.request = (c) => (c.type === "prompt" ? new Promise((r) => (release = () => r({}))) : real(c));
    const sending = t.sa.prompt("one");
    await t.settle();
    t.meta.streaming = true;
    t.sa.keys(ESC);
    await t.settle();
    assert.equal(t.text(), "", "nothing was taken while the send was still in flight");
    release();
    await t.settle();
    assert.equal(t.text(), "one", "the take-back waits for the send, and its late answer leaves the restored text");
    await sending;
  });
});
