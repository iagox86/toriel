import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { isTrustCheckout, readTrustStore, savedTrust, sharedGitDir, trustArgs, validateSubagentCwd } from "../src/subagent-cwd.ts";

/** A temp tree with a main checkout, a subdir of it, a linked worktree of it,
 * and a sibling repo. Returns the worktree's main checkout path. */
function fixture(): { root: string; main: string; subdir: string; worktree: string; sibling: string; worktreeOf: (main: string) => string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-cwd-"));
  const main = path.join(root, "main");
  fs.mkdirSync(path.join(main, ".git"), { recursive: true });
  fs.mkdirSync(path.join(main, "docs"), { recursive: true });
  const subdir = path.join(main, "docs");
  const sibling = path.join(root, "sibling");
  fs.mkdirSync(path.join(sibling, ".git"), { recursive: true });
  const worktreeOf = (mainDir: string) => {
    const wt = path.join(mainDir, "..", `wt-${path.basename(mainDir)}`);
    fs.mkdirSync(wt, { recursive: true });
    fs.mkdirSync(path.join(mainDir, ".git", "worktrees", "wt"), { recursive: true });
    fs.writeFileSync(path.join(mainDir, ".git", "worktrees", "wt", "commondir"), `${mainDir}/.git\n`);
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(mainDir, ".git", "worktrees", "wt")}\n`);
    return wt;
  };
  const worktree = worktreeOf(main);
  return { root, main, subdir, worktree, sibling, worktreeOf };
}

describe("sharedGitDir", () => {
  it("returns the realpath of .git for a main checkout", () => {
    const f = fixture();
    assert.equal(sharedGitDir(f.main), fs.realpathSync(path.join(f.main, ".git")));
    assert.equal(sharedGitDir(f.sibling), fs.realpathSync(path.join(f.sibling, ".git")));
  });

  it("follows a linked worktree's .git file and commondir to the shared .git", () => {
    const f = fixture();
    assert.equal(sharedGitDir(f.worktree), fs.realpathSync(path.join(f.main, ".git")));
  });

  it("resolves a relative gitdir path against the worktree's cwd", () => {
    const f = fixture();
    const wt = path.join(f.root, "rel-wt");
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, ".git"), "gitdir: ../main/.git/worktrees/wt\n");
    assert.equal(sharedGitDir(wt), fs.realpathSync(path.join(f.main, ".git")));
  });

  it("resolves a relative commondir (git's real layout writes ../..)", () => {
    const f = fixture();
    const wt = path.join(f.root, "rel-common");
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, ".git"), "gitdir: ../main/.git/worktrees/wt\n");
    fs.writeFileSync(path.join(f.main, ".git", "worktrees", "wt", "commondir"), "../..\n");
    assert.equal(sharedGitDir(wt), fs.realpathSync(path.join(f.main, ".git")));
  });

  it("returns undefined for a non-repo directory", () => {
    const f = fixture();
    assert.equal(sharedGitDir(f.subdir), undefined);
  });
});

describe("validateSubagentCwd", () => {
  it("accepts the parent's own cwd and subdirectories of it", () => {
    const f = fixture();
    assert.ok(validateSubagentCwd(f.main, f.main).ok);
    assert.ok(validateSubagentCwd(f.subdir, f.main).ok);
  });

  it("accepts a linked worktree of the parent's repo", () => {
    const f = fixture();
    assert.ok(validateSubagentCwd(f.worktree, f.main).ok);
  });

  it("accepts a worktree whose parent session is itself a worktree", () => {
    const f = fixture();
    assert.ok(validateSubagentCwd(f.worktree, f.worktree).ok);
  });

  it("rejects a worktree of a DIFFERENT repo (same parent dir, different .git)", () => {
    const f = fixture();
    const other = f.worktreeOf(f.sibling);
    assert.ok(!validateSubagentCwd(other, f.main).ok);
  });

  it("rejects a relative path, a file, a sibling repo, and a directory outside the parent", () => {
    const f = fixture();
    assert.ok(!validateSubagentCwd("docs", f.main).ok);
    assert.ok(!validateSubagentCwd(f.sibling, f.main).ok);
    assert.ok(!validateSubagentCwd(f.root, f.main).ok);
    const file = path.join(f.root, "file");
    fs.writeFileSync(file, "x");
    assert.ok(!validateSubagentCwd(file, f.main).ok);
  });
});

/** `fixture()` with the back-pointer `git worktree add` writes, and the main checkout saved as trusted. */
function trustFixture() {
  const f = fixture();
  const root = fs.realpathSync(f.root);
  const main = path.join(root, "main");
  const worktree = path.join(root, "wt-main");
  const gitdir = path.join(main, ".git", "worktrees", "wt");
  fs.writeFileSync(path.join(gitdir, "gitdir"), `${worktree}/.git\n`);
  return { ...f, root, main, worktree, gitdir, subdir: path.join(main, "docs"), trust: { [main]: true } };
}

describe("savedTrust", () => {
  it("takes the decision of the nearest directory, skipping null entries", () => {
    assert.equal(savedTrust({ "/a": true }, "/a/b/c"), true);
    assert.equal(savedTrust({ "/a": true, "/a/b": false }, "/a/b/c"), false);
    assert.equal(savedTrust({ "/a": false, "/a/b": null }, "/a/b"), false);
    assert.equal(savedTrust({ "/a/b": true }, "/a"), undefined);
  });
});

describe("readTrustStore", () => {
  it("reads no decisions from a missing file and rejects a malformed one", () => {
    const f = fixture();
    assert.deepEqual(readTrustStore(f.root), {});
    fs.writeFileSync(path.join(f.root, "trust.json"), '{"/a": "yes"}');
    assert.throws(() => readTrustStore(f.root), /invalid trust store/);
  });
});

describe("isTrustCheckout", () => {
  it("accepts the parent's checkout root and a registered worktree of it, not a nested directory", () => {
    const f = trustFixture();
    assert.ok(isTrustCheckout(f.main, f.main));
    assert.ok(isTrustCheckout(f.worktree, f.main));
    assert.ok(!isTrustCheckout(f.subdir, f.main), "a subdirectory");
    fs.mkdirSync(path.join(f.subdir, ".git"));
    assert.ok(!isTrustCheckout(f.subdir, f.main), "a nested clone");
    assert.ok(!isTrustCheckout(f.sibling, f.main), "another repository");
  });

  it("rejects a symlinked .git", () => {
    const f = trustFixture();
    const dotGit = path.join(f.worktree, ".git");
    fs.renameSync(dotGit, `${dotGit}-real`);
    fs.symlinkSync(`${dotGit}-real`, dotGit);
    assert.ok(!isTrustCheckout(f.worktree, f.main));
  });

  it("rejects a gitdir outside the shared worktrees directory", () => {
    const f = trustFixture();
    const forged = path.join(f.worktree, "forged", "worktrees", "wt");
    fs.mkdirSync(forged, { recursive: true });
    fs.writeFileSync(path.join(forged, "commondir"), `${f.main}/.git\n`);
    fs.writeFileSync(path.join(forged, "gitdir"), `${f.worktree}/.git\n`);
    fs.writeFileSync(path.join(f.worktree, ".git"), `gitdir: ${forged}\n`);
    assert.ok(!isTrustCheckout(f.worktree, f.main));
  });

  it("rejects a .git file borrowing another worktree's gitdir (back-pointer mismatch)", () => {
    const f = trustFixture();
    const forged = path.join(f.root, "forged");
    fs.mkdirSync(forged);
    fs.writeFileSync(path.join(forged, ".git"), `gitdir: ${f.gitdir}\n`);
    assert.ok(!isTrustCheckout(forged, f.main));
  });
});

describe("trustArgs", () => {
  it("trusts a subagent in the trusted parent's checkout or a worktree of it", () => {
    const f = trustFixture();
    assert.deepEqual(trustArgs(f.main, f.main, f.trust), ["--approve"]);
    assert.deepEqual(trustArgs(f.worktree, f.main, f.trust), ["--approve"]);
    assert.deepEqual(trustArgs(f.worktree, f.main, { [f.root]: true }), ["--approve"], "trust saved on a parent folder");
  });

  it("never overrides a declined trust, and passes nothing without a saved decision", () => {
    const f = trustFixture();
    assert.deepEqual(trustArgs(f.worktree, f.main, {}), []);
    assert.deepEqual(trustArgs(f.worktree, f.main, { [f.root]: true, [f.main]: false }), [], "the parent is declined");
    assert.deepEqual(trustArgs(f.worktree, f.main, { [f.main]: true, [f.worktree]: false }), [], "the worktree is declined");
  });

  it("passes nothing when the child tree has a .pi directory", () => {
    const f = trustFixture();
    fs.mkdirSync(path.join(f.worktree, ".pi"));
    assert.deepEqual(trustArgs(f.worktree, f.main, f.trust), []);
  });

  it("judges a `link/..` path by the directory it really names, not by its text", () => {
    const f = trustFixture();
    const link = path.join(f.worktree, "link");
    fs.symlinkSync(f.subdir, link);
    // not path.join, which would collapse the `..` here in the test
    const sneaky = `${link}/..`;
    assert.deepEqual(trustArgs(sneaky, f.main, f.trust), ["--approve"], "resolves to the main checkout");
    fs.mkdirSync(path.join(f.main, ".pi"));
    assert.deepEqual(trustArgs(sneaky, f.main, f.trust), []);
  });
});
