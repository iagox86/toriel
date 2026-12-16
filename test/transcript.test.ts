import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import { formatLocalCommand } from "../src/local-command.ts";
import { applyDelta, applyEvent, attachCallNote, reapplyCallNotes, type AssistantItem, dropEcho, echoUser, type Item, itemsFromFile, itemsFromMessages, errorRow, softFailure, lengthNotice, showRawError, messagesFromFile, newView, isInjectType, commandPromptRow, stagedRow } from "../src/transcript.ts";

function assistant(content: unknown[] = []): AssistantItem {
  return { kind: "assistant", component: undefined as never, partial: { content }, text: new Map(), thinking: new Map() };
}

describe("applyDelta", () => {
  it("accumulates streamed text into the partial message", () => {
    const item = assistant();
    applyDelta(item, { type: "text_delta", contentIndex: 0, delta: "Hel" });
    applyDelta(item, { type: "text_delta", contentIndex: 0, delta: "lo" });
    assert.deepEqual(item.partial.content, [{ type: "text", text: "Hello" }]);
  });

  it("keeps text and thinking blocks at their own indexes", () => {
    const item = assistant();
    applyDelta(item, { type: "thinking_delta", contentIndex: 0, delta: "hmm" });
    applyDelta(item, { type: "text_delta", contentIndex: 1, delta: "answer" });
    assert.deepEqual(item.partial.content, [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "answer" },
    ]);
  });

  it("replaces streamed text with the authoritative content on end", () => {
    const item = assistant();
    applyDelta(item, { type: "text_delta", contentIndex: 0, delta: "drafty" });
    applyDelta(item, { type: "text_end", contentIndex: 0, content: "final" });
    assert.deepEqual(item.partial.content, [{ type: "text", text: "final" }]);
  });

  it("ignores tool-call deltas", () => {
    const item = assistant();
    applyDelta(item, { type: "toolcall_delta", contentIndex: 0, delta: "{" });
    assert.deepEqual(item.partial.content, []);
  });
});

describe("applyEvent", () => {
  const env = (items: Item[]) => ({ tui: undefined as never, cwd: "/w", addItem: (i: Item) => items.push(i) });

  it("adds a user item and reports the finished message for the switcher", () => {
    const items: Item[] = [];
    const view = newView();
    applyEvent(view, { type: "message_start", message: { role: "user", content: "hi" } }, env(items));
    const effects = applyEvent(view, { type: "message_end", message: { role: "user", content: "hi  there" } }, env(items));
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, "user");
    assert.deepEqual(effects, { messageEnded: true, summary: "hi there" });
  });

  it("shows a sent prompt at once and does not add it again when pi echoes it back", () => {
    const items: Item[] = [];
    const view = newView();
    echoUser(view, "hello", env(items));
    assert.equal(items.length, 1);
    applyEvent(view, { type: "message_start", message: { role: "user", content: "hello" } }, env(items));
    assert.equal(items.length, 1);
    assert.equal(view.echoes.length, 0);
    applyEvent(view, { type: "message_start", message: { role: "user", content: "hello" } }, env(items));
    assert.equal(items.length, 2);
  });

  it("takes an echoed prompt back out when the send failed", () => {
    const items: Item[] = [];
    const view = newView();
    echoUser(view, " oops ", env(items));
    view.items.push(...items);
    assert.equal(dropEcho(view, "oops"), true);
    assert.equal(view.items.length, 0);
    assert.equal(dropEcho(view, "oops"), false);
  });

  it("keeps the spinner of a compaction or run already going when a queued prompt is refused", () => {
    const view = newView();
    applyEvent(view, { type: "compaction_start" }, { addItem() {} } as never);
    echoUser(view, "queued?", env([]));
    dropEcho(view, "queued?");
    assert.equal(view.activity?.label, "compacting context");
  });

  it("stops the spinner a refused prompt started on an idle session", () => {
    const view = newView();
    echoUser(view, "oops", env([]));
    assert.equal(view.activity?.label, "working");
    dropEcho(view, "oops");
    assert.equal(view.activity, undefined);
  });

  describe("consecutive tool calls", () => {
    // each call lives in its own assistant message, as in an agent loop
    const call = (id: string) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: "ls" } }] });
    // a thinking model's call message: reasoning plus the call in one message
    const callT = (id: string) => ({ role: "assistant", content: [{ type: "thinking", thinking: `step ${id}` }, { type: "toolCall", id, name: "bash", arguments: { command: "ls" } }] });
    const live = (view: ReturnType<typeof newView>, message: unknown, between?: unknown) => {
      const e = { tui: { requestRender() {} } as never, cwd: "/w", addItem: (i: Item) => void view.items.push(i) };
      const id = ((message as { content?: Array<{ type?: string; id?: string }> }).content ?? []).find((b) => b.type === "toolCall")?.id ?? "?";
      applyEvent(view, { type: "message_start", message }, e);
      applyEvent(view, { type: "message_end", message }, e);
      if (between) {
        applyEvent(view, { type: "message_start", message: between }, e);
        applyEvent(view, { type: "message_end", message: between }, e);
      }
      applyEvent(view, { type: "tool_execution_start", toolName: "bash", toolCallId: id, args: { command: "ls" } }, e);
      applyEvent(view, { type: "tool_execution_end", toolName: "bash", toolCallId: id, result: { content: [] } }, e);
    };
    const runs = (items: Item[]) => items.filter((i) => i.kind === "tools").map((i) => (i as { component: { calls: unknown[] } }).component.calls.length);

    it("fold into one run even though each sits in its own assistant message", () => {
      const view = newView();
      live(view, call("1"));
      live(view, call("2"));
      live(view, call("3"));
      assert.deepEqual(runs(view.items), [3]);
    });

    it("fold when each call sits in its own thinking message (a thinking model's loop)", () => {
      const view = newView();
      live(view, callT("1"));
      live(view, callT("2"));
      live(view, callT("3"));
      assert.deepEqual(runs(view.items), [3]);
    });

    it("fold past a thinking-only assistant message between calls", () => {
      const view = newView();
      live(view, call("1"), { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] });
      live(view, call("2"));
      assert.deepEqual(runs(view.items), [2]);
    });

    it("are split by assistant text between them, and calls after it fold again", () => {
      const view = newView();
      live(view, call("1"));
      live(view, call("2"), { role: "assistant", content: [{ type: "text", text: "now the next step" }] });
      live(view, call("3"));
      assert.deepEqual(runs(view.items), [1, 2]);
    });

    it("draws a toriel-local-command message as a command block from its details, not as a typed message", () => {
      const tui = { requestRender() {} } as never;
      const items = itemsFromMessages([{ role: "custom", customType: "toriel-local-command", content: "wrapper text", display: true, details: { command: "ls -la", output: "a\n", exitCode: 0, cancelled: false } }], tui, "/w");
      assert.deepEqual(items.map((i) => i.kind), ["bash"]);
      const view = newView();
      const added: Item[] = [];
      applyEvent(view, { type: "entry_appended", entry: { type: "custom_message", customType: "toriel-local-command", content: "wrapper text", details: { command: "ls", output: "", exitCode: 1 } } }, { addItem: (i: Item) => added.push(i), tui } as never);
      assert.deepEqual(added.map((i) => i.kind), ["bash"]);
    });

    it("fold the same way when a session is replayed", () => {
      const result = (id: string) => ({ role: "toolResult", toolName: "bash", toolCallId: id, content: [{ type: "text", text: "ok" }], isError: false });
      const tui = { requestRender() {} } as never;
      const items = itemsFromMessages([call("1"), result("1"), call("2"), result("2"), call("3"), result("3")], tui, "/w");
      assert.deepEqual(runs(items), [3]);
      const split = itemsFromMessages([call("1"), result("1"), { role: "assistant", content: [{ type: "text", text: "next" }] }, call("2"), result("2")], tui, "/w");
      assert.deepEqual(runs(split), [1, 1]);
      const thought = itemsFromMessages([callT("1"), result("1"), callT("2"), result("2")], tui, "/w");
      assert.deepEqual(runs(thought), [2]);
    });
  });

  it("adds an assistant item that was never streamed when its message ends (attached mid-run)", () => {
    const items: Item[] = [];
    const view = newView();
    applyEvent(view, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }, env(items));
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, "assistant");
  });

  it("never rewrites an older assistant item for a message whose start was missed", () => {
    const items: Item[] = [];
    const view = newView();
    const asst = (text: string) => ({ role: "assistant", content: [{ type: "thinking", thinking: text }] });
    applyEvent(view, { type: "message_start", message: asst("") }, env(items));
    applyEvent(view, { type: "message_end", message: asst("first") }, env(items));
    view.items.push(...items);
    // the next message started while no controller listened: only updates and the end arrive
    applyEvent(view, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "x" } }, env(items));
    applyEvent(view, { type: "message_end", message: asst("second") }, env(items));
    assert.equal(items.length, 2, "the second message is its own item, after the first");
    assert.equal(((items[0] as AssistantItem).partial.content[0] as { thinking: string }).thinking, "first");
    assert.equal(((items[1] as AssistantItem).partial.content[0] as { thinking: string }).thinking, "second");
  });

  it("leaves plain provider errors to pi's own assistant component", () => {
    const items: Item[] = [];
    const view = newView();
    applyEvent(view, { type: "message_start", message: { role: "assistant", content: [] } }, env(items));
    view.items.push(...items);
    const before = items.length;
    applyEvent(view, { type: "message_end", message: { role: "assistant", stopReason: "error", content: [] } }, env(items));
    assert.equal(items.length, before);
  });

  it("adds an error row when the failed message has tool calls, which pi does not draw", () => {
    const items: Item[] = [];
    const view = newView();
    applyEvent(view, { type: "message_start", message: { role: "assistant", content: [] } }, env(items));
    view.items.push(...items);
    const msg = { role: "assistant", stopReason: "error", errorMessage: "boom", content: [{ type: "toolCall", id: "t", name: "bash" }] };
    applyEvent(view, { type: "message_end", message: msg }, env(items));
    assert.equal(items[items.length - 1].kind, "other");
  });

  it("renders a failed tool's expanded block differently from a successful one", () => {
    const rendered = (isError: boolean) => {
      const items: Item[] = [];
      const view = newView();
      const tui = { requestRender() {} } as never;
      const e = { tui, cwd: "/w", addItem: (i: Item) => items.push(i) };
      applyEvent(view, { type: "tool_execution_start", toolCallId: "t", toolName: "bash", args: { command: "x" } }, e);
      applyEvent(view, { type: "tool_execution_end", toolCallId: "t", isError, result: { content: [{ type: "text", text: "boom" }] } }, e);
      const run = items[0]?.component as { expanded: boolean; render(w: number): string[] };
      run.expanded = true;
      return run.render(60).join("\n");
    };
    assert.notEqual(rendered(true), rendered(false));
  });

  it("shows a grant's answer under the tool call it allowed, and puts it back when history is rebuilt (ticket 205)", () => {
    const items: Item[] = [];
    const view = newView();
    const tui = { requestRender() {} } as never;
    const e = {
      tui,
      cwd: "/w",
      addItem: (i: Item) => {
        items.push(i);
        view.items.push(i);
      },
    };
    const plain =(item: Item | undefined) => ((item as Item).component as unknown as { render(w: number): string[] }).render(80).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    const expand = (item: Item | undefined) => ((item as Item).component as unknown as { expanded: boolean }).expanded = true;
    applyEvent(view, { type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "one" } }, e);
    assert.equal(attachCallNote(view, "allowed by permission grant #80: /p/one"), true);
    assert.equal(attachCallNote(view, "allowed by permission grant #80: /p/one"), false, "a call takes one note: a second has no call to go to");
    applyEvent(view, { type: "tool_execution_start", toolCallId: "b", toolName: "bash", args: { command: "two" } }, e);
    assert.equal(attachCallNote(view, "allowed by permission grant #81: /p/two"), true, "the next call's prompt goes to the next call");
    applyEvent(view, { type: "tool_execution_end", toolCallId: "a", isError: false, result: { content: [{ type: "text", text: "ok" }] } }, e);
    applyEvent(view, { type: "tool_execution_end", toolCallId: "b", isError: false, result: { content: [{ type: "text", text: "ok" }] } }, e);
    expand(items[0]);
    assert.match(plain(items[0]), /toriel: allowed by permission grant #80: \/p\/one[\s\S]*toriel: allowed by permission grant #81: \/p\/two/);
    assert.equal(attachCallNote(view, "allowed by permission grant #82: /p/x"), false, "a finished call has no prompt left");
    // a reload rebuilds the calls from history: the notes go back on them, in place, not at the end of the view
    const rebuilt = itemsFromMessages(
      [
        { role: "assistant", content: [{ type: "toolCall", id: "a", name: "bash", arguments: { command: "one" } }] },
        { role: "toolResult", toolCallId: "a", toolName: "bash", content: [{ type: "text", text: "ok" }] },
        { role: "toolResult", toolCallId: "b", toolName: "bash", content: [{ type: "text", text: "ok" }] },
      ],
      tui,
      "/w",
    );
    reapplyCallNotes(rebuilt, view.callNotes);
    const run = rebuilt.find((i) => i.kind === "tools");
    expand(run);
    const text = plain(run);
    assert.match(text, /#80: \/p\/one/);
    assert.match(text, /#81: \/p\/two/);
    assert.equal(rebuilt.filter((i) => i.kind === "other").length, 0, "no free-floating rows");
  });

  it("has nowhere to attach a grant's answer when no call is running (a rebuilt view): the caller shows it as a row", () => {
    assert.equal(attachCallNote(newView(), "allowed by permission grant #3: /p"), false);
  });

  it("docks a notice by its toolCallId onto the read call even once done, appended after the grant note it already carries (ticket 317)", () => {
    const items: Item[] = [];
    const view = newView();
    const tui = { requestRender() {} } as never;
    const e = {
      tui,
      cwd: "/w",
      addItem: (i: Item) => {
        items.push(i);
        view.items.push(i);
      },
    };
    const plain = (item: Item | undefined) => ((item as Item).component as unknown as { render(w: number): string[] }).render(80).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    const expand = (item: Item | undefined) => ((item as Item).component as unknown as { expanded: boolean }).expanded = true;
    applyEvent(view, { type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "skills/foo/SKILL.md" } }, e);
    // the permission was answered before the read ended, so the grant's note docks first, the old way
    assert.equal(attachCallNote(view, "allowed by permission grant #9: /p"), true);
    applyEvent(view, { type: "tool_execution_end", toolCallId: "read-1", isError: false, result: { content: [{ type: "text", text: "# skill" }] } }, e);
    assert.equal(attachCallNote(view, "skill loaded(foo)", "read-1"), true, "a call that is done still takes the notice that names it");
    assert.equal(attachCallNote(view, "skill loaded(bar)", "read-1"), true, "a second notice is appended too");
    assert.equal(attachCallNote(view, "skill loaded(bar)", "read-2"), false, "a call the transcript does not have is no docking place: the caller shows a row");
    expand(items[0]);
    const text = plain(items[0]);
    assert.match(text, /toriel: allowed by permission grant #9: \/p[\s\S]*toriel: skill loaded\(foo\)/);
    assert.match(text, /skill loaded\(foo\)[\s\S]*skill loaded\(bar\)/, "appended in arrival order");
  });

  it("finds skill loads on replay: once per skill, only for a successful read of a SKILL.md, merged with notes put back after a rebuild (ticket 347)", () => {
    const tui = { requestRender() {} } as never;
    const read = (id: string, path: string, isError = false) => [
      { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }] },
      { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "# skill" }], isError },
    ];
    const items = itemsFromMessages(
      [
        ...read("r0", "/x/skills/foo/SKILL.md", true),
        ...read("r1", "/x/skills/foo/SKILL.md"),
        ...read("r2", "/x/skills/foo/SKILL.md"),
        ...read("r3", "/x/skills/foo/README.md"),
        ...read("r4", "/y/skills/bar/SKILL.md"),
      ],
      tui,
      "/w",
    );
    const run = items.find((i) => i.kind === "tools")?.component as unknown as { calls: Array<{ id?: string; notes?: string[] }>; render(w: number): string[] };
    assert.deepEqual(
      run.calls.map((c) => [c.id, c.notes]),
      [["r0", undefined], ["r1", ["skill loaded(foo)"]], ["r2", undefined], ["r3", undefined], ["r4", ["skill loaded(bar)"]]],
    );
    assert.match(run.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, ""), /tool calls: read x5[\s\S]*toriel: skill loaded\(foo\)\n toriel: skill loaded\(bar\)/, "in the collapsed flow");
    reapplyCallNotes(items, new Map([["r1", ["allowed by permission grant #9: /p", "skill loaded(foo)"]]]));
    assert.deepEqual(run.calls[1]?.notes, ["allowed by permission grant #9: /p", "skill loaded(foo)"], "the live notes, without a second skill line");
  });

  it("shows a message from another session as 'from NAME' rather than as something the user typed", () => {
    const tui = { requestRender() {} } as never;
    const label = "[from Boss (0b1c2d3e-aaaa-4bbb-8ccc-111111111111)]: please check the schema";
    const items = itemsFromMessages([{ role: "user", content: label }], tui, "/w");
    const component = items[0]?.component as unknown as { render(w: number): string[] };
    const text = component.render(80).join("\n");
    assert.match(text, /from Boss \(0b1c2d3e\)/);
    assert.match(text, /please check the schema/);
    assert.doesNotMatch(text, /\[from Boss/);
  });

  it("marks images in a user message with a dim placeholder line: on replay, live, and on the local echo", () => {
    const tui = { requestRender() {} } as never;
    const img = { type: "image", data: "AAAA", mimeType: "image/png" };
    setCapabilities({ images: null, trueColor: true, hyperlinks: true }); // whatever terminal runs the tests, draw nothing
    const render = (item: Item | undefined) => ((item as Item).component as unknown as { render(w: number): string[] }).render(60).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    const replay = itemsFromMessages([{ role: "user", content: [{ type: "text", text: "look at this" }, img] }], tui, "/w");
    assert.match(render(replay[0]), /look at this[\s\S]*\[image\]/);
    const two = itemsFromMessages([{ role: "user", content: [{ type: "text", text: "two" }, img, img] }], tui, "/w");
    assert.match(render(two[0]), /\[2 images\]/);
    const none = itemsFromMessages([{ role: "user", content: [{ type: "text", text: "plain" }] }], tui, "/w");
    assert.doesNotMatch(render(none[0]), /image/);
    const shown: Item[] = [];
    applyEvent(newView(), { type: "message_start", message: { role: "user", content: [{ type: "text", text: "live" }, img] } }, { tui, cwd: "/w", addItem: (i: Item) => shown.push(i) });
    assert.match(render(shown[0]), /\[image\]/);
    const echoed: Item[] = [];
    echoUser(newView(), "echo", { addItem: (i: Item) => echoed.push(i) }, [{ data: "AAAA", mimeType: "image/png" }]);
    assert.match(render(echoed[0]), /echo[\s\S]*\[image\]/);
    resetCapabilitiesCache();
  });

  it("draws a PNG as a downscaled image on a terminal that shows images, and still marks other types", () => {
    const tui = { requestRender() {} } as never;
    // a real 1x1 PNG, so pi-tui can read its size
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    try {
      const items = itemsFromMessages(
        [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image", data: png, mimeType: "image/png" }, { type: "image", data: "AAAA", mimeType: "image/webp" }] }],
        tui,
        "/w",
      );
      const lines = ((items[0] as Item).component as unknown as { render(w: number): string[] }).render(80);
      assert.ok(lines.some((l) => l.includes("\x1b_G")), "the PNG is drawn");
      assert.ok(lines.some((l) => l.includes("[image]")), "the webp, which kitty cannot take as is, is marked");
      assert.ok(lines.length <= 1 + 3 + 12 + 1, "the thumbnail stays within its height cap");
    } finally {
      resetCapabilitiesCache();
    }
  });

  it("draws a !command result sent to the agent as a command block, live and on replay", () => {
    const tui = { requestRender() {} } as never;
    const text = formatLocalCommand("ls /x", { output: "a\nb\n", exitCode: 0, cancelled: false, truncated: false });
    const items = itemsFromMessages([{ role: "user", content: text }], tui, "/w");
    assert.equal(items[0]?.kind, "bash");
    const shown: Item[] = [];
    applyEvent(newView(), { type: "message_start", message: { role: "user", content: [{ type: "text", text }] } }, { tui, cwd: "/w", addItem: (i: Item) => shown.push(i) });
    assert.equal(shown[0]?.kind, "bash");
    const block = shown[0]?.component as unknown as { render(w: number): string[] };
    const rendered = block.render(60).join("\n");
    assert.match(rendered, /ls \/x/);
    assert.doesNotMatch(rendered, /local-command/);
  });

  it("replays a !command with its output", () => {
    const tui = { requestRender() {} } as never;
    const msg = { role: "bashExecution", command: "echo hi", output: "hi\n", exitCode: 0, cancelled: false, truncated: false };
    const items = itemsFromMessages([msg], tui, "/w");
    assert.equal(items.length, 1);
    assert.equal(items[0]?.kind, "bash");
    const component = items[0]?.component as unknown as { render(w: number): string[] };
    const text = component.render(60).join("\n");
    assert.match(text, /echo hi/);
    assert.match(text, /hi/);
  });

  it("ignores tool updates for tools it never saw start", () => {
    const view = newView();
    const effects = applyEvent(view, { type: "tool_execution_end", toolCallId: "nope", result: {} }, env([]));
    assert.deepEqual(effects, {});
  });
});

describe("messagesFromFile", () => {
  it("returns only message entries and tolerates a torn trailing line", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-transcript-"));
    const file = path.join(dir, "s.jsonl");
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: "session", id: "x" }),
        JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
        JSON.stringify({ type: "session_info", name: "n" }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [] } }),
        '{"type":"message","mess',
      ].join("\n"),
    );
    const messages = messagesFromFile(file) as Array<{ role: string }>;
    assert.deepEqual(messages.map((m) => m.role), ["user", "assistant"]);
    fs.rmSync(dir, { recursive: true });
  });
});

describe("compaction in a session file", () => {
  function file(entries: unknown[]): string {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "toriel-compact-")), "s.jsonl");
    fs.writeFileSync(f, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
    return f;
  }
  const msg = (id: string, role: string, text: string) => ({ type: "message", id, message: { role, content: text } });

  it("puts a summary marker where the compaction happened and flags what the summary replaced", () => {
    const f = file([
      { type: "session", id: "s", version: 3 },
      msg("a", "user", "old question"),
      msg("b", "assistant", "old answer"),
      msg("c", "user", "recent question"),
      { type: "compaction", id: "k", summary: "they discussed X", firstKeptEntryId: "c", tokensBefore: 5000, timestamp: "2026-10-20T00:00:00Z" },
      msg("d", "assistant", "after"),
    ]);
    const ms = messagesFromFile(f) as Array<{ role: string; outOfContext?: boolean; summary?: string }>;
    assert.deepEqual(ms.map((m) => m.role), ["user", "assistant", "user", "compactionSummary", "assistant"]);
    assert.deepEqual(ms.map((m) => Boolean(m.outOfContext)), [true, true, false, false, false]);
    assert.equal(ms[3]?.summary, "they discussed X");
  });

  it("replays the marker as its own row, after the kept rows, dimming only what it replaced", () => {
    const f = file([
      { type: "session", id: "s", version: 3 },
      msg("a", "user", "old"),
      msg("c", "user", "kept"),
      { type: "compaction", id: "k", summary: "s", firstKeptEntryId: "c", tokensBefore: 1 },
    ]);
    const items = itemsFromFile(f, {} as never, "/");
    assert.deepEqual(items.map((i) => i.kind), ["user", "user", "compaction"]);
    assert.deepEqual(items.map((i) => Boolean(i.dimmed)), [true, false, false]);
  });

  it("does not fold a call that is still in context into a dimmed run of older calls", () => {
    const result = (id: string, outOfContext: boolean) => ({ role: "toolResult", toolName: "bash", toolCallId: id, content: [{ type: "text", text: "ok" }], outOfContext });
    const items = itemsFromMessages([result("1", true), result("2", true), result("3", false), result("4", false)], { requestRender() {} } as never, "/");
    assert.deepEqual(items.map((i) => [i.kind, Boolean(i.dimmed)]), [["tools", true], ["tools", false]]);
    assert.deepEqual(items.map((i) => (i as { component: { calls: unknown[] } }).component.calls.length), [2, 2]);
  });

  it("shows everything undimmed for a session that was never compacted", () => {
    const items = itemsFromFile(file([msg("a", "user", "hi"), msg("b", "assistant", "yo")]), {} as never, "/");
    assert.ok(items.every((i) => !i.dimmed));
  });
});

describe("lengthNotice", () => {
  it("says the output limit was hit and how much was thinking", () => {
    const text = lengthNotice({ usage: { output: 16384, reasoning: 16384 } });
    assert.match(text, /output limit/);
    assert.match(text, /16,384 output tokens, 16,384 of them thinking/);
  });

  it("still reads sensibly without usage numbers", () => {
    assert.match(lengthNotice({}), /^Stopped: hit the model's output limit before finishing/);
  });
});

describe("error rows", () => {
  const raw = '502: {"message":"upstream failed","type":"bad_gateway"}';
  const text = (item: ReturnType<typeof errorRow>) => item.component.render(120).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");

  it("show the tidy error until asked for the original", () => {
    const item = errorRow(raw);
    assert.match(text(item), /Error: 502 bad_gateway: upstream failed/);
    showRawError(item, true);
    assert.match(text(item), /\{"message":"upstream failed"/);
    showRawError(item, false);
    assert.doesNotMatch(text(item), /\{/);
  });
});

describe("softFailure", () => {
  const text = (s: string) => [{ type: "text", text: s }];

  it("recognizes a tool that reports success:false in its JSON text", () => {
    assert.equal(softFailure(text('{"success":false,"error":"no match"}')), true);
  });

  it("leaves ordinary output alone, including JSON that merely mentions success", () => {
    assert.equal(softFailure(text('{"success":true}')), false);
    assert.equal(softFailure(text("success: false")), false);
    assert.equal(softFailure(text('{"items":[],"success":"false"}')), false);
    assert.equal(softFailure(text("not json {")), false);
    assert.equal(softFailure(undefined), false);
  });
});

describe("isInjectType", () => {
  it("accepts the current type and the one sessions recorded before the rename", () => {
    assert.equal(isInjectType("toriel-inject"), true);
    assert.equal(isInjectType("ronpi-inject"), true);
    assert.equal(isInjectType("toriel-job"), true, "a background job's exit notice is shown too");
    assert.equal(isInjectType("toriel-local-command"), true, "a !command result is shown too");
    assert.equal(isInjectType("something-else"), false);
    assert.equal(isInjectType(undefined), false);
  });
});

describe("a command's generated prompt in the transcript (ticket 302)", () => {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  const text = (item: Item) => strip((item.component as unknown as { render(w: number): string[] }).render(120).join("\n"));
  const message = { role: "custom", customType: "toriel-command-prompt", content: "Write a skill for the MCP server gdb, step by step", display: true, details: { command: "/mcp explore gdb", id: "b1" } };

  it("shows the command live, with the prompt only when expanded, and the summary is the command", () => {
    const view = newView();
    const items: Item[] = [];
    applyEvent(view, { type: "message_start", message }, { addItem: (i: Item) => items.push(i), tui: {} as never } as never);
    const effects = applyEvent(view, { type: "message_end", message }, { addItem: (i: Item) => items.push(i), tui: {} as never } as never);
    assert.equal(items.length, 1);
    const row = items[0] as Item & { kind: "other" };
    assert.match(text(row), /\/mcp explore gdb/);
    assert.doesNotMatch(text(row), /step by step/, "the prompt is folded away");
    showRawError(row, true);
    assert.match(text(row), /step by step/, "ctrl-o shows the prompt");
    assert.equal(effects.summary, "/mcp explore gdb");
  });

  it("replays from the file the same way, as no user message", () => {
    const items = itemsFromMessages([message], {} as never, "/w");
    assert.equal(items.length, 1);
    assert.equal(items[0]?.kind, "other");
    assert.match(text(items[0] as Item), /\/mcp explore gdb/);
    assert.equal(isInjectType("toriel-command-prompt"), true);
    assert.match(text(commandPromptRow("/init", "p")), /\/init/);
  });
});

describe("the idle goal reminder in the transcript (ticket 361)", () => {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  const text = (item: Item) => strip((item.component as unknown as { render(w: number): string[] }).render(120).join("\n"));
  const message = { role: "custom", customType: "toriel-idle-reminder", content: 'Reminder from toriel (not the user): ... "ship it".', display: true, details: { label: "goal reminder after 10m idle", id: "r1" } };

  it("shows one toriel line live and on replay, never the prompt or a user message, and summarizes as the line", () => {
    const view = newView();
    const items: Item[] = [];
    applyEvent(view, { type: "message_start", message }, { addItem: (i: Item) => items.push(i), tui: {} as never } as never);
    const effects = applyEvent(view, { type: "message_end", message }, { addItem: (i: Item) => items.push(i), tui: {} as never } as never);
    assert.equal(items.length, 1);
    assert.equal(text(items[0] as Item).trim(), "toriel: goal reminder after 10m idle");
    assert.equal(effects.summary, "goal reminder after 10m idle");
    const replayed = itemsFromMessages([message], {} as never, "/w");
    assert.equal(replayed.length, 1);
    assert.equal(text(replayed[0] as Item).trim(), "toriel: goal reminder after 10m idle");
    assert.equal(isInjectType("toriel-idle-reminder"), true);
  });
});

describe("staged context", () => {
  const event = (text: string) => ({ type: "message_start", message: { role: "user", content: [{ type: "text", text }] } });
  const envFor = (view: ReturnType<typeof newView>) => ({ addItem: (item: (typeof view.items)[number]) => { view.items.push(item); }, tui: {} as never, cwd: "/" });

  it("shows the held text with escape sequences made harmless", () => {
    const out = stagedRow("line one\n\u001b]52;c;eA==\u0007").component.render(80).join("\n");
    assert.match(out, /line one/);
    assert.ok(!out.includes("\u001b]52"));
  });

  it("says a held text it was handed as untrusted needs review before it runs", () => {
    const held = stagedRow("line one\n\u001b]52;c;eA==\u0007", true).component.render(80).join("\n");
    assert.match(held, /toriel: UNTRUSTED \(via MCP\) - review, then send it with your first prompt/);
    assert.match(held, /line one/);
    assert.ok(!held.includes("staged context, sent with your first prompt"));
    assert.ok(!held.includes("\u001b]52"), "the text is still made safe to draw");
    const plain = stagedRow("CTX").component.render(80).join("\n");
    assert.match(plain, /toriel: staged context, sent with your first prompt/);
  });

  it("does not repeat the first prompt when pi sends it back with the context ahead of it", () => {
    const view = newView();
    echoUser(view, "why?", envFor(view), [], "CTX");
    applyEvent(view, event("CTX\n\nwhy?"), envFor(view));
    assert.equal(view.items.length, 1);
  });

  const drawn = (items: Item[]) => items.map((i) => (i.component as { render(width: number): string[] }).render(80).join("\n")).join("\n");

  it("never draws escape sequences from a delivered message, live or replayed", () => {
    const payload = "before\u001b]52;c;eA==\u0007after";
    const live = newView();
    applyEvent(live, event(payload), envFor(live));
    for (const out of [drawn(live.items), drawn(itemsFromMessages([{ role: "user", content: [{ type: "text", text: payload }] }] as never, {} as never, "/"))]) {
      assert.match(out, /before/);
      assert.ok(!out.includes("\u001b]52"));
    }
  });

  for (const [when, staged, sent] of [["another client took the context first", "CTX", "why?"], ["the daemon added a context this controller had not heard of", undefined, "CTX\n\nwhy?"]] as const) {
    it(`replaces the echo with pi's message when ${when}`, () => {
      const view = newView();
      echoUser(view, "why?", envFor(view), [], staged);
      const effects = applyEvent(view, event(sent), envFor(view));
      assert.equal(view.items.length, 1);
      assert.equal(view.echoes.length, 0);
      assert.equal(effects.rebuild, true);
    });
  }

  it("takes the echo back by what was typed when the prompt is refused", () => {
    const view = newView();
    echoUser(view, "why?", envFor(view), [], "CTX");
    assert.equal(dropEcho(view, "why?"), true);
    assert.equal(view.items.length, 0);
  });
});
