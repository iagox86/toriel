import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentProfile } from "../src/agents.ts";
import { coveringProfiles, PROFILE_RESTART_WARN_TOKENS, restartCostWarning } from "../src/profile-suggest.ts";

const profile = (name: string, tools: string[] | undefined, over: Partial<AgentProfile> = {}): AgentProfile => ({
  name,
  description: `${name} profile`,
  tools,
  prompt: "p",
  canSpawn: false,
  minimal: true,
  extensions: true,
  source: "user",
  file: `/agents/${name}.md`,
  ...over,
});
const ask = [{ surface: "mcp", pattern: "mcp__ghidra__list_functions" }];

describe("coveringProfiles (ticket 396)", () => {
  it("lists the profiles whose tools cover the asked MCP tool, newest file first", () => {
    const agents = [profile("old", ["mcp__ghidra__*"]), profile("new", ["read", "mcp__ghidra__*"]), profile("exact", ["mcp__ghidra__list_functions"]), profile("other", ["mcp__docs__*"]), profile("plain", ["read"])];
    const mtime: Record<string, number> = { "/agents/old.md": 100, "/agents/new.md": 300, "/agents/exact.md": 200 };
    assert.deepEqual(
      coveringProfiles(agents, ask, (f) => mtime[f] ?? 0).map((p) => p.name),
      ["new", "exact", "old"],
    );
  });

  it("covers a tool with a glob entry and not with a narrower one", () => {
    const agents = [profile("narrow", ["mcp__ghidra__list_*"]), profile("other-tool", ["mcp__ghidra__rename_function"])];
    assert.deepEqual(coveringProfiles(agents, ask, () => 0).map((p) => p.name), ["narrow"]);
  });

  it("needs extensions on, a tool list, and an ask that is only about MCP", () => {
    assert.deepEqual(coveringProfiles([profile("no-ext", ["mcp__ghidra__*"], { extensions: false })], ask, () => 0), []);
    assert.deepEqual(coveringProfiles([profile("any", undefined)], ask, () => 0), []);
    assert.deepEqual(coveringProfiles([profile("g", ["mcp__ghidra__*"])], [{ surface: "bash", pattern: "ls" }], () => 0), []);
    assert.deepEqual(coveringProfiles([profile("g", ["mcp__ghidra__*"])], [], () => 0), []);
  });

  it("covers an ask of several tools only when it covers all of them", () => {
    const two = [...ask, { surface: "mcp", pattern: "mcp__docs__read" }];
    assert.deepEqual(coveringProfiles([profile("g", ["mcp__ghidra__*"]), profile("both", ["mcp__ghidra__*", "mcp__docs__*"])], two, () => 0).map((p) => p.name), ["both"]);
  });

  it("never offers a project profile that loosens its limits (a session could have planted it), but a plain one comes with its source (ticket 376)", () => {
    const agents = [
      profile("planted", ["mcp__ghidra__*"], { source: "project", scope: "none" }),
      profile("no-gate", ["mcp__ghidra__*"], { source: "project", extensions: false }),
      profile("mine", ["mcp__ghidra__*"], { source: "project" }),
      profile("user-wide", ["mcp__ghidra__*"], { source: "user", scope: "none" }),
    ];
    assert.deepEqual(
      coveringProfiles(agents, ask, () => 0).map((p) => [p.name, p.source]),
      [
        ["mine", "project"],
        ["user-wide", "user"],
      ],
    );
  });

  it("breaks a tie in age by name", () => {
    const agents = [profile("b", ["mcp__ghidra__*"]), profile("a", ["mcp__ghidra__*"])];
    assert.deepEqual(coveringProfiles(agents, ask, () => 5).map((p) => p.name), ["a", "b"]);
  });
});

describe("restartCostWarning (ticket 396)", () => {
  it("warns only for a session at or above the size limit, naming the profile", () => {
    assert.equal(restartCostWarning(undefined, "x"), undefined);
    assert.equal(restartCostWarning(PROFILE_RESTART_WARN_TOKENS - 1, "x"), undefined);
    assert.match(restartCostWarning(120_000, "ghidra-worker") ?? "", /about 120k tokens.*profile ghidra-worker.*uncached.*again/);
  });
});
