import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as os from "node:os";
import { hiddenFromSandbox, protectedPaths, touchesProtected } from "../src/daemon-permissions.ts";
import { homeDotfiles, OPEN, sensitiveFiles } from "../src/sensitive-files.ts";

describe("toriel's sensitive files (ticket 376)", () => {
  it("classifies every file constant in config.ts: protected or hidden, or open with a reason", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "config.ts"), "utf8");
    const constants = [...src.matchAll(/^export const ([A-Z_]+(?:_FILE|_DIR)|SOCK|LOG|KEY_LOG) =/gm)].map((m) => m[1]);
    const classified = new Set([...sensitiveFiles({ ...process.env, TORIEL_AGENTS_DIR: "/x" }).map((f) => f.name), ...Object.keys(OPEN)]);
    const missing = constants.filter((c) => !classified.has(c) && !(c === "KEY_LOG"));
    assert.deepEqual(missing, [], "add each to sensitiveFiles() or OPEN in src/sensitive-files.ts, and to docs/permissions.md \"Sensitive files\"");
    assert.ok(constants.length > 20, "the pattern still finds config.ts's constants");
  });

  it("protects the settings and agent profiles, the socket and the state that steers later sessions, and hides pi's keys and the prompt history from the sandbox", () => {
    const prot = protectedPaths();
    for (const name of ["config dir", "SOCK", "SCHEDULES_FILE", "PUBLISHED_FILE", "SESSION_AGENTS_FILE", "LINEAGE_FILE", "pi auth"]) {
      const f = sensitiveFiles().find((x) => x.name === name);
      assert.ok(f?.path !== undefined && prot.includes(f.path), name);
    }
    const hidden = hiddenFromSandbox();
    for (const name of ["PERMISSIONS_FILE", "presets", "pi auth", "pi models", "HISTORY_FILE"]) {
      const f = sensitiveFiles().find((x) => x.name === name);
      assert.ok(f?.path !== undefined && hidden.includes(f.path), name);
    }
    for (const f of sensitiveFiles()) {
      assert.ok(f.protect || f.hide, `${f.name} is in the table but gets no protection`);
      assert.ok(f.why.length > 0);
    }
  });

  describe("every dot-entry of the home (ticket 400)", () => {
    function fakeHome(): string {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-home-"));
      fs.mkdirSync(path.join(home, ".cache"));
      fs.mkdirSync(path.join(home, ".npm"));
      fs.mkdirSync(path.join(home, ".foo"));
      fs.writeFileSync(path.join(home, ".npmrc"), "token");
      fs.mkdirSync(path.join(home, "stuff", "dotfiles"), { recursive: true });
      fs.writeFileSync(path.join(home, "stuff", "dotfiles", "zshrc"), "alias");
      fs.symlinkSync(path.join(home, "stuff", "dotfiles", "zshrc"), path.join(home, ".zshrc"));
      fs.symlinkSync(home, path.join(home, ".self"));
      fs.mkdirSync(path.join(home, "code"));
      return fs.realpathSync(home);
    }

    it("protects whatever is dotted under the home, except the caches sessions write, and the named key directories even when absent", () => {
      const home = fakeHome();
      const paths = homeDotfiles(home).flatMap((f) => (f.path === undefined ? [] : [f.path]));
      for (const p of [".foo", ".npmrc", ".zshrc", ".ssh", ".aws", ".gnupg", ".config", ".zshenv", ".profile", ".git-credentials"]) {
        assert.ok(paths.includes(path.join(home, p)), p);
      }
      for (const p of [".cache", ".npm", "code", "stuff"]) {
        assert.ok(!paths.includes(path.join(home, p)), `${p} stays open`);
      }
    });

    it("leaves out a link target too short to name safely (/tmp, /usr) and a link to a home that is itself reached through a link", () => {
      const home = fakeHome();
      fs.symlinkSync(os.tmpdir(), path.join(home, ".short"));
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-via-"));
      fs.mkdirSync(path.join(base, "real", "me"), { recursive: true });
      fs.symlinkSync(path.join(base, "real"), path.join(base, "link"));
      const viaLink = path.join(base, "link", "me");
      fs.symlinkSync(path.join(base, "real", "me"), path.join(viaLink, ".home-again"));
      const names = (h: string) => homeDotfiles(h).map((f) => f.name);
      assert.ok(!names(home).includes("~/.short (target)"), "a one-segment target would match every ask that mentions it");
      assert.ok(names(home).includes("~/.short"), "the dot-entry itself is still protected");
      assert.ok(!names(viaLink).includes("~/.home-again (target)"), "a link back to the home, spelled the other way, is not a target");
    });

    it("protects where a dangling dot-entry link names its target, so a write through the link is writing the dot-entry", () => {
      const home = fakeHome();
      fs.symlinkSync(path.join(home, "stuff", "dotfiles", "bashrc"), path.join(home, ".bashrc")); // no such file yet
      fs.symlinkSync("/nonexistent-broken/y", path.join(home, ".broken")); // dangling, but short enough to stay nameless
      fs.symlinkSync("/tmp/link-me-nowhere", path.join(home, ".away")); // dangling, one segment short
      const paths = homeDotfiles(home).flatMap((f) => (f.path === undefined ? [] : [f.path]));
      const names = homeDotfiles(home).map((f) => f.name);
      assert.ok(paths.includes(path.join(home, "stuff", "dotfiles", "bashrc")), "the target a dangling startup link names");
      assert.ok(!names.includes("~/.broken (target)"), "a short dangling target is not named as a target");
      assert.ok(!names.includes("~/.away (target)"), "a one-segment dangling target is not named as a target");
    });

    it("also protects where a dot-entry links to, so writing the real file is writing the dot-entry, but never a link to the home itself", () => {
      const home = fakeHome();
      const paths = homeDotfiles(home).flatMap((f) => (f.path === undefined ? [] : [f.path]));
      assert.ok(paths.includes(path.join(home, "stuff", "dotfiles", "zshrc")));
      assert.ok(!paths.includes(home), "a link to the home would protect everything");
      assert.equal(touchesProtected(`write ${path.join(home, "stuff", "dotfiles", "zshrc")}`, paths), true);
      assert.equal(touchesProtected(`write ${path.join(home, "code", "toriel", "a.ts")}`, paths), false);
    });
  });

  it("protects the places keys live, so no grant, however wide, answers an ask about them (ticket 400)", () => {
    const home = os.homedir();
    for (const dir of [".ssh", ".aws", ".gnupg", ".config"]) {
      assert.ok(protectedPaths().includes(path.join(home, dir)), dir);
      assert.equal(touchesProtected(`Permission Required: write ${path.join(home, dir, "x", "file")}`), true, `an ask naming a file in ~/${dir}`);
      assert.equal(touchesProtected(`write ~/${dir}/x/file`), true, `the ~ spelling of ${dir}`);
    }
    assert.equal(touchesProtected(`write ${path.join(home, "code", "toriel", "src", "a.ts")}`), false, "a project directory stays grantable");
    for (const f of sensitiveFiles()) {
      assert.ok(f.protect || f.hide, `${f.name} is in the table but gets no protection`);
      assert.ok(f.why.length > 0);
    }
  });
});
