import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";
import { COMMAND_NAMES, TipService, tipVocabulary } from "../src/daemon-tips.ts";
import { SETTINGS_TEMPLATE } from "../src/settings-file.ts";
import {
  EMPTY_TIPS,
  LOW_WATER,
  SHIPPED_TIPS,
  type Tip,
  type TipsState,
  agentTips,
  commandTips,
  keyTips,
  namedChatCommands,
  namedIdentifiers,
  namedKeys,
  namedCommands,
  normalizeTipsState,
  parseTipBatch,
  pickTip,
  referenceSections,
  refillDue,
  settingTips,
  tipId,
  tipProblem,
  withBatch,
  withFailure,
} from "../src/tips.ts";

const README = fs.readFileSync(path.join(import.meta.dirname, "..", "README.md"), "utf8");
const REFERENCE = fs.readFileSync(path.join(import.meta.dirname, "..", "docs", "reference.md"), "utf8");
const tips = (...texts: string[]): Tip[] => texts.map((text) => ({ text, source: "shipped" }));
const counter = (values: number[]) => {
  let i = 0;
  return () => values[i++ % values.length];
};

describe("tip sources (ticket 300)", () => {
  it("makes a tip per command and per option, saying where a one-view command works", () => {
    const all = commandTips(SWITCHER_COMMANDS, SESSION_COMMANDS);
    const texts = all.map((t) => t.text);
    assert.ok(texts.some((t) => t.startsWith("/fork (in a session): continue in a copy")), "a session-only command says so");
    assert.ok(texts.some((t) => t.startsWith("/permissions: ")), "a command in both views needs no place");
    assert.ok(!texts.some((t) => /^\/(help|exit|quit|tip)\b/.test(t)), "no tip for the obvious ones");
    assert.ok(texts.some((t) => t.startsWith("/fork --keep-permissions: ")), "options are tips too");
    assert.ok(!texts.some((t) => t.includes("--help")), "the help flag is not a tip");
    assert.ok(all.every((t) => !t.text.includes("\n")));
  });

  it("reads the README's keys table, a setting's first sentence and an agent profile", () => {
    const keys = keyTips(README).map((t) => t.text);
    assert.ok(keys.some((t) => t.startsWith("ctrl-n in the switcher: new session")), keys.slice(0, 3).join(" / "));
    assert.ok(keys.some((t) => t.startsWith("ctrl-v, middle click: paste")), "a row for both views names no view");
    const settings = settingTips(SETTINGS_TEMPLATE).map((t) => t.text);
    assert.ok(settings.some((t) => t.startsWith("In ~/.config/toriel/settings.yaml, tips: Show a tip about toriel at startup")));
    assert.equal(agentTips([{ name: "explore", description: "Reads code. Never writes." }])[0].text, "/new -a explore starts a session as the explore agent: Reads code.");
  });

  it("ships hand-written tips that name only real commands, keys and settings", () => {
    const vocabulary = tipVocabulary({ readme: README, reference: REFERENCE });
    for (const text of SHIPPED_TIPS) {
      assert.equal(tipProblem(text, vocabulary), undefined, text);
    }
  });
});

describe("checking what a model's tip names (ticket 372)", () => {
  const vocabulary = tipVocabulary({ readme: README, reference: REFERENCE });

  it("finds keys spelled either way, camelCase names and chat commands", () => {
    assert.deepEqual(namedKeys("Press ctrl-b, then shift+tab or CTRL+X."), ["ctrl-b", "shift-tab", "ctrl-x"]);
    assert.deepEqual(namedIdentifiers("Set subagentMaxConcurrent and tips in settings.yaml."), ["subagentMaxConcurrent"]);
    assert.deepEqual(namedChatCommands("In chat, !status shows it and !!ls runs a command."), ["status"]);
  });

  it("rejects a key, a setting or a chat command the docs do not have, and keeps real ones", () => {
    assert.match(tipProblem("ctrl-q in the switcher quits every session at once.", vocabulary) ?? "", /names a key the docs do not: ctrl-q/);
    assert.match(tipProblem("Set subagentTurboMode in settings.yaml to run subagents faster.", vocabulary) ?? "", /names a setting the docs do not: subagentTurboMode/);
    assert.match(tipProblem("In chat, !teleport moves a session to another machine.", vocabulary) ?? "", /chat command toriel does not have: !teleport/);
    assert.equal(tipProblem("ctrl-b moves the command the agent waits on to the background.", vocabulary), undefined);
    assert.equal(tipProblem("subagentMaxConcurrent in settings.yaml caps how many subagents run at once.", vocabulary), undefined);
    assert.equal(tipProblem("In chat, !status shows what the session is doing.", vocabulary), undefined);
    assert.equal(tipProblem("!npm test in a session runs the tests and hands the output to the agent.", vocabulary), undefined, "outside chat, !word is a shell command");
  });
});

describe("checking a model's tips", () => {
  it("finds the /commands a tip names, but not paths", () => {
    assert.deepEqual(namedCommands("Use /fork, then /park; files in /tmp/x and ~/.config/toriel/settings.yaml are paths."), ["fork", "park"]);
  });

  it("rejects a tip that names a command toriel does not have, and long or multi-line ones", () => {
    assert.match(tipProblem("Run /teleport to move a session to another machine.", COMMAND_NAMES) ?? "", /\/teleport/);
    assert.equal(tipProblem("Run /fork to try another approach in a copy.", COMMAND_NAMES), undefined);
    assert.match(tipProblem("x".repeat(250), COMMAND_NAMES) ?? "", /characters/);
    assert.match(tipProblem("first line of a tip\nsecond line of it", COMMAND_NAMES) ?? "", /more than one line/);
  });

  it("parses a fenced JSON array, drops the bad and repeated tips and counts them", () => {
    const raw = 'Here you go:\n```json\n["/fork --keep-permissions keeps your grants in the copy.", "Tip: /teleport moves a session.", "/FORK --keep-permissions keeps your grants in the copy.", 7]\n```';
    assert.deepEqual(parseTipBatch(raw, COMMAND_NAMES), { tips: ["/fork --keep-permissions keeps your grants in the copy."], rejected: 3 });
    assert.throws(() => parseTipBatch("I cannot help with that.", COMMAND_NAMES), /no JSON array/);
  });
});

describe("sanitizing model-written tips (review of batch 5)", () => {
  it("strips what could repaint the terminal from a model's tips, leaving the text itself", () => {
    const raw = '["/fork --keep-permissions continues in a copy of the session. \\u001b[31mred\\u001b[0m tail.", "/fork makes a copy of a session for you.\\u0007bell", "/fork keeps the \\u001b]8;;https://example.org/fork\\u0007session file open.\\u001b]0;t\\u0007"]';
    const { tips } = parseTipBatch(raw, COMMAND_NAMES);
    assert.deepEqual(tips, [
      "/fork --keep-permissions continues in a copy of the session. red tail.",
      "/fork makes a copy of a session for you. bell",
      "/fork keeps the session file open.",
    ]);
    for (const text of tips) {
      assert.doesNotMatch(text, /\p{Cc}/u, "no control character survives");
    }
  });

  it("collapses a multi-line model tip to one line rather than rejecting it", () => {
    assert.deepEqual(parseTipBatch('["/fork makes a copy of\\na session for you."]', COMMAND_NAMES), {
      tips: ["/fork makes a copy of a session for you."],
      rejected: 0,
    });
  });

  it("sanitizes tips loaded from tips.json without corrupting the valid ones", () => {
    const state = normalizeTipsState({
      generated: [
        { text: "/fork --keep-permissions continues in a copy of the session, grants included.", readme: "r1" },
        { text: "/fork --keep-permissions continues in a copy of the session, grants included.\u001b[1m", readme: "r1" },
        { text: "/park archives a session you are done with.\n\u001b[3mstyled\u001b[0m\u0007", readme: "r1" },
        { text: "\u001b[3m\n\u0007", readme: "r1" },
      ],
      shown: [],
      sectionCursor: 0,
      failures: 0,
    });
    assert.equal(state.generated.length, 2, "an escape-only duplicate collapses into the first; so does a tip that is nothing but controls");
    assert.equal(state.generated[0]?.text, "/fork --keep-permissions continues in a copy of the session, grants included.", "a valid tip is untouched");
    assert.equal(state.generated[1]?.text, "/park archives a session you are done with. styled", "a dirty tip is cleaned, one line");
    assert.ok(!state.generated.some((t) => /\p{Cc}/u.test(t.text)), "no control character survives");
  });
});

describe("picking a tip", () => {
  it("never repeats a tip until every one has been shown, then starts a new round", () => {
    const pool = tips("one tip about forking", "two tip about parking", "three tip about goals");
    let shown: string[] = [];
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = pickTip(pool, shown, () => 0);
      shown = r.shown;
      seen.push(r.tip?.text ?? "");
    }
    assert.equal(new Set(seen).size, 3, "three different tips in the first round");
    const again = pickTip(pool, shown, () => 0);
    assert.equal(again.shown.length, 1, "the round starts over");
  });

  it("picks the kind first, so how-to-work tips come up most and the many option tips least (ticket 372)", () => {
    const pool: Tip[] = [
      { text: "a model tip about /park", source: "model" },
      ...tips("a shipped tip about /fork"),
      { text: "/fork: continue in a copy", source: "command" },
      ...Array.from({ length: 50 }, (_, i): Tip => ({ text: `/new --flag${i}: an option`, source: "option" })),
    ];
    assert.equal(pickTip(pool, [], counter([0.1, 0])).tip?.source, "model", "under 0.6: a how-to-work tip, model or shipped");
    assert.equal(pickTip(pool, [], counter([0.1, 0.9])).tip?.source, "shipped");
    assert.equal(pickTip(pool, [], counter([0.7, 0])).tip?.source, "command", "0.6 to 0.85: a command, key, agent or chat tip");
    assert.equal(pickTip(pool, [], counter([0.9, 0])).tip?.source, "option", "above 0.85: an option or setting, however many there are");
    const onlyOptions = pool.filter((t) => t.source !== "model" && t.source !== "shipped");
    assert.equal(pickTip(onlyOptions, [], counter([0.1, 0])).tip?.source, "command", "a kind with nothing unseen gives its share away");
    let shown: string[] = [];
    const counts = new Map<string, number>();
    let seed = 7;
    const rand = (): number => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    for (let i = 0; i < 20; i++) {
      const r = pickTip(pool, shown, rand);
      shown = r.shown;
      counts.set(r.tip?.source ?? "", (counts.get(r.tip?.source ?? "") ?? 0) + 1);
    }
    // 3 other tips against 50 options: an even pick would show about one of them in 20, the weights show all three
    assert.equal(counts.get("option"), 17, "options do not crowd out the rest");
    assert.equal(pickTip(tips("only shipped tips here"), [], () => 0.1).tip?.text, "only shipped tips here");
    assert.deepEqual(pickTip([], [], () => 0).tip, undefined);
  });
});

describe("when the backlog refills", () => {
  const state = (generated: number, shown = 0, readme = "r1"): TipsState => {
    const g = Array.from({ length: generated }, (_, i) => ({ text: `tip number ${i}`, readme }));
    return { ...EMPTY_TIPS, generated: g, shown: g.slice(0, shown).map((t) => tipId(t.text)) };
  };

  it("refills an empty or low backlog, and not a full one", () => {
    assert.equal(refillDue(state(0), "r1", 0), true);
    assert.equal(refillDue(state(20), "r1", 0), false);
    assert.equal(refillDue(state(20, 20 - LOW_WATER + 1), "r1", 0), true, "fewer than LOW_WATER unseen");
  });

  it("refills when the README changed, and the new batch replaces the old one", () => {
    assert.equal(refillDue(state(20, 0, "old"), "new", 0), true);
    const after = withBatch(state(20, 0, "old"), ["a fresh tip about /fork"], "new", "Keys", 10, 5);
    assert.deepEqual(after.generated, [{ text: "a fresh tip about /fork", readme: "new", section: "Keys" }]);
    assert.equal(after.sectionCursor, 1, "the next refill reads the next section");
  });

  it("counts a refill that adds almost nothing new as a failure, keeping what it added, so the back-off applies (ticket 368)", () => {
    const full = state(20, 20 - LOW_WATER + 1);
    const repeated = full.generated.slice(0, 5).map((t) => t.text);
    const after = withBatch(full, [...repeated, "one new tip about /park"], "r1", undefined, 0, 7);
    assert.equal(after.failures, 1);
    assert.match(after.lastError ?? "", /added 1 new tip; the rest repeated the backlog/);
    assert.ok(after.generated.some((t) => t.text === "one new tip about /park"), "the new one is kept");
    assert.equal(refillDue(after, "r1", 7 + 30 * 60_000), false, "and the next refill waits");
    const fresh = withBatch(after, ["tip a about /fork", "tip b about /park"], "r1", undefined, 0, 8);
    assert.equal(fresh.failures, 0, "a refill that adds MIN_NEW_TIPS resets it");
  });

  it("backs off after a failure, longer each time", () => {
    const failed = withFailure(state(0), "timed out", 0);
    assert.equal(refillDue(failed, "r1", 30 * 60_000), false, "half an hour after one failure");
    assert.equal(refillDue(failed, "r1", 61 * 60_000), true, "an hour after one failure");
    const twice = withFailure(failed, "timed out", 0);
    assert.equal(refillDue(twice, "r1", 61 * 60_000), false, "two failures: two hours");
  });

  it("cuts docs/reference.md into sections, leaving out the code layout", () => {
    const sections = referenceSections("intro\n## Keys\nk\n## Code layout\nc\n## MCP servers (ticket 1)\nm\n");
    assert.deepEqual(sections.map((s) => s.heading), ["Keys", "MCP servers (ticket 1)"]);
  });
});

describe("the daemon's tip service", () => {
  const setup = (opts: { model?: string; enabled?: boolean; reply?: () => Promise<string>; stamp?: () => string; derived?: () => Tip[] } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-tips-"));
    const file = path.join(dir, "tips.json");
    const calls: string[] = [];
    let readme = "# toriel\n/fork copies a session.";
    const service = new TipService({
      file,
      model: () => opts.model,
      enabled: () => opts.enabled ?? true,
      docs: () => ({ readme, reference: "## Keys\nctrl-n makes a session\n" }),
      derived: opts.derived ?? (() => tips("a derived tip about /park")),
      ...(opts.stamp ? { derivedStamp: opts.stamp } : {}),
      generate: async (input, _prompt, model) => {
        calls.push(`${model}: ${input.length}`);
        return opts.reply ? opts.reply() : JSON.stringify(Array.from({ length: 12 }, (_, i) => `model tip ${i}: /fork makes a copy.`));
      },
      random: () => 0.99,
    });
    return { dir, file, calls, service, setReadme: (r: string) => (readme = r) };
  };

  it("rebuilds the derived tips when what they read besides the README changes (ticket 370)", () => {
    let stamp = "a";
    let built = 0;
    const t = setup({ stamp: () => stamp, derived: () => {
        built++;
        return tips("a derived tip about /park");
      } });
    try {
      t.service.next({ startup: true });
      t.service.next({ startup: false });
      assert.equal(built, 1, "cached while nothing changed");
      stamp = "b";
      t.service.next({ startup: false });
      assert.equal(built, 2, "a new agent profile or chat set up: built again");
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("serves the built-in tips with no cheap lane, and calls no model", async () => {
    const t = setup();
    try {
      const tip = t.service.next({ startup: true });
      assert.ok(tip, "a tip even on the first run");
      await t.service.maybeRefill();
      assert.deepEqual(t.calls, []);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("with tips off: no startup tip and no model call, but /tip still answers", async () => {
    const t = setup({ model: "cheap/m", enabled: false });
    try {
      assert.equal(t.service.next({ startup: true }), undefined);
      assert.ok(t.service.next());
      await t.service.maybeRefill();
      assert.deepEqual(t.calls, []);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("refills in the background on the cheap lane, keeps the batch on disk, and regenerates when the README changes", async () => {
    const t = setup({ model: "cheap/m" });
    try {
      await t.service.maybeRefill();
      assert.equal(t.calls.length, 1);
      assert.equal(t.service.snapshot().generated.length, 12);
      const onDisk = JSON.parse(fs.readFileSync(t.file, "utf8")) as TipsState;
      assert.equal(onDisk.generated.length, 12, "written to tips.json");
      await t.service.maybeRefill();
      assert.equal(t.calls.length, 1, "a full backlog needs no refill");
      t.setReadme("# toriel\n/park archives a session.");
      await t.service.maybeRefill();
      assert.equal(t.calls.length, 2, "a README change regenerates");
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("runs one refill at a time", async () => {
    const t = setup({ model: "cheap/m" });
    try {
      await Promise.all([t.service.maybeRefill(), t.service.maybeRefill(), t.service.maybeRefill()]);
      assert.equal(t.calls.length, 1);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("records a failed refill and still serves tips", async () => {
    const t = setup({ model: "cheap/m", reply: async () => '["Run /teleport to move a session."]' });
    try {
      await t.service.maybeRefill();
      const state = t.service.snapshot();
      assert.equal(state.failures, 1);
      assert.match(state.lastError ?? "", /no usable tips/);
      assert.ok(t.service.next(), "the built-in tips are still there");
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });
});
