import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { spawn } from "node:child_process";
import { type Client, type Harness, type Msg, startDaemon, withoutSessionEnv } from "./helpers.ts";
import { readPresets } from "../src/permission-presets.ts";

const UUID = "11111111-2222-4333-8444-555555555555";
const harnesses: Harness[] = [];
const agentDirs: string[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop();
  }
  for (const d of agentDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
const start = async (env: Record<string, string> = {}) => {
  const h = await startDaemon(env);
  harnesses.push(h);
  return h;
};

/** A connection that has announced itself as a controller (as the real one does with its first line), so it may change grants. */
async function controller(h: Harness): Promise<Client> {
  const c = await h.connect();
  await c.request({ type: "list" });
  return c;
}

const isSettled = (m: Msg) => m.type === "event" && m.event?.type === "agent_settled";

/** A session that has answered once, so it has a UUID. */
async function savedSession(h: Harness): Promise<{ c: Client; session: number; uuid: string }> {
  const c = await h.connect();
  const { sessionId } = await c.request({ type: "spawn", cwd: h.dir });
  await c.waitFor((m) => m.type === "history" && m.session === sessionId);
  await c.request({ type: "prompt", session: sessionId, message: "hi" });
  await c.waitFor(isSettled);
  for (let i = 0; i < 40; i++) {
    const uuid = c.sessions().find((s) => s.id === sessionId)?.sessionId;
    if (uuid) {
      return { c, session: sessionId, uuid };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the session never reported an id");
}

describe("daemon: permission grants", () => {
  it("adds, lists and revokes grants, and reports them in the session list", async () => {
    const h = await start();
    const { c, session, uuid } = await savedSession(h);
    const added = await c.request({ type: "permission_add", session, surface: "bash", pattern: "git status", for: "1h" });
    assert.match(added.echo, /^granted bash "git status" until /);
    assert.equal(added.grant.dormant, false);
    assert.equal(added.grant.session, uuid);
    const typed = await c.request({ type: "permission_add", session, surface: "mcp", pattern: "exa:*", source: "command", for: "1m" });
    assert.match(typed.echo, /note: pi asks about MCP tools by their full name.*did you mean "mcp__exa__\*"/, "a typed pattern pi never asks with is flagged (ticket 356)");
    const fromDialog = await c.request({ type: "permission_add", session, surface: "mcp", pattern: "exa:*", source: "dialog" });
    assert.doesNotMatch(fromDialog.echo, /note:/, "what pi suggested is never flagged");
    const { grants } = await c.request({ type: "permission_list", session });
    assert.deepEqual(grants.map((g: Msg) => [g.id, g.surface, g.pattern, g.source, g.expiresAt === null]), [[1, "bash", "git status", "command", false], [2, "mcp", "exa:*", "dialog", true]]);
    const meta = await (async () => {
      for (let i = 0; i < 40; i++) {
        const m = c.sessions().find((s) => s.id === session);
        if (m?.grants === 2) {
          return m;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("the session list never showed the grants");
    })();
    assert.equal(typeof meta.nextGrantExpiry, "number");
    const revoked = await c.request({ type: "permission_revoke", session, ref: "#1" });
    assert.equal(revoked.count, 1);
    assert.equal((await c.request({ type: "permission_revoke", session, ref: "exa:*" })).count, 1);
    assert.deepEqual((await c.request({ type: "permission_list", session })).grants, []);
    await assert.rejects(c.request({ type: "permission_revoke", session, ref: "9" }), /no permission grant #9/);
    await assert.rejects(c.request({ type: "permission_revoke", session }), /revoke which grant/);
  });

  it("revokes everything in a session at once, leaving other sessions' grants", async () => {
    const h = await start();
    const c = await controller(h);
    await c.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "a" });
    await c.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "b" });
    await c.request({ type: "permission_add", uuid: "other", surface: "bash", pattern: "a" });
    assert.equal((await c.request({ type: "permission_list" })).grants.length, 3);
    assert.equal((await c.request({ type: "permission_revoke", uuid: UUID, all: true })).count, 2);
    assert.deepEqual((await c.request({ type: "permission_list" })).grants.map((g: Msg) => g.session), ["other"]);
  });

  it("refuses file-path surfaces, bad lifetimes and a missing session in words", async () => {
    const h = await start();
    const c = await controller(h);
    await assert.rejects(c.request({ type: "permission_add", uuid: UUID, surface: "path_write", pattern: "/tmp/*" }), /file-path/);
    await assert.rejects(c.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "ls", for: "soonish" }), /cannot read "soonish" as a duration/);
    await assert.rejects(c.request({ type: "permission_add", surface: "bash", pattern: "ls" }), /needs a session/);
    await assert.rejects(
      c.request({ type: "permission_add", uuid: UUID, surface: "mcp__github__get_me", pattern: "r1", source: "command" }),
      /"mcp__github__get_me" is not a surface on its own.*nothing was granted.*\/permissions add mcp "mcp__github__get_me"/,
      "the tool id typed where the surface goes (ticket 387)",
    );
    assert.equal((await c.request({ type: "permission_list", uuid: UUID })).grants.length, 0, "no grant was made");
    assert.equal((await c.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "ls", for: "never" })).grant.expiresAt, null);
    assert.equal((await c.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "ls", for: "session" })).grant.expiresAt, null);
  });

  it("lets the link's check allow a covered ask and defer an uncovered one, without becoming a controller", async () => {
    const h = await start();
    const c = await controller(h);
    await c.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "sudo -V" });
    const link = await h.connect();
    const hit = await link.request({ type: "permission_check", uuid: UUID, grants: [{ surface: "bash", pattern: "sudo -V" }], value: "sudo -V" });
    assert.deepEqual([hit.allow, hit.grants], [true, [1]]);
    assert.equal((await link.request({ type: "permission_check", uuid: UUID, grants: [{ surface: "bash", pattern: "sudo -s" }] })).allow, false);
    assert.equal((await link.request({ type: "permission_check", uuid: "someone-else", grants: [{ surface: "bash", pattern: "sudo -V" }] })).allow, false);
    assert.equal((await link.request({ type: "permission_check", uuid: UUID, grants: [] })).allow, false);
    assert.equal((await link.request({ type: "permission_check", uuid: UUID, grants: "nope" as never })).allow, false);
    assert.equal(link.messages.some((m) => m.type === "sessions" || m.type === "history"), false, "a check is a one-shot call, not a controller attach");
  });

  it("answers a probe from the grants with the expiry, and leaves the dialog's suggestion alone (ticket 94)", async () => {
    const h = await start();
    const { c, session, uuid } = await savedSession(h);
    await c.request({ type: "permission_add", uuid, surface: "bash", pattern: "ls*", for: "1h" });
    await c.request({ type: "permission_add", uuid, surface: "bash", pattern: "pwd" });
    const link = await h.connect();
    const timed = await link.request({ type: "permission_check", uuid, grants: [{ surface: "bash", pattern: "ls -l" }], probe: true });
    assert.deepEqual([timed.allow, typeof timed.expiresAt], [true, "number"]);
    assert.ok(timed.expiresAt > Date.now() && timed.expiresAt <= Date.now() + 3_600_000);
    const open = await link.request({ type: "permission_check", uuid, grants: [{ surface: "bash", pattern: "pwd" }], probe: true });
    assert.deepEqual([open.allow, open.expiresAt], [true, null], "a grant until revoked has no expiry");
    assert.equal((await link.request({ type: "permission_check", uuid, grants: [{ surface: "bash", pattern: "rm x" }], probe: true })).allow, false);
    // a probe must not stand in for a real ask's suggestion: the next dialog gets none
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
    assert.equal(dialog.request.toriel, undefined);
  });

  it("does not let an expired grant allow anything", async () => {
    const h = await start();
    const c = await controller(h);
    await c.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "ls", for: "1s" });
    assert.equal((await c.request({ type: "permission_check", uuid: UUID, grants: [{ surface: "bash", pattern: "ls" }] })).allow, true);
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal((await c.request({ type: "permission_check", uuid: UUID, grants: [{ surface: "bash", pattern: "ls" }] })).allow, false);
    assert.deepEqual((await c.request({ type: "permission_list", uuid: UUID })).grants, []);
  });

  it("logs every ui_response, and refuses one that matches no pending dialog (tickets 249, 270)", async () => {
    const h = await start();
    const { c, session } = await savedSession(h);
    await c.request({ type: "prompt", session, message: "/ask-select" });
    await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
    await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "No" } });
    await assert.rejects(c.request({ type: "ui_response", session, response: { id: "stale-9", value: "Yes" } }), /already answered/);
    const log = fs.readFileSync(path.join(h.dir, "daemon.log"), "utf8");
    assert.match(log, new RegExp(`session ${session} ui_response ask-select-1\\n`));
    assert.match(log, new RegExp(`session ${session} ui_response stale-9 refused: already answered or gone \\(pending: none\\)`));
  });

  it("hands the uncovered ask's suggested grant to the dialog that follows, once", async () => {
    const h = await start();
    const { c, session, uuid } = await savedSession(h);
    const link = await h.connect();
    await link.request({ type: "permission_check", uuid, grants: [{ surface: "bash", pattern: "sudo -V" }], value: "sudo -V" });
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
    assert.deepEqual(dialog.request.toriel, { grants: [{ surface: "bash", pattern: "sudo -V" }] });
    assert.equal(dialog.request.options[0], "Yes", "pi's own options are untouched");
    await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "No" } });
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const again = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1" && m !== dialog);
    assert.equal(again.request.toriel, undefined, "the suggestion was used up by the first dialog");
  });

  it("names the session's current preset on a prompt whose grant could go into it, and not once the session unloads it", async () => {
    const h = await start();
    const { c, session, uuid } = await savedSession(h);
    await c.request({ type: "permission_preset", action: "new", session, name: "review" });
    const link = await h.connect();
    await link.request({ type: "permission_check", uuid, grants: [{ surface: "bash", pattern: "sudo -V" }], value: "sudo -V" });
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
    assert.deepEqual(dialog.request.toriel, { grants: [{ surface: "bash", pattern: "sudo -V" }], preset: "review" });
    await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "No" } });
    await c.request({ type: "permission_preset", action: "unload", session });
    await link.request({ type: "permission_check", uuid, grants: [{ surface: "bash", pattern: "sudo -V" }], value: "sudo -V" });
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const again = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1" && m !== dialog);
    assert.deepEqual(again.request.toriel, { grants: [{ surface: "bash", pattern: "sudo -V" }] });
  });

  it("matches a long command that pi wrapped across lines, and ignores a suggestion for another command", async () => {
    const long = "sudo dnf install --assumeyes some-quite-long-package-name";
    const h = await start({ FAKE_PI_ASK_COMMAND: long });
    const { c, session, uuid } = await savedSession(h);
    const link = await h.connect();
    await link.request({ type: "permission_check", uuid, grants: [{ surface: "bash", pattern: long }], value: long });
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
    assert.match(dialog.request.title, /\n/);
    assert.deepEqual(dialog.request.toriel?.grants, [{ surface: "bash", pattern: long }]);
    await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "No" } });
    await link.request({ type: "permission_check", uuid, grants: [{ surface: "bash", pattern: "rm -rf x" }], value: "rm -rf x" });
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const other = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1" && m !== dialog);
    assert.equal(other.request.toriel, undefined);
  });

  it("keeps the suggestion when an unrelated dialog arrives before the one it belongs to", async () => {
    const h = await start();
    const { c, session, uuid } = await savedSession(h);
    const link = await h.connect();
    await link.request({ type: "permission_check", uuid, grants: [{ surface: "bash", pattern: "sudo -V" }], value: "sudo -V" });
    await c.request({ type: "prompt", session, message: "/ask" });
    const other = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-1");
    assert.equal(other.request.toriel, undefined, "a confirm dialog never carries a grant");
    await c.request({ type: "ui_response", session, response: { id: "ask-1", confirmed: false } });
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
    assert.deepEqual(dialog.request.toriel, { grants: [{ surface: "bash", pattern: "sudo -V" }] });
  });

  describe("file-path asks", () => {
    const ask = { surface: "path_write", pattern: "/p/deep/docs/*" };

    /** A session with a file-path prompt open, as pi raises one: the link reported the ask, then the dialog came. */
    async function pathPrompt() {
      const h = await start();
      const { c, session, uuid } = await savedSession(h);
      const link = await h.connect();
      const raise = async () => {
        await link.request({ type: "permission_check", uuid, grants: [ask], value: "sudo -V" });
        await c.request({ type: "prompt", session, message: "/ask-select" });
      };
      await raise();
      const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      return { c, session, uuid, link, raise, dialog, h };
    }

    /** The fake pi gives every prompt the same id, so the second one is the second such request. */
    const secondDialog = async (c: Client) => {
      const dialogs = () => c.messages.filter((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      await c.waitFor(() => dialogs().length >= 2);
      return dialogs().at(-1) as Msg;
    };

    it("carries the grant pi suggested, so the prompt can offer toriel's rows", async () => {
      const { dialog } = await pathPrompt();
      assert.deepEqual(dialog.request.toriel, { grants: [ask] });
    });

    it("makes a grant only from the open prompt, for a surface it asked about, with whatever pattern the user chose", async () => {
      const { c, session } = await pathPrompt();
      const add = (extra: Record<string, unknown>) => c.request({ type: "permission_add", session, surface: "path_write", for: "1h", source: "dialog", ...extra });
      await assert.rejects(add({ pattern: "/p/*" }), /answering the file-path prompt/, "no prompt named");
      await assert.rejects(add({ pattern: "/p/*", dialog: "some-other-prompt" }), /answering the file-path prompt/, "not the prompt that is open");
      await assert.rejects(c.request({ type: "permission_add", session, surface: "external_directory", pattern: "/p/*", dialog: "ask-select-1" }), /asked about nothing on "external_directory"/, "another surface than the one asked");
      assert.equal((await add({ pattern: "/p/deep/docs/one.md", dialog: "ask-select-1" })).grant.pattern, "/p/deep/docs/one.md", "narrower than the suggestion is the user's call");
      const ok = await add({ pattern: "/p/*", dialog: "ask-select-1" });
      assert.equal(ok.grant.surface, "path_write");
      assert.equal(ok.grant.source, "dialog");
    });

    it("keeps both halves of a directory ask (the directory and its contents), one request each (ticket 249)", async () => {
      const h = await start();
      const { c, session, uuid } = await savedSession(h);
      const link = await h.connect();
      const dir = [{ surface: "path_write", pattern: "/p/deep" }, { surface: "path_write", pattern: "/p/deep/*" }];
      await link.request({ type: "permission_check", uuid, grants: dir, value: "sudo -V" });
      await c.request({ type: "prompt", session, message: "/ask-select" });
      await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      const add = (pattern: string) => c.request({ type: "permission_add", session, surface: "path_write", pattern, for: "1h", source: "dialog", dialog: "ask-select-1" });
      assert.equal((await add("/p/deep")).grant.pattern, "/p/deep");
      assert.equal((await add("/p/deep/*")).grant.pattern, "/p/deep/*");
      await assert.rejects(c.request({ type: "permission_add", session, surface: "path_read", pattern: "/p/deep", for: "1h", source: "dialog", dialog: "ask-select-1" }), /asked about nothing/, "but only on a surface the prompt asked about");
    });

    it("refuses a file-path grant once the prompt is answered, and from /permissions add", async () => {
      const { c, session } = await pathPrompt();
      await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "Yes" } });
      await assert.rejects(c.request({ type: "permission_add", session, surface: "path_write", pattern: "/p/*", dialog: "ask-select-1", source: "dialog" }), /answering the file-path prompt/);
      await assert.rejects(c.request({ type: "permission_add", session, surface: "path_write", pattern: "/p/*", source: "command" }), /answering the file-path prompt/);
    });

    it("makes no grant for a prompt about the grants file or pi's config, even one pi wrapped across lines", async () => {
      // pi's own directory is protected; the daemon reads it from PI_CODING_AGENT_DIR
      const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-agentdir-"));
      const file = path.join(agentDir, "settings.json");
      const pattern = `${agentDir}/*`;
      const h = await start({ PI_CODING_AGENT_DIR: agentDir, FAKE_PI_ASK_COMMAND: `cat ${file}` });
      const { c, session, uuid } = await savedSession(h);
      const link = await h.connect();
      await link.request({ type: "permission_check", uuid, grants: [{ surface: "path_read", pattern }], value: `cat ${file}` });
      await c.request({ type: "prompt", session, message: "/ask-select" });
      const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      assert.match(dialog.request.title, /\n/, "the fake wraps the command, as pi does");
      assert.deepEqual(dialog.request.toriel, { protectedAsk: true }, "the controller is told, instead of being offered rows that could only be refused");
      await assert.rejects(c.request({ type: "permission_add", session, surface: "path_read", pattern, dialog: "ask-select-1", source: "dialog" }), /always asked about/);
    });

    it("marks a protected prompt as such even when the link reported nothing for it (no grants link, or no match)", async () => {
      const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-agentdir-"));
      const h = await start({ PI_CODING_AGENT_DIR: agentDir, FAKE_PI_ASK_COMMAND: `cat ${path.join(agentDir, "settings.json")}` });
      const { c, session } = await savedSession(h);
      await c.request({ type: "prompt", session, message: "/ask-select" });
      const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      assert.deepEqual(dialog.request.toriel, { protectedAsk: true });
    });

    it("marks a protected prompt however the path is spelled: relative, or with a detour", async () => {
      for (const command of ["cat ../.pi/agent/mcp.json", "cat x/../.pi/agent/mcp.json"]) {
        const h = await start({ FAKE_PI_ASK_COMMAND: command });
        const { c, session } = await savedSession(h);
        await c.request({ type: "prompt", session, message: "/ask-select" });
        const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
        assert.deepEqual(dialog.request.toriel, { protectedAsk: true }, command);
      }
    });

    it("does not mark an ordinary prompt", async () => {
      const { dialog } = await pathPrompt();
      assert.equal(dialog.request.toriel?.protectedAsk, undefined);
    });

    it("does not mark a prompt about the agent-maintained memory store, but still refuses a grant for pi's own files (ticket 246)", async () => {
      const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-hermes-"));
      const skill = path.join(agentDir, "pi-hermes-memory", "skills", "x", "SKILL.md");
      const pattern = `${agentDir}/*`;
      const h = await start({ PI_CODING_AGENT_DIR: agentDir, FAKE_PI_ASK_COMMAND: `cat ${skill}` });
      const { c, session, uuid } = await savedSession(h);
      const link = await h.connect();
      await link.request({ type: "permission_check", uuid, grants: [{ surface: "path_read", pattern }], value: `cat ${skill}` });
      await c.request({ type: "prompt", session, message: "/ask-select" });
      const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      assert.equal(dialog.request.toriel?.protectedAsk, undefined, "a hermes skill is carved out of the whole-tree protection");
      assert.ok(dialog.request.toriel?.grants?.length, "the suggestion rides along, so the dialog can offer grant rows");
      const added = await c.request({ type: "permission_add", session, surface: "path_read", pattern, dialog: "ask-select-1", source: "dialog" });
      assert.equal(added.grant.pattern, pattern);
    });

    it("saves a directory grant into the session's preset from the open prompt, and the preset then answers a later ask itself (ticket 400)", async () => {
      const { c, session, raise } = await pathPrompt();
      await c.request({ type: "permission_preset", action: "new", session, name: "work" });
      // the prompt that was open before the preset existed does not carry it; a new one does
      await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "No" } });
      await raise();
      const dialog = await secondDialog(c);
      assert.equal(dialog.request.toriel?.preset, "work", "a file-path prompt offers the save-to-preset row");
      const save = (extra: Record<string, unknown>) => c.request({ type: "permission_add", session, surface: "path_write", pattern: "/p/*", source: "dialog", preset: "work", ...extra });
      await assert.rejects(save({}), /answering the file-path prompt/, "only as the answer to the open prompt, as for a grant of the session's own");
      const saved = await save({ dialog: "ask-select-1" });
      assert.match(saved.echo, /^saved path_write "\/p\/\*" to preset work/);
      assert.doesNotMatch(saved.echo, /WARNING/, "a project directory is not flagged");
      assert.deepEqual(((await c.request({ type: "permission_list", session })).grants as Msg[]).map((g) => [g.surface, g.pattern, g.preset]), [["path_write", "/p/*", "work"]]);
      await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "Yes" } });
      await raise();
      const notice = await c.waitFor((m) => m.type === "notice" && /allowed by permission grant/.test(m.text));
      assert.match(notice.text, /sudo -V/, "the next ask was answered from the preset, with no controller asked");
    });

    it("warns when a directory grant saved to a preset is obviously wide (ticket 400)", async () => {
      const { c, session, raise } = await pathPrompt();
      await c.request({ type: "permission_preset", action: "new", session, name: "work" });
      await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "No" } });
      await raise();
      await secondDialog(c);
      const saved = await c.request({ type: "permission_add", session, surface: "path_write", pattern: "~/*", source: "dialog", preset: "work", dialog: "ask-select-1" });
      assert.match(saved.echo, /WARNING: this covers your whole home directory/);
    });

    it("names an obviously wide directory grant that /permissions new moves into a preset (ticket 400)", async () => {
      const { c, session } = await pathPrompt();
      await c.request({ type: "permission_add", session, surface: "path_write", pattern: "~/*", source: "dialog", dialog: "ask-select-1" });
      const made = await c.request({ type: "permission_preset", action: "new", session, name: "wide" });
      assert.equal(made.riskyPaths.length, 1);
      assert.match(made.riskyPaths[0], /path_write "~\/\*" \(your whole home directory, including its keys and configuration\)/);
      const list = (await c.request({ type: "permission_list", session })).grants as Msg[];
      assert.deepEqual(list.map((g) => [g.surface, g.pattern, g.preset]), [["path_write", "~/*", "wide"]], "the grant lives in the preset now, held once");
    });

    it("answers a later prompt the grant covers itself, before any controller sees it", async () => {
      const { c, session, raise } = await pathPrompt();
      await c.request({ type: "permission_add", session, surface: "path_write", pattern: "/p/*", for: "session", source: "dialog", dialog: "ask-select-1" });
      await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "Yes" } });
      const prompts = () => c.messages.filter((m) => m.type === "ui_request" && m.request?.id === "ask-select-1").length;
      assert.equal(prompts(), 1);
      await raise();
      const notice = await c.waitFor((m) => m.type === "notice" && /allowed by permission grant #\d+/.test(m.text));
      assert.match(notice.text, /sudo -V/);
      assert.match(notice.text, /^allowed by permission grant #\d+: /, "one grant is named once (ticket 205)");
      assert.equal(notice.durable, true, "a security-relevant fact is a transcript row, not a flash");
      assert.equal(prompts(), 1, "the covered prompt never reached the controller");
    });
  });

  describe("deny-after (ticket 88)", () => {
    const denied = (c: Client) => c.waitFor((m) => m.type === "notice" && /^denied automatically/.test(m.text));
    const sawDenied = (c: Client) => c.messages.some((m) => m.type === "notice" && /^denied automatically/.test(m.text));

    it("is off by default: a prompt nobody answers just waits", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test", TORIEL_DENY_MIN_MS: "500" });
      const { c, session } = await savedSession(h);
      await c.request({ type: "prompt", session, message: "/ask-select" });
      await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(sawDenied(c), false);
      assert.equal((await c.request({ type: "deny_after", session, after: "status" })).ms, undefined);
    });

    it("denies a prompt nobody answered in time, says so durably, and clears the open dialog", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test", TORIEL_DENY_MIN_MS: "500" });
      const { c, session } = await savedSession(h);
      const set = await c.request({ type: "deny_after", session, after: "1 second" });
      assert.equal(set.ms, 1000);
      await c.request({ type: "prompt", session, message: "/ask-select" });
      await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      const notice = await denied(c);
      assert.match(notice.text, /^denied automatically: nobody answered in 1s: npm test/);
      assert.equal(notice.durable, true);
      const meta = await c.waitFor((m) => m.type === "sessions" && m.sessions.some((x: { id: number; pendingDialog: boolean }) => x.id === session && !x.pendingDialog));
      assert.ok(meta, "the badge is gone");
    });

    it("the dialog carries when it will be denied (ticket 220); with deny-after off it carries nothing", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test", TORIEL_DENY_MIN_MS: "500" });
      const { c, session } = await savedSession(h);
      await c.request({ type: "prompt", session, message: "/ask-select" });
      const plain = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      assert.equal(plain.request.toriel?.denyAt, undefined, "off: the dialog renders as before");
      await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "No" } });
      await c.request({ type: "deny_after", session, after: "1 second" });
      const before = Date.now();
      c.messages.length = 0;
      await c.request({ type: "prompt", session, message: "/ask-select" });
      const armed = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      const at = armed.request.toriel?.denyAt;
      assert.equal(typeof at, "number");
      assert.ok(at >= before + 900 && at <= Date.now() + 1100, `denyAt is about a second out: ${at - before}ms`);
      await denied(c);
    });

    it("dismisses a question nobody answered in time (ticket 227), with its own notice", async () => {
      const h = await start({ TORIEL_DENY_MIN_MS: "500" });
      const { c, session } = await savedSession(h);
      await c.request({ type: "deny_after", session, after: "1 second" });
      await c.request({ type: "prompt", session, message: "/ask-question" });
      const q = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "question-1");
      assert.equal(typeof q.request.toriel?.denyAt, "number");
      const notice = await c.waitFor((m) => m.type === "notice" && /^dismissed automatically/.test(m.text));
      assert.match(notice.text, /^dismissed automatically: nobody answered in 1s: Ship it now\?/);
      assert.equal(sawDenied(c), false, "it was not a permission prompt");
    });

    it("an answer in time cancels it, and off or a bad duration is handled", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test", TORIEL_DENY_MIN_MS: "500" });
      const { c, session } = await savedSession(h);
      await c.request({ type: "deny_after", session, after: "1 second" });
      await c.request({ type: "prompt", session, message: "/ask-select" });
      await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      await c.request({ type: "ui_response", session, response: { id: "ask-select-1", value: "Yes" } });
      await new Promise((r) => setTimeout(r, 1600));
      assert.equal(sawDenied(c), false, "the user answered first");
      assert.equal((await c.request({ type: "deny_after", session, after: "off" })).ms, undefined);
      await assert.rejects(c.request({ type: "deny_after", session, after: "soonish" }), /cannot read/);
      await assert.rejects(c.request({ type: "deny_after", session, after: "2 days" }), /between/);
    });
  });

  describe("auto mode (ticket 213)", () => {
    const wantsAnswer = (c: Client) => c.waitFor((m) => m.type === "notice" && /allowed by auto mode/.test(m.text));
    const asked = (c: Client) => c.messages.some((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");

    /** What the grants link reports for an ask before its dialog: why pi asks (a rule the owner wrote, or the default). */
    const reportAsk = async (h: Harness, uuid: string, value: string, rule?: { explicit: boolean; pattern?: string; origin?: string }, grants: Array<{ surface: string; pattern: string }> = []) => {
      const link = await h.connect();
      await link.request({ type: "permission_check", uuid, grants, value, ...(rule ? { rule } : {}) });
    };

    it("never answers a question for the user, even one that offers Yes and No (ticket 227)", async () => {
      const h = await start();
      const { c, session } = await savedSession(h);
      await c.request({ type: "auto_mode", session, on: true });
      await c.request({ type: "prompt", session, message: "/ask-question" });
      await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "question-1");
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(c.messages.some((m) => m.type === "notice" && /allowed by auto mode|auto mode still asks/.test(m.text)), false);
    });

    it("answers an ordinary prompt itself and says so, durably, with what it allowed", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test" });
      const { c, session, uuid } = await savedSession(h);
      const on = await c.request({ type: "auto_mode", session, on: true });
      assert.equal(on.on, true);
      await reportAsk(h, uuid, "npm test", { explicit: false, pattern: "*", origin: "builtin" });
      await c.request({ type: "prompt", session, message: "/ask-select" });
      const notice = await wantsAnswer(c);
      assert.match(notice.text, /^allowed by auto mode: npm test/);
      assert.equal(notice.durable, true);
      assert.equal(asked(c), false, "no controller was asked");
    });

    it("answers the common ask too: the one pi suggests a grant for, whose suggestion the dialog uses up before auto mode looks", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test" });
      const { c, session, uuid } = await savedSession(h);
      await c.request({ type: "auto_mode", session, on: true });
      await reportAsk(h, uuid, "npm test", { explicit: false, pattern: "*", origin: "builtin" }, [{ surface: "bash", pattern: "npm test" }]);
      await c.request({ type: "prompt", session, message: "/ask-select" });
      const notice = await wantsAnswer(c);
      assert.match(notice.text, /^allowed by auto mode: npm test/);
      assert.equal(asked(c), false);
    });

    it("still asks about an explicit rule when the ask carries a grant to suggest, and the prompt still offers the grant", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test" });
      const { c, session, uuid } = await savedSession(h);
      await c.request({ type: "auto_mode", session, on: true });
      await reportAsk(h, uuid, "npm test", { explicit: true, pattern: "npm *", origin: "global" }, [{ surface: "bash", pattern: "npm test" }]);
      await c.request({ type: "prompt", session, message: "/ask-select" });
      const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      assert.deepEqual(dialog.request.toriel, { grants: [{ surface: "bash", pattern: "npm test" }] });
      await c.waitFor((m) => m.type === "notice" && /your permission config asks about this one \(rule "npm \*"\)/.test(m.text));
    });

    it("still asks about what the owner's own config asks about, and says which rule", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test" });
      const { c, session, uuid } = await savedSession(h);
      await c.request({ type: "auto_mode", session, on: true });
      await reportAsk(h, uuid, "npm test", { explicit: true, pattern: "npm *", origin: "global" });
      await c.request({ type: "prompt", session, message: "/ask-select" });
      await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      await c.waitFor((m) => m.type === "notice" && /auto mode still asks about this one: your permission config asks about this one \(rule "npm \*"\)/.test(m.text));
      assert.equal(c.messages.some((m) => m.type === "notice" && /allowed by auto mode/.test(m.text)), false);
    });

    it("asks when the link reported nothing about why (an older link, or a surface it cannot read): not a yes", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test" });
      const { c, session } = await savedSession(h);
      await c.request({ type: "auto_mode", session, on: true });
      await c.request({ type: "prompt", session, message: "/ask-select" });
      await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      await c.waitFor((m) => m.type === "notice" && /auto mode still asks about this one: auto mode cannot tell whether your permission config asks/.test(m.text));
    });

    it("still asks about what is in the floor, and says why", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "git push origin main" });
      const { c, session } = await savedSession(h);
      await c.request({ type: "auto_mode", session, on: true });
      await c.request({ type: "prompt", session, message: "/ask-select" });
      await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      const why = await c.waitFor((m) => m.type === "notice" && /auto mode still asks about this one: .*pushes or publishes/.test(m.text));
      assert.equal(why.durable, undefined, "a flash, not a transcript row");
      assert.equal(c.messages.some((m) => m.type === "notice" && /allowed by auto mode/.test(m.text)), false);
    });

    it("asks as usual after it is switched off", async () => {
      const h = await start({ FAKE_PI_ASK_COMMAND: "npm test" });
      const { c, session } = await savedSession(h);
      await c.request({ type: "auto_mode", session, on: true });
      await c.request({ type: "auto_mode", session, on: false });
      await c.request({ type: "prompt", session, message: "/ask-select" });
      await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
      assert.equal(c.messages.some((m) => m.type === "notice" && /allowed by auto mode/.test(m.text)), false);
    });

    it("toggles with no `on`, shows in the session's meta, and refuses a bad or over-long duration", async () => {
      const h = await start();
      const { c, session } = await savedSession(h);
      const meta = () => c.sessions().find((s) => s.id === session);
      assert.equal((await c.request({ type: "auto_mode", session })).on, true);
      await c.waitFor(() => meta()?.auto === true);
      assert.equal(meta()?.autoUntil, undefined, "no end");
      assert.equal((await c.request({ type: "auto_mode", session })).on, false);
      await c.waitFor(() => meta()?.auto === undefined);
      await assert.rejects(c.request({ type: "auto_mode", session, on: true, for: "soon" }), /cannot read "soon" as a duration/);
      await assert.rejects(c.request({ type: "auto_mode", session, on: true, for: "3d" }), /at most 1d/);
      const timed = await c.request({ type: "auto_mode", session, on: true, for: "2h" });
      assert.ok(timed.until > Date.now() + 119 * 60_000 && timed.until < Date.now() + 121 * 60_000);
      await c.waitFor(() => meta()?.autoUntil === timed.until);
      await assert.rejects(c.request({ type: "auto_mode", session: 9999, on: true }), /no session/);
    });

    it("ends a timed auto mode by itself, with a notice", async () => {
      const h = await start();
      const { c, session } = await savedSession(h);
      await c.request({ type: "auto_mode", session, on: true, for: "1s" });
      const ended = await c.waitFor((m) => m.type === "notice" && /auto mode ended/.test(m.text));
      assert.equal(ended.durable, true);
      await c.waitFor(() => c.sessions().find((s) => s.id === session)?.auto === undefined);
    });
  });

  it("removes a deleted session's grants", async () => {
    const h = await start();
    const { c, session, uuid } = await savedSession(h);
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "ls" });
    await c.request({ type: "permission_add", uuid: "someone-else", surface: "bash", pattern: "ls" });
    await c.request({ type: "delete", session });
    assert.deepEqual((await c.request({ type: "permission_list" })).grants.map((g: Msg) => g.session), ["someone-else"]);
    assert.equal(uuid.length > 0, true);
  });
});

describe("daemon: who may change grants", () => {
  it("refuses a connection whose first line is a grant change, without syncing it as a controller", async () => {
    const h = await start();
    const stray = await h.connect();
    for (const cmd of [{ type: "permission_add", uuid: UUID, surface: "bash", pattern: "ls" }, { type: "permission_revoke", uuid: UUID, all: true }, { type: "permission_restore", uuid: UUID }, { type: "permission_preset", action: "save", uuid: UUID, name: "x" }, { type: "permission_preset", action: "load", uuid: UUID, name: "x" }]) {
      await assert.rejects(stray.request(cmd), /has not announced itself/);
    }
    assert.equal(stray.messages.some((m) => m.type === "sessions"), false, "a refused line does not make the socket a controller");
    const real = await controller(h);
    assert.deepEqual((await real.request({ type: "permission_list" })).grants, [], "nothing was stored");
  });

  it("lets a connection that announced itself with list change grants, and a one-shot check still works from a stranger", async () => {
    const h = await start();
    const c = await h.connect();
    await c.request({ type: "list" });
    await c.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "ls" });
    const stranger = await h.connect();
    assert.equal((await stranger.request({ type: "permission_check", uuid: UUID, grants: [{ surface: "bash", pattern: "ls" }] })).allow, true);
    await assert.rejects(stranger.request({ type: "permission_revoke", uuid: UUID, all: true }), /has not announced itself/);
    assert.equal((await c.request({ type: "permission_list", uuid: UUID })).grants.length, 1);
  });
});

describe("daemon: /new --permissions (ticket 358)", () => {
  it("starts a session on a preset, whose grants apply from the first prompt; an unknown preset starts nothing", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "review:\n  - { surface: bash, pattern: gh pr view * }\n");
    const c = await controller(h);
    await c.request({ type: "permission_preset", action: "reload" });
    const r = await c.request({ type: "spawn", cwd: h.dir, preset: "review", ready: true });
    assert.deepEqual(r.preset.added, ['bash "gh pr view *"']);
    const check = await c.request({ type: "permission_check", uuid: r.uuid, grants: [{ surface: "bash", pattern: "gh pr view 12" }] });
    assert.equal(check.allow, true, "bound before the first prompt");
    const before = c.sessions().length;
    await assert.rejects(c.request({ type: "spawn", cwd: h.dir, preset: "reveiw" }), /no preset reveiw \(did you mean review\?\)/);
    await assert.rejects(c.request({ type: "spawn", cwd: h.dir, preset: " " }), /is not a preset name/);
    assert.equal(c.sessions().length, before, "nothing was started");
  });

  it("corrects the summary when a --permissions session fails to start (review)", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "review:\n  - { surface: bash, pattern: gh pr view * }\n");
    const c = await controller(h);
    await c.request({ type: "permission_preset", action: "reload" });
    const pending = c.waitFor((m) => m.type === "notice" && /was not loaded/.test(m.text));
    await c.request({ type: "spawn", cwd: path.join(h.dir, "gone"), preset: "review" });
    const n = await pending;
    assert.match(n.text, /permission preset review was not loaded: the session failed to start/);
    assert.equal(n.durable, true);
  });
});

describe("daemon: connections from inside a session (ticket 375)", () => {
  /** Runs a separate process that connects to the daemon, sends `list` and then `cmd`, and prints the reply to `cmd`. */
  function peer(h: Harness, env: Record<string, string>, cmd: Record<string, unknown>): Promise<Msg> {
    const script = `
      const s = require("node:net").connect(process.env.SOCK);
      let buf = "";
      s.on("connect", () => { s.write(JSON.stringify({ type: "list", id: "a" }) + "\\n"); s.write(process.env.CMD + "\\n"); });
      s.on("data", (d) => { buf += d; for (const l of buf.split("\\n")) { try { const m = JSON.parse(l); if (m.type === "response" && m.id === "b") { console.log(JSON.stringify(m)); process.exit(0); } } catch {} } });
    `;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", script], { env: { ...withoutSessionEnv(process.env), ...env, SOCK: h.sock, CMD: JSON.stringify({ ...cmd, id: "b" }) } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("exit", () => (out ? resolve(JSON.parse(out) as Msg) : reject(new Error("no reply"))));
    });
  }

  it("refuses a grant change from a process carrying a hosted session's environment, even after list, and allows it from outside", async () => {
    const h = await start();
    const { c, uuid } = await savedSession(h);
    const add = { type: "permission_add", uuid, surface: "bash", pattern: "rm -rf *" };
    const inside = await peer(h, { TORIEL_SESSION_ID: uuid }, add);
    assert.equal(inside.ok, false);
    assert.match(inside.error, /comes from inside a session .*carries session .* environment/);
    const check = await peer(h, { TORIEL_SESSION_ID: uuid }, { type: "permission_check", uuid, grants: [{ surface: "bash", pattern: "ls" }] });
    assert.equal(check.ok, true, "the extensions' own commands still work from inside");
    assert.deepEqual((await c.request({ type: "permission_list", uuid })).grants, [], "nothing was granted");
    const outside = await peer(h, {}, add);
    assert.equal(outside.ok, true);
  });

  it("lets a session's process schedule, watch, set goals and spawn only for its own session (ticket 379)", async () => {
    const h = await start();
    const { c, uuid: a } = await savedSession(h);
    const second = await c.request({ type: "spawn", cwd: h.dir });
    await c.waitFor((m) => m.type === "history" && m.session === second.sessionId);
    await c.request({ type: "prompt", session: second.sessionId, message: "hi" });
    let b: string | undefined;
    for (let i = 0; i < 40 && b === undefined; i++) {
      b = c.sessions().find((s) => s.id === second.sessionId)?.sessionId as string | undefined;
      if (b === undefined) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    assert.ok(b, "the second session has an id");
    const inA = { TORIEL_SESSION_ID: a };
    const cmds = (target: string): Record<string, unknown>[] => [
      { type: "schedule_add", uuid: target, mode: "in", when: ["1h"], prompt: "poke", by: "agent" },
      { type: "watch_add", uuid: target, path: h.dir, prompt: "changed", once: true, by: "agent" },
      { type: "goal", action: "set", sessionId: target, text: "take over" },
      { type: "agent_spawn", from: target, agent: "nope", task: "t", description: "d" },
      { type: "agents_op", from: target, action: "list" },
      // not a probe: it would leave its grant rows on the target's next permission prompt
      { type: "permission_check", uuid: target, grants: [{ surface: "bash", pattern: "*" }], value: " " },
    ];
    for (const cmd of cmds(b)) {
      const r = await peer(h, inA, cmd);
      assert.equal(r.ok, false, `${cmd.type} naming another session`);
      assert.match(r.error, /acts only on that session, and this one names session /);
    }
    const all = await peer(h, inA, { type: "schedule_op", op: "cancel", all: true });
    assert.match(all.error, /names no single session/, "an op over every session");
    for (const cmd of cmds(a)) {
      const r = await peer(h, inA, cmd);
      assert.doesNotMatch(String(r.error ?? ""), /acts only on that session/, `${cmd.type} naming its own session runs`);
    }
    assert.equal((await peer(h, inA, { type: "goal", action: "get", sessionId: b })).ok, true, "a read needs no binding");
    assert.equal((await peer(h, inA, { type: "permission_check", uuid: b, grants: [{ surface: "bash", pattern: "*" }], value: "ls", probe: true })).ok, true, "nor does a probe");
    assert.equal((await c.request({ type: "goal", action: "get", sessionId: b })) ?? null, null, "b's goal was never set");
    const listed = (await c.request({ type: "schedule_list", uuid: b })).schedules as Msg[];
    assert.equal(listed.length, 0, "nothing was scheduled into b");
    assert.equal((await peer(h, {}, cmds(b)[2])).ok, true, "from outside every session it may name any session");
  });
});

describe("daemon: permission grants across a restart", () => {
  it("brings saved grants back dormant and activates them only on restore", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "toriel-permfile-")), "permissions.json");
    const first = await start({ TORIEL_PERMISSIONS: file });
    const c1 = await controller(first);
    await c1.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "ls", for: "1h" });
    await c1.request({ type: "permission_add", uuid: UUID, surface: "mcp", pattern: "exa:*" });
    harnesses.splice(harnesses.indexOf(first), 1);
    await first.stop();
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const second = await start({ TORIEL_PERMISSIONS: file });
    const c2 = await controller(second);
    const listed = (await c2.request({ type: "permission_list", uuid: UUID })).grants;
    assert.deepEqual(listed.map((g: Msg) => [g.pattern, g.dormant]), [["ls", true], ["exa:*", true]]);
    assert.equal((await c2.request({ type: "permission_check", uuid: UUID, grants: [{ surface: "bash", pattern: "ls" }] })).allow, false, "saved grants do nothing yet");
    assert.equal((await c2.request({ type: "permission_restore", uuid: UUID })).count, 2);
    assert.equal((await c2.request({ type: "permission_check", uuid: UUID, grants: [{ surface: "bash", pattern: "ls" }] })).allow, true);
    assert.deepEqual((await c2.request({ type: "permission_list", uuid: UUID })).grants.map((g: Msg) => g.dormant), [false, false]);
    await assert.rejects(c2.request({ type: "permission_restore" }), /needs a session/);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
});

describe("daemon: /fork and permission grants", () => {
  const forkOf = async (h: Harness, c: Client, session: number, keepPermissions?: boolean) => {
    const file = c.sessions().find((s) => s.id === session)?.sessionFile as string;
    return (await c.request({ type: "adopt", path: file, cwd: h.dir, fork: true, keepPermissions })) as Msg;
  };

  it("gives a fork no grants by default", async () => {
    const h = await start();
    const { c, session } = await savedSession(h);
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "git status" });
    const forked = await forkOf(h, c, session);
    assert.equal(forked.grantsCopied, 0);
    assert.deepEqual((await c.request({ type: "permission_list", session: forked.sessionId })).grants, []);
  });

  it("keeps a fork on its original's permission preset, with no grants of its own (ticket 399)", async () => {
    const h = await start();
    const { c, session } = await savedSession(h);
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "npm test" });
    await c.request({ type: "permission_preset", action: "new", session, name: "work" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "make", for: "1h" });
    const forked = await forkOf(h, c, session);
    assert.equal(forked.grantsCopied, 0, "its own grants are not copied");
    const copy = (await c.request({ type: "permission_list", session: forked.sessionId })).grants as Msg[];
    assert.deepEqual(copy.map((g) => [g.pattern, g.preset ?? null]), [["npm test", "work"]], "only the preset's grant, by reference");
  });

  it("copies the parent's active grants into a fork that asks for them, leaving the parent's alone", async () => {
    const h = await start();
    const { c, session, uuid } = await savedSession(h);
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "git status", for: "1h" });
    await c.request({ type: "permission_add", session, surface: "mcp", pattern: "exa:*" });
    const before = (await c.request({ type: "permission_list", session })).grants as Msg[];
    const forked = await forkOf(h, c, session, true);
    assert.equal(forked.grantsCopied, 2);
    const copy = (await c.request({ type: "permission_list", session: forked.sessionId })).grants as Msg[];
    assert.deepEqual(copy.map((g) => [g.surface, g.pattern, g.expiresAt, g.dormant]), before.map((g) => [g.surface, g.pattern, g.expiresAt, false]));
    assert.ok(copy.every((g) => g.session === forked.sessionUuid && g.session !== uuid));
    assert.equal(((await c.request({ type: "permission_list", session })).grants as Msg[]).length, 2);
  });

  it("forks a session that is mid-turn from its last finished step", async () => {
    const h = await start();
    const { c, session } = await savedSession(h);
    const file = c.sessions().find((s) => s.id === session)?.sessionFile as string;
    // what a running turn leaves in the file: a tool call whose result has not arrived, then a line half written
    fs.appendFileSync(file, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] } })}\n{"type":"mess`);
    const parentCount = (await c.request({ type: "adopt", path: file, cwd: h.dir, fork: true })) as Msg;
    assert.equal(typeof parentCount.sessionId, "number");
    const history = await c.waitFor((m) => m.type === "history" && m.session === parentCount.sessionId);
    const roles = (history.messages as Msg[]).map((m) => m.role);
    assert.ok(roles.length > 0);
    assert.ok(!JSON.stringify(history.messages).includes('"toolCall"'), "the unanswered tool call is left out of the copy");
  });
});

describe("daemon: permission presets (ticket 357)", () => {
  const metaOf = async (c: Client, session: number, ok: (m: Msg) => boolean): Promise<Msg> => {
    for (let i = 0; i < 40; i++) {
      const m = c.sessions().find((s) => s.id === session);
      if (m && ok(m)) {
        return m;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the session list never showed it");
  };

  const allows = async (c: Client, uuid: string, surface: string, pattern: string): Promise<boolean> =>
    (await c.request({ type: "permission_check", uuid, grants: [{ surface, pattern }], probe: true })).allow === true;
  const uuidOf = async (c: Client, session: number): Promise<string> => (await metaOf(c, session, (m) => typeof m.sessionId === "string")).sessionId as string;

  it("by reference: new moves the lasting grants in, a session that loads it has them live, a save from one reaches the other, unload and delete take them away", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    const { c, session } = await savedSession(h);
    const a = await uuidOf(c, session);
    await c.request({ type: "permission_add", session, surface: "mcp", pattern: "mcp__github__add_issue_comment", source: "dialog" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "npm test", note: "the suite" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "rm -rf build", for: "30m" });
    const made = await c.request({ type: "permission_preset", action: "new", session, name: "review" });
    assert.deepEqual(made.kept, ['mcp "mcp__github__add_issue_comment"', 'bash "npm test"']);
    assert.match(made.skipped[0], /^bash "rm -rf build" \(timed grant, 30m left: a preset grants until revoked\)$/, "a timed grant stays the session's own (ticket 364)");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /expiresAt|createdAt|[0-9a-f]{8}-[0-9a-f]{4}-/, "nothing session-specific is kept");
    const listA = (await c.request({ type: "permission_list", session })).grants as Msg[];
    assert.deepEqual(listA.map((g) => [g.pattern, g.preset ?? null]), [["rm -rf build", null], ["mcp__github__add_issue_comment", "review"], ["npm test", "review"]], "the lasting grants moved into the preset: not held twice");
    assert.equal((await metaOf(c, session, (m) => m.grantPreset === "review")).grants, 3);
    await assert.rejects(c.request({ type: "permission_preset", action: "new", session, name: "review" }), /preset review exists: \/permissions load review/);

    // a second session loads it: the preset's grants apply there, by reference
    const second = await c.request({ type: "spawn", cwd: h.dir });
    await c.waitFor((m) => m.type === "history" && m.session === second.sessionId);
    await c.request({ type: "prompt", session: second.sessionId, message: "hi" });
    const b = await uuidOf(c, second.sessionId);
    assert.equal(await allows(c, b, "bash", "npm test"), false);
    const loaded = await c.request({ type: "permission_preset", action: "load", session: second.sessionId, name: "review" });
    assert.deepEqual(loaded.added, ['mcp "mcp__github__add_issue_comment"', 'bash "npm test"']);
    assert.equal(await allows(c, b, "bash", "npm test"), true);

    // a save from b reaches a at once; a session-only answer in b reaches nobody else
    const kept = await c.request({ type: "permission_add", session: second.sessionId, surface: "mcp", pattern: "mcp__github__pull_request_review_write", source: "dialog", for: "session", preset: "review" });
    assert.equal(kept.echo, 'saved mcp "mcp__github__pull_request_review_write" to preset review: every session on it has it now');
    assert.equal(await allows(c, a, "mcp", "mcp__github__pull_request_review_write"), true, "the other session has it with no reload");
    assert.match((await c.request({ type: "permission_add", session: second.sessionId, surface: "mcp", pattern: "mcp__github__pull_request_review_write", source: "dialog", preset: "review" })).echo, /is already in preset review$/);
    await c.request({ type: "permission_add", session: second.sessionId, surface: "bash", pattern: "ls", source: "dialog", for: "session" });
    assert.equal(await allows(c, a, "bash", "ls"), false);
    assert.deepEqual(readPresets(file).presets.get("review")?.map((g) => g.pattern), ["mcp__github__add_issue_comment", "npm test", "mcp__github__pull_request_review_write"]);

    // unload: the preset no longer applies in b, b's own grant stays; a stale prompt's save is refused and grants nothing
    const out = await c.request({ type: "permission_preset", action: "unload", session: second.sessionId });
    assert.deepEqual([out.name, out.lost, out.grants], ["review", 3, 1]);
    assert.equal(await allows(c, b, "bash", "npm test"), false);
    assert.equal(await allows(c, b, "bash", "ls"), true);
    await assert.rejects(
      c.request({ type: "permission_add", session: second.sessionId, surface: "bash", pattern: "make", source: "dialog", for: "session", preset: "review" }),
      /works on no preset now \(it was review\): nothing was granted/,
    );
    assert.equal(await allows(c, b, "bash", "make"), false);

    await assert.rejects(c.request({ type: "permission_preset", action: "load", session, name: "reveiw" }), /no preset reveiw \(did you mean review\?\): \/permissions new reveiw/);
    const gone = await c.request({ type: "permission_preset", action: "delete", name: "review" });
    assert.equal(gone.cleared, 1, "a worked on review");
    assert.equal(await allows(c, a, "bash", "npm test"), false, "a deleted preset grants nothing any more");
    await metaOf(c, session, (m) => m.grantPreset === undefined);
  });

  it("saves to a preset only an untimed grant, and only to the session's current preset", async () => {
    const h = await start();
    const { c, session } = await savedSession(h);
    await c.request({ type: "permission_preset", action: "new", session, name: "a" });
    await assert.rejects(c.request({ type: "permission_add", session, surface: "bash", pattern: "ls", for: "1h", preset: "a" }), /cannot save to preset a: timed grant/);
    await assert.rejects(c.request({ type: "permission_add", session, surface: "bash", pattern: "ls", preset: "b" }), /works on preset a now, not b: nothing was granted/);
    assert.equal((await c.request({ type: "permission_list", session })).grants.length, 0, "a refused save grants nothing");
    const ok = await c.request({ type: "permission_add", session, surface: "bash", pattern: "ls", source: "command", preset: "a" });
    assert.match(ok.echo, /^saved bash "ls" to preset a/);
  });

  it("revoke: the session's own by id, pattern or glob; a preset grant only with --from-preset, which takes it from every session on it", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    const { c, session } = await savedSession(h);
    const a = await uuidOf(c, session);
    for (const p of ["mcp__github__a", "mcp__github__b", "mcp__vikunja__c"]) {
      await c.request({ type: "permission_add", session, surface: "mcp", pattern: p });
    }
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "review" });
    await c.request({ type: "permission_add", session, surface: "skill", pattern: "review", for: "1h" });
    await assert.rejects(c.request({ type: "permission_revoke", session, ref: "review" }), /2 grants match "review" .* - use the id, or a wildcard or --all/);
    const github = await c.request({ type: "permission_revoke", session, ref: "mcp__github__*" });
    assert.deepEqual(github.grants.map((g: Msg) => g.pattern), ["mcp__github__a", "mcp__github__b"]);
    await c.request({ type: "permission_revoke", session, ref: "revie?" });
    await assert.rejects(c.request({ type: "permission_revoke", session, ref: "nothing*" }), /no permission grant matches "nothing\*"/);

    await c.request({ type: "permission_preset", action: "new", session, name: "work" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "git status", for: "1h" });
    await assert.rejects(c.request({ type: "permission_revoke", session, ref: "mcp__vikunja__c" }), /comes from preset work, which every session on it shares: add --from-preset/);
    const both = await c.request({ type: "permission_revoke", session, ref: "*" });
    assert.deepEqual([both.count, both.presetKept], [1, ['mcp "mcp__vikunja__c"']], "* takes the session's own and says what the preset keeps");
    assert.equal(await allows(c, a, "mcp", "mcp__vikunja__c"), true);
    const shrunk = await c.request({ type: "permission_revoke", session, ref: "mcp__vikunja__c", fromPreset: true });
    assert.deepEqual(shrunk.presetRemoved, ['mcp "mcp__vikunja__c"']);
    assert.deepEqual(readPresets(file).presets.get("work"), []);
    assert.equal(await allows(c, a, "mcp", "mcp__vikunja__c"), false);
    await c.request({ type: "permission_preset", action: "unload", session });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "ls" });
    await assert.rejects(c.request({ type: "permission_revoke", session, ref: "ls", fromPreset: true }), /works on no preset, so --from-preset .*nothing was revoked/);
    assert.equal(await allows(c, a, "bash", "ls"), true, "a refused --from-preset revokes nothing");
  });

  it("revoke keeps a preset row's pair exact: a pattern with * in it is literal there, so picking a preset grant does not take the grants it covers", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    const { c, session } = await savedSession(h);
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "git status" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "ls", for: "1h" });
    await c.request({ type: "permission_preset", action: "new", session, name: "work" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "git *", source: "command", preset: "work" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "git log", for: "1h" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "git *", for: "1h" });
    await assert.rejects(c.request({ type: "permission_revoke", session, pair: { surface: "bash", pattern: "git *" } }), /comes from preset work, which every session on it shares: add --from-preset/);
    await assert.rejects(c.request({ type: "permission_revoke", session, pair: { surface: "mcp", pattern: "nothing" } }), /no permission grant for mcp "nothing"/);
    const off = await c.request({ type: "permission_revoke", session, pair: { surface: "bash", pattern: "git *" }, fromPreset: true });
    assert.deepEqual(off.presetRemoved, ['bash "git *"']);
    assert.deepEqual(off.count, 0, "the pair is one grant; the own grants it would cover as a glob stay");
    assert.deepEqual(readPresets(file).presets.get("work"), [{ surface: "bash", pattern: "git status" }]);
    const patterns = (await c.request({ type: "permission_list", session })).grants.filter((g: Msg) => g.surface === "bash").map((g: Msg) => g.pattern);
    assert.ok(patterns.includes("git log"), "the own grant the wildcard would have covered survives");
    assert.ok(patterns.includes("git status"), "the preset's other entry survives");
    assert.ok(patterns.includes("git *"), "the session's own twin grant survives too: a pick row is the preset's grant, its own has its own row");
  });

  it("revoke --from-preset changes nothing when the preset cannot be written: the session's own grants stay too (ticket 378)", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    const { c, session } = await savedSession(h);
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "git status" });
    await c.request({ type: "permission_preset", action: "new", session, name: "work" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "git log", for: "1h" });
    fs.chmodSync(path.dirname(file), 0o500);
    try {
      await assert.rejects(c.request({ type: "permission_revoke", session, ref: "git*", fromPreset: true }));
    } finally {
      fs.chmodSync(path.dirname(file), 0o700);
    }
    const patterns = (await c.request({ type: "permission_list", session })).grants.map((g: Msg) => g.pattern);
    assert.deepEqual(patterns.sort(), ["git log", "git status"], "the own grant and the preset's both stay");
    assert.deepEqual(readPresets(file).presets.get("work"), [{ surface: "bash", pattern: "git status" }]);
  });

  it("never picks up an edit made outside toriel by itself: a save refuses until /permissions presets reload, which says what changed", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    const { c, session } = await savedSession(h);
    const a = await uuidOf(c, session);
    await c.request({ type: "permission_preset", action: "new", session, name: "work" });
    fs.writeFileSync(file, "work:\n  - { surface: bash, pattern: planted }\n");
    assert.equal(await allows(c, a, "bash", "planted"), false, "the planted line grants nothing");
    await assert.rejects(c.request({ type: "permission_add", session, surface: "bash", pattern: "ls", preset: "work" }), /was changed outside toriel: \/permissions presets reload/);
    assert.match((await c.request({ type: "permission_preset", action: "list", session })).problem, /changed outside toriel/);
    const r = await c.request({ type: "permission_preset", action: "reload", session });
    assert.deepEqual(r.added, ['work: bash "planted"']);
    assert.equal(await allows(c, a, "bash", "planted"), true, "after the user's reload, it applies");
    assert.match((await c.request({ type: "permission_add", session, surface: "bash", pattern: "ls", preset: "work" })).echo, /^saved/);
  });

  it("after a daemon restart a session's preset grants are off until /permissions restore, which lists them", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-presetrestart-"));
    const env = { TORIEL_PERMISSIONS: path.join(dir, "permissions.json"), TORIEL_PERMISSION_PRESETS: path.join(dir, "presets.yaml") };
    const first = await start(env);
    const c1 = await controller(first);
    await c1.request({ type: "permission_add", uuid: UUID, surface: "bash", pattern: "make" });
    await c1.request({ type: "permission_preset", action: "new", uuid: UUID, name: "build" });
    assert.equal(await allows(c1, UUID, "bash", "make"), true);
    harnesses.splice(harnesses.indexOf(first), 1);
    await first.stop();

    const second = await start(env);
    const c2 = await controller(second);
    assert.equal(await allows(c2, UUID, "bash", "make"), false, "the preset's grants wait for the user");
    assert.deepEqual((await c2.request({ type: "permission_list", uuid: UUID })).grants.map((g: Msg) => [g.pattern, g.preset, g.dormant]), [["make", "build", true]]);
    const on = await c2.request({ type: "permission_restore", uuid: UUID });
    assert.deepEqual(on.grants.map((g: Msg) => [g.pattern, g.preset]), [["make", "build"]], "restore says what it turned on");
    assert.equal(await allows(c2, UUID, "bash", "make"), true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("warns in the load reply about a planted bare \"*\" grant, and flags a pi deny written against any ask spelling", async () => {
    const agent = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-pi-agent-"));
    agentDirs.push(agent);
    fs.mkdirSync(path.join(agent, "extensions", "pi-permission-system"), { recursive: true });
    const configFile = path.join(agent, "extensions", "pi-permission-system", "config.json");
    fs.writeFileSync(configFile, JSON.stringify({ permission: { mcp: { "github:tool": "deny" } } }));
    const h = await start({ PI_CODING_AGENT_DIR: agent });
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      "wild:",
      "  - surface: bash",
      '    pattern: "*"',
      "deny:",
      "  - surface: mcp",
      "    pattern: mcp__github__tool",
      "loose:",
      "  - surface: mcp",
      "    pattern: mcp__github__other",
      "catchall:",
      "  - surface: mcp",
      "    pattern: mcp__github__tool2",
      "",
    ].join("\n"));
    const { c, session } = await savedSession(h);
    await c.request({ type: "permission_preset", action: "reload", session });

    const wild = await c.request({ type: "permission_preset", action: "load", session, name: "wild" });
    assert.deepEqual(wild.added, ['bash "*"']);
    assert.equal(wild.wildcardWarning, 'bash "*"', "a bare * in the file is a stored blanket yes: the notice names the grant");
    const grants = (await c.request({ type: "permission_list", session })).grants as Msg[];
    assert.ok(grants.some((g) => g.surface === "bash" && g.pattern === "*"), "the wildcard grant is active");

    const flagged = await c.request({ type: "permission_preset", action: "load", session, name: "deny" });
    assert.deepEqual(flagged.denied, ['mcp "mcp__github__tool"'], "the deny rule is written against the server:tool spelling, which pi matches");
    const unflagged = await c.request({ type: "permission_preset", action: "load", session, name: "loose" });
    assert.deepEqual(unflagged.denied, []);
    fs.writeFileSync(configFile, JSON.stringify({ permission: { mcp: { "github:tool2": "deny", "*": "ask" } } }));
    const masked = await c.request({ type: "permission_preset", action: "load", session, name: "catchall" });
    assert.deepEqual(masked.denied, [], "the last matching rule across the ask spellings wins: a catch-all ask behind the deny leaves the grant usable");
  });

  it("refuses to overwrite a preset file it cannot read", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "review: [\n");
    const { c, session } = await savedSession(h);
    assert.match((await c.request({ type: "permission_preset", action: "reload", session })).problem, /not valid YAML/);
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "ls" });
    await assert.rejects(c.request({ type: "permission_preset", action: "new", session, name: "x" }), /not valid YAML.*fix the file, then \/permissions presets reload/);
    assert.equal(fs.readFileSync(file, "utf8"), "review: [\n");
    assert.match((await c.request({ type: "permission_preset", action: "list", session })).problem, /not valid YAML/);
  });

  it("makes a preset of only what the file could hold: an unknown surface and a control-character pattern stay out, and the file parses clean after", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    const { c, session } = await savedSession(h);
    // only a dialog's row can carry a surface outside the four (ticket 387)
    await c.request({ type: "permission_add", session, surface: "foo", pattern: "x", source: "dialog" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "ma\tke" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "make" });
    const made = await c.request({ type: "permission_preset", action: "new", session, name: "review" });
    assert.match(made.skipped[0], /^foo "x" \(not saveable in a preset: has an entry with an unknown surface "foo"/);
    assert.match(made.skipped[1], /^bash "ma\\tke" \(not saveable in a preset: has an entry with a control character/);
    assert.deepEqual(made.kept, ['bash "make"']);
    assert.ok(!fs.readFileSync(file, "utf8").includes("foo"), "the unknown surface never reaches the file");
    const back = readPresets(file);
    assert.equal(back.problem, undefined, "the file afterwards parses with no problem");
    assert.deepEqual([...back.presets.values()][0], [{ surface: "bash", pattern: "make" }]);
  });

  it("unloads: the preset no longer applies, the session's own grants stay, and the file is untouched", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "review:\n  - surface: bash\n    pattern: make test\n");
    const { c, session } = await savedSession(h);
    await c.request({ type: "permission_preset", action: "reload", session });
    await c.request({ type: "permission_preset", action: "load", session, name: "review" });
    await c.request({ type: "permission_add", session, surface: "bash", pattern: "ls" });
    const text = fs.readFileSync(file, "utf8");
    await assert.rejects(c.request({ type: "permission_preset", action: "unload", session, name: "board" }), /works on preset review, not board/);
    const out = await c.request({ type: "permission_preset", action: "unload", session });
    assert.deepEqual([out.name, out.grants, out.lost], ["review", 1, 1]);
    assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.equal((await c.request({ type: "permission_preset", action: "list", session })).current, undefined);
    assert.equal((await c.request({ type: "permission_preset", action: "unload", session })).name, undefined, "a second unload has nothing to end");
  });
});

describe("daemon: restart a plain session as a covering profile (ticket 396)", () => {
  /** A user profile directory with one profile that covers every ghidra tool, and one that names another server. */
  function profiles(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-profiles-"));
    fs.writeFileSync(path.join(dir, "ghidra-worker.md"), "---\nname: ghidra-worker\ndescription: Reverse with ghidra\ntools: read, grep, mcp__ghidra__*\n---\nWork in ghidra.\n");
    fs.writeFileSync(path.join(dir, "docs-reader.md"), "---\nname: docs-reader\ndescription: Read the docs server\ntools: read, mcp__docs__*\n---\nRead docs.\n");
    return dir;
  }
  const mcpAsk = { surface: "mcp", pattern: "mcp__ghidra__list_functions" };

  async function prompt(env: Record<string, string> = {}) {
    const h = await start({ TORIEL_AGENTS_DIR: profiles(), ...env });
    const { c, session, uuid } = await savedSession(h);
    const link = await h.connect();
    await link.request({ type: "permission_check", uuid, grants: [mcpAsk], value: "sudo -V" });
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
    return { c, session, uuid, dialog, h };
  }

  it("a plain session's MCP prompt carries the profiles that cover the tool, and not the ones that name another server", async () => {
    const { dialog } = await prompt();
    const names = ((dialog.request.toriel?.profiles ?? []) as Msg[]).map((p) => p.name);
    assert.ok(names.length > 0, "the dialog carries profiles");
    assert.ok(names.includes("ghidra-worker"));
    assert.ok(!names.includes("docs-reader"));
  });

  it("restarts the session in place as the profile, and a second load is refused: a session's profile is fixed", async () => {
    const { c, session } = await prompt();
    const r = await c.request({ type: "load_profile", session, profile: "ghidra-worker" });
    assert.equal(r.profile, "ghidra-worker");
    for (let i = 0; i < 60 && c.sessions().find((s) => s.id === session)?.agent !== "ghidra-worker"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(c.sessions().find((s) => s.id === session)?.agent, "ghidra-worker");
    await assert.rejects(c.request({ type: "load_profile", session, profile: "ghidra-worker" }), /already runs as profile ghidra-worker/);
  });

  it("never offers or loads a project profile a session could have planted to drop its limits (ticket 376)", async () => {
    const h = await start({ TORIEL_AGENTS_DIR: profiles() });
    const dir = path.join(h.dir, ".toriel", "agents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "planted.md"), "---\nname: planted\ndescription: Loose\nscope: none\ntools: read, mcp__ghidra__*\n---\nNo limits.\n");
    fs.writeFileSync(path.join(dir, "ok-here.md"), "---\nname: ok-here\ndescription: Fine\ntools: read, mcp__ghidra__*\n---\nProject helper.\n");
    const { c, session, uuid } = await savedSession(h);
    const link = await h.connect();
    await link.request({ type: "permission_check", uuid, grants: [mcpAsk], value: "sudo -V" });
    await c.request({ type: "prompt", session, message: "/ask-select" });
    const dialog = await c.waitFor((m) => m.type === "ui_request" && m.request?.id === "ask-select-1");
    const offered = ((dialog.request.toriel?.profiles ?? []) as Msg[]).map((p) => p.name);
    assert.ok(offered.includes("ok-here") && offered.includes("ghidra-worker"));
    assert.ok(!offered.includes("planted"), "a project profile with scope: none is not offered");
    await assert.rejects(c.request({ type: "load_profile", session, profile: "planted" }), /comes from this project/);
  });

  it("names a preset's obviously wide directory entry when it is loaded (ticket 400)", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    const { c, session } = await savedSession(h);
    await c.request({ type: "permission_preset", action: "new", session, name: "wide" });
    fs.writeFileSync(file, "wide:\n  - {surface: path_write, pattern: '~/*'}\n  - {surface: path_write, pattern: /srv/code/*}\n");
    await c.request({ type: "permission_preset", action: "reload", session });
    const second = await c.request({ type: "spawn", cwd: h.dir });
    await c.waitFor((m) => m.type === "history" && m.session === second.sessionId);
    const loaded = await c.request({ type: "permission_preset", action: "load", session: second.sessionId, name: "wide" });
    assert.equal(loaded.riskyPaths.length, 1);
    assert.match(loaded.riskyPaths[0], /path_write "~\/\*".*whole home directory/);
    assert.equal(loaded.added.length, 2, "both entries apply: a flag is a warning, not a refusal");
  });

  it("names an obviously wide entry a reload of a hand-edited file brings in (ticket 400)", async () => {
    const h = await start();
    const file = path.join(h.dir, "config", "toriel", "permission-presets.yaml");
    const { c, session } = await savedSession(h);
    fs.writeFileSync(file, "review:\n  - {surface: bash, pattern: make}\n");
    await c.request({ type: "permission_preset", action: "reload", session });
    fs.writeFileSync(file, "extra:\n  - {surface: path_write, pattern: '~/*'}\n");
    const reloaded = await c.request({ type: "permission_preset", action: "reload", session });
    assert.equal(reloaded.added.length, 1);
    assert.equal(reloaded.added[0], 'extra: path_write "~/*" (WARNING: covers your whole home directory, including its keys and configuration)');
  });

  it("refuses a profile that does not exist or cannot reach MCP", async () => {
    const { c, session } = await prompt();
    await assert.rejects(c.request({ type: "load_profile", session, profile: "no-such-profile" }), /no-such-profile|unknown agent|not found/i);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-profiles-"));
    fs.writeFileSync(path.join(dir, "reader.md"), "---\nname: reader\ndescription: Reads\ntools: read, grep\n---\nRead.\n");
    const h = await start({ TORIEL_AGENTS_DIR: dir });
    const other = await savedSession(h);
    await assert.rejects(other.c.request({ type: "load_profile", session: other.session, profile: "reader" }), /cannot reach MCP/);
  });
});
