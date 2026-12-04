// The MCP servers toriel carries (ticket 294): where their entry points are, the mcp.yaml entry that runs them, and what is wrong with
// an entry a user wrote.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  BUNDLED_SERVERS,
  bundledServerEntry,
  bundledServerFile,
  bundledServerInstalled,
  entryPinsRepository,
  entryProblems,
  entryScript,
} from "../src/bundled-servers.ts";

const git = BUNDLED_SERVERS.find((s) => s.name === "git") as (typeof BUNDLED_SERVERS)[number];
const claude = BUNDLED_SERVERS.find((s) => s.name === "claude-code") as (typeof BUNDLED_SERVERS)[number];

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-bundled-servers-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function install(root: string, pkg: string): string {
  const file = path.join(root, pkg, "dist", "index.js");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  return file;
}

describe("the bundled servers", () => {
  it("name the two packages package.json depends on, with the entry names the agents' tool ids use", () => {
    assert.deepEqual(BUNDLED_SERVERS.map((s) => [s.name, s.pkg]), [["git", "toriel-git-mcp"], ["claude-code", "toriel-claude-mcp"]]);
    const deps = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")).dependencies as Record<string, string>;
    for (const s of BUNDLED_SERVERS) {
      assert.match(deps[s.pkg] ?? "", /^github:iagox86\/toriel-(git|claude)-mcp$/, `${s.pkg} is a GitHub dependency with no ref: the lockfile holds the commit`);
    }
  });

  it("know whether npm install put a package in place", () => {
    assert.equal(bundledServerInstalled(git, dir), false);
    install(dir, "toriel-git-mcp");
    assert.equal(bundledServerInstalled(git, dir), true);
    assert.equal(bundledServerInstalled(claude, dir), false);
  });

  it("run through the entry point of the package, following a symlinked node_modules to the checkout that holds it", () => {
    const real = path.join(dir, "checkout", "node_modules");
    const script = install(real, "toriel-git-mcp");
    const worktree = path.join(dir, "worktree");
    fs.mkdirSync(worktree);
    fs.symlinkSync(real, path.join(worktree, "node_modules"));
    assert.equal(bundledServerFile(git, path.join(worktree, "node_modules")), fs.realpathSync(script), "the path in mcp.yaml must outlive a worktree");
    assert.equal(bundledServerFile(git, path.join(dir, "nothing")), path.join(dir, "nothing", "toriel-git-mcp", "dist", "index.js"), "not installed: the path it would have");
  });

  it("have an mcp.yaml entry that runs the copy with node and declares its tools at once", () => {
    const script = install(dir, "toriel-claude-mcp");
    assert.deepEqual(bundledServerEntry(claude, dir), { command: "node", args: [fs.realpathSync(script)], exposure: "direct" });
  });
});

describe("an entry for a bundled server", () => {
  it("runs the script after node, whichever path node has, with ~ expanded", () => {
    assert.equal(entryScript({ command: "node", args: ["/a/index.ts"] }), "/a/index.ts");
    assert.equal(entryScript({ command: "/usr/bin/node", args: ["--no-warnings", "/a/index.ts", "--hooks"] }), "/a/index.ts", "a flag before the script is skipped");
    assert.equal(entryScript({ command: "node", args: ["~/projects/x/index.ts"] }), path.join(os.homedir(), "projects", "x", "index.ts"));
    assert.equal(entryScript({ command: "uvx", args: ["x"] }), undefined, "another runner: not ours to read");
    assert.equal(entryScript({ url: "http://127.0.0.1:1/mcp" }), undefined);
    assert.equal(entryScript({ command: "node" }), undefined);
  });

  it("does not take an option's value for the script, and has no script to judge for code given with -e", () => {
    assert.equal(entryScript({ command: "node", args: ["-r", "ts-node/register", "/a/index.js"] }), "/a/index.js");
    assert.equal(entryScript({ command: "node", args: ["--import", "tsx", "--no-warnings", "/a/index.ts"] }), "/a/index.ts");
    assert.equal(entryScript({ command: "node", args: ["--require=pre", "/a/index.js"] }), "/a/index.js", "an attached value is one argument");
    assert.equal(entryScript({ command: "node", args: ["--loader", "x"] }), undefined, "only an option and its value");
    assert.equal(entryScript({ command: "node", args: ["-e", "require('/a/index.js')"] }), undefined);
    assert.equal(entryScript({ command: "node", args: ["--print", "1"] }), undefined);
  });

  it("stays silent about a token it cannot honestly call a script, and about a short option cluster that evaluates code", () => {
    assert.equal(entryScript({ command: "node", args: ["-r", "pre.mjs", "/a/index.js"] }), "/a/index.js", "a value that looks like a script is still the value");
    assert.equal(entryScript({ command: "node", args: ["--disable-warning", "ExperimentalWarning", "src/index.ts"], cwd: "/work/clone" }), undefined, "an option's value is not the script, whatever it spells");
    assert.equal(entryScript({ command: "node", args: ["--max-old-space-size", "4096", "src/index.ts"], cwd: "/work/clone" }), undefined);
    assert.equal(entryScript({ command: "node", args: ["dist/cli"], cwd: "/work/clone" }), undefined, "node runs an extension-less script too, so it is not judged");
    assert.equal(entryScript({ command: "node", args: ["-pe", "'1+1'"] }), undefined, "a short cluster with e or p evaluates code");
    assert.deepEqual(entryProblems(git, { command: "node", args: ["--disable-warning", "ExperimentalWarning", "src/index.ts"], cwd: "/work/clone" }), [], "and so no false alarm about a working entry");
  });

  it("looks for a relative script in the entry's cwd, and says nothing when it has none (the server's own cwd is not doctor's to know)", () => {
    assert.equal(entryScript({ command: "node", args: ["src/index.ts"] }), undefined);
    assert.equal(entryScript({ command: "node", args: ["./src/index.ts"], cwd: "/work/clone" }), "/work/clone/src/index.ts");
    assert.equal(entryScript({ command: "node", args: ["src/index.ts"], cwd: "~/clone" }), path.join(os.homedir(), "clone", "src", "index.ts"));
    assert.equal(entryScript({ command: "node", args: ["/abs/index.ts"], cwd: "/elsewhere" }), "/abs/index.ts", "an absolute script ignores cwd");
    assert.deepEqual(entryProblems(git, { command: "node", args: ["src/index.ts"] }), [], "no verdict on a path doctor cannot place");
    assert.equal(entryProblems(git, { command: "node", args: ["src/index.ts"], cwd: path.join(dir, "nowhere") }).length, 1, "with a cwd it can, and the script is not there");
  });

  it("is pinned to a repository by --repository in either spelling", () => {
    assert.equal(entryPinsRepository({ command: "node", args: ["x", "--repository", "/r"] }), true);
    assert.equal(entryPinsRepository({ command: "node", args: ["x", "--repository=/r"] }), true);
    assert.equal(entryPinsRepository({ command: "node", args: ["x", "--hooks"] }), false);
    assert.equal(entryPinsRepository({ command: "node" }), false);
  });

  it("has a problem when its script is gone, or (git only) when it is pinned to one repository", () => {
    const here = install(dir, "toriel-git-mcp");
    assert.deepEqual(entryProblems(git, { command: "node", args: [here] }), []);
    assert.deepEqual(entryProblems(git, { command: "node", args: [here, "--hooks"] }), [], "other flags are the user's");
    const gone = entryProblems(git, { command: "node", args: [path.join(dir, "moved", "index.ts")] });
    assert.equal(gone.length, 1);
    assert.match(gone[0] ?? "", /^it runs .*moved.*index\.ts, which is not there/);
    const pinned = entryProblems(git, { command: "node", args: [here, "--repository", "/r"] });
    assert.match(pinned[0] ?? "", /started with --repository/);
    assert.equal(entryProblems(git, { command: "node", args: [path.join(dir, "moved", "index.ts"), "--repository", "/r"] }).length, 2, "both are said");
    assert.deepEqual(entryProblems(claude, { command: "node", args: [here, "--repository", "/r"] }), [], "the claude server takes no repository argument, so nothing to say");
  });

  it("does not repeat the package-missing finding about the entry that runs toriel's own copy", () => {
    const root = path.join(dir, "nm");
    const bundledScript = path.join(root, "toriel-git-mcp", "dist", "index.js");
    fs.mkdirSync(path.dirname(bundledScript), { recursive: true });
    assert.deepEqual(entryProblems(git, { command: "node", args: [bundledScript] }, root), [], "the package finding says this; not twice");
    fs.writeFileSync(bundledScript, "");
    assert.deepEqual(entryProblems(git, { command: "node", args: [bundledScript] }, root), []);
    const clone = path.join(dir, "clone", "src", "index.ts");
    fs.mkdirSync(path.dirname(clone), { recursive: true });
    fs.writeFileSync(clone, "");
    assert.deepEqual(entryProblems(git, { command: "node", args: [clone] }, root), [], "a clone the user keeps is still fine");
    fs.rmSync(clone);
    assert.equal(entryProblems(git, { command: "node", args: [clone] }, root).length, 1, "a dead clone is still the entry's to own");
  });
});
