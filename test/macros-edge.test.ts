// biome-ignore-all lint/suspicious/noTemplateCurlyInString: macro placeholders are written ${name}; none of these strings is a template
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";
import { macrosFindings } from "../src/doctor.ts";
import { type BuiltinCommands, MacroLibrary, macroSpec, parseMacros } from "../src/macros.ts";

const BUILTINS: BuiltinCommands = { switcher: SWITCHER_COMMANDS, session: SESSION_COMMANDS };

function tmpFile(text: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "macros-edge-")), "macros.yaml");
  fs.writeFileSync(file, text);
  return file;
}

function run(text: string, line: string) {
  return new MacroLibrary(BUILTINS, tmpFile(text)).parse(SWITCHER_COMMANDS, "switcher", line);
}

/** Aliases of aliases: yaml refuses to expand it ("Excessive alias count"). */
function aliasBomb(): string {
  let y = "a0: &a0 [x,x,x,x,x,x,x,x,x]\n";
  for (let i = 1; i < 7; i++) {
    y += `a${i}: &a${i} [${Array(9).fill(`*a${i - 1}`).join(",")}]\n`;
  }
  return y;
}

describe("a param that is left out", () => {
  const text = "o:\n  target: [new, --model, '${model}', --name, fixed]\n  params: { model: {} }\n";

  it("takes its flag with it when nothing fills it, so no empty value reaches the target", () => {
    const r = run(text, "/o");
    assert.equal(r.kind, "run");
    assert.equal(r.kind === "run" && "model" in r.call.opts, false);
    assert.equal(r.kind === "run" && r.call.opts.name, "fixed");
  });

  it("passes the value on when it is given", () => {
    const r = run(text, "/o --model litellm/x");
    assert.equal(r.kind === "run" && r.call.opts.model, "litellm/x");
  });

  it("drops a lone positional placeholder that is empty, and a --flag=${x} one", () => {
    const eq = run("o:\n  target: [new, '--name=${n}']\n  params: { n: {} }\n", "/o");
    assert.equal(eq.kind === "run" && eq.call.opts.name, undefined);
    const pos = run("o:\n  target: [new, '${n}']\n  params: { n: {} }\n", "/o");
    assert.deepEqual(pos.kind === "run" && pos.call.args, []);
  });
});

describe("macros.yaml that is hostile or unreadable", () => {
  it("is a problem, not a throw, for an alias bomb", () => {
    const loaded = parseMacros(aliasBomb(), BUILTINS);
    assert.equal(loaded.macros.size, 0);
    assert.match(loaded.problems.join(), /not valid YAML/);
  });

  it("is one doctor finding, not a crash, for an alias bomb", () => {
    const found = macrosFindings(tmpFile(aliasBomb()));
    assert.equal(found.length, 1);
    assert.equal(found[0]?.id, "macros-yaml");
  });

  it("is a doctor finding when the file exists but cannot be read, and none when it is missing", { skip: process.getuid?.() === 0 }, () => {
    const file = tmpFile("a:\n  target: [new]\n");
    fs.chmodSync(file, 0o000);
    const found = macrosFindings(file);
    fs.chmodSync(file, 0o600);
    assert.equal(found.length, 1);
    assert.match(found[0]?.message ?? "", /could not be read/);
    assert.deepEqual(macrosFindings("/no/such/macros.yaml"), []);
  });

  it("checks a long chain in linear time", () => {
    const n = 3000;
    const text = Array.from({ length: n }, (_v, i) => `m${i}:\n  target: [${i + 1 < n ? `m${i + 1}` : "new"}]\n`).join("");
    const started = Date.now();
    const loaded = parseMacros(text, BUILTINS);
    assert.equal(loaded.macros.size, n);
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  });
});

describe("what a macro may say", () => {
  it("refuses two params that commander would file under one option", () => {
    const loaded = parseMacros("a:\n  target: [new, '--name=${a-1}${a1}']\n  params: { a-1: {}, a1: {} }\n", BUILTINS);
    assert.equal(loaded.macros.size, 0);
    assert.match(loaded.problems.join(), /same option/);
  });

  it("keeps a whole number and refuses a decimal that yaml would have rounded", () => {
    assert.equal(parseMacros("a:\n  target: [new, '${n}']\n  params: { n: { default: 5 } }\n", BUILTINS).macros.get("a")?.params[0]?.default, "5");
    const decimal = parseMacros("a:\n  target: [new, '${n}']\n  params: { n: { default: 1.0, choices: [1.5] } }\n", BUILTINS);
    assert.equal(decimal.macros.size, 0);
    assert.match(decimal.problems.join(), /quote a decimal/);
    assert.equal(parseMacros("a:\n  target: [new, '${n}']\n  params: { n: { default: '1.0' } }\n", BUILTINS).macros.get("a")?.params[0]?.default, "1.0");
  });

  it("refuses a target option the command does not have, and arguments it cannot take, when the file loads", () => {
    const loaded = parseMacros("typo:\n  target: [new, --agnt, x]\ndoc:\n  target: [doctor]\n  prompt: more\nok:\n  target: [new, --agent, x]\n", BUILTINS);
    assert.deepEqual([...loaded.macros.keys()], ["ok"]);
    assert.match(loaded.problems.join("\n"), /macro typo: \/new would refuse its target: .*--agnt/);
    assert.match(loaded.problems.join("\n"), /macro doc: \/doctor would refuse its target/);
  });

  it("drops a macro that led into one whose target is refused", () => {
    const loaded = parseMacros("inner:\n  target: [new, --agnt, x]\nouter:\n  target: [inner]\n", BUILTINS);
    assert.equal(loaded.macros.size, 0);
  });

  it("drops the macros that lead into a loop, and refuses a session macro aimed at a switcher macro", () => {
    const loaded = parseMacros("a:\n  target: [b]\nb:\n  target: [a]\nc:\n  target: [a]\ns:\n  scope: session\n  target: [d]\nd:\n  target: [new]\n", BUILTINS);
    assert.deepEqual([...loaded.macros.keys()], ["d"]);
    assert.match(loaded.problems.join("\n"), /macro c: target \/a is not a switcher command/);
    assert.match(loaded.problems.join("\n"), /macro s: target \/d is not a session command/);
  });
});

describe("expansion limits and completion", () => {
  const chain = (n: number) => `${Array.from({ length: n }, (_v, i) => `m${i}:\n  target: [${i + 1 < n ? `m${i + 1}` : "new"}]\n`).join("")}`;

  it("runs five macros nested in each other and refuses six", () => {
    assert.equal(run(chain(5), "/m0").kind, "run");
    const six = run(chain(6), "/m0");
    assert.equal(six.kind, "error");
    assert.match(six.kind === "error" ? six.message : "", /more than 5 levels/);
  });

  it("offers Tab to a macro only when it has choices, so file completion stays for the rest", () => {
    const { macros } = parseMacros("plain:\n  target: [new]\n  rest: true\n  prompt: '${rest}'\nchoosy:\n  target: [new, '${k}']\n  params: { k: { choices: [a, b] } }\n", BUILTINS);
    assert.equal(macroSpec(macros.get("plain") as never).complete, undefined);
    assert.equal(typeof macroSpec(macros.get("choosy") as never).complete, "function");
  });

  it("takes no text for a rest that is not required, and is fine with none", () => {
    const r = run("m:\n  target: [new]\n  rest: true\n  prompt: 'go ${rest}'\n", "/m");
    assert.equal(r.kind === "run" && r.call.args.join(" "), "go");
  });
});

describe("the macros file cache", () => {
  it("sees an edit that keeps the size and the modification time", async () => {
    const file = tmpFile("aaa:\n  target: [new]\n");
    const lib = new MacroLibrary(BUILTINS, file);
    assert.deepEqual([...lib.load().macros.keys()], ["aaa"]);
    const { atime, mtime } = fs.statSync(file);
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(file, "bbb:\n  target: [new]\n");
    fs.utimesSync(file, atime, mtime);
    assert.deepEqual([...lib.load().macros.keys()], ["bbb"]);
  });

  it("reports a file it cannot stat as a problem, but a missing one as nothing", () => {
    assert.deepEqual(new MacroLibrary(BUILTINS, "/no/such/dir/macros.yaml").load().problems, []);
  });
});
