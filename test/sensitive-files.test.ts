import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as os from "node:os";
import { hiddenFromSandbox, protectedPaths, touchesProtected } from "../src/daemon-permissions.ts";
import { OPEN, sensitiveFiles } from "../src/sensitive-files.ts";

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
