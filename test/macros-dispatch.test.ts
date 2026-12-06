import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";
import { MacroLibrary } from "../src/macros.ts";
import { SwitcherActions } from "../src/switcher-actions.ts";
import { Switcher } from "../src/switcher.ts";

let dir: string;
const saved = process.env.XDG_DATA_HOME;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-macro-sw-"));
  process.env.XDG_DATA_HOME = dir;
  process.env.TORIEL_SETTINGS = path.join(dir, "settings.json");
  fs.writeFileSync(process.env.TORIEL_SETTINGS, "{}");
});

afterEach(() => {
  delete process.env.TORIEL_SETTINGS;
  process.env.XDG_DATA_HOME = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

const MACROS = `
review:
  description: spawn a review agent
  target: [new, --agent, code-review, --name, "review: \${focus}"]
  params:
    focus: { default: general }
  rest: { required: true }
  prompt: "Focus \${focus}: \${rest}"
`;

/** A switcher whose spawn request is `request`, with the macros above loaded. */
function setup(request: (cmd: Record<string, unknown>) => Promise<unknown>) {
  const file = path.join(dir, "macros.yaml");
  fs.writeFileSync(file, MACROS);
  const editorText: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const host = {
    tui: { requestRender() {}, terminal: { rows: 30 } },
    editor: { getText: () => "", setText: (t: string) => editorText.push(t) },
    switcher: new Switcher(),
    sessions: new Map(),
    local: new Map(),
    views: new Map(),
    summaries: new Map(),
    viewing: null,
    send() {},
    notify() {},
    request: async (cmd: Record<string, unknown>) => {
      requests.push(cmd);
      return request(cmd);
    },
    uniqueSessionName: (n: string) => n,
    metaForPath: () => undefined,
    macros: new MacroLibrary({ switcher: SWITCHER_COMMANDS.map((c) => c.name), session: SESSION_COMMANDS.map((c) => c.name) }, file),
  };
  const actions = new SwitcherActions(host as never);
  (host as { switching?: unknown }).switching = actions;
  return { actions, host, editorText, requests };
}

describe("a macro typed in the switcher", () => {
  it("spawns the session its target describes", async () => {
    const t = setup(async () => ({}));
    await t.actions.runCommand("/review --focus security the auth flow", undefined);
    assert.equal(t.requests.length, 1);
    assert.equal(t.requests[0]?.type, "spawn");
    assert.equal(t.requests[0]?.agent, "code-review");
    assert.equal(t.requests[0]?.name, "review: security");
  });

  it("puts the macro line back in the box when the spawn fails, not the /new it expanded into", async () => {
    const t = setup(async () => {
      throw new Error("no daemon");
    });
    await t.actions.runCommand('/review --focus perf "the cache layer"', undefined);
    assert.deepEqual(t.editorText, ['/review --focus perf "the cache layer"']);
    assert.match(t.host.switcher.hint, /spawn failed: no daemon/);
  });

  it("tells the user what is missing instead of spawning when a required argument is left out", async () => {
    const t = setup(async () => ({}));
    await t.actions.runCommand("/review --focus perf", undefined);
    assert.equal(t.requests.length, 0);
    assert.match(t.host.switcher.hint, /\/review: .*rest/);
  });

  it("is still an unknown command to a host with no macros", async () => {
    const t = setup(async () => ({}));
    (t.host as { macros?: unknown }).macros = undefined;
    await t.actions.runCommand("/review x", undefined);
    assert.match(t.host.switcher.hint, /unknown command: \/review/);
  });
});
