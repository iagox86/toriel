import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { didYouMean, presetDiff, presetFromGrants, presetNameProblem, presetSummary, presetsFile, readPresets, writePresets } from "../src/permission-presets.ts";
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
    assert.match(r.problem ?? "", /"review" has an entry with an unknown surface "workflow" \(use one of: bash, mcp, tool, skill\)/);
    // a file-path surface is refused as unknown: presets only hold what /permissions add could grant
    fs.writeFileSync(file, "review:\n  - surface: path_write\n    pattern: /etc/*\n");
    assert.match(readPresets(file).problem ?? "", /unknown surface "path_write"/);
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

describe("what a save captures (ticket 357)", () => {
  it("keeps surface, pattern and the user's own note; drops ids, times, expiry, session, file-path grants and the load note", () => {
    const { keep, skipped } = presetFromGrants([
      grant({ id: 1, expiresAt: 123, note: "post it" }),
      grant({ id: 2, surface: "bash", pattern: "npm test", note: "preset github-review" }),
      grant({ id: 3, surface: "path_write", pattern: "/etc/*" }),
      grant({ id: 4, note: "again" }),
    ]);
    assert.deepEqual(keep, [{ surface: "mcp", pattern: "mcp__github__add_issue_comment", note: "post it" }, { surface: "bash", pattern: "npm test" }]);
    assert.deepEqual(skipped.map((g) => g.id), [3]);
  });

  it("skips a grant a preset file could not hold - unknown surface or a control character - and a read of the written file finds no problem", () => {
    const { keep, skipped } = presetFromGrants([
      grant({ id: 1, surface: "workflow", pattern: "npm test" }),
      grant({ id: 2, surface: "bash", pattern: "ma\tke" }),
      grant({ id: 3, surface: "bash", pattern: "make" }),
    ]);
    assert.deepEqual(skipped.map((g) => g.id), [1, 2], "a save reports what it left out");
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

describe("a session's current preset (ticket 357)", () => {
  const store = (file: string) => {
    const s = new GrantStore(file, () => 1000);
    s.load();
    return s;
  };

  it("is set by load and by save, counts the presets loaded since the last save, and outlives a restart", () => {
    const file = path.join(tmp(), "permissions.json");
    const s = store(file);
    assert.equal(s.preset(A), undefined);
    s.presetLoaded(A, "review");
    s.presetLoaded(A, "review");
    assert.deepEqual(s.preset(A), { name: "review", loaded: ["review"] });
    s.presetLoaded(A, "board");
    assert.deepEqual(s.preset(A), { name: "board", loaded: ["review", "board"] }, "two loads: a bare save must be refused");
    s.presetSaved(A, "board");
    assert.deepEqual(s.preset(A), { name: "board", loaded: ["board"] });
    assert.deepEqual(store(file).preset(A), { name: "board", loaded: ["board"] }, "kept across a daemon restart");
  });

  it("goes with a fork's or subagent's copy of the grants, and with the session", () => {
    const s = store(path.join(tmp(), "permissions.json"));
    s.presetLoaded(A, "review");
    s.copySession(A, B);
    assert.deepEqual(s.preset(B), { name: "review", loaded: ["review"] }, "even with no grants to copy");
    s.removeSession(A);
    assert.equal(s.preset(A), undefined);
    assert.equal(s.preset(B)?.name, "review");
  });

  it("clears the current name of the sessions holding it, but keeps the record and its loaded names for the bare-save refusal", () => {
    const s = store(path.join(tmp(), "permissions.json"));
    s.presetLoaded(A, "review");
    s.presetLoaded(B, "review");
    s.presetLoaded(B, "board");
    assert.deepEqual(s.presetGone("review").sort(), [A]);
    assert.deepEqual(s.preset(A), { name: undefined, loaded: ["review"] }, "the session whose current it was has no named current, but the record and its loaded names stay");
    assert.deepEqual(s.preset(B), { name: "board", loaded: ["review", "board"] }, "the deleted name is not taken out of loaded: the session still holds review's grants, so a bare save must stay refused");
  });

  it("keeps the loaded list across a restart after its current preset was deleted", () => {
    const file = path.join(tmp(), "permissions.json");
    const s = store(file);
    s.presetLoaded(A, "review");
    s.presetGone("review");
    assert.deepEqual(store(file).preset(A), { name: undefined, loaded: ["review"] }, "the current-less record is still there after a daemon restart");
  });

  it("refuses a bare save's precondition through the kept loaded list after a delete", () => {
    const s = store(path.join(tmp(), "permissions.json"));
    s.presetLoaded(A, "review");
    s.presetLoaded(A, "board");
    s.presetGone("review");
    // savePreset refuses a bare save when loaded holds more than one (daemon-permissions.ts); the store's part is keeping the list
    assert.deepEqual(s.preset(A), { name: "board", loaded: ["review", "board"] });
  });
});

describe("the preset file is protected (ticket 357)", () => {
  it("is among the files no grant, auto answer or allow row ever covers", () => {
    assert.ok(protectedPaths().includes(presetsFile()));
    assert.equal(touchesProtected(`echo 'x: []' >> ${presetsFile()}`), true);
  });
});
