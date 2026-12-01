import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { explainMcpFailure, mcpCompletions, mcpEntry, mcpListLines, mcpNotConnectedNote, mcpServerConnected, parseMcpStatus, skillForServer, skillWrittenAt } from "../src/mcp.ts";

describe("explainMcpFailure", () => {
  it("says a proxy page is probably answering when the sign-in got HTML instead of JSON, and keeps pi's text", () => {
    const text = `Sign-in failed: Unexpected token '<', "<!DOCTYPE "... is not valid JSON`;
    const out = explainMcpFailure(text) ?? "";
    assert.match(out, /answered with a web page where it should have sent JSON/);
    assert.match(out, /reverse proxy/);
    assert.match(out, /\.well-known\/oauth/);
    assert.ok(out.endsWith(`pi's own message: Unexpected token '<', "<!DOCTYPE "... is not valid JSON`));
  });

  it("recognises an unreachable server and a rejected certificate", () => {
    assert.match(explainMcpFailure("Sign-in failed: fetch failed") ?? "", /could not be reached/);
    assert.match(explainMcpFailure("Sign-in failed: connect ECONNREFUSED 127.0.0.1:8080") ?? "", /could not be reached/);
    assert.match(explainMcpFailure("Sign-in failed: self-signed certificate") ?? "", /certificate was not accepted/);
  });

  it("leaves other messages, and other sign-in failures, as pi wrote them", () => {
    assert.equal(explainMcpFailure("Sign-in cancelled."), undefined);
    assert.equal(explainMcpFailure("Sign-in failed: access_denied"), undefined);
    assert.equal(explainMcpFailure("reconnected to the toriel daemon"), undefined);
  });
});

const STATUS = [
  "mealie: connected, 12 tools (direct)",
  "freecad: failed (direct)",
  "    connect ECONNREFUSED 127.0.0.1:39280",
  "sentry: needs sign-in, run /mcp login sentry (direct)",
  "old: disabled (direct)",
  "config error: bad.json is not valid JSON",
  "overridden: docs (project entry wins)",
].join("\n");

describe("parseMcpStatus", () => {
  it("reads one server per unindented line and skips errors and overrides", () => {
    assert.deepEqual(parseMcpStatus(STATUS).map((s) => s.name), ["mealie", "freecad", "sentry", "old"]);
  });

  it("keeps the state text as the detail, without the indented error tail", () => {
    const freecad = parseMcpStatus(STATUS).find((s) => s.name === "freecad");
    assert.equal(freecad?.detail, "failed (direct)");
  });

  it("finds no servers in the 'none configured' message or in an empty reply", () => {
    assert.deepEqual(parseMcpStatus("No MCP servers configured. Add them to /x/mcp.json or .pi/mcp.json."), []);
    assert.deepEqual(parseMcpStatus(""), []);
  });
});

describe("mcpCompletions", () => {
  const servers = parseMcpStatus(STATUS);

  it("offers the actions for the first word, narrowed by what is typed", () => {
    assert.deepEqual(mcpCompletions("", servers).map((c) => c.value), ["list", "status ", "explore ", "add ", "remove ", "token ", "reconnect ", "login ", "logout "]);
    assert.deepEqual(mcpCompletions("lo", servers).map((c) => c.value), ["login ", "logout "]);
  });

  it("offers the servers after reconnect, login or logout, each with its state", () => {
    const out = mcpCompletions("reconnect ", servers);
    assert.deepEqual(out.map((c) => c.value), ["reconnect mealie", "reconnect freecad", "reconnect sentry", "reconnect old"]);
    assert.equal(out[1]?.description, "failed (direct)");
  });

  it("narrows servers by the start of their name, ignoring case", () => {
    assert.deepEqual(mcpCompletions("login SE", servers).map((c) => c.value), ["login sentry"]);
  });

  it("offers the servers after explore, like the other per-server actions", () => {
    assert.deepEqual(mcpCompletions("explore fr", servers).map((c) => c.value), ["explore freecad"]);
  });

  it("has nothing to add after list or an unknown action", () => {
    assert.deepEqual(mcpCompletions("list ", servers), []);
    assert.deepEqual(mcpCompletions("frobnicate ", servers), []);
  });
});

describe("mcpEntry", () => {
  it("treats a URL as a remote server", () => {
    assert.deepEqual(mcpEntry(["http://127.0.0.1:1/mcp"]), { url: "http://127.0.0.1:1/mcp" });
  });

  it("treats anything else as a command with its arguments", () => {
    assert.deepEqual(mcpEntry(["npx", "-y", "pkg"]), { command: "npx", args: ["-y", "pkg"] });
    assert.deepEqual(mcpEntry(["server"]), { command: "server" });
  });

  it("rejects an empty target and a URL with extra words", () => {
    assert.throws(() => mcpEntry([]), /URL or a command/);
    assert.throws(() => mcpEntry(["https://x/mcp", "extra"]), /no further/);
  });
});

describe("skillForServer", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-skills-"));
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("names the matching skill directory by name, ignoring case", () => {
    fs.mkdirSync(path.join(dir, "mealie-recipe-import"), { recursive: true });
    fs.writeFileSync(path.join(dir, "mealie-recipe-import", "SKILL.md"), "# import recipes into the Mealie server\n");
    fs.mkdirSync(path.join(dir, "vikunja-mcp"), { recursive: true });
    fs.writeFileSync(path.join(dir, "vikunja-mcp", "SKILL.md"), "# a skill that mentions nothing else\n");
    fs.mkdirSync(path.join(dir, "other"), { recursive: true });
    fs.writeFileSync(path.join(dir, "other", "SKILL.md"), "# unrelated\n");
    assert.equal(skillForServer([dir], "mealie"), "mealie-recipe-import");
    assert.equal(skillForServer([dir], "MEALIE"), "mealie-recipe-import");
    assert.equal(skillForServer([dir], "vikunja"), "vikunja-mcp");
    assert.equal(skillForServer([dir], "nope"), undefined);
  });

  it("prefers the closest name to a longer one that only contains it, whatever order the directory lists them in (ticket 381)", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-skill-rank-"));
    for (const name of ["github-mcp", "ghidra-mcp-bethington-setup", "ghidra", "git-mcp", "gitlab-notes"]) {
      fs.mkdirSync(path.join(d, name), { recursive: true });
    }
    assert.equal(skillForServer([d], "git"), "git-mcp");
    assert.equal(skillForServer([d], "github"), "github-mcp");
    assert.equal(skillForServer([d], "ghidra"), "ghidra");
    assert.equal(skillForServer([d], "lab"), "gitlab-notes", "a name only contained still matches when nothing closer does");
    fs.rmSync(d, { recursive: true, force: true });
  });

  it("treats a missing skills dir as no skills at all", () => {
    assert.equal(skillForServer([path.join(dir, "gone")], "mealie"), undefined);
  });

  it("does not match on SKILL.md body text when the directory name does not match", () => {
    const regDir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-skill-reg-"));
    fs.mkdirSync(path.join(regDir, "freecad-mcp"), { recursive: true });
    fs.writeFileSync(path.join(regDir, "freecad-mcp", "SKILL.md"), "# Drive FreeCAD and interact with the github MCP server for code review.\n");
    // "github" appears in the body but not in the directory name, so it must not match.
    assert.equal(skillForServer([regDir], "github"), undefined);
    // Positive name-based case: "freecad" matches the directory name.
    assert.equal(skillForServer([regDir], "freecad"), "freecad-mcp");
    fs.rmSync(regDir, { recursive: true, force: true });
  });

  it("scans extension-provided skills roots too: a closer name wins across dirs, dir order wins ties", () => {
    // the real layout: ~/.pi/agent/skills plus ~/.pi/agent/<extension>/skills
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-agent-"));
    fs.mkdirSync(path.join(root, "skills", "other-vikunja-skill"), { recursive: true });
    fs.writeFileSync(path.join(root, "skills", "other-vikunja-skill", "SKILL.md"), "# unrelated\n");
    fs.mkdirSync(path.join(root, "pi-hermes-memory", "skills", "vikunja-mcp"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "pi-hermes-memory", "skills", "vikunja-mcp", "SKILL.md"),
      "# the vikunja job board workflow\n",
    );
    const dirs = [path.join(root, "skills"), path.join(root, "pi-hermes-memory", "skills")];
    // the explored skill (vikunja-mcp, rank 1) beats an earlier dir's weak "contains" match (rank 3): which skill is the
    // server's must not ride readdir order across dirs (ticket 381)
    assert.equal(skillForServer(dirs, "vikunja"), "vikunja-mcp");
    assert.equal(skillForServer([path.join(root, "pi-hermes-memory", "skills")], "vikunja"), "vikunja-mcp");
    // an equally close match in the earlier dir wins on dir order
    fs.mkdirSync(path.join(root, "skills", "va-1"), { recursive: true });
    fs.mkdirSync(path.join(root, "pi-hermes-memory", "skills", "va-2"), { recursive: true });
    assert.equal(skillForServer(dirs, "va"), "va-1", "equally close in both dirs: the earlier dir wins");
  });
});

describe("skillWrittenAt (ticket 381)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-written-"));
  const old = new Date(Date.now() - 40 * 86_400_000);
  fs.mkdirSync(path.join(root, "skills", "git-mcp"), { recursive: true });
  fs.writeFileSync(path.join(root, "skills", "git-mcp", "SKILL.md"), "# git\n");
  fs.utimesSync(path.join(root, "skills", "git-mcp", "SKILL.md"), old, old);
  fs.mkdirSync(path.join(root, "skills", "old"), { recursive: true });
  fs.utimesSync(path.join(root, "skills", "old"), old, old); // a skill dir with no SKILL.md: the dir's own mtime stands in
  fs.mkdirSync(path.join(root, "skills", "github-mcp"), { recursive: true });
  fs.writeFileSync(path.join(root, "skills", "github-mcp", "SKILL.md"), "# fresh\n");
  const weak = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-written-weak-"));
  fs.mkdirSync(path.join(weak, "ghidra"), { recursive: true });
  fs.writeFileSync(path.join(weak, "ghidra", "SKILL.md"), "# another server's skill, freshly written\n");
  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(weak, { recursive: true, force: true });
  });

  it("takes the skill file's date, falling back to the entry's own mtime, and reads nothing for no close match", () => {
    const dirs = [path.join(root, "skills")];
    const at = skillWrittenAt(dirs, "git");
    assert.notEqual(at, undefined);
    assert.ok(Math.abs(new Date(at as string).getTime() - old.getTime()) < 60_000, "the SKILL.md's mtime, not now");
    assert.notEqual(skillWrittenAt(dirs, "old"), undefined, "no SKILL.md: the entry's own mtime stands in");
    assert.equal(skillWrittenAt(dirs, "nothing"), undefined);
  });

  it("gives no date for a weak contains match: its file must not stand in for a record", () => {
    // for a server named "r", only ghidra exists and only as a contains (rank 3) match: no date, so the verdict is back
    // to "no record" and bare /mcp explore picks the server up
    assert.equal(skillWrittenAt([weak], "r"), undefined);
    assert.notEqual(skillWrittenAt([weak], "ghidra"), undefined, "an exact match keeps its date");
  });

  it("ignores a same-server weak match when a closer entry exists elsewhere-in-dir", () => {
    // "git" matches git-mcp (rank 1) and github-mcp (rank 3): the close one's date, never the weak one's
    const at = skillWrittenAt([path.join(root, "skills")], "git");
    assert.ok(Math.abs(new Date(at as string).getTime() - old.getTime()) < 60_000, "git-mcp's old date, not github-mcp's fresh one");
  });
});

describe("mcpListLines", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-list-skills-"));
  fs.mkdirSync(path.join(dir, "mealie-recipe-import"), { recursive: true });
  fs.writeFileSync(path.join(dir, "mealie-recipe-import", "SKILL.md"), "# import recipes into the Mealie server\n");
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("appends the skill to every server line and passes non-server lines through", () => {
    assert.deepEqual(mcpListLines(STATUS, [dir]), [
      "mealie: connected, 12 tools (direct) - skill: mealie-recipe-import",
      "freecad: failed (direct) - no matching skill (/mcp explore freecad)",
      "    connect ECONNREFUSED 127.0.0.1:39280",
      "sentry: needs sign-in, run /mcp login sentry (direct) - no matching skill (/mcp explore sentry)",
      "old: disabled (direct) - no matching skill (/mcp explore old)",
      "config error: bad.json is not valid JSON",
      "overridden: docs (project entry wins)",
    ]);
  });

  it("keeps the whole state text and points at /mcp explore when no skills exist", () => {
    assert.deepEqual(mcpListLines("mealie: connected, 12 tools (direct)", []), [
      "mealie: connected, 12 tools (direct) - no matching skill (/mcp explore mealie)",
    ]);
  });

  it("replaces pi's none-configured message, which points at a file toriel does not use (ticket 216)", () => {
    const none = "No MCP servers configured. Add them to /x/mcp.json or .pi/mcp.json.";
    assert.match(mcpListLines(none, [dir])[0] ?? "", /^No MCP servers are configured\. \/mcp add <name> <url \| command args\.\.\.> adds one to .*mcp\.yaml\.$/);
  });
});

describe("mcpServerConnected", () => {
  it("is true only for a server listed as connected", () => {
    assert.equal(mcpServerConnected(STATUS, "mealie"), true);
    assert.equal(mcpServerConnected(STATUS, "freecad"), false);
    assert.equal(mcpServerConnected(STATUS, "sentry"), false);
    assert.equal(mcpServerConnected(STATUS, "nosuch"), false);
  });
});

describe("mcpNotConnectedNote (ticket 346)", () => {
  it("says a connecting server is still connecting, and any other is not connected with the fix", () => {
    const text = "gdb: connecting (deferred)\nfreecad: failed (direct)";
    assert.match(mcpNotConnectedNote(text, "gdb"), /^still connecting - try again/);
    assert.equal(mcpNotConnectedNote(text, "freecad"), "not connected - /mcp reconnect freecad");
    assert.equal(mcpNotConnectedNote(text, "nosuch"), "not connected - /mcp reconnect nosuch");
  });
});
