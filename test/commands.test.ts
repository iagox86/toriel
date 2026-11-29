import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Command } from "commander";
import { type CommandSpec, parseCommandLine } from "../src/cli.ts";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";

describe("command registries", () => {
  for (const [label, specs] of [
    ["switcher", SWITCHER_COMMANDS],
    ["session", SESSION_COMMANDS],
  ] as const) {
    it(`gives every ${label} command working -h and --help`, () => {
      for (const spec of specs) {
        for (const flag of ["-h", "--help"]) {
          const r = parseCommandLine(specs, `/${spec.name} ${flag}`);
          assert.equal(r.kind, "help", `/${spec.name} ${flag}`);
          if (r.kind === "help") {
            assert.match(r.text, new RegExp(`^Usage: /${spec.name}\\b`));
            assert.ok(r.text.includes(spec.description.slice(0, 20)), `/${spec.name} help shows its description`);
          }
        }
      }
    });

    it(`has unique ${label} command names`, () => {
      const names = specs.map((c) => c.name);
      assert.equal(new Set(names).size, names.length);
    });
  }
});

describe("/fork flags", () => {
  const opts = (line: string) => {
    const r = parseCommandLine(SESSION_COMMANDS, line);
    return r.kind === "run" ? r.call.opts : undefined;
  };

  it("enters the copy unless --no-switch is given", () => {
    assert.equal(opts("/fork go")?.switch, true);
    assert.equal(opts("/fork --no-switch go")?.switch, false);
  });

  it("reads options only before the prompt (ticket 328)", () => {
    const r = parseCommandLine(SESSION_COMMANDS, "/fork try the --no-switch path");
    assert.ok(r.kind === "run");
    assert.equal(r.call.opts.switch, true);
    assert.deepEqual(r.call.args, ["try", "the", "--no-switch", "path"]);
  });
});

describe("command flags", () => {
  const opts = (specs: Parameters<typeof parseCommandLine>[0], line: string) => {
    const r = parseCommandLine(specs, line);
    return r.kind === "run" ? r.call.opts : undefined;
  };

  it("lets /new take a name and a working directory", () => {
    assert.deepEqual(opts(SWITCHER_COMMANDS, "/new -n work -C /tmp"), { name: "work", cwd: "/tmp" });
  });

  it("lets /new start on a model with -m or --model (ticket 247)", () => {
    assert.deepEqual(opts(SWITCHER_COMMANDS, "/new -m litellm/glm-5.3-flash"), { model: "litellm/glm-5.3-flash" });
    assert.deepEqual(opts(SWITCHER_COMMANDS, "/new -a explore --model fake/fake-big -n x"), { agent: "explore", model: "fake/fake-big", name: "x" });
    assert.deepEqual(opts(SWITCHER_COMMANDS, "/new -a code-review --permissions github-review"), { agent: "code-review", permissions: "github-review" }, "ticket 358");
    const bare = parseCommandLine(SWITCHER_COMMANDS, "/new -m");
    assert.equal(bare.kind, "error");
    if (bare.kind === "error") {
      assert.match(bare.message, /argument missing/);
    }
    const help = parseCommandLine(SWITCHER_COMMANDS, "/new -h");
    assert.ok(help.kind === "help" && /-m, --model <model>/.test(help.text) && /\/new -m /.test(help.text));
  });

  it("takes /new's trailing text as the new session's first message (ticket 319)", () => {
    const r = parseCommandLine(SWITCHER_COMMANDS, "/new -n work finish the import");
    assert.equal(r.kind, "run");
    if (r.kind === "run") {
      assert.deepEqual(r.call.args, ["finish", "the", "import"]);
      assert.deepEqual(r.call.opts, { name: "work" });
    }
    const quoted = parseCommandLine(SWITCHER_COMMANDS, '/new "This should be the prompt"');
    assert.equal(quoted.kind, "run");
    if (quoted.kind === "run") {
      assert.deepEqual(quoted.call.args, ["This should be the prompt"]);
    }
    const dashy = parseCommandLine(SWITCHER_COMMANDS, "/new -- -v is a flag");
    assert.equal(dashy.kind, "run");
    if (dashy.kind === "run") {
      assert.deepEqual(dashy.call.args, ["-v", "is", "a", "flag"]);
    }
    // options only before the prompt (ticket 328): a dash word inside the prompt is prompt text
    for (const [line, args] of [
      ["/new finish it -n work", ["finish", "it", "-n", "work"]],
      ["/new rename the -C option", ["rename", "the", "-C", "option"]],
      ["/new explain the -x switch", ["explain", "the", "-x", "switch"]],
    ] as const) {
      const r = parseCommandLine(SWITCHER_COMMANDS, line);
      assert.equal(r.kind, "run", line);
      if (r.kind === "run") {
        assert.deepEqual(r.call.args, args, line);
        assert.deepEqual(r.call.opts, {}, line);
      }
    }
    const before = parseCommandLine(SWITCHER_COMMANDS, "/new -n work -a explore add a -m flag");
    assert.ok(before.kind === "run" && before.call.opts.name === "work" && before.call.opts.agent === "explore" && before.call.args.join(" ") === "add a -m flag");
    const bare = parseCommandLine(SWITCHER_COMMANDS, "/new");
    assert.equal(bare.kind, "run");
    if (bare.kind === "run") {
      assert.deepEqual(bare.call.args, []);
    }
    const help = parseCommandLine(SWITCHER_COMMANDS, "/new -h");
    assert.ok(help.kind === "help" && /first message for the new session/.test(help.text));
  });

  it("completes /new's model after -m, and its agent after -a", async () => {
    const spec = SWITCHER_COMMANDS.find((c) => c.name === "new") as CommandSpec;
    const src = {
      models: async () => ["fake/fake-model", "other/big"],
      agents: () => [{ name: "explore", description: "look around" }],
    } as unknown as Parameters<NonNullable<CommandSpec["complete"]>>[1];
    assert.deepEqual(await spec.complete?.("-n x -m fake", src), ["-n x -m fake/fake-model"]);
    assert.deepEqual(await spec.complete?.("--model ", src), ["--model fake/fake-model", "--model other/big"]);
    assert.deepEqual(await spec.complete?.("-a ex", src), [{ value: "-a explore", description: "look around" }]);
    assert.deepEqual(await spec.complete?.("-n x", src), []);
  });

  it("lets /delete skip its confirmation with -y", () => {
    assert.equal(opts(SWITCHER_COMMANDS, "/delete -y")?.yes, true);
    assert.equal(opts(SWITCHER_COMMANDS, "/delete")?.yes, undefined);
  });

  it("lets /model list everything with --list", () => {
    assert.equal(opts(SESSION_COMMANDS, "/model --list")?.list, true);
    assert.equal(opts(SESSION_COMMANDS, "/model -l")?.list, true);
  });

  it("has /ungroup in the switcher", () => {
    assert.equal(parseCommandLine(SWITCHER_COMMANDS, "/ungroup").kind, "run");
  });
});

describe("command help", () => {
  const all = [
    ...SWITCHER_COMMANDS.map((c) => ["switcher", c] as const),
    ...SESSION_COMMANDS.map((c) => ["session", c] as const),
  ];
  const lists = { switcher: SWITCHER_COMMANDS, session: SESSION_COMMANDS } as const;

  it("answers --help and -h for every command with its description and the longer help", () => {
    for (const [scope, spec] of all) {
      for (const flag of ["--help", "-h"]) {
        const r = parseCommandLine(lists[scope], `/${spec.name} ${flag}`);
        assert.equal(r.kind, "help", `${scope} /${spec.name} ${flag}`);
        if (r.kind === "help") {
          assert.ok(r.text.includes(spec.description.slice(0, 20)), `${scope} /${spec.name} shows its description`);
          assert.ok(r.text.includes(("help" in spec ? spec.help : "") as string), `${scope} /${spec.name} shows its help text`);
        }
      }
    }
  });

  it("explains every command beyond its one-line description", () => {
    const missing = all.filter(([, spec]) => !("help" in spec && typeof spec.help === "string" && spec.help.length > 20)).map(([scope, spec]) => `${scope} /${spec.name}`);
    assert.deepEqual(missing, [], "add a `help:` text (what it does, examples) to these commands");
  });

  it("describes every option and argument", () => {
    for (const [scope, spec] of all) {
      const cmd = new Command(`/${spec.name}`);
      (spec as CommandSpec).build?.(cmd);
      for (const o of cmd.options) {
        assert.ok(o.description, `${scope} /${spec.name} option ${o.flags} has no description`);
      }
      for (const a of cmd.registeredArguments) {
        assert.ok(a.description, `${scope} /${spec.name} argument ${a.name()} has no description`);
      }
    }
  });

  it("lists the session commands from /help", () => {
    assert.ok(SESSION_COMMANDS.some((c) => c.name === "help"));
  });
});

describe("bare /mcp", () => {
  it("passes no action, which the handler reads as list", () => {
    const r = parseCommandLine(SESSION_COMMANDS, "/mcp");
    assert.equal(r.kind, "run");
    assert.deepEqual(r.kind === "run" ? r.call.args : null, []);
  });

  it("lets /mcp explore run bare, and --help says what the bare form re-explores", () => {
    const r = parseCommandLine(SESSION_COMMANDS, "/mcp explore");
    assert.equal(r.kind, "run");
    assert.deepEqual(r.kind === "run" ? r.call.args : null, ["explore"]);
    const help = parseCommandLine(SESSION_COMMANDS, "/mcp --help");
    assert.ok(help.kind === "help" && /explore \[server\]/.test(help.text), "the action line offers the bare form");
    assert.match(help.text ?? "", /Bare: re-explores[\s\S]*tools changed[\s\S]*30 days/);
    assert.ok((help.kind === "help" ? help.text : "").includes("\n  /mcp explore\n"), "the bare form is an example");
  });
});

describe("schedule commands", () => {
  const call = (line: string) => {
    const r = parseCommandLine(SESSION_COMMANDS, line);
    return r.kind === "run" ? r.call : undefined;
  };

  it("passes the whole time spec and prompt through in order, with flags taken out", () => {
    const c = call("/every 30m check the build --max 5 --name poll");
    assert.deepEqual(c?.args, ["30m", "check", "the", "build"]);
    assert.equal(c?.opts.max, "5");
    assert.equal(c?.opts.name, "poll");
  });

  it("keeps a multi-word clock time together with the prompt for the daemon to split", () => {
    assert.deepEqual(call("/at tomorrow 9am look at CI")?.args, ["tomorrow", "9am", "look", "at", "CI"]);
  });

  it("reads a quoted cron expression as one word and /loop with no gap as just the prompt", () => {
    assert.deepEqual(call('/cron "*/15 * * * *" ping')?.args, ["*/15 * * * *", "ping"]);
    assert.deepEqual(call("/loop keep going")?.args, ["keep", "going"]);
  });

  it("protects prompt text that starts with a dash behind --", () => {
    assert.deepEqual(call("/in 5m -- -v is a flag")?.args, ["5m", "-v", "is", "a", "flag"]);
  });

  it("asks for a prompt, and for what to cancel, in plain words", () => {
    assert.equal(parseCommandLine(SESSION_COMMANDS, "/in 5m").kind, "error");
    assert.equal(call("/cancel 3")?.args[0], "3");
    assert.equal(call("/cancel --all")?.opts.all, true);
  });

  it("is offered in both the session and the switcher where it makes sense", () => {
    const names = (specs: readonly { name: string }[]) => specs.map((s) => s.name);
    for (const n of ["in", "at", "every", "loop", "cron", "schedules", "cancel", "pause", "resume", "fire"]) {
      assert.ok(names(SESSION_COMMANDS).includes(n), `session /${n}`);
    }
    for (const n of ["schedules", "cancel", "pause", "resume"]) {
      assert.ok(names(SWITCHER_COMMANDS).includes(n), `switcher /${n}`);
    }
    assert.ok(!names(SWITCHER_COMMANDS).includes("every"), "schedules are created inside a session only");
  });
});
