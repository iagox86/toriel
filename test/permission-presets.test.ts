import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PRESET_GRANT_LIMIT, PresetBook, unsaveable, didYouMean, presetDiff, presetFromGrants, presetNameProblem, presetSummary, presetsFile, readPresets, writePresets } from "../src/permission-presets.ts";
import { protectedPaths, touchesProtected } from "../src/daemon-permissions.ts";
import { type Grant, GrantStore } from "../src/permissions.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-presets-"));
  dirs.push(d);
  return d;
};
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const grant = (over: Partial<Grant>): Grant => ({ id: 1, session: A, surface: "mcp", pattern: "mcp__github__add_issue_comment", createdAt: 0, expiresAt: null, source: "dialog", ...over });

describe("the permission preset file (ticket 357)", () => {
  it("lives beside settings.yaml, and TORIEL_PERMISSION_PRESETS moves it", () => {
    assert.equal(presetsFile({ HOME: "/home/u" }), "/home/u/.config/toriel/permission-presets.yaml");
    assert.equal(presetsFile({ HOME: "/home/u", XDG_CONFIG_HOME: "/cfg" }), "/cfg/toriel/permission-presets.yaml");
    assert.equal(presetsFile({ HOME: "/home/u", TORIEL_PERMISSION_PRESETS: "/x/p.yaml" }), "/x/p.yaml");
  });

  it("round-trips through the file, written 0600 with one line per grant, sorted by name", () => {
    const file = path.join(tmp(), "sub", "permission-presets.yaml");
    const presets = new Map([
      ["github-review", [{ surface: "mcp", pattern: "mcp__github__pull_request_review_write", note: "post the review" }, { surface: "mcp", pattern: "mcp__github__add_issue_comment" }]],
      ["board", [{ surface: "bash", pattern: "npm run *" }]],
    ]);
    writePresets(presets, file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const text = fs.readFileSync(file, "utf8");
    assert.ok(text.indexOf("board:") < text.indexOf("github-review:"), "sorted");
    assert.match(text, /\n {2}- \{ surface: mcp, pattern: mcp__github__pull_request_review_write, note: post the review \}\n/);
    const back = readPresets(file);
    assert.equal(back.problem, undefined);
    assert.deepEqual([...back.presets.entries()].sort(), [...presets.entries()].sort());
  });

  it("reads a hand-written file, a missing one as no presets, and says what is wrong with a broken one", () => {
    const dir = tmp();
    const file = path.join(dir, "p.yaml");
    assert.deepEqual(readPresets(file), { presets: new Map() });
    fs.writeFileSync(file, "review:\n  - surface: bash\n    pattern: make test\n  - surface: bash\nbad name!: []\nempty: []\n");
    const r = readPresets(file);
    assert.deepEqual(r.presets.get("review"), [{ surface: "bash", pattern: "make test" }]);
    assert.deepEqual(r.presets.get("empty"), []);
    assert.match(r.problem ?? "", /"review" has an entry without a surface and a pattern/);
    assert.match(r.problem ?? "", /"bad name!" is not a preset name/);
    fs.writeFileSync(file, "review: [\n");
    assert.match(readPresets(file).problem ?? "", /not valid YAML/);
    fs.writeFileSync(file, "- a\n- b\n");
    assert.match(readPresets(file).problem ?? "", /should map preset names to lists of grants/);
  });

  it("rejects an entry with an unknown surface, as the add command's surface list defines them", () => {
    const file = path.join(tmp(), "p.yaml");
    fs.writeFileSync(file, "review:\n  - surface: bash\n    pattern: make test\n  - surface: workflow\n    pattern: npm test\n");
    const r = readPresets(file);
    assert.deepEqual(r.presets.get("review"), [{ surface: "bash", pattern: "make test" }], "the valid entry is kept");
    assert.match(r.problem ?? "", /"review" has an entry with an unknown surface "workflow" \(use one of: bash, mcp, tool, skill, or a file-path surface/);
    // a file-path surface is a preset entry since ticket 400
    fs.writeFileSync(file, "review:\n  - surface: path_write\n    pattern: /home/u/code/*\n");
    assert.equal(readPresets(file).problem, undefined);
    assert.deepEqual(readPresets(file).presets.get("review"), [{ surface: "path_write", pattern: "/home/u/code/*" }]);
  });

  it("rejects an entry hiding a control character in its surface, pattern or note", () => {
    const file = path.join(tmp(), "p.yaml");
    fs.writeFileSync(file, "c0:\n  - surface: bash\n    pattern: \"a\\x01b\"\n");
    assert.match(readPresets(file).problem ?? "", /"c0" has an entry with a control character in its surface, pattern or note/);
    fs.writeFileSync(file, "c1:\n  - surface: bash\n    pattern: ok\n    note: \"x\\x85y\"\n");
    assert.match(readPresets(file).problem ?? "", /"c1" has an entry with a control character in its surface, pattern or note/);
    fs.writeFileSync(file, "surf:\n  - surface: \"bad\\x7fname\"\n    pattern: ok\n");
    assert.match(readPresets(file).problem ?? "", /control character/);
    fs.writeFileSync(file, "fine:\n  - surface: bash\n    pattern: \"a b\"\n    note: ok\n");
    assert.equal(readPresets(file).problem, undefined, "an entry with none of them reads cleanly");
  });

  it("accepts plain names and refuses ones that would not survive a command line or a YAML key", () => {
    for (const ok of ["github-review", "a", "v1.2_x"]) {
      assert.equal(presetNameProblem(ok), undefined, ok);
    }
    for (const bad of ["", "-x", "has space", "a/b", "x".repeat(65)]) {
      assert.ok(presetNameProblem(bad), bad);
    }
  });
});

describe("what a new preset captures (tickets 357, 364)", () => {
  it("keeps surface, pattern and the user's own note; leaves out timed grants and file-path grants no prompt answer made, with why, and drops ids, session and the load note", () => {
    const { keep, skipped } = presetFromGrants(
      [
        grant({ id: 1, expiresAt: 1000 + 27 * 60_000, note: "post it" }),
        grant({ id: 2, surface: "bash", pattern: "npm test", note: "preset github-review" }),
        grant({ id: 3, surface: "path_write", pattern: "/etc/*", source: "command" }),
        grant({ id: 4, note: "again" }),
        grant({ id: 5, surface: "path_write", pattern: "/home/u/code/*", source: "dialog" }),
      ],
      1000,
    );
    assert.deepEqual(keep, [
      { surface: "bash", pattern: "npm test" },
      { surface: "mcp", pattern: "mcp__github__add_issue_comment", note: "again" },
      { surface: "path_write", pattern: "/home/u/code/*" },
    ]);
    assert.deepEqual(skipped.map((s) => [s.grant.id, s.reason]), [
      [1, "timed grant, 27m left: a preset grants until revoked"],
      [3, "a file-path grant is kept only when a prompt answer made it"],
    ]);
  });

  it("says why a grant cannot be saved, and nothing for one that can", () => {
    assert.equal(unsaveable(grant({}), 0), undefined);
    assert.match(unsaveable(grant({ expiresAt: 3_600_000 }), 0) ?? "", /^timed grant, 1h left/);
    assert.match(unsaveable(grant({ surface: "workflow", pattern: "x" }), 0) ?? "", /not saveable in a preset/);
  });

  it("skips a grant a preset file could not hold - unknown surface or a control character - and a read of the written file finds no problem", () => {
    const { keep, skipped } = presetFromGrants([
      grant({ id: 1, surface: "workflow", pattern: "npm test" }),
      grant({ id: 2, surface: "bash", pattern: "ma\tke" }),
      grant({ id: 3, surface: "bash", pattern: "make" }),
    ]);
    assert.deepEqual(skipped.map((s) => s.grant.id), [1, 2], "it reports what it left out");
    assert.deepEqual(keep, [{ surface: "bash", pattern: "make" }]);
    const file = path.join(tmp(), "p.yaml");
    writePresets(new Map([["r", keep]]), file);
    assert.equal(readPresets(file).problem, undefined, "the file afterwards parses cleanly");
  });

  it("reports what a save adds and removes", () => {
    const before = [{ surface: "bash", pattern: "a" }, { surface: "bash", pattern: "b" }];
    const next = [{ surface: "bash", pattern: "b" }, { surface: "mcp", pattern: "c" }];
    assert.deepEqual(presetDiff(before, next), { added: [{ surface: "mcp", pattern: "c" }], removed: [{ surface: "bash", pattern: "a" }] });
    assert.deepEqual(presetDiff(next, next), { added: [], removed: [] });
  });

  it("finds a name one edit away for a typo hint, and nothing for an exact or distant one", () => {
    const names = ["github-review", "board"];
    assert.equal(didYouMean("github-reveiw", names), "github-review");
    assert.equal(didYouMean("github-revew", names), "github-review");
    assert.equal(didYouMean("boards", names), "board");
    assert.equal(didYouMean("bard", names), "board");
    assert.equal(didYouMean("board", names), undefined);
    assert.equal(didYouMean("tests", names), undefined);
  });

  it("summarizes a preset in one line cut to fit", () => {
    assert.equal(presetSummary([]), "0 grants");
    assert.equal(presetSummary([{ surface: "mcp", pattern: "mcp__x__y" }, { surface: "skill", pattern: "review" }]), "2 grants: mcp__x__y, skill review");
    assert.equal(presetSummary([{ surface: "bash", pattern: "x".repeat(100) }], 30).length, 30);
  });
});

describe("a session's current preset (tickets 357, 367)", () => {
  const store = (file: string) => {
    const s = new GrantStore(file, () => 1000);
    s.load();
    return s;
  };

  it("is set by load or new, replaced by the next one, cleared by unload, and outlives a restart", () => {
    const file = path.join(tmp(), "permissions.json");
    const s = store(file);
    assert.equal(s.preset(A), undefined);
    s.presetSet(A, "review");
    s.presetSet(A, "board");
    assert.deepEqual(s.preset(A), { name: "board" });
    assert.deepEqual(store(file).preset(A), { name: "board" }, "kept across a daemon restart");
    assert.equal(s.presetCleared(A), "board");
    assert.equal(s.preset(A), undefined);
    assert.equal(s.presetCleared(A), undefined, "unloading twice says there was none");
    assert.equal(store(file).preset(A), undefined, "the unload is kept too");
  });

  it("goes with a fork's or subagent's copy of the grants, and with the session", () => {
    const s = store(path.join(tmp(), "permissions.json"));
    s.presetSet(A, "review");
    s.copySession(A, B);
    assert.deepEqual(s.preset(B), { name: "review" }, "even with no grants to copy");
    s.removeSession(A);
    assert.equal(s.preset(A), undefined);
    assert.equal(s.preset(B)?.name, "review");
  });

  it("copyPreset puts a fork on the preset without copying the session's own grants (ticket 399)", () => {
    const s = store(path.join(tmp(), "permissions.json"));
    s.presetSet(A, "review");
    s.add({ session: A, surface: "bash", pattern: "make", source: "command" });
    assert.equal(s.copyPreset(A, B), true);
    assert.deepEqual(s.preset(B), { name: "review" });
    assert.equal(s.presetIsOn(B), true, "the preset's grants apply if the original's do");
    assert.deepEqual(s.list(B), [], "the session's own grants stay behind");
    assert.equal(s.copyPreset(B, "C"), true);
    assert.equal(s.copyPreset("nobody", "D"), false);
    assert.equal(s.preset("D"), undefined);
  });

  it("is gone from every session working on a preset that was deleted", () => {
    const s = store(path.join(tmp(), "permissions.json"));
    s.presetSet(A, "review");
    s.presetSet(B, "board");
    assert.deepEqual(s.presetGone("review"), [A]);
    assert.equal(s.preset(A), undefined);
    assert.deepEqual(s.preset(B), { name: "board" });
  });

  it("reads an older permissions.json: a record with a name keeps it, one whose preset was deleted (no name) is dropped", () => {
    const file = path.join(tmp(), "permissions.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, nextId: 1, grants: [], presets: { [A]: { name: "review", loaded: ["review", "board"] }, [B]: { loaded: ["board"] } } }));
    const s = store(file);
    assert.deepEqual(s.preset(A), { name: "review" });
    assert.equal(s.preset(B), undefined);
  });
});

describe("the preset file is protected (ticket 357)", () => {
  it("is among the files no grant, auto answer or allow row ever covers", () => {
    assert.ok(protectedPaths().includes(presetsFile()));
    assert.equal(touchesProtected(`echo 'x: []' >> ${presetsFile()}`), true);
  });
});

describe("the daemon's preset book (by-reference presets)", () => {
  it("writes what it is told, says what a reload changed, and refuses to write over an edit made outside toriel or a broken file", () => {
    const file = path.join(tmp(), "presets.yaml");
    const book = new PresetBook(file);
    book.load();
    book.put("work", [{ surface: "bash", pattern: "make" }]);
    assert.deepEqual(book.get("work"), [{ surface: "bash", pattern: "make" }]);
    assert.equal(book.changedOutside(), false, "its own write is not an outside edit");
    fs.writeFileSync(file, "work:\n  - { surface: bash, pattern: make }\n  - { surface: bash, pattern: planted }\n");
    assert.equal(book.changedOutside(), true);
    assert.deepEqual(book.get("work")?.map((g) => g.pattern), ["make"], "an outside edit is not picked up by itself");
    assert.throws(() => book.put("other", []), /changed outside toriel: \/permissions presets reload/);
    const diff = book.load();
    assert.deepEqual([...diff.added.entries()], [["work", [{ surface: "bash", pattern: "planted" }]]]);
    assert.deepEqual(diff.removed.size, 0);
    book.put("work", undefined);
    assert.equal(book.get("work"), undefined);
    fs.writeFileSync(file, "work: [\n");
    book.load();
    assert.match(book.problem ?? "", /not valid YAML/);
    assert.throws(() => book.put("x", []), /not valid YAML.*fix the file, then \/permissions presets reload/);
    assert.equal(fs.readFileSync(file, "utf8"), "work: [\n", "a broken file is never overwritten");
  });
});

describe("preset size and repeats (ticket 378)", () => {
  it("drops a repeated line a hand edit left in a preset, keeping the first", () => {
    const file = path.join(tmp(), "presets.yaml");
    fs.writeFileSync(file, "work:\n  - { surface: bash, pattern: make, note: first }\n  - { surface: bash, pattern: make }\n  - { surface: mcp, pattern: make }\n");
    const r = readPresets(file);
    assert.equal(r.problem, undefined, "a repeat is not a problem that blocks writes");
    assert.deepEqual(r.presets.get("work"), [{ surface: "bash", pattern: "make", note: "first" }, { surface: "mcp", pattern: "make" }]);
  });

  it("holds at most PRESET_GRANT_LIMIT grants: a bigger file is a problem, and the book refuses to write one", () => {
    const file = path.join(tmp(), "presets.yaml");
    const many = Array.from({ length: PRESET_GRANT_LIMIT + 1 }, (_, i) => ({ surface: "bash", pattern: `cmd${i}` }));
    writePresets(new Map([["big", many]]), file);
    const r = readPresets(file);
    assert.match(r.problem ?? "", /"big" holds 101 grants; a preset holds at most 100/);
    assert.equal(r.presets.get("big")?.length, PRESET_GRANT_LIMIT);
    const book = new PresetBook(path.join(tmp(), "presets.yaml"));
    book.load();
    assert.throws(() => book.put("big", many), /would hold 101 grants; a preset holds at most 100: nothing was changed/);
    assert.equal(book.get("big"), undefined);
  });

  it("builds a session's preset grants once per version of the preset, and again after a change", () => {
    const store = new GrantStore(path.join(tmp(), "permissions.json"), () => 1000);
    let list: { surface: string; pattern: string }[] = [{ surface: "bash", pattern: "make" }];
    store.setPresetSource(() => list);
    store.presetSet("A", "work");
    const first = store.presetGrants("A");
    assert.equal(store.presetGrants("A"), first, "the same list: no rebuild per ask");
    list = [...list, { surface: "bash", pattern: "ls" }];
    assert.deepEqual(store.presetGrants("A").map((g) => g.pattern), ["make", "ls"], "a changed preset is seen at once");
  });
});
