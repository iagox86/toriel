import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { parseCommandLine } from "../src/cli.ts";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";
import { type BuiltinCommands, MacroLibrary, macroListing, MAX_MACRO_DEPTH, macroSpec, parseMacros } from "../src/macros.ts";

const BUILTINS: BuiltinCommands = { switcher: SWITCHER_COMMANDS, session: SESSION_COMMANDS };

const REVIEW = `
review:
  description: spawn a fussy review agent
  target: [new, --agent, code-review, --name, "review: \${focus}"]
  params:
    focus: { help: what to concentrate on, default: general, choices: [security, perf, general] }
  rest: { help: the review request, required: true }
  prompt: |
    You're a review agent. Focus: \${focus}. Costs $5 ($$5 is literal) and $HOME stays.
    The request is: \${rest}
`;

/** A library over a macros.yaml with `text`, in a temp dir. */
function library(text: string): { lib: MacroLibrary; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "macros-"));
  const file = path.join(dir, "macros.yaml");
  fs.writeFileSync(file, text);
  return { lib: new MacroLibrary(BUILTINS, file), file };
}

function run(text: string, line: string) {
  return library(text).lib.parse(SWITCHER_COMMANDS, "switcher", line);
}

describe("macros.yaml loading", () => {
  it("loads a macro with params, a catch-all and a prompt, with no problems", () => {
    const { macros, problems } = parseMacros(REVIEW, BUILTINS);
    assert.deepEqual(problems, []);
    const m = macros.get("review");
    assert.equal(m?.scope, "switcher");
    assert.deepEqual(m?.params.map((p) => p.name), ["focus"]);
    assert.equal(m?.rest?.required, true);
  });

  it("treats a missing file and an empty file as no macros and no problems", () => {
    assert.deepEqual(new MacroLibrary(BUILTINS, "/no/such/macros.yaml").load().problems, []);
    assert.equal(parseMacros("", BUILTINS).macros.size, 0);
  });

  it("reports broken YAML and a non-mapping file instead of throwing", () => {
    assert.match(parseMacros("a: [", BUILTINS).problems[0] ?? "", /not valid YAML/);
    assert.match(parseMacros("- a", BUILTINS).problems[0] ?? "", /mapping/);
  });

  it("leaves out only the broken macro and says why, so the others still load", () => {
    const text = `${REVIEW}\nbad-typo:\n  target: [new]\n  promt: hi\nfine:\n  target: [new]\n  prompt: hello\n`;
    const { macros, problems } = parseMacros(text, BUILTINS);
    assert.deepEqual([...macros.keys()].sort(), ["fine", "review"]);
    assert.match(problems.join("\n"), /bad-typo: unknown key promt/);
  });

  it("refuses a name toriel already uses, in that box only", () => {
    const { macros, problems } = parseMacros("new:\n  target: [init]\ninfo:\n  target: [init]\n", BUILTINS);
    // /new is a switcher command and /info a session one: each is free in the other box
    assert.deepEqual([...macros.keys()], ["info"]);
    assert.match(problems.join("\n"), /\/new is one of toriel's own switcher commands/);
  });

  it("refuses a bad name, a bad scope and a target that is not a command", () => {
    const { macros, problems } = parseMacros("Bad_Name:\n  target: [new]\nodd:\n  scope: nowhere\n  target: [new]\nlost:\n  target: [nothing-like-it]\n", BUILTINS);
    assert.equal(macros.size, 0);
    const all = problems.join("\n");
    assert.match(all, /name must be lowercase/);
    assert.match(all, /scope must be switcher or session/);
    assert.match(all, /target \/nothing-like-it is not a switcher command/);
  });

  it("catches a placeholder no param declares, and a param nothing uses", () => {
    const typo = parseMacros(`a:\n  target: [new]\n  params: { focus: {} }\n  prompt: 'x \${focsu}'\n`, BUILTINS);
    assert.match(typo.problems.join("\n"), /\$\{focsu\} is not a declared param/);
    const idle = parseMacros("a:\n  target: [new]\n  params: { focus: {} }\n  prompt: x\n", BUILTINS);
    assert.match(idle.problems.join("\n"), /param focus is declared but no \$\{focus\} uses it/);
    const noRest = parseMacros(`a:\n  target: [new]\n  prompt: 'x \${rest}'\n`, BUILTINS);
    assert.match(noRest.problems.join("\n"), /declare rest:/);
  });

  it("refuses macros that expand into each other, and the ones that lead into them", () => {
    const { macros, problems } = parseMacros("a:\n  target: [b]\nb:\n  target: [a]\nc:\n  target: [a]\nd:\n  target: [new]\n", BUILTINS);
    assert.deepEqual([...macros.keys()], ["d"]);
    assert.match(problems.join("\n"), /forever: a -> b -> a|forever: b -> a -> b/);
  });

  it("rejects a required param that also has a default, and a default outside the choices", () => {
    assert.match(parseMacros(`a:\n  target: [new, '\${p}']\n  params: { p: { required: true, default: x } }\n`, BUILTINS).problems.join(), /both required and have a default/);
    assert.match(parseMacros(`a:\n  target: [new, '\${p}']\n  params: { p: { default: z, choices: [x, y] } }\n`, BUILTINS).problems.join(), /not one of the choices/);
  });

  it("refuses a macro whose prompt lands together with leftover target free text, and drops it", () => {
    const { macros, problems } = parseMacros("spill:\n  target: [new, --goal, Complete the work, review it, merge]\n  prompt: Start working\n", BUILTINS);
    assert.equal(macros.size, 0);
    assert.match(problems.join("\n"), /macro spill: \/new reads 2 of its target's item\(s\) as free text/);
    assert.match(problems.join("\n"), /write it as one quoted item/);
  });

  it("refuses the spill also when rest is declared, since rest only feeds its placeholder", () => {
    const { macros, problems } = parseMacros("spill:\n  target: [new, --goal, Complete the work, review it]\n  rest: true\n  prompt: Start \${rest}\n", BUILTINS);
    assert.equal(macros.size, 0);
    assert.match(problems.join("\n"), /\/new reads 1 of its target's item\(s\) as free text/);
  });

  it("keeps prompt macros whose target items are real arguments: the goal action, a loop gap, an every interval", () => {
    const legal = parseMacros(
      "setgoal:\n  scope: session\n  target: [goal, set]\n  prompt: fix the flaky build\n" +
        "loopfive:\n  scope: session\n  target: [loop, 5m]\n  prompt: check the gate\n" +
        "nightly:\n  scope: session\n  target: [every, weekday, 9am]\n  prompt: summarize the board\n",
      BUILTINS,
    );
    assert.deepEqual(legal.problems, []);
    assert.equal(legal.macros.size, 3);
  });

  it("refuses leftover items that spill into a sibling macro's rest", () => {
    const { macros, problems } = parseMacros(
      "inner:\n  target: [new, --name, scratch]\n  rest: true\n  prompt: \"Forward: \${rest}\"\nouter:\n  target: [inner, hello, there]\n  prompt: go\n",
      BUILTINS,
    );
    assert.deepEqual([...macros.keys()], ["inner"]);
    assert.match(problems.join("\n"), /macro outer: \/inner reads 2 of its target's item\(s\) as free text/);
  });

  it("reports one problem when the target itself refuses the macro's items", () => {
    const { problems } = parseMacros("thinkhigh:\n  scope: session\n  target: [think, high]\n  prompt: hi\n", BUILTINS);
    assert.equal(problems.length, 1);
    assert.match(problems.join("\n"), /too many arguments/);
  });

  it("keeps leftover free text legal with no prompt, including behind a literal --", () => {
    const noPrompt = parseMacros("a:\n  target: [new, --name, x, run, the, tests]\nb:\n  target: [new, --, -v]\n", BUILTINS);
    assert.deepEqual(noPrompt.problems, []);
    assert.equal(noPrompt.macros.size, 2);
  });

  it("refuses a literal -- prompt and the macro's prompt in one macro, since the two end up in one text", () => {
    const { macros, problems } = parseMacros("b:\n  target: [new, --, -v]\n  prompt: hi\n", BUILTINS);
    assert.equal(macros.size, 0);
    assert.match(problems.join("\n"), /free text/);
  });

  it("keeps a rest-filled target item and a rest-filled flag pair: the empty stand-in drops them", () => {
    const legal = parseMacros(
      "restnew:\n  target: [new, '\${rest}']\n  rest: true\n  prompt: Send \${rest}\n" +
        "restgoal:\n  target: [new, --goal, '\${rest}']\n  rest: true\n  prompt: Send \${rest}\n",
      BUILTINS,
    );
    assert.deepEqual(legal.problems, []);
    assert.equal(legal.macros.size, 2);
  });

  it("refuses leftovers past /goal's first word, /fork's and /watch's path", () => {
    const refused = parseMacros(
      "goalspill:\n  scope: session\n  target: [goal, 'Complete the work', review it]\n  prompt: set it\n" +
        "forkspill:\n  scope: session\n  target: [fork, -n, x, extra]\n  prompt: go\n" +
        "watchspill:\n  scope: session\n  target: [watch, logs, errors]\n  prompt: tell me\n",
      BUILTINS,
    );
    assert.equal(refused.macros.size, 0);
    const all = refused.problems.join("\n");
    assert.match(all, /macro goalspill: \/goal reads 1 of its target's item\(s\)/);
    assert.match(all, /forkspill: \/fork reads 1 of its target's item\(s\)/);
    assert.match(all, /watchspill: \/watch reads 1 of its target's item\(s\)/);
  });

  it("treats an empty or whitespace-only prompt as no prompt for the leftover check", () => {
    for (const prompt of ['""', '"   "']) {
      const { macros, problems } = parseMacros(`a:\n  target: [new, --goal, Complete the work, review it]\n  prompt: ${prompt}\n`, BUILTINS);
      assert.deepEqual(problems, [], prompt);
      assert.equal(macros.size, 1, prompt);
    }
  });

  it("reads the file again only when it changes", () => {
    const { lib, file } = library("a:\n  target: [new]\n");
    assert.deepEqual([...lib.load().macros.keys()], ["a"]);
    assert.equal(lib.load(), lib.load(), "an unchanged file is served from the cache");
    fs.writeFileSync(file, "a:\n  target: [new]\nb:\n  target: [new]\n");
    assert.deepEqual([...lib.load().macros.keys()], ["a", "b"]);
  });
});

describe("running a macro", () => {
  it("spawns like /new with the macro's options and the filled-in prompt", () => {
    const r = run(REVIEW, '/review --focus security "check the auth flow"');
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.equal(r.spec.name, "new");
      assert.equal(r.call.opts.agent, "code-review");
      assert.equal(r.call.opts.name, "review: security");
      assert.equal(r.call.args.join(" "), "You're a review agent. Focus: security. Costs $5 ($5 is literal) and $HOME stays.\nThe request is: check the auth flow");
      assert.equal(r.call.typed, '/review --focus security "check the auth flow"');
    }
  });

  it("uses a param's default when its flag is left out", () => {
    const r = run(REVIEW, "/review look at the cache");
    assert.equal(r.kind === "run" && r.call.opts.name, "review: general");
  });

  it("keeps free text that starts with a dash from becoming an option of the target", () => {
    const r = run(REVIEW, "/review -- -C /etc is what I want checked");
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.equal(r.call.opts.cwd, undefined);
      assert.match(r.call.args.join(" "), /The request is: -C \/etc is what I want checked$/);
    }
  });

  it("refuses a param value that would turn into an option of the target", () => {
    const text = `m:\n  target: [new, --agent, '\${who}']\n  params: { who: {} }\n`;
    const r = run(text, "/m --who --permissions");
    assert.equal(r.kind, "error");
    assert.match(r.kind === "error" ? r.message : "", /would be read as an option of \/new/);
  });

  it("is a usage error, naming the macro, when a required argument or a choice is wrong", () => {
    const missing = run(REVIEW, "/review --focus perf");
    assert.equal(missing.kind, "error");
    assert.equal(missing.kind === "error" && missing.spec.name, "review");
    assert.match(missing.kind === "error" ? missing.message : "", /rest/);
    assert.equal(run(REVIEW, "/review --focus nonsense x").kind, "error");
    assert.equal(run(REVIEW, "/review --nope x").kind, "error");
  });

  it("refuses extra text for a macro that declares no rest", () => {
    assert.equal(run("m:\n  target: [new]\n  prompt: hi\n", "/m and then more").kind, "error");
  });

  it("keeps a comma value inside its option when the macro writes it as one quoted item", () => {
    const r = run("spill:\n  target: [new, --goal, \"Complete the work, review it\"]\n  prompt: Start working\n", "/spill");
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.equal(r.call.opts.goal, "Complete the work, review it");
      assert.deepEqual(r.call.args, ["Start working"]);
    }
  });

  it("shows what it runs under --help", () => {
    const r = run(REVIEW, "/review --help");
    assert.equal(r.kind, "help");
    assert.match(r.kind === "help" ? r.text : "", /It runs: \/new --agent code-review --name "review: \$\{focus\}"/);
    assert.match(r.kind === "help" ? r.text : "", /--focus <value>/);
  });

  it("leaves built-in commands and unknown names to the usual parse, and carries no typed line for them", () => {
    const { lib } = library(REVIEW);
    const builtin = lib.parse(SWITCHER_COMMANDS, "switcher", "/new -n x hello");
    assert.equal(builtin.kind === "run" && builtin.call.typed, undefined);
    assert.equal(lib.parse(SWITCHER_COMMANDS, "switcher", "/nothing").kind, "unknown");
    assert.equal(lib.parse(SESSION_COMMANDS, "session", "/review x").kind, "unknown", "a switcher macro is not a session command");
  });

  it("expands a macro through another macro, the outer prompt becoming the inner free text", () => {
    const text = `${REVIEW}\nsec:\n  target: [review, --focus, security]\n  rest: true\n  prompt: 'SEC: \${rest}'\n`;
    const r = run(text, "/sec the login page");
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.equal(r.call.opts.name, "review: security");
      assert.match(r.call.args.join(" "), /The request is: SEC: the login page$/);
      assert.equal(r.call.typed, "/sec the login page");
    }
  });

  it("stops a chain of macros longer than the depth cap", () => {
    const names = Array.from({ length: MAX_MACRO_DEPTH + 2 }, (_v, i) => `m${i}`);
    const text = names.map((n, i) => `${n}:\n  target: [${names[i + 1] ?? "new"}]\n`).join("");
    const r = run(text, "/m0");
    assert.equal(r.kind, "error");
    assert.match(r.kind === "error" ? r.message : "", /more than 5 levels/);
  });

  it("runs a session macro against session commands", () => {
    const { lib } = library(`later:\n  scope: session\n  target: [in, 10m]\n  rest: { required: true }\n  prompt: '\${rest}'\n`);
    const r = lib.parse(SESSION_COMMANDS, "session", "/later check the build");
    assert.equal(r.kind, "run");
    assert.equal(r.kind === "run" && r.spec.name, "in");
    assert.equal(lib.parse(SWITCHER_COMMANDS, "switcher", "/later x").kind, "unknown");
  });
});

describe("macro completion and listing", () => {
  it("completes a param's choices after its flag", async () => {
    const { macros } = parseMacros(REVIEW, BUILTINS);
    const spec = macroSpec(macros.get("review") as never);
    const got = await spec.complete?.("--focus s", {} as never);
    assert.deepEqual(got, ["--focus security"]);
    assert.deepEqual(await spec.complete?.("--focus security look", {} as never), [], "past the flags the text is the prompt");
  });

  it("is a command like any other to parseCommandLine", () => {
    const { macros } = parseMacros(REVIEW, BUILTINS);
    const r = parseCommandLine([macroSpec(macros.get("review") as never)], "/review x");
    assert.equal(r.kind, "run");
  });

  it("lists macros with what they run, and the problems after them", () => {
    const loaded = parseMacros(`${REVIEW}\nbroken:\n  target: [nowhere]\n`, BUILTINS);
    const text = macroListing(loaded, "/x/macros.yaml");
    assert.match(text, /\/review \[options\] <rest\.\.\.>/);
    assert.match(text, /switcher \| runs \/new --agent code-review .* \+ prompt/);
    assert.match(text, /Problems \(\/x\/macros\.yaml\):\n {2}macro broken: target \/nowhere/);
    assert.match(macroListing({ macros: new Map(), problems: [] }, "/x/macros.yaml"), /^No macros/);
  });
});
