import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCommandLine } from "../src/cli.ts";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";
import type { Host } from "../src/host.ts";
import { durationWords, grantChoice, grantLabel, grantListing } from "../src/permission-format.ts";
import { loadedText, newText, permissionCompletions, presetListing, revokedText, runPermissions } from "../src/permission-commands.ts";
import type { GrantView } from "../src/shared.ts";

const NOW = new Date(2026, 10, 1, 12, 0, 0);
const grant = (over: Partial<GrantView> = {}): GrantView => ({ id: 3, session: "11111111-2222-3333-4444-555555555555", surface: "bash", pattern: "git status", createdAt: NOW.getTime(), expiresAt: NOW.getTime() + 52 * 60_000, source: "command", dormant: false, ...over });

function fakeHost(grants: GrantView[] = []) {
  const requests: Array<Record<string, unknown>> = [];
  const notices: string[] = [];
  const panels: Array<{ title: string; choices: string[]; pick: (c: string) => void }> = [];
  const info: string[] = [];
  const host = {
    notify: (m: string) => void notices.push(m),
    tui: { requestRender: () => {} },
    infoPanel: { show: (t: string) => void info.push(t) },
    choicePanel: { open: (title: string, choices: string[], _current: unknown, pick: (c: string) => void) => void panels.push({ title, choices, pick }) },
    request: async (cmd: Record<string, unknown>) => {
      requests.push(cmd);
      if (cmd.type === "permission_list") {
        return { grants };
      }
      if (cmd.type === "permission_add") {
        return { echo: `granted ${cmd.surface} "${cmd.pattern}"` };
      }
      if (cmd.type === "permission_restore") {
        return { count: grants.length, grants };
      }
      return { grants: grants.filter((g) => String(g.id) === cmd.ref || cmd.all), count: grants.filter((g) => String(g.id) === cmd.ref || cmd.all).length };
    },
  };
  return { host: host as unknown as Host, requests, notices, panels, info };
}

const parse = (line: string, scope: "session" | "switcher" = "session") => {
  const r = parseCommandLine(scope === "session" ? SESSION_COMMANDS : SWITCHER_COMMANDS, line);
  assert.equal(r.kind, "run", JSON.stringify(r));
  return (r as Extract<typeof r, { kind: "run" }>).call;
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("/permissions parsing", () => {
  it("reads the action, the words after it and the options, in any order", () => {
    const c = parse('/permissions add bash "git status *" --for 1h --note "why not"');
    assert.deepEqual(c.args, ["add", "bash", "git status *"]);
    assert.equal(c.opts.for, "1h");
    assert.equal(c.opts.note, "why not");
    assert.deepEqual(parse("/permissions --for 30m add mcp exa:*").args, ["add", "mcp", "exa:*"]);
    assert.deepEqual(parse("/permissions").args, []);
    assert.equal(parse("/permissions revoke --all").opts.all, true);
  });

  it("has --help text in both places, and the switcher does not offer add's flags", () => {
    for (const scope of ["session", "switcher"] as const) {
      const r = parseCommandLine(scope === "session" ? SESSION_COMMANDS : SWITCHER_COMMANDS, "/permissions --help");
      assert.equal(r.kind, "help");
      assert.match((r as { text: string }).text, /Actions:[\s\S]*revoke[\s\S]*restore/);
    }
    assert.equal(parseCommandLine(SWITCHER_COMMANDS, "/permissions add bash x --for 1h").kind, "error");
  });
});

describe("/permissions completion", () => {
  it("completes the action, then the surface after add, then the lifetime after --for", () => {
    assert.deepEqual(permissionCompletions("").map((c) => (typeof c === "string" ? c : c.value)), ["list", "add", "revoke", "restore", "new", "load", "unload", "presets", "preset"]);
    assert.deepEqual(permissionCompletions("re").map((c) => (typeof c === "string" ? c : c.value)), ["revoke", "restore"]);
    assert.deepEqual(permissionCompletions("add b").map((c) => (typeof c === "string" ? c : c.value)), ["add bash"]);
    assert.deepEqual(permissionCompletions("add bash git --for ").map((c) => (typeof c === "string" ? c : c.value)), ["add bash git --for 30m", "add bash git --for 1h", "add bash git --for 8h", "add bash git --for session"]);
    assert.deepEqual(permissionCompletions("add bash git --for 3").map((c) => (typeof c === "string" ? c : c.value)), ["add bash git --for 30m"]);
    assert.deepEqual(permissionCompletions("add bash git"), []);
  });
});

describe("/permissions actions", () => {
  it("adds a grant to the viewed session with the lifetime and note, and shows the daemon's echo", async () => {
    const f = fakeHost();
    await runPermissions(f.host, parse('/permissions add bash "git status" --for 1h --note ci'), 7);
    assert.deepEqual(f.requests, [{ type: "permission_add", session: 7, surface: "bash", pattern: "git status", for: "1h", note: "ci", source: "command" }]);
    assert.deepEqual(f.notices, ['granted bash "git status"']);
  });

  it("treats --session as no expiry, and joins an unquoted pattern", async () => {
    const f = fakeHost();
    await runPermissions(f.host, parse("/permissions add bash git status --session"), 7);
    assert.equal(f.requests[0]?.for, "session");
    assert.equal(f.requests[0]?.pattern, "git status");
  });

  it("explains missing pieces instead of asking the daemon", async () => {
    const f = fakeHost();
    await runPermissions(f.host, parse("/permissions add bash"), 7);
    await runPermissions(f.host, parse("/permissions add bash x --for 1h --session"), 7);
    await runPermissions(f.host, parse('/permissions add bash "x"', "session"), undefined);
    await runPermissions(f.host, parse("/permissions restore"), undefined);
    await runPermissions(f.host, parse("/permissions frobnicate"), 7);
    assert.equal(f.requests.length, 0);
    assert.match(f.notices[0] ?? "", /needs a surface and a pattern/);
    assert.match(f.notices[1] ?? "", /not both/);
    assert.match(f.notices[2] ?? "", /open the session first/);
    assert.match(f.notices[3] ?? "", /open the session first/);
    assert.match(f.notices[4] ?? "", /"frobnicate" is not an action/);
  });

  it("lists this session's grants, or every session's with --all or from the switcher", async () => {
    const f = fakeHost([grant()]);
    await runPermissions(f.host, parse("/permissions"), 7);
    await runPermissions(f.host, parse("/permissions list --all"), 7);
    await runPermissions(f.host, parse("/permissions", "switcher"), undefined);
    assert.deepEqual(f.requests.map((r) => r.session), [7, undefined, undefined]);
    assert.equal(f.info.length, 3);
    assert.match(f.info[0] ?? "", /#3 bash "git status" \| expires/);
  });

  it("says what to do when there is nothing to list", async () => {
    const f = fakeHost([]);
    await runPermissions(f.host, parse("/permissions"), 7);
    assert.match(f.notices[0] ?? "", /no permission grants in this session.*allow for 1 hour/);
  });

  it("revokes by id or pattern, or everything with --all", async () => {
    const f = fakeHost([grant()]);
    await runPermissions(f.host, parse("/permissions revoke 3"), 7);
    await runPermissions(f.host, parse("/permissions revoke --all"), 7);
    assert.deepEqual(f.requests.map((r) => [r.type, r.ref, r.all]), [["permission_revoke", "3", false], ["permission_revoke", undefined, true]]);
    assert.match(f.notices[0] ?? "", /^revoked #3 bash "git status"/);
  });

  it("opens a pick list when revoke names nothing, and revokes the one picked", async () => {
    const f = fakeHost([grant(), grant({ id: 4, pattern: "ls", dormant: true })]);
    await runPermissions(f.host, parse("/permissions revoke"), undefined);
    assert.equal(f.panels.length, 1);
    assert.match(f.panels[0]?.choices[0] ?? "", /^#3 bash "git status" - expires .* \[11111111\]$/);
    assert.match(f.panels[0]?.choices[1] ?? "", /saved, not active/);
    f.panels[0]?.pick(f.panels[0].choices[1] as string);
    await settle();
    assert.deepEqual(f.requests.at(-1), { type: "permission_revoke", ref: "4", all: false, session: undefined });
  });

  it("picks a preset grant as its exact pair, even with a wildcard pattern, and leaves preset grants out of the switcher's list", async () => {
    const f = fakeHost([grant({ id: 0, pattern: "git *", preset: "build" })]);
    await runPermissions(f.host, parse("/permissions revoke --from-preset"), 7);
    assert.equal(f.panels.length, 1);
    assert.match(f.panels[0]?.choices[0] ?? "", /^bash "git \*" \(preset build\)/);
    f.panels[0]?.pick(f.panels[0].choices[0] as string);
    await settle();
    const r = f.requests.at(-1) as Record<string, unknown>;
    assert.equal(r.ref, undefined, "a preset row names no id");
    assert.deepEqual(r.pair, { surface: "bash", pattern: "git *" }, "the pair, not the pattern as a glob: the row is one grant, not everything the pattern covers");
    assert.deepEqual([r.type, r.all, r.session, r.fromPreset], ["permission_revoke", false, 7, true]);

    const s = fakeHost([grant({ id: 0, pattern: "make", preset: "build" })]);
    await runPermissions(s.host, parse("/permissions revoke", "switcher"), undefined);
    assert.match(s.notices[0] ?? "", /only preset grants/);
  });

  it("the revoke pick list shows own and preset rows in a session, and only own rows in the switcher", async () => {
    const s = fakeHost([grant(), grant({ id: 0, pattern: "make", preset: "build" })]);
    await runPermissions(s.host, parse("/permissions revoke"), undefined);
    assert.equal(s.panels[0]?.choices.length, 1, "a preset grant cannot be revoked from the every-session scope; --from-preset needs a session");
    assert.match(s.panels[0]?.choices[0] ?? "", /^#3 bash "git status"/);

    const f = fakeHost([grant(), grant({ id: 0, pattern: "make", preset: "build" })]);
    await runPermissions(f.host, parse("/permissions revoke"), 7);
    assert.equal(f.panels[0]?.choices.length, 2);
    assert.match(f.panels[0]?.choices[1] ?? "", /\(preset build\)/);
  });

  it("picking a preset row without --from-preset still names the exact pair, so the daemon's own grants of it go too and its hint can point at the flag", async () => {
    const f = fakeHost([grant({ id: 0, pattern: "make", preset: "build" })]);
    await runPermissions(f.host, parse("/permissions revoke"), 7);
    f.panels[0]?.pick(f.panels[0].choices[0] as string);
    await settle();
    const r = f.requests.at(-1) as Record<string, unknown>;
    assert.equal(r.ref, undefined);
    assert.deepEqual(r.pair, { surface: "bash", pattern: "make" });
    assert.deepEqual([r.type, r.all, r.session], ["permission_revoke", false, 7]);
    assert.equal(r.fromPreset, undefined, "no --from-preset was given");
  });

  it("restores saved grants in the viewed session and lists every one it turned on, a preset's included", async () => {
    const f = fakeHost([grant({ dormant: true }), grant({ id: 0, pattern: "make", dormant: true, preset: "build" })]);
    await runPermissions(f.host, parse("/permissions restore"), 7);
    assert.deepEqual(f.requests, [{ type: "permission_restore", session: 7 }]);
    assert.match(f.info[0] ?? "", /^Turned on 2 saved grants:\n\n {2}#3 bash "git status"\n {2}bash "make" \(preset build\)/);
  });

  it("reports the daemon's refusal as a notice instead of throwing", async () => {
    const f = fakeHost();
    (f.host as unknown as { request: () => Promise<never> }).request = async () => {
      throw new Error("pi does not let a grant cover file-path requests");
    };
    await runPermissions(f.host, parse("/permissions add path_write /tmp/x"), 7);
    assert.match(f.notices[0] ?? "", /\/permissions add: pi does not let a grant cover file-path/);
  });
});

describe("grant formatting", () => {
  it("labels and describes grants, marking saved and permanent ones", () => {
    assert.equal(grantLabel(grant()), '#3 bash "git status"');
    assert.match(grantChoice(grant(), NOW, false), /^#3 bash "git status" - expires 12:52 \(in 52m\)$/);
    assert.match(grantChoice(grant({ expiresAt: null }), NOW, false), /until revoked$/);
    assert.match(grantChoice(grant({ dormant: true, sessionName: "Mealie" }), NOW, true), /saved, not active \[Mealie\]$/);
  });

  it("lists with sessions when asked, notes the saved ones and what the list leaves out", () => {
    const text = grantListing([grant({ source: "dialog", note: "ci run", sessionName: "Mealie" }), grant({ id: 4, dormant: true })], NOW, true);
    assert.match(text, /#3 bash "git status" \| expires 12:52 \(in 52m\) \| from a permission prompt/);
    assert.match(text, /session: Mealie/);
    assert.match(text, /ci run/);
    assert.match(text, /SAVED, NOT ACTIVE/);
    assert.match(text, /1 saved grant is inactive/);
    assert.match(text, /Not listed: answers given to pi's own/);
  });

  it("reads a duration in words", () => {
    assert.equal(durationWords("1h"), "1 hour");
    assert.equal(durationWords("8h"), "8 hours");
    assert.equal(durationWords("30m"), "30 minutes");
    assert.equal(durationWords("2d"), "2 days");
    assert.equal(durationWords("1h30m"), "1h30m");
  });
});

describe("/permissions presets (ticket 357)", () => {
  const values = (cs: ReturnType<typeof permissionCompletions>) => cs.map((c) => (typeof c === "string" ? c : c.value));
  const notes = (cs: ReturnType<typeof permissionCompletions>) => cs.map((c) => (typeof c === "string" ? "" : (c.description ?? "")));
  const choices = {
    current: "review",
    presets: [
      { name: "board", grants: [{ surface: "bash", pattern: "npm run *" }] },
      { name: "review", grants: [{ surface: "mcp", pattern: "mcp__github__add_issue_comment" }, { surface: "mcp", pattern: "mcp__github__pull_request_review_write" }] },
      { name: "release", grants: [] },
    ],
  };

  it("completes preset names after load, the current one first and marked, filtered by prefix", () => {
    assert.deepEqual(values(permissionCompletions("load ", choices)), ["load review", "load board", "load release"]);
    assert.match(notes(permissionCompletions("load ", choices))[0] as string, /^\(current\) 2 grants: mcp__github__add_issue_comment/);
    assert.deepEqual(values(permissionCompletions("load re", choices)), ["load review", "load release"]);
    assert.deepEqual(values(permissionCompletions("load ", { presets: [] })), []);
    assert.deepEqual(values(permissionCompletions("load ")), [], "no list fetched: nothing offered");
  });

  it("completes presets reload", () => {
    assert.deepEqual(values(permissionCompletions("presets r", choices)), ["presets reload"]);
  });

  it("completes preset delete and its names", () => {
    assert.deepEqual(values(permissionCompletions("preset ", choices)), ["preset delete "]);
    assert.deepEqual(values(permissionCompletions("preset delete b", choices)), ["preset delete board"]);
    assert.deepEqual(values(permissionCompletions("pre", choices)), ["presets", "preset"]);
  });

  function presetHost(reply: (cmd: Record<string, unknown>) => unknown) {
    const requests: Array<Record<string, unknown>> = [];
    const notices: string[] = [];
    const panels: Array<{ title: string; choices: string[]; pick: (c: string) => void }> = [];
    const info: string[] = [];
    const changed: number[] = [];
    const host = {
      notify: (m: string) => void notices.push(m),
      tui: { requestRender: () => {} },
      infoPanel: { show: (t: string) => void info.push(t) },
      choicePanel: { open: (title: string, cs: string[], _current: unknown, pick: (c: string) => void) => void panels.push({ title, choices: cs, pick }) },
      presetsChanged: () => void changed.push(requests.length),
      request: async (cmd: Record<string, unknown>) => {
        requests.push(cmd);
        return reply(cmd);
      },
    };
    return { host: host as unknown as Host, requests, notices, panels, info, changed };
  }
  const list = { ...choices, file: "/home/u/.config/toriel/permission-presets.yaml" };

  it("a bare load opens a pick list of the presets, current first; picking one loads it", async () => {
    const f = presetHost((cmd) => (cmd.action === "list" ? list : { name: cmd.name, added: ['bash "npm run *"'], skipped: [] }));
    await runPermissions(f.host, parse("/permissions load"), 4);
    assert.equal(f.panels[0]?.title, "Load which permission preset?");
    assert.match(f.panels[0]?.choices[0] ?? "", /^review \(current\) {2}2 grants/);
    f.panels[0]?.pick(f.panels[0].choices[1] as string);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(f.requests.at(-1), { type: "permission_preset", action: "load", session: 4, name: "board" });
    assert.equal(f.changed.length, 1, "the load replies: the preset completion cache is dropped");
    assert.equal(f.notices.at(-1), 'this session works on preset board: it grants bash "npm run *"');
  });

  it("drops the preset completion cache after a new, an unload or a delete replies, and not for a bare list or a refusal", async () => {
    const f = presetHost((cmd) => {
      if (cmd.action === "list") {
        return list;
      }
      if (cmd.action === "delete" && cmd.name === "nope") {
        throw new Error('no preset "nope"');
      }
      return { name: cmd.name, kept: [], skipped: [], added: [], grants: 0 };
    });
    await runPermissions(f.host, parse("/permissions presets"), 4);
    assert.equal(f.changed.length, 0, "a list is what feeds the cache");
    await runPermissions(f.host, parse("/permissions new board"), 4);
    assert.equal(f.changed.length, 1);
    await runPermissions(f.host, parse("/permissions preset delete board"), 4);
    assert.equal(f.changed.length, 2);
    await runPermissions(f.host, parse("/permissions preset delete nope"), 4);
    assert.equal(f.changed.length, 2, "a refusal drops nothing");
    await runPermissions(f.host, parse("/permissions load board"), 4);
    assert.equal(f.changed.length, 3);
    await runPermissions(f.host, parse("/permissions unload"), 4);
    assert.equal(f.changed.length, 4);
  });

  it("sends new with its name and unload bare, and needs a session and a name", async () => {
    const f = presetHost((cmd) => (cmd.action === "unload" ? { name: "board", grants: 2, lost: 3 } : { name: "board", kept: ['mcp "x"'], skipped: [] }));
    await runPermissions(f.host, parse("/permissions new board"), 4);
    assert.deepEqual(f.requests[0], { type: "permission_preset", action: "new", session: 4, name: "board" });
    assert.match(f.notices[0] ?? "", /^made preset board with 1 grant \(mcp "x"\), and this session works on it/);
    await runPermissions(f.host, parse("/permissions new"), 4);
    assert.match(f.notices.at(-1) ?? "", /name the preset/);
    await runPermissions(f.host, parse("/permissions unload"), 4);
    assert.deepEqual(f.requests.at(-1), { type: "permission_preset", action: "unload", session: 4 });
    assert.match(f.notices.at(-1) ?? "", /no longer works on preset board: its 3 grants no longer apply here; the session's own 2 stay/);
    await runPermissions(f.host, parse("/permissions new x", "switcher"), undefined);
    assert.match(f.notices.at(-1) ?? "", /open the session first/);
    await runPermissions(f.host, parse("/permissions preset remove x"), 4);
    assert.match(f.notices.at(-1) ?? "", /the action is delete/);
  });

  it("add --save sends the session's current preset, and refuses --for or a session without one", async () => {
    let current: string | undefined = "review";
    const f = presetHost((cmd) => (cmd.type === "permission_preset" ? { ...list, current } : { echo: "granted" }));
    await runPermissions(f.host, parse('/permissions add bash "make" --save'), 4);
    assert.equal(f.requests.at(-1)?.preset, "review");
    await runPermissions(f.host, parse('/permissions add bash "make" --save --for 1h'), 4);
    assert.match(f.notices.at(-1) ?? "", /takes no --for/);
    current = undefined;
    await runPermissions(f.host, parse('/permissions add bash "make" --save'), 4);
    assert.match(f.notices.at(-1) ?? "", /works on no preset/);
    assert.notEqual(f.requests.at(-1)?.type, "permission_add");
  });

  it("revoke --from-preset sends the flag and says what left the preset", async () => {
    const f = presetHost(() => ({ grants: [grant()], count: 1, preset: "review", presetRemoved: ['bash "git status"'] }));
    await runPermissions(f.host, parse('/permissions revoke "git *" --from-preset'), 4);
    assert.deepEqual(f.requests[0], { type: "permission_revoke", ref: "git *", all: false, session: 4, fromPreset: true });
    assert.equal(f.changed.length, 1);
    assert.match(f.notices[0] ?? "", /^revoked #3 bash "git status"; removed from preset review: bash "git status"$/);
  });

  it("words what a new, a revoke and a load did", () => {
    assert.match(newText({ name: "r", kept: [], skipped: ['bash "x" (timed grant, 5m left: a preset grants until revoked)'] }), /^made preset r with no grants yet.*; kept as this session's own: bash "x" \(timed grant/);
    assert.match(revokedText({ grants: [grant(), grant({ id: 4, pattern: "git log" })], count: 2 }), /^revoked 2 grants \(/);
    assert.match(revokedText({ grants: [grant()], count: 1, preset: "r", presetRemoved: [] }), /; preset r did not hold it$/);
    assert.equal(loadedText({ name: "r", added: [], skipped: ['bash "/x" (a file-path grant comes only from answering a prompt)'], denied: [] }), 'this session works on preset r: it grants nothing yet; skipped bash "/x" (a file-path grant comes only from answering a prompt)');
    assert.match(revokedText({ grants: [], count: 0, presetKept: ['mcp "x"'] }), /the preset's mcp "x" stays \(--from-preset takes it out of the preset/);
    assert.match(loadedText({ name: "r", added: ['bash "git push"'], skipped: [], denied: ['bash "git push"'] }), /your pi permission rules deny bash "git push", so that grant can never take effect/);
    assert.match(loadedText({ name: "r", added: ['bash "*"'], skipped: [], denied: [], wildcardWarning: 'bash "*"' }), /WARNING: the preset grants bash "\*", allowing everything on that surface: this grant came from the preset file, not a prompt answer/);
    assert.match(newText({ name: "r", kept: ["bash \"make\""], skipped: [], riskyPaths: ['path_write "~/*" (your whole home directory, including its keys and configuration)'] }), /; WARNING: the preset grants file access that is obviously wide: path_write "~\/\*".*; it applies with no prompt in every session working on this preset$/);
    assert.doesNotMatch(newText({ name: "r", kept: ["bash \"make\""], skipped: [] }), /WARNING/);
  });

  it("lists the presets with their grants and marks the current one", () => {
    const text = presetListing({ ...list, presets: [...list.presets] });
    assert.match(text, /^Permission presets \(\/home\/u\/\.config\/toriel\/permission-presets\.yaml\)/);
    assert.match(text, /\nreview \(current\)\n {2}mcp "mcp__github__add_issue_comment"\n/);
    assert.match(text, /\nrelease\n {2}\(no grants\)/);
    assert.match(presetListing({ presets: [], file: "/f" }), /No presets yet/);
  });
});
