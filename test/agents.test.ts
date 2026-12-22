import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { agentCompletions, agentListing } from "../src/agents-completion.ts";
import { findAgent, loadAgents, mcpWarnings, mergeMcpServers, parseAgent, profileArgs, profileHasMcp, projectProfileWidens, readMcpServers, resolveModel, suppliedAgent, withResolvedModel } from "../src/agents.ts";
import { runVerify, verifyReport } from "../src/subagents.ts";

const FILE = [
  "---",
  "name: explore",
  "description: Read-only look around.",
  "tools: Read, Grep, Glob, mcp__ghidra__*   # claude-style names",
  "model: litellm/gemma4:12b",
  "thinking: low",
  "maxTurns: 25",
  "budget: 150000",
  "---",
  "You explore.",
  "",
].join("\n");

const parse = (text: string) => parseAgent(text, "user", "x.md");

describe("parseAgent", () => {
  it("reads frontmatter and the prompt, mapping Claude-style tool names to pi's", () => {
    const a = parse(FILE);
    assert.equal(a.name, "explore");
    assert.deepEqual(a.tools, ["read", "grep", "find", "mcp__ghidra__*"]);
    assert.equal(a.model, "litellm/gemma4:12b");
    assert.equal(a.maxTurns, 25);
    assert.equal(a.budget, 150000);
    assert.equal(a.prompt, "You explore.");
    assert.deepEqual([a.canSpawn, a.minimal, a.extensions], [false, true, true]);
  });

  it("reads block scalars for long descriptions", () => {
    const a = parse("---\nname: a\ndescription: >\n  first line\n  second line\n---\nbody");
    assert.equal(a.description, "first line second line");
  });

  it("rejects bad files with a message that says what is wrong", () => {
    assert.throws(() => parse("no frontmatter"), /no frontmatter/);
    assert.throws(() => parse("---\ndescription: x\n---\n"), /name is required/);
    assert.throws(() => parse("---\nname: a\n---\n"), /description is required/);
    assert.throws(() => parse("---\nname: a\ndescription: d\nfoo: 1\n---\n"), /unknown key: foo/);
    assert.throws(() => parse("---\nname: a\ndescription: d\nthinking: lots\n---\n"), /thinking must be/);
    assert.throws(() => parse("---\nname: a\ndescription: d\nmodel: gemma\n---\n"), /provider\/id or one of cheap, medium, expensive/);
    assert.throws(() => parse("---\nname: a\ndescription: d\nmaxTurns: -1\n---\n"), /positive whole number/);
    assert.throws(() => parse("---\nname: a\ndescription: d\ncanSpawn: maybe\n---\n"), /true or false/);
  });

  it("reads scope: none as the worktree-scoping opt-out and leaves it unset when absent", () => {
    assert.equal(parse("---\nname: a\ndescription: d\n---\n").scope, undefined);
    assert.equal(parse("---\nname: a\ndescription: d\nscope: none\n---\n").scope, "none");
  });

  it("rejects any other scope value: there is no second spelling of the default", () => {
    assert.throws(() => parse("---\nname: a\ndescription: d\nscope: worktree\n---\n"), /scope must be "none"/);
    assert.throws(() => parse("---\nname: a\ndescription: d\nscope: yes\n---\n"), /scope must be "none"/);
  });
});

describe("the verify gate (ticket 432)", () => {
  it("reads a one-line verify command, and reads nothing when it is absent or empty", () => {
    assert.equal(parse("---\nname: a\ndescription: d\nverify: npm run check\n---\n").verify, "npm run check");
    assert.equal(parse("---\nname: a\ndescription: d\n---\n").verify, undefined);
    assert.equal(parse("---\nname: a\ndescription: d\nverify:\n---\n").verify, undefined, "empty means no gate");
  });

  it("reads a multi-line verify command from a block scalar", () => {
    const a = parse("---\nname: a\ndescription: d\nverify: |\n  npm run check\n  exit 1\n---\n");
    assert.equal(a.verify, "npm run check\nexit 1");
  });

  it("still rejects a key it does not know next to verify", () => {
    assert.throws(() => parse("---\nname: a\ndescription: d\nverifyable: yes\n---\n"), /unknown key: verifyable/);
  });

  it("renders the verify outcome as a PASS or FAIL line, the timeout marked and the output tail capped", () => {
    assert.equal(verifyReport({ ok: true, exit: 0, timedOut: false, seconds: 12, out: "verify-ran" }), "verify: PASS (exit 0, 12s):\nverify-ran");
    assert.equal(verifyReport({ ok: false, exit: 3, timedOut: false, seconds: 8, out: "boom" }), "verify: FAIL (exit 3, 8s):\nboom");
    assert.equal(verifyReport({ ok: false, exit: undefined, timedOut: true, seconds: 300, out: "slow" }), "verify: FAIL (timed out, 300s):\nslow");
    assert.equal(verifyReport({ ok: true, exit: 0, timedOut: false, seconds: 1, out: "" }), "verify: PASS (exit 0, 1s)");
    // the shape finish() reports for a record it has no working directory for (the gate must never run in the daemon's cwd)
    assert.equal(verifyReport({ ok: false, exit: undefined, timedOut: false, seconds: 0, out: "no working directory" }), "verify: FAIL (did not run, 0s):\nno working directory");
    const out = `${"x".repeat(3000)}TAIL`;
    assert.ok(verifyReport({ ok: false, exit: 1, timedOut: false, seconds: 1, out }).endsWith(`\n${"x".repeat(2996)}TAIL`), "only the last 3000 characters");
  });

  it("runs the gate: the exit code decides PASS/FAIL and the output tail is kept (ticket 432)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-verify-"));
    const ok = await runVerify("echo verify-ran", tmp);
    assert.equal(ok.ok, true);
    assert.equal(ok.exit, 0);
    assert.equal(ok.timedOut, false);
    assert.ok(ok.seconds <= 2);
    assert.match(ok.out, /verify-ran/);
    const bad = await runVerify("echo boom; exit 3", tmp);
    assert.deepEqual([bad.ok, bad.exit, bad.timedOut], [false, 3, false]);
    assert.match(bad.out, /boom/);
  });

  it("keeps only the end of a command that never stops printing (ticket 432)", async () => {
    const r = await runVerify("seq 1 200000", undefined, 5000);
    assert.equal(r.ok, true);
    assert.ok(r.out.length <= 8192, "the daemon only keeps the tail while the command runs");
    assert.ok(!r.out.startsWith("1\n"), "the head was let go");
    assert.ok(r.out.trimEnd().endsWith("200000"), "the tail keeps the END");
  });

  it("cuts a command past its timeout as a failure, and nothing survives the cut (ticket 432)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-verify-"));
    const pidFile = path.join(tmp, "gate.pid");
    const r = await runVerify(`echo $$ > ${pidFile}; sleep 30`, tmp, 50);
    assert.deepEqual([r.ok, r.exit, r.timedOut], [false, undefined, true]);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(Number.isInteger(pid) && pid > 0);
    // the timeout kills the whole process group: the sleeping child is gone within moments, not after its 30 s
    let gone = false;
    for (let waited = 0; waited < 3000 && !gone; waited += 25) {
      try {
        process.kill(pid, 0);
      } catch {
        gone = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(gone, "the timed-out gate's process group was killed");
  });
});

describe("project profiles an agent may start (ticket 376)", () => {
  const profile = (front: string, source: string) => parseAgent(`---\nname: x\ndescription: d\n${front}---\nPrompt.`, source, "/repo/.toriel/agents/x.md");
  it("refuses a project profile that drops the scope or the extensions, and names the file", () => {
    assert.match(projectProfileWidens(profile("scope: none\n", "project")) ?? "", /comes from this project \(\/repo\/\.toriel\/agents\/x\.md\) and sets scope: none/);
    assert.match(projectProfileWidens(profile("extensions: false\n", "project")) ?? "", /extensions: false \(no permission gate\)/);
  });
  it("refuses a project profile that sets verify: the gate would run its shell, and lets the user's own set one (ticket 432)", () => {
    assert.match(projectProfileWidens(profile("verify: echo hi\n", "project")) ?? "", /sets verify: a shell command the daemon runs unsandboxed/);
    assert.equal(projectProfileWidens(profile("verify: echo hi\n", "user")), undefined);
  });
  it("lets an ordinary project profile through, and the user's own and built-in profiles do either", () => {
    assert.equal(projectProfileWidens(profile("", "project")), undefined);
    assert.equal(projectProfileWidens(profile("scope: none\nextensions: false\n", "user")), undefined);
    assert.equal(projectProfileWidens(profile("scope: none\n", "built-in")), undefined);
  });
});

describe("supplied profiles and the verify gate (ticket 432)", () => {
  const base = (front: string) => parseAgent(`---\nname: base\ndescription: b\n${front}---\nBase.`, "user", "/b.md");
  const suppliedText = (front: string) => `---\nname: s\ndescription: d\n${front}---\nS.`;

  it("rejects a standalone supplied profile that sets verify, and it cannot add a gate to a base either", () => {
    assert.throws(() => suppliedAgent(suppliedText("verify: echo hi\n"), "/s.md"), /the supplied profile sets verify/);
    const narrow = suppliedAgent(suppliedText(""), "/s.md", base("verify: npm test\n"));
    assert.equal(narrow.verify, "npm test", "a base keeps its own gate: the supplied profile may not add or change it");
  });

  it("an unbased supplied profile without verify goes through untouched", () => {
    assert.equal(suppliedAgent(suppliedText(""), "/s.md").verify, undefined);
  });
});

describe("the shipped implement profile's verify command (ticket 432)", () => {
  const file = path.join(import.meta.dirname, "..", "agents", "implement.md");
  const gate = parseAgent(fs.readFileSync(file, "utf8"), "built-in", file).verify ?? "";

  it("reads the pinned gate: cd to the git toplevel, the check-script typecheck, the stray-file scan", () => {
    assert.match(gate, /^root="\$\(git rev-parse --show-toplevel 2>\/dev\/null\)"; if test -n "\$root"; then cd "\$root"; fi$/m);
    assert.match(gate, /grep -q '"check":' package\.json; then npm run --silent check -- --typecheck \|\| exit \$\?; fi/);
    assert.match(gate, /then echo "stray debug test files:"; ls test\/zz-\*\.test\.ts test\/\*-debug-\*\.test\.ts; exit 1; fi$/m);
  });

  it("fails with the stray file listed, skipping npm when package.json has no check script", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-gate-"));
    fs.mkdirSync(path.join(tmp, "test"));
    fs.writeFileSync(path.join(tmp, "package.json"), '{\n  "name": "x",\n  "version": "1.0.0"\n}\n');
    fs.writeFileSync(path.join(tmp, "test", "zz-debug-hold.test.ts"), "// hold\n");
    const r = await runVerify(gate, tmp);
    assert.equal(r.ok, false);
    assert.equal(r.exit, 1);
    assert.match(r.out, /stray debug test files:\n.*zz-debug-hold\.test\.ts/s);
  });

  it("passes in a directory with neither package.json nor stray files", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-gate-"));
    const r = await runVerify(gate, tmp);
    assert.equal(r.ok, true);
    assert.equal(r.exit, 0);
  });
});

describe("profileHasMcp (ticket 209)", () => {
  it("is true for a plain session and a profile that keeps MCP, false when --no-mcp or --no-extensions would remove it", () => {
    assert.equal(profileHasMcp(undefined), true);
    assert.equal(profileHasMcp(parse("---\nname: a\ndescription: d\n---\nhi")), true, "no tools list: pi's defaults, MCP included");
    assert.equal(profileHasMcp(parse("---\nname: a\ndescription: d\ntools: read, mcp__git__*\n---\nhi")), true);
    assert.equal(profileHasMcp(parse("---\nname: a\ndescription: d\ntools: read, grep\n---\nhi")), false, "profileArgs adds --no-mcp");
    assert.equal(profileHasMcp(parse("---\nname: a\ndescription: d\nextensions: false\n---\nhi")), false, "profileArgs adds --no-extensions");
  });
});

describe("profileArgs", () => {
  it("limits tools and drops MCP unless the profile names an MCP tool", () => {
    const plain = parse("---\nname: a\ndescription: d\ntools: read, grep\n---\nhi");
    const args = profileArgs(plain, { isNew: true });
    assert.deepEqual(args.slice(0, 3), ["--tools", "read,grep", "--no-mcp"]);
    assert.ok(args.includes("--no-context-files"));
    assert.deepEqual(args.slice(-2), ["--append-system-prompt", "hi"]);
    const mcp = profileArgs(parse(FILE), { isNew: true });
    assert.ok(!mcp.includes("--no-mcp"));
  });

  it("sets model and thinking only for a new session", () => {
    const a = parse(FILE);
    const fresh = profileArgs(a, { isNew: true });
    assert.deepEqual([fresh[fresh.indexOf("--model") + 1], fresh[fresh.indexOf("--thinking") + 1]], ["litellm/gemma4:12b", "low"]);
    const resumed = profileArgs(a, { isNew: false });
    assert.ok(!resumed.includes("--model") && !resumed.includes("--thinking"));
  });

  it("changes nothing for a profile that only sets a prompt, apart from the small-prompt defaults", () => {
    const args = profileArgs(parse("---\nname: a\ndescription: d\nminimal: false\n---\n"), { isNew: true });
    assert.deepEqual(args, []);
  });

  it("can turn extensions off", () => {
    const args = profileArgs(parse("---\nname: a\ndescription: d\nextensions: false\nminimal: false\n---\n"), { isNew: true });
    assert.deepEqual(args, ["--no-extensions"]);
  });
});

describe("mcpWarnings", () => {
  it("warns about MCP servers the config lacks, ignoring - versus _", () => {
    const a = parse(FILE);
    assert.deepEqual(mcpWarnings(a, { mealie: { exposure: "direct" } }), ['explore: MCP server "ghidra" is not configured in mcp.yaml']);
    assert.deepEqual(mcpWarnings(a, { ghidra: { exposure: "direct" } }), []);
    const dashed = parse("---\nname: a\ndescription: d\ntools: mcp__my_srv__*\n---\n");
    assert.deepEqual(mcpWarnings(dashed, { "my-srv": { exposure: "direct" } }), []);
  });

  it("accepts a configured server whatever its exposure, since the profile's session declares it directly (ticket 298)", () => {
    const a = parse(FILE);
    for (const exposure of [undefined, "deferred", "codemode", "direct"]) {
      assert.deepEqual(mcpWarnings(a, { ghidra: { exposure } }), [], String(exposure));
    }
  });
});

describe("mcp.yaml reading", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-mcpyaml-"));
  const write = (name: string, text: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    return file;
  };

  it("reads each server's exposure, and nothing for a file that is missing or broken", () => {
    const file = write("a.yaml", "servers:\n  git: { command: node, exposure: direct }\n  other: { url: http://x/mcp }\n");
    assert.deepEqual(readMcpServers(file), { git: { exposure: "direct" }, other: { exposure: undefined } });
    assert.deepEqual(readMcpServers(path.join(dir, "missing.yaml")), {});
    assert.deepEqual(readMcpServers(write("bad.yaml", "servers: [\n")), {});
  });

  it("lets a later file override a server's exposure while keeping the rest", () => {
    const user = write("u.yaml", "servers:\n  git: { command: node, exposure: codemode }\n  mealie: { command: x, exposure: direct }\n");
    const project = write("p.yaml", "servers:\n  git: { command: node, exposure: direct }\n");
    assert.deepEqual(mergeMcpServers([user, project]), { git: { exposure: "direct" }, mealie: { exposure: "direct" } });
    assert.deepEqual(mergeMcpServers([project, user]).git, { exposure: "codemode" });
  });
});

describe("loadAgents", () => {
  function tree() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-agents-"));
    const user = path.join(root, "user");
    const project = path.join(root, "proj");
    fs.mkdirSync(user, { recursive: true });
    fs.mkdirSync(path.join(project, ".toriel", "agents"), { recursive: true });
    return { user, project, env: { TORIEL_AGENTS_DIR: user, HOME: root } };
  }
  const agent = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\nbody`;

  it("lets the project override the user's agent, which overrides the shipped one", () => {
    const t = tree();
    fs.writeFileSync(path.join(t.user, "explore.md"), agent("explore", "user version"));
    fs.writeFileSync(path.join(t.user, "mine.md"), agent("mine", "only mine"));
    fs.writeFileSync(path.join(t.project, ".toriel", "agents", "mine.md"), agent("mine", "project version"));
    const { agents, problems } = loadAgents(t.project, t.env);
    assert.deepEqual(problems, []);
    const by = Object.fromEntries(agents.map((a) => [a.name, a]));
    assert.equal(by.explore?.description, "user version");
    assert.equal(by.explore?.source, "user");
    assert.equal(by.mine?.description, "project version");
    assert.equal(by.mine?.source, "project");
    assert.ok(by.summarize, "shipped agents are included");
    assert.equal(by.summarize?.source, "built-in");
  });

  it("reports a broken file and keeps loading the rest", () => {
    const t = tree();
    fs.writeFileSync(path.join(t.user, "bad.md"), "---\nname: bad\n---\n");
    fs.writeFileSync(path.join(t.user, "good.md"), agent("good", "fine"));
    const { agents, problems } = loadAgents(t.project, t.env);
    assert.ok(agents.some((a) => a.name === "good"));
    assert.equal(problems.length, 1);
    assert.match(problems[0] as string, /bad\.md: description is required/);
  });

  it("findAgent names the choices when there is no such agent", () => {
    const t = tree();
    assert.throws(() => findAgent("nope", t.project, t.env), /no agent called "nope" \(have: [a-z, -]*explore[a-z, -]*summarize/);
  });
});

describe("agent completion and listing", () => {
  const agents = [
    { name: "explore", description: "look around" },
    { name: "summarize", description: "digest" },
  ];

  it("completes the name after -a or --agent and keeps the rest of the line", () => {
    assert.deepEqual(agentCompletions("-n foo -a ex", agents), [{ value: "-n foo -a explore", description: "look around" }]);
    assert.deepEqual(agentCompletions("--agent ", agents).map((c) => (c as { value: string }).value), ["--agent explore", "--agent summarize"]);
  });

  it("offers nothing elsewhere on the line", () => {
    assert.deepEqual(agentCompletions("", agents), []);
    assert.deepEqual(agentCompletions("-n foo", agents), []);
    assert.deepEqual(agentCompletions("-a explore -n x", agents), []);
  });

  it("lists agents and problems for /agents", () => {
    const a = parse(FILE);
    const text = agentListing([a], ["f.md: broken"]);
    assert.match(text, /explore\s+Read-only look around/);
    assert.match(text, /tools: read,grep,find,mcp__ghidra__\*/);
    assert.match(text, /Problems:\n {2}f\.md: broken/);
    assert.match(agentListing([], []), /No agent profiles found/);
  });
});

describe("MCP tools in a profile", () => {
  it("gives an exact MCP tool name a trailing * so pi's --tools matches it", () => {
    const a = parse("---\nname: a\ndescription: d\ntools: read, mcp__git__git_read\n---\n");
    assert.deepEqual(a.tools, ["read", "mcp__git__git_read*"]);
    assert.deepEqual(parse("---\nname: a\ndescription: d\ntools: mcp__git__*\n---\n").tools, ["mcp__git__*"]);
  });

  it("refuses MCP tools with extensions: false, because that turns pi's MCP support off", () => {
    assert.throws(() => parse("---\nname: a\ndescription: d\ntools: read, mcp__ghidra__*\nextensions: false\n---\n"), /extensions is false, which turns pi's MCP support off: set extensions: true/);
    assert.doesNotThrow(() => parse("---\nname: a\ndescription: d\ntools: read\nextensions: false\n---\n"));
  });
});

describe("model tiers (ticket 208)", () => {
  const parse = (model: string) => parseAgent(`---\nname: a\ndescription: d\nmodel: ${model}\n---\n`, "user", "/a.md");

  it("accepts a tier name or a provider/id as the model", () => {
    assert.equal(parse("cheap").model, "cheap");
    assert.equal(parse("expensive").model, "expensive");
    assert.equal(parse("litellm/x").model, "litellm/x");
  });

  it("resolves a literal id as written, a known tier through the lanes, and anything else to the default with a notice", () => {
    const lanes = { cheap: "litellm/local-model" };
    assert.deepEqual(resolveModel("a/b", lanes), { model: "a/b" });
    assert.deepEqual(resolveModel(undefined, lanes), { model: undefined });
    assert.deepEqual(resolveModel("cheap", lanes), { model: "litellm/local-model" });
    const unset = resolveModel("medium", lanes);
    assert.equal(unset.model, undefined);
    assert.match(unset.notice ?? "", /"medium" is not set in agentLanes/);
    assert.match(resolveModel("cheap", undefined).notice ?? "", /agentLanes/, "no lanes at all");
  });

  it("withResolvedModel reports the fallback by agent name and leaves a literal profile alone", () => {
    const notices: string[] = [];
    const p = parse("cheap");
    assert.equal(withResolvedModel(p, { cheap: "x/y" }, (n) => notices.push(n)).model, "x/y");
    assert.equal(withResolvedModel(p, {}, (n) => notices.push(n)).model, undefined);
    assert.equal(notices.length, 1);
    assert.match(notices[0] as string, /^agent a: /);
    const literal = parse("x/y");
    assert.equal(withResolvedModel(literal, {}), literal);
  });

  it("launches a resolved tier as --model for a new session and not for a resumed one", () => {
    const p = withResolvedModel(parse("cheap"), { cheap: "litellm/local-model" });
    const fresh = profileArgs(p, { isNew: true });
    assert.equal(fresh[fresh.indexOf("--model") + 1], "litellm/local-model");
    assert.ok(!profileArgs(p, { isNew: false }).includes("--model"));
    assert.ok(!profileArgs(withResolvedModel(parse("cheap"), {}), { isNew: true }).includes("--model"), "an unset lane passes no model, so the default applies");
  });
});
