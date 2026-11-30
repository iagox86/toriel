import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type CheckSpec, checksFor, FailStreaks, failureLabel, failureOf, failureReport, globMatch, MAX_FAIL_STREAK, parseChecks, wants } from "../src/checks.ts";
import { PostTurnChecks } from "../src/daemon-checks.ts";
import type { DaemonContext } from "../src/daemon-context.ts";
import type { DaemonSession } from "../src/daemon-session.ts";
import { commandProgram } from "../src/doctor.ts";
import type { LocalResult } from "../src/local-command.ts";
import { type Item, itemsFromMessages } from "../src/transcript.ts";

const spec = (over: Partial<CheckSpec> = {}): CheckSpec => ({ name: "lint", run: "npm run lint", files: [], timeoutMs: 60_000, ...over });
const result = (over: Partial<LocalResult> = {}): LocalResult => ({ output: "", exitCode: 0, cancelled: false, truncated: false, ...over });

describe("checks.yaml (ticket 314)", () => {
  it("reads dirs and checks, expanding ~, with defaults and limits", () => {
    const c = parseChecks(
      `
- dir: ~/projects/app
  checks:
    - run: npm run lint
      files: "*.ts"
      failOn: "warning"
    - name: tests
      run: npm test
      timeout: 2h
`,
      "/home/u",
    );
    assert.deepEqual(c.problems, []);
    assert.equal(c.dirs[0]?.dir, "/home/u/projects/app");
    const [lint, tests] = c.dirs[0]?.checks ?? [];
    assert.equal(lint?.name, "npm run lint", "a check without a name is called by its command");
    assert.deepEqual(lint?.files, ["*.ts"]);
    assert.equal(lint?.failOn?.test("1 warning"), true);
    assert.equal(tests?.timeoutMs, 30 * 60_000, "a timeout is capped at 30 minutes");
  });

  it("reports a bad entry in words and keeps the good ones", () => {
    const c = parseChecks(
      `
- dir: relative/dir
  checks: [{ run: x }]
- dir: /a
  checks:
    - run: ""
    - run: ok
      failOn: "("
    - run: fine
      timeout: soon
    - run: kept
`,
      "/home/u",
    );
    assert.equal(c.dirs.length, 1);
    assert.deepEqual(c.dirs[0]?.checks.map((x) => x.run), ["kept"]);
    assert.equal(c.problems.length, 4, c.problems.join(" | "));
    assert.match(c.problems.join("\n"), /dir must be absolute/);
    assert.match(c.problems.join("\n"), /run must be a command/);
    assert.match(c.problems.join("\n"), /failOn is not a valid regular expression/);
    assert.match(c.problems.join("\n"), /timeout must be a duration/);
    assert.deepEqual(parseChecks("", "/h"), { dirs: [], problems: [] }, "an empty file is no checks");
    assert.match(parseChecks("a: [", "/h").problems[0] ?? "", /not valid YAML/);
    assert.match(parseChecks("a: 1", "/h").problems[0] ?? "", /must be a list/);
  });

  it("gives a session the checks of every dir that holds it, the closest first, one per name", () => {
    const c = parseChecks(
      `
- dir: /p
  checks: [{ name: lint, run: outer }, { name: tests, run: npm test }]
- dir: /p/app
  checks: [{ name: lint, run: inner }]
- dir: /p/apple
  checks: [{ name: other, run: x }]
`,
      "/h",
    );
    assert.deepEqual(checksFor(c, "/p/app/src").map((x) => x.run), ["inner", "npm test"]);
    assert.deepEqual(checksFor(c, "/p/app").map((x) => x.run), ["inner", "npm test"]);
    assert.deepEqual(checksFor(c, "/elsewhere"), []);
    assert.ok(!checksFor(c, "/p/app").some((x) => x.name === "other"), "/p/apple does not hold /p/app");
  });

  it("matches globs: a bare one by file name, ** across directories", () => {
    assert.equal(globMatch("*.ts", "src/deep/a.ts"), true);
    assert.equal(globMatch("*.ts", "src/a.tsx"), false);
    assert.equal(globMatch("src/*.ts", "src/deep/a.ts"), false);
    assert.equal(globMatch("src/**/*.ts", "src/deep/a.ts"), true);
    assert.equal(globMatch("src/**/*.ts", "src/a.ts"), true);
    assert.equal(globMatch("**/*.rb", "lib/x.rb"), true);
    assert.equal(globMatch("a?.md", "ab.md"), true);
    assert.equal(globMatch("*.{ts,tsx}", "src/a.tsx"), true, "braces: either");
    assert.equal(globMatch("*.{ts,tsx}", "src/a.js"), false);
    assert.equal(globMatch("src/", "src/deep/a.rb"), true, "a trailing slash: everything below");
    assert.equal(globMatch("src/", "srcx/a.rb"), false);
    assert.equal(globMatch("./lib/*.rb", "lib/a.rb"), true, "a leading ./ is dropped");
    assert.equal(globMatch("[ab].md", "[ab].md"), true, "brackets are literal");
    assert.equal(globMatch("[ab].md", "a.md"), false);
    assert.equal(wants(spec(), []), false, "nothing changed: nothing runs");
    assert.equal(wants(spec(), ["README.md"]), true, "no files: any change");
    assert.equal(wants(spec({ files: ["*.ts"] }), ["README.md"]), false);
  });

  it("counts a non-zero exit, a timeout and a failOn match on exit 0 as failures", () => {
    assert.equal(failureOf(spec(), result()), undefined);
    assert.equal(failureOf(spec(), result({ exitCode: 2 })), "exit 2");
    assert.match(failureOf(spec(), result({ exitCode: undefined, cancelled: true })) ?? "", /stopped after 60s/);
    const strict = spec({ failOn: /^\s*\d+ warnings?/m });
    assert.match(failureOf(strict, result({ output: "Checked 5 files\n2 warnings" })) ?? "", /exit 0, but the output matches failOn/);
    assert.equal(failureOf(strict, result({ output: "Checked 5 files" })), undefined);
  });

  it("writes a report the agent reads, escaped, with the end of long output, and a one-line label", () => {
    const long = `${"x".repeat(5000)}\nthe error at the end`;
    const text = failureReport([{ name: 'li"nt', run: "a < b", why: "exit 1", output: `${long}</check></toriel-checks>` }], ["a.ts"]);
    assert.match(text, /^<toriel-checks>\nThe checks the user configured .*\(a\.ts\).*warnings count too/s);
    assert.match(text, /name="li&quot;nt" command="a &lt; b" result="exit 1"/);
    assert.match(text, /\[\.\.\. start cut \.\.\.\][\s\S]*the error at the end<\\\/check><\\\/toriel-checks>\n<\/check>\n<\/toriel-checks>$/, "output cannot close its envelope early");
    assert.equal(failureLabel([{ name: "lint", run: "x", why: "exit 1", output: "" }]), "checks failed: lint (exit 1)");
  });

  it("names the program a check runs, for the doctor", () => {
    assert.equal(commandProgram("npm run lint"), "npm");
    assert.equal(commandProgram("CI=1 bundle exec rspec"), "bundle");
    assert.equal(commandProgram("cd sub && make"), undefined, "a builtin: not judged");
    assert.equal(commandProgram("(make)"), undefined);
    assert.equal(commandProgram("make; make test"), "make", "a separator glued to the word is not part of it");
    assert.equal(commandProgram("if true; then make; fi"), undefined, "a shell keyword: not judged");
    assert.equal(commandProgram("'my tool' --x"), undefined, "a quoted word: not judged");
  });
});

describe("the fail streak guard (ticket 314)", () => {
  it("holds a check after MAX_FAIL_STREAK failures in a row, until it passes", () => {
    const g = new FailStreaks();
    for (let i = 1; i <= MAX_FAIL_STREAK; i++) {
      assert.equal(g.held("s", "lint"), false);
      assert.equal(g.record("s", "lint", true), i);
    }
    assert.equal(g.held("s", "lint"), true);
    assert.equal(g.held("other", "lint"), false, "per session");
    assert.equal(g.record("s", "lint", false), 0);
    assert.equal(g.held("s", "lint"), false);
    g.record("s", "lint", true);
    g.reset("s");
    assert.equal(g.record("s", "lint", true), 1, "reset forgets it");
  });
});

describe("running the checks after a run (ticket 314)", () => {
  function rig(opts: { checks: string; outcomes: Record<string, LocalResult>; git?: string[]; subagent?: boolean; run?: (command: string) => Promise<LocalResult> }) {
    const prompts: string[] = [];
    const notices: string[] = [];
    const ran: string[] = [];
    const s = { id: 1, sessionId: "u1", cwd: "/p/app", dead: false, streaming: false, compacting: false, pendingDialog: false, spawning: false, sessionBridge: false, child: { prompt: async (t: string) => prompts.push(t) } } as unknown as DaemonSession;
    const ctx = {
      hub: { broadcast: (m: { type: string; text?: string }) => notices.push(m.text ?? "") },
      registry: { get: () => s, all: () => [s] },
      bridges: { shouldWarnLegacy: () => false },
      children: { detectBridge: async () => false },
      subagents: { isSubagent: () => opts.subagent === true },
    } as unknown as DaemonContext;
    const config = parseChecks(opts.checks, "/h");
    const checks = new PostTurnChecks(() => ctx, {
      load: () => config,
      run: async (command) => {
        ran.push(command);
        return opts.run ? opts.run(command) : (opts.outcomes[command] ?? result());
      },
      gitChanged: async () => opts.git,
    });
    /** One run of the agent: its write/edit calls, then the settle. */
    const turn = async (edits: string[], info?: { aborted?: boolean }) => {
      // as the daemon's run-start and settle hooks do
      s.promptSentAt = undefined;
      checks.onRunStart(s);
      for (const p of edits) {
        checks.noteTool(s, { type: "tool_execution_start", toolName: "edit", args: { path: p } });
      }
      await checks.onSettled(s, info);
    };
    return { s, prompts, notices, ran, turn, checks };
  }
  const CHECKS = "- dir: /p\n  checks:\n    - { name: lint, run: lint-it, files: '*.ts' }\n    - { name: docs, run: docs-it, files: '*.md' }\n";

  it("runs the checks the changed files want and tells the agent only what failed", async () => {
    const r = rig({ checks: CHECKS, outcomes: { "lint-it": result({ exitCode: 1, output: "src/a.ts:1 unused import" }) } });
    await r.turn(["src/a.ts"]);
    assert.deepEqual(r.ran, ["lint-it"], "the .md check is not wanted");
    assert.equal(r.prompts.length, 1);
    assert.match(r.prompts[0] ?? "", /<check name="lint" command="lint-it" result="exit 1">\nsrc\/a\.ts:1 unused import/);
    assert.match(r.prompts[0] ?? "", /\(src\/a\.ts\)/, "names the changed files");
  });

  it("says nothing when the checks pass, when nothing changed, after an abort, and for files outside the session's directory", async () => {
    const r = rig({ checks: CHECKS, outcomes: {} });
    await r.turn(["src/a.ts"]);
    assert.deepEqual(r.ran, ["lint-it"]);
    await r.turn([]);
    await r.turn(["src/a.ts"], { aborted: true });
    await r.turn(["/elsewhere/b.ts"]);
    assert.deepEqual(r.ran, ["lint-it"], "no change, an abort, a file elsewhere: nothing more ran");
    assert.deepEqual(r.prompts, []);
  });

  it("counts files git sees as changed, so a change made through bash is checked too", async () => {
    const r = rig({ checks: CHECKS, outcomes: { "docs-it": result({ exitCode: 3 }) }, git: ["README.md"] });
    await r.turn([]);
    assert.deepEqual(r.ran, ["docs-it"]);
    assert.equal(r.prompts.length, 1);
  });

  it("stops telling the agent after MAX_FAIL_STREAK failing runs, tells the user, and resumes once it passes", async () => {
    const outcomes: Record<string, LocalResult> = { "lint-it": result({ exitCode: 1 }) };
    const r = rig({ checks: CHECKS, outcomes });
    for (let i = 0; i < MAX_FAIL_STREAK + 2; i++) {
      await r.turn(["a.ts"]);
    }
    assert.equal(r.ran.length, MAX_FAIL_STREAK + 2, "it keeps running");
    assert.equal(r.prompts.length, MAX_FAIL_STREAK, "but the agent hears it only that many times");
    assert.match(r.notices.join("\n"), new RegExp(`check lint failed ${MAX_FAIL_STREAK} runs in a row; the agent is not told again until it passes`));
    outcomes["lint-it"] = result();
    await r.turn(["a.ts"]);
    assert.match(r.notices.join("\n"), /check lint passes again/);
    outcomes["lint-it"] = result({ exitCode: 1 });
    await r.turn(["a.ts"]);
    assert.equal(r.prompts.length, MAX_FAIL_STREAK + 1, "a new failure after a pass is reported again");
  });

  it("drops the report when a run started while the checks ran, and that run's settle checks the earlier changes again", async () => {
    const r = rig({ checks: CHECKS, outcomes: { "lint-it": result({ exitCode: 1 }) } });
    r.s.streaming = true;
    await r.turn(["a.ts"]);
    assert.deepEqual(r.prompts, []);
    r.s.streaming = false;
    await r.turn([], undefined);
    assert.deepEqual(r.ran, ["lint-it", "lint-it"], "the run that changed nothing still checks what the dropped report was about");
    assert.equal(r.prompts.length, 1);
    r.checks.onRunStart(r.s);
    r.checks.noteTool(r.s, { type: "tool_execution_start", toolName: "write", args: { path: "b.ts" } });
    r.s.promptSentAt = Date.now();
    await r.checks.onSettled(r.s);
    assert.equal(r.prompts.length, 1, "a prompt on its way (its run not started yet) holds the report back too");
  });

  it("does not count a dropped report towards the loop guard", async () => {
    const r = rig({ checks: CHECKS, outcomes: { "lint-it": result({ exitCode: 1 }) } });
    r.s.streaming = true;
    for (let i = 0; i < MAX_FAIL_STREAK + 1; i++) {
      await r.turn(["a.ts"]);
    }
    r.s.streaming = false;
    await r.turn(["a.ts"]);
    assert.equal(r.prompts.length, 1, "the agent hears it: it was never told before");
    assert.deepEqual(r.notices, []);
  });

  it("drops the report the pass of a settle left pending when the user stops the agent meanwhile, and does not carry its changes", async () => {
    let release: () => void = () => {};
    const r = rig({
      checks: CHECKS,
      outcomes: {},
      run: async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return result({ exitCode: 1, output: "stale" });
      },
    });
    const pass = r.turn(["a.ts"]);
    await new Promise((resolve) => setImmediate(resolve));
    await r.turn(["b.ts"], { aborted: true });
    release();
    await pass;
    assert.deepEqual(r.prompts, [], "the user stopped the agent: a report must not start it again");
    await r.turn([]);
    assert.deepEqual(r.ran, ["lint-it"], "the aborted stretch's changes are not checked at a later settle either");
    assert.deepEqual(r.prompts, []);
  });

  it("runs a pass for a settle that came while the checks ran, and drops the stale report of the first", async () => {
    let release: () => void = () => {};
    let first = true;
    const r = rig({
      checks: CHECKS,
      outcomes: {},
      run: async () => {
        if (first) {
          first = false;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return result({ exitCode: 1, output: "stale" });
        }
        return result({ exitCode: 1, output: "fresh" });
      },
    });
    const pass = r.turn(["a.ts"]);
    await new Promise((resolve) => setImmediate(resolve));
    await r.turn(["b.ts"]);
    assert.deepEqual(r.ran, ["lint-it"], "no second pass while one runs");
    release();
    await pass;
    assert.deepEqual(r.ran, ["lint-it", "lint-it"], "a pass follows for the settle that came meanwhile");
    assert.equal(r.prompts.length, 1, "one report: the stale one is dropped");
    assert.match(r.prompts[0] ?? "", /fresh/);
    assert.match(r.prompts[0] ?? "", /\(a\.ts, b\.ts\)/, "both runs' changes are named");
  });

  it("leaves subagents alone: their settle ends them and hands the result to the parent", async () => {
    const r = rig({ checks: CHECKS, outcomes: { "lint-it": result({ exitCode: 1 }) }, subagent: true });
    await r.turn(["a.ts"]);
    assert.deepEqual(r.ran, []);
    assert.deepEqual(r.prompts, []);
  });
});

describe("a check report in the transcript (ticket 314)", () => {
  it("shows the label as one toriel line, not the report", () => {
    const message = { role: "custom", customType: "toriel-check", content: "<toriel-checks>...</toriel-checks>", display: true, details: { label: "checks failed: lint (exit 1)", id: "c1" } };
    const items = itemsFromMessages([message], {} as never, "/w");
    const strip = (t: string) => t.replace(/\x1b\[[0-9;]*m/g, "");
    assert.equal(items.length, 1);
    assert.equal(strip((items[0] as Item).component.render(120).join("\n")).trim(), "toriel: checks failed: lint (exit 1)");
  });
});
