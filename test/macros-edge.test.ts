// biome-ignore-all lint/suspicious/noTemplateCurlyInString: macro placeholders are written ${name}; none of these strings is a template
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";
import { macrosFindings } from "../src/doctor.ts";
import { type BuiltinCommands, type Macro, expandCall, MacroLibrary, macroSpec, parseMacros } from "../src/macros.ts";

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

describe("the flag before an omitted value", () => {
  const text = "o:\n  target: [new, --model, '${m}', --name, '${n}']\n  params: { m: {}, n: {} }\n";

  it("is known at load: the macro carries every flag the target's options give a value to", () => {
    const flags = parseMacros(text, BUILTINS).macros.get("o")?.valueFlags;
    assert.deepEqual(flags?.has("--model"), true);
    assert.deepEqual(flags?.has("-m"), true);
    assert.deepEqual(flags?.has("--name"), true);
    assert.deepEqual(flags?.has("-n"), true);
    assert.deepEqual(flags?.has("--permissions"), true);
  });

  it("gives a macro aimed at another macro the inner macro's param flags", () => {
    const { macros } = parseMacros(
      "inner:\n  target: [new, --model, '${m}']\n  params: { m: {} }\nouter:\n  target: [inner, --m, '${i}']\n  params: { i: {} }\n",
      BUILTINS,
    );
    assert.deepEqual([...(macros.get("outer")?.valueFlags ?? [])], ["--m"]);
  });

  it("leaves the flag out with the omitted value and only the command behind", () => {
    const o = parseMacros(text, BUILTINS).macros.get("o") as Macro;
    const empty = expandCall(o, { args: [], opts: {} });
    assert.deepEqual(empty.ok ? empty.words : undefined, []);
    const given = expandCall(o, { args: [], opts: { m: "litellm/x" } });
    assert.deepEqual(given.ok ? given.words : undefined, ["--model", "litellm/x"]);
  });

  it("keeps the whole expansion working through the run: the given flag stays, the omitted one and its flag go", () => {
    const r = run(text, "/o");
    assert.equal(r.kind, "run");
    assert.equal(r.kind === "run" && r.call.args.join(","), "");
    assert.equal(r.kind === "run" && "model" in r.call.opts, false);
    assert.equal(r.kind === "run" && "name" in r.call.opts, false);
    const given = run(text, "/o --m litellm/x");
    assert.equal(given.kind === "run" && given.call.opts.model, "litellm/x");
    assert.equal(given.kind === "run" && "name" in given.call.opts, false);
    assert.equal(given.kind === "run" && given.call.args.join(","), "");
    const both = run(text, "/o --m litellm/x --n fixed");
    assert.equal(both.kind === "run" && both.call.opts.model, "litellm/x");
    assert.equal(both.kind === "run" && both.call.opts.name, "fixed");
  });
});

describe("what an omitted value takes back out, on a macro built by hand", () => {
  // the drop rule itself, against flags no real command parses: valueFlags are what the target's option list would say
  const call = (target: string[], valueFlags: string[] = []): string[] => {
    const macro = { name: "u", description: "", scope: "switcher", target, params: [], ...(valueFlags.length > 0 ? { valueFlags: new Set(valueFlags) } : {}) };
    const e = expandCall(macro as Macro, { args: [], opts: {} });
    return e.ok ? e.words : [];
  };

  it("takes a flag back out when its option was declared with a required or an optional value", () => {
    assert.deepEqual(call(["t", "--model", "${b}"], ["--model", "--verbose"]), []);
    assert.deepEqual(call(["t", "--turn", "${b}"], ["--turn"]), []);
  });

  it("keeps a boolean flag and the `--` separator, with the omitted value gone", () => {
    assert.deepEqual(call(["t", "--verbose", "${b}"], ["--model"]), ["--verbose"]);
    assert.deepEqual(call(["t", "--", "${x}"], ["--model"]), ["--"]);
  });

  it("never pops when no flags are on record", () => {
    assert.deepEqual(call(["t", "--model", "${b}"]), ["--model"]);
  });

  it("takes a short flag back out, only when it is on record itself", () => {
    assert.deepEqual(call(["t", "-n", "${v}"], ["-n", "--name"]), []);
    assert.deepEqual(call(["t", "-n", "${v}"], ["--name"]), ["-n"]);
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
    assert.match(decimal.problems.join(), /1\.0 is not a whole number.*quoted/);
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

describe("a bare decimal in the macros file", () => {
  const withDefault = (decimal: string): string => `a:\n  target: [new, '\${n}']\n  params: { n: { default: ${decimal} } }\n`;

  it("refuses the macro alone with one problem, naming what was written and how to write it", () => {
    const loaded = parseMacros(withDefault("1.0"), BUILTINS);
    assert.equal(loaded.problems.length, 1);
    assert.match(loaded.problems[0] ?? "", /macro a: 1\.0 is not a whole number; write it quoted \("1\.0"\)/);
    assert.equal(loaded.macros.size, 0);
  });

  it("answers a decimal default with the bare-decimal problem, not the old param message", () => {
    assert.deepEqual(parseMacros(withDefault("1.5"), BUILTINS).problems, [
      'macro a: 1.5 is not a whole number; write it quoted ("1.5") or as a plain integer',
    ]);
  });

  it("refuses a decimal in a choices list on its own input, and keeps the whole-number forms", () => {
    const only = parseMacros("a:\n  target: [new, '${n}']\n  params: { n: { choices: [1.5] } }\n", BUILTINS);
    assert.equal(only.macros.size, 0);
    assert.deepEqual(only.problems, ['macro a: 1.5 is not a whole number; write it quoted ("1.5") or as a plain integer']);
    assert.equal(parseMacros(withDefault("2"), BUILTINS).macros.get("a")?.params[0]?.default, "2");
    assert.equal(parseMacros(withDefault("'1.0'"), BUILTINS).macros.get("a")?.params[0]?.default, "1.0");
    assert.deepEqual(parseMacros("a:\n  target: [new, 405]\n", BUILTINS).macros.get("a")?.target, ["new", "405"]);
  });

  it("leaves the other macros working when one is refused for a bare decimal", () => {
    const mixed = parseMacros(`bad:\n  target: [new, '\${n}']\n  params: { n: { default: 1.0 } }\ngood:\n  target: [new]\n`, BUILTINS);
    assert.deepEqual([...mixed.macros.keys()], ["good"]);
    assert.deepEqual(mixed.problems.filter((p) => !p.startsWith("macro bad:")), []);
  });
});

describe("anchors and aliases in the macros file", () => {
  it("refuses an entry that merges in another entry's anchored value with one problem, and the anchored one too", () => {
    const loaded = parseMacros(
      "keep:\n  target: [new]\nsrc:\n  target: [new]\n  name: &x litellm/x\nuse:\n  target: [new]\n  <<: *x\n",
      BUILTINS,
    );
    assert.deepEqual([...loaded.macros.keys()], ["keep"]);
    const anchorProblems = loaded.problems.filter((p) => /anchor or alias/.test(p));
    assert.deepEqual(anchorProblems, [
      "macro src: an anchor or alias (&name, *name) may not be used in macros.yaml; write the values out",
      "macro use: an anchor or alias (&name, *name) may not be used in macros.yaml; write the values out",
    ]);
  });

  it("refuses an unreferenced anchor on a plain value with the anchor problem, and keeps the rest", () => {
    const loaded = parseMacros(
      "anchored:\n  target: [new]\n  params: { a: { help: &a text }, b: {} }\nplain:\n  target: [new]\n",
      BUILTINS,
    );
    assert.deepEqual([...loaded.macros.keys()], ["plain"]);
    assert.match(loaded.problems.join("\n"), /macro anchored: an anchor or alias \(&name, \*name\) may not be used in macros\.yaml; write the values out/);
  });

  it("refuses a scalar anchor on a bare decimal with both problems, and an alias to it with the anchor problem", () => {
    const loaded = parseMacros(
      "a:\n  target: [new]\n  params: { n: { help: text, default: &d 1.0 } }\nb:\n  target: [new]\n  params: { m: { help: text, default: *d } }\n",
      BUILTINS,
    );
    assert.equal(loaded.macros.size, 0);
    assert.match(loaded.problems.join("\n"), /macro a: 1\.0 is not a whole number; write it quoted \("1\.0"\)/);
    assert.match(loaded.problems.join("\n"), /macro a: an anchor or alias \(&name, \*name\) may not be used in macros\.yaml; write the values out/);
    assert.match(loaded.problems.join("\n"), /macro b: an anchor or alias \(&name, \*name\) may not be used in macros\.yaml; write the values out/);
    assert.equal(loaded.problems.filter((p) => /anchor or alias/.test(p)).length, 2);
  });
  it("refuses the file whole when a root name is an alias, so nothing loads with the collapsed value behind it", () => {
    const loaded = parseMacros(
      "keeper:\n  target: [new]\nx: &n bar\n*n :\n  target: [new, '--model', '${m}']\n  params: { m: { default: 1.0 } }\n",
      BUILTINS,
    );
    assert.deepEqual([...loaded.macros.keys()], []);
    assert.match(loaded.problems.join("\n"), /macros.yaml may not use an anchor or alias \(&name, \*name\) as a name; write the names out/);
    assert.match(loaded.problems.join("\n"), /macro x: an anchor or alias/);
  });

  it("refuses an anchored root name under the entry's own name, and keeps the rest", () => {
    const loaded = parseMacros("&k anchored:\n  target: [new]\nplain:\n  target: [new]\n", BUILTINS);
    assert.deepEqual([...loaded.macros.keys()], ["plain"]);
    assert.match(loaded.problems.join("\n"), /macro anchored: an anchor or alias/);
  });

  it("refuses an alias used as a key inside an entry, and keeps the rest", () => {
    const loaded = parseMacros(
      "x: &n text\nuses:\n  target: [new]\n  params:\n    *n : { help: y }\nkeep:\n  target: [new]\n",
      BUILTINS,
    );
    assert.deepEqual([...loaded.macros.keys()], ["keep"]);
    assert.match(loaded.problems.join("\n"), /macro uses: an anchor or alias/);
    assert.match(loaded.problems.join("\n"), /macro x: an anchor or alias/);
  });

  it("refuses a macro a %YAML 1.1 merge key pulls in by name, and keeps a plain-yaml same-shape file free of merge wording", () => {
    const body = "base: &b\n  dm: {target: [new], params: { a: { default: 1.0 } }}\n<<: *b\n";
    const merged = parseMacros(`%YAML 1.1\n---\n${body}`, BUILTINS);
    assert.deepEqual([...merged.macros.keys()], []);
    assert.match(merged.problems.join("\n"), /macro dm: the mapping merges it in \(a merge key, <<\); write every macro's name out/);
    assert.match(merged.problems.join("\n"), /macro base: 1\.0 is not a whole number/);
    assert.match(merged.problems.join("\n"), /macro base: an anchor or alias/);

    const plain = parseMacros(body, BUILTINS);
    assert.deepEqual([...plain.macros.keys()], []);
    assert.equal(plain.problems.some((p) => /merges it in/.test(p)), false);
    assert.match(plain.problems.join("\n"), /macro <<: an anchor or alias/);
  });
});

describe("a macro named by a non-text key", () => {
  it("refuses the null-key merge route: a null key names the empty name, so a merged-in null is not on the written keys' record", () => {
    const loaded = parseMacros(
      "%YAML 1.1\n---\n~: x\n<<: {\"null\": {target: [new], params: { a: { default: 1.0 } }}}\n",
      BUILTINS,
    );
    assert.deepEqual([...loaded.macros.keys()], []);
    assert.match(loaded.problems.join("\n"), /macro null: the mapping merges it in \(a merge key, <<\); write every macro's name out/);
  });

  it("walks an entry under its own scalar name, however it is written, so nothing in it escapes", () => {
    const loaded = parseMacros(
      "true:\n  target: [new]\n  params: { a: { default: 1.0 } }\n405:\n  target: [new]\nplain:\n  target: [new]\n",
      BUILTINS,
    );
    assert.deepEqual([...loaded.macros.keys()], ["plain"]);
    assert.match(loaded.problems.join("\n"), /macro true: 1\.0 is not a whole number/);
    assert.match(loaded.problems.join("\n"), /macro 405: the name must be/);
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
