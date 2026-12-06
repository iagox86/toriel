// biome-ignore-all lint/suspicious/noTemplateCurlyInString: macro placeholders are written ${name}; none of these strings is a template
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

const reviewBlock = blocks.find((b) => b.startsWith("review:"));

// a MacroLibrary over a macros.yaml holding `content`
function libraryFor(content: string): MacroLibrary {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-a-macro-"));
  const file = path.join(dir, "macros.yaml");
  fs.writeFileSync(file, content);
  return new MacroLibrary(BUILTINS, file);
}

// The loader behaviors the skill describes (nesting depth, $$ and $HOME, dash values, loop refusal, --help) are tested in test/macros.test.ts; this file pins the skill's own text: its examples and its Mistakes table.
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
    const r = libraryFor(blocks.join("\n")).parse(SWITCHER_COMMANDS, "switcher", "/review --focus security the auth flow");
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.equal(r.spec.name, "new");
      assert.equal(r.call.opts.agent, "code-review");
      assert.equal(r.call.opts.name, "review: security");
      assert.match(r.call.args.join(" "), /the auth flow/);
    }
  });

  it("expands the session example into the /in its text says", () => {
    const r = libraryFor(blocks.join("\n")).parse(SESSION_COMMANDS, "session", "/nudge --delay 30m check the build");
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.equal(r.spec.name, "in");
      assert.deepEqual(r.call.args.slice(0, 1), ["30m"]);
      assert.match(r.call.args.join(" "), /check the build/);
    }
  });

  it("fills the switcher example's prompt in", () => {
    assert.ok(reviewBlock);
    const r = libraryFor(reviewBlock).parse(SWITCHER_COMMANDS, "switcher", "/review --focus security the auth flow");
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.match(r.call.args.join(" "), /Focus: security\./);
      assert.match(r.call.args.join(" "), /The review request is: the auth flow/);
    }
  });

  it("leaves out an omitted option in both spellings the skill gives", () => {
    for (const target of ["[new, --model, \"${model}\"]", "[new, \"--model=${model}\"]"]) {
      const r = libraryFor(`m:\n  target: ${target}\n  params:\n    model: {}\n`).parse(SWITCHER_COMMANDS, "switcher", "/m");
      assert.equal(r.kind, "run", target);
      if (r.kind === "run") {
        assert.equal(r.call.opts.model, undefined, target);
      }
    }
  });

  it("keeps a name that is only a clash in the other box", () => {
    const { macros, problems } = parseMacros("in:\n  target: [new]\n", BUILTINS);
    assert.deepEqual(problems, []);
    assert.equal(macros.size, 1);
  });

  it("refuses the mistakes the skill lists", () => {
    const bad = {
      "a flag and its placeholder in one string": "m:\n  target: [new, \"--model ${model}\"]\n  params:\n    model: {}\n",
      "a session command without scope: session": "m:\n  target: [in, 10m, hi]\n",
      "a built-in name": "new:\n  target: [init]\n",
      "a built-in name in its own box": "in:\n  scope: session\n  target: [model]\n",
      "a param nothing uses": "m:\n  target: [new]\n  params:\n    focus: {}\n",
      "a bare decimal": "m:\n  target: [new, --name, 1.0]\n",
      "a default outside the choices": "m:\n  target: [new, --name, \"${p}\"]\n  params:\n    p: { default: z, choices: [a, b] }\n",
    };
    for (const [what, text] of Object.entries(bad)) {
      const { macros, problems } = parseMacros(text, BUILTINS);
      assert.equal(problems.length, 1, `${what}: ${problems.join("; ")}`);
      assert.equal(macros.size, 0, what);
    }
  });

  it("loses every macro to a YAML syntax error, as the skill warns", () => {
    const cases = [
      "ok:\n  target: [new]\nbad:\n  description: spawn: a thing\n  target: [new]\n",
      "ok:\n  target: [new]\nbad:\n  target: [new, --name, ${x}]\n  params:\n    x: {}\n",
    ];
    for (const text of cases) {
      const { macros, problems } = parseMacros(text, BUILTINS);
      assert.equal(macros.size, 0, text);
      assert.ok(problems.length >= 1, text);
    }
  });
});
