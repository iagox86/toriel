import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";
import { MacroLibrary, parseMacros } from "../src/macros.ts";
import { RESOURCES } from "../src/resources.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const text = fs.readFileSync(path.join(root, "pi", "skills", "write-a-macro", "SKILL.md"), "utf8");
const BUILTINS = { switcher: SWITCHER_COMMANDS, session: SESSION_COMMANDS };

const blocks = [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1] as string);

function library(): MacroLibrary {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-a-macro-"));
  const file = path.join(dir, "macros.yaml");
  fs.writeFileSync(file, blocks.join("\n"));
  return new MacroLibrary(BUILTINS, file);
}

describe("the write-a-macro skill (ticket 406)", () => {
  it("is shipped to every toriel-hosted session, with a name and description for pi's skill index", () => {
    assert.ok(RESOURCES.some((r) => r.kind === "skill" && r.path === "skills/write-a-macro"));
    assert.match(text, /^---\nname: write-a-macro\ndescription: .+\n---\n/);
  });

  it("gives example macros that all load with no problem", () => {
    assert.ok(blocks.length >= 2);
    for (const block of blocks) {
      const { macros, problems } = parseMacros(block, BUILTINS);
      assert.deepEqual(problems, [], block);
      assert.ok(macros.size >= 1);
    }
  });

  it("expands the switcher example into the /new its text says", () => {
    const r = library().parse(SWITCHER_COMMANDS, "switcher", "/review --focus security the auth flow");
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.equal(r.spec.name, "new");
      assert.equal(r.call.opts.agent, "code-review");
      assert.equal(r.call.opts.name, "review: security");
      assert.match(r.call.args.join(" "), /the auth flow/);
    }
  });

  it("expands the session example into the /in its text says", () => {
    const r = library().parse(SESSION_COMMANDS, "session", "/nudge --delay 30m check the build");
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.equal(r.spec.name, "in");
      assert.deepEqual(r.call.args.slice(0, 1), ["30m"]);
      assert.match(r.call.args.join(" "), /check the build/);
    }
  });

  it("mentions every key and place a macro author needs", () => {
    for (const word of ["description", "scope", "target", "params", "rest", "prompt", "help", "default", "choices", "required", "TORIEL_MACROS", "/macros", "toriel doctor"]) {
      assert.ok(text.includes(word), `the skill does not mention ${word}`);
    }
  });
});
