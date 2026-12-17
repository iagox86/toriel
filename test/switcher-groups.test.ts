import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadGroups, saveGroups } from "../src/groups.ts";
import { SWITCHER_COMMANDS } from "../src/commands.ts";
import { INIT_PROMPT } from "../src/init-prompt.ts";
import { SwitcherActions } from "../src/switcher-actions.ts";
import { Switcher } from "../src/switcher.ts";

const CTRL_X = "\x18";
let dir: string;
const saved = process.env.XDG_DATA_HOME;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-sw-"));
  process.env.XDG_DATA_HOME = dir;
  // the fixtures are plain files no daemon owns; these tests are not about hiding those
  process.env.TORIEL_SETTINGS = path.join(dir, "settings.json");
  fs.writeFileSync(process.env.TORIEL_SETTINGS, JSON.stringify({ showExternalSessions: true }));
});

afterEach(() => {
  delete process.env.TORIEL_SETTINGS;
  process.env.XDG_DATA_HOME = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A switcher over one ungrouped session, a group holding one session, and an empty group. */
function setup(request: (cmd: Record<string, unknown>) => Promise<unknown> = async () => ({})) {
  saveGroups({ groups: ["Full", "Empty"], assignments: { a: null, b: "Full" } });
  const sw = new Switcher();
  const local = new Map(
    ["a", "b"].map((id) => [`/s/${id}.jsonl`, { path: `/s/${id}.jsonl`, id, cwd: "/w", firstMessage: id, lastActivity: "", modified: Date.now() - 3600_000, name: id }]),
  );
  const host = {
    tui: { requestRender() {}, terminal: { rows: 30 } },
    editor: { getText: () => "", setText() {} },
    switcher: sw,
    sessions: new Map(),
    local,
    views: new Map(),
    summaries: new Map(),
    viewing: null,
    send() {},
    notify() {},
    request,
    uniqueSessionName: (n: string) => n,
    metaForPath: () => undefined,
  };
  const actions = new SwitcherActions(host as never);
  (host as { switching?: unknown }).switching = actions;
  actions.refresh();
  const goTo = (title: string) => {
    for (let i = 0; i < 10 && !(sw.currentIsHeader() && sw.currentHeaderTitle() === title); i++) {
      sw.move(1);
    }
    assert.equal(sw.currentHeaderTitle(), title);
  };
  return { sw, actions, goTo, host };
}

describe("deleting a group", () => {
  it("asks for a second ctrl-x before deleting an empty group", () => {
    const { sw, actions, goTo } = setup();
    goTo("Empty");
    actions.keys(CTRL_X);
    assert.match(sw.hint, /ctrl-x again to delete this group/);
    assert.ok(loadGroups().groups.includes("Empty"));
    actions.keys(CTRL_X);
    assert.ok(!loadGroups().groups.includes("Empty"));
  });

  it("forgets the first ctrl-x after four seconds, and takes the confirm hint down", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { sw, actions, goTo } = setup();
    goTo("Empty");
    actions.keys(CTRL_X);
    t.mock.timers.tick(4100);
    assert.doesNotMatch(sw.hint, /again/);
    actions.keys(CTRL_X);
    assert.ok(loadGroups().groups.includes("Empty"), "the late second press only arms again");
    assert.match(sw.hint, /ctrl-x again to delete this group/);
  });

  it("forgets the first ctrl-x when any other key comes between", () => {
    const { sw, actions, goTo } = setup();
    goTo("Empty");
    actions.keys(CTRL_X);
    actions.keys("\x1b[A");
    goTo("Empty");
    actions.keys(CTRL_X);
    assert.ok(loadGroups().groups.includes("Empty"));
    assert.match(sw.hint, /ctrl-x again/);
  });

  it("explains why a group with sessions cannot be deleted, without arming it", () => {
    const { sw, actions, goTo } = setup();
    goTo("Full");
    actions.keys(CTRL_X);
    assert.doesNotMatch(sw.hint, /again/);
    actions.keys(CTRL_X);
    assert.ok(loadGroups().groups.includes("Full"));
  });
});

describe("session commands on a group heading", () => {
  const flagged = SWITCHER_COMMANDS.filter((c) => "needsSession" in c);

  it("flags the commands that act on the highlighted session", () => {
    assert.deepEqual(
      flagged.map((c) => c.name).sort(),
      ["adopt", "comment", "delete", "detach", "diff", "goal", "group", "park", "rename", "stop", "ungroup"],
    );
  });

  it("answers each of them with a red 'select a session, not a heading'", async () => {
    const { sw, actions, goTo } = setup();
    goTo("Full");
    for (const c of flagged) {
      sw.hint = "";
      await actions.runCommand(`/${c.name}`, sw.current());
      assert.equal(sw.hint, `${c.name}: select a session, not a heading`);
      assert.ok(sw.render(80).some((l) => /\x1b\[[0-9;]*m[^\x1b]*select a session, not a heading/.test(l)));
    }
  });

  it("still answers with an error when the highlighted row is not a session", async () => {
    const { sw, actions } = setup();
    await actions.runCommand("/stop", undefined);
    assert.match(sw.hint, /^stop: (highlight a session first|select a session, not a heading)$/);
  });
});

describe("/init in the switcher", () => {
  const spawning = () => {
    const requests: Array<Record<string, unknown>> = [];
    const harness = setup(async (cmd) => {
      requests.push(cmd);
      return { sessionId: 5 };
    });
    return { ...harness, requests };
  };

  it("starts a new session in the given directory and queues the init prompt as its first message", async () => {
    const { actions, host, requests } = spawning();
    await actions.runCommand(`/init -C ${dir}`, undefined);
    assert.deepEqual(requests, [{ type: "spawn", cwd: dir, name: `init ${path.basename(dir)}`, agent: undefined }]);
    assert.equal((host as { pendingPrompt?: { text: string; command?: string } | null }).pendingPrompt?.text, INIT_PROMPT);
    assert.equal((host as { pendingEnterId?: number }).pendingEnterId, 5);
  });

  it("takes a name, and runs from the highlighted row's context without needing a session", async () => {
    const { sw, actions, goTo, requests } = spawning();
    goTo("Full");
    await actions.runCommand(`/init -n docs -C ${dir}`, sw.current());
    assert.equal(requests[0]?.name, "docs");
  });

  it("refuses a directory that does not exist, in red, without spawning", async () => {
    const { sw, actions, requests } = spawning();
    await actions.runCommand("/init -C /nonexistent/dir", undefined);
    assert.equal(requests.length, 0);
    assert.match(sw.hint, /init: \/nonexistent\/dir is not a directory/);
  });
});

describe("/cd in the switcher", () => {
  const spawning = () => {
    const requests: Array<Record<string, unknown>> = [];
    const harness = setup(async (cmd) => {
      requests.push(cmd);
      return { sessionId: 5 };
    });
    return { ...harness, requests };
  };

  it("changes the directory new sessions start in, and /new -C still overrides it", async () => {
    const { sw, actions, requests } = spawning();
    await actions.runCommand(`/cd ${dir}`, undefined);
    assert.match(sw.hint, new RegExp(`new sessions now start in ${dir}`));
    await actions.runCommand("/new", undefined);
    assert.equal(requests[0]?.cwd, dir);
    await actions.runCommand("/new -C /tmp", undefined);
    assert.equal(requests[1]?.cwd, "/tmp");
  });

  it("sends /new's trailing text as the new session's first message (ticket 319)", async () => {
    const { actions, host, requests } = spawning();
    await actions.runCommand("/new -n import finish the mealie import", undefined);
    assert.equal(requests[0]?.type, "spawn");
    assert.equal(requests[0]?.name, "import");
    assert.equal(requests[0]?.cwd, process.cwd());
    assert.equal((host as { pendingPrompt?: { text: string; command?: string } | null }).pendingPrompt?.text, "finish the mealie import");
    assert.equal((host as { pendingEnterId?: number }).pendingEnterId, 5);
  });

  it("sends /new -m's model (and agent) with the spawn request (ticket 247)", async () => {
    const { actions, requests } = spawning();
    await actions.runCommand("/new -m fake/fake-big", undefined);
    assert.equal(requests[0]?.type, "spawn");
    assert.equal(requests[0]?.model, "fake/fake-big");
    await actions.runCommand("/new", undefined);
    assert.equal(requests[1]?.model, undefined);
    await actions.runCommand('/new -m ""', undefined);
    assert.equal(requests[2]?.model, "", "an empty -m reaches the daemon, whose error names it");
  });

  it("puts the whole /new line back in the editor when the spawn fails", async () => {
    const { sw, host, actions } = setup(async () => {
      throw new Error("boom");
    });
    let text = "";
    host.editor = { getText: () => text, setText: (t?: string) => { if (t !== undefined) { text = t; } } };
    await actions.runCommand(`/new -n "Mealie import" -C ${dir} -a explore -m fake/fake-big finish it`, undefined);
    assert.match(sw.hint, /spawn failed: boom/);
    assert.equal(text, `/new -n "Mealie import" -m fake/fake-big -C ${dir} -a explore finish it`, "re-entered, it re-issues the same spawn");
    text = "";
    await actions.runCommand('/new -n "\'Tis" finish it', undefined);
    assert.equal(text, `/new -n "'Tis" finish it`, "a value that cannot go bare is re-quoted to re-parse");
  });

  it("starts a typed first message there too", async () => {
    const { actions, requests } = spawning();
    await actions.runCommand(`/cd ${dir}`, undefined);
    await actions.newSession("hello");
    assert.equal(requests[0]?.cwd, dir);
  });

  it("shows the current default with no argument and refuses a directory that does not exist", async () => {
    const { sw, actions } = spawning();
    await actions.runCommand("/cd", undefined);
    assert.match(sw.hint, new RegExp(`new sessions start in ${process.cwd()}`));
    await actions.runCommand("/cd /nonexistent/dir", undefined);
    assert.match(sw.hint, /cd: \/nonexistent\/dir is not a directory/);
    await actions.runCommand("/cd", undefined);
    assert.match(sw.hint, new RegExp(`new sessions start in ${process.cwd()}`));
  });
});

describe("/new --goal (ticket 438)", () => {
  const spawning = (spawnReply: Record<string, unknown> = { sessionId: 5, uuid: "u-1" }, failGoal = false) => {
    const requests: Array<Record<string, unknown>> = [];
    const notes: string[] = [];
    const harness = setup(async (cmd) => {
      requests.push(cmd);
      if (cmd.type === "goal") {
        if (failGoal) {
          throw new Error("boom");
        }
        return { text: cmd.text, setAt: 1 };
      }
      return spawnReply;
    });
    (harness.host as { notify: (m: string) => void }).notify = (m: string) => notes.push(m);
    return { ...harness, requests, notes };
  };

  it("sets the goal on the spawned session like a /goal set would", async () => {
    const { host, actions, requests, notes } = spawning();
    await actions.runCommand('/new --goal "finish the mealie import"', undefined);
    assert.equal(requests[0]?.type, "spawn");
    assert.deepEqual(requests[1], { type: "goal", action: "set", sessionId: "u-1", text: "finish the mealie import" });
    assert.deepEqual(notes, ["goal set: finish the mealie import"]);
  });

  it("sends no goal request without --goal", async () => {
    const { actions, requests } = spawning();
    await actions.runCommand("/new", undefined);
    assert.deepEqual(requests.map((r) => r.type), ["spawn"]);
  });

  it("says why when the daemon did not report the new session's id", async () => {
    const { actions, requests, notes } = spawning({ sessionId: 5 });
    await actions.runCommand('/new --goal "finish it"', undefined);
    assert.deepEqual(requests.map((r) => r.type), ["spawn"]);
    assert.deepEqual(notes, ["goal not set: the daemon did not report the new session's id"]);
  });

  it("refuses an empty --goal before spawning", async () => {
    const { sw, actions, requests } = spawning();
    await actions.runCommand("/new --goal ''", undefined);
    assert.ok(sw.render(80).some((l) => /new: --goal needs text/.test(l)), "the refusal shows in red");
    assert.deepEqual(requests, []);
  });

  it("still enters the session when the goal request fails", async () => {
    const { host, actions, notes } = spawning({ sessionId: 5, uuid: "u-1" }, true);
    await actions.runCommand('/new --goal "finish it"', undefined);
    assert.deepEqual(notes, ["goal failed: boom"]);
    assert.equal((host as { pendingEnterId?: number }).pendingEnterId, 5);
  });

  it("puts the --goal back in the editor line when the spawn fails, and sets nothing", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const { sw, host, actions } = setup(async (cmd) => {
      requests.push(cmd);
      throw new Error("boom");
    });
    let text = "";
    host.editor = { getText: () => text, setText: (t?: string) => { if (t !== undefined) { text = t; } } };
    await actions.runCommand('/new --goal "finish the build" go', undefined);
    assert.match(sw.hint, /spawn failed: boom/);
    assert.equal(text, '/new --goal "finish the build" go', "re-entered, it re-issues the same spawn");
    assert.deepEqual(requests.map((r) => r.type), ["spawn"], "a failed spawn sets no goal");
  });
});
