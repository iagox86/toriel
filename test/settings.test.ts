import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { SessionMeta } from "../src/shared.ts";
import { loadSettings, resolveChildConfig, settingsFile, settingsMtime } from "../src/settings.ts";
import { bridgeNotice, settingsNotice } from "../src/status.ts";

const tmp = (content?: string) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "toriel-set-")), "settings.json");
  if (content !== undefined) {
    fs.writeFileSync(f, content);
  }
  return f;
};

describe("loadSettings", () => {
  it("has no default chatto group: without one the chatto setting is rejected with a problem doctor shows (ticket 292)", () => {
    const chatto = (extra: string) => `{"chatto":{"url":"https://chat.example.com","tokenEnv":"X","allowedUser":"u1"${extra}}}`;
    const without = loadSettings(tmp(chatto("")));
    assert.equal(without.settings.chatto, undefined);
    assert.match(without.problems[0] as string, /chatto\.group is required.*id survives/);
    const withGroup = loadSettings(tmp(chatto(',"group":"G1"')));
    assert.deepEqual(withGroup.problems, []);
    assert.equal(withGroup.settings.chatto?.group, "G1");
  });

  it("treats a missing file as no settings and no problems", () => {
    assert.deepEqual(loadSettings(tmp()), { settings: {}, problems: [] });
  });

  it("reads the supported keys", () => {
    const { settings, problems } = loadSettings(tmp('{"steeringMode":"one-at-a-time","model":"m","thinking":"low"}'));
    assert.deepEqual(settings, { steeringMode: "one-at-a-time", model: "m", thinking: "low" });
    assert.deepEqual(problems, []);
  });

  it("reads the theme name as a string, rejecting anything else", () => {
    const { settings, problems } = loadSettings(tmp('{"theme":"solarized-light"}'));
    assert.deepEqual(settings, { theme: "solarized-light" });
    assert.deepEqual(problems, []);
    assert.match(loadSettings(tmp('{"theme":7}')).problems[0] as string, /theme must be a non-empty string/);
    for (const json of ['{"theme":"../x"}', '{"theme":"a\\\\b"}']) {
      const loaded = loadSettings(tmp(json));
      assert.equal(loaded.settings.theme, undefined);
      assert.match(loaded.problems[0] as string, /bare theme name/);
    }
  });

  it("lets the summary interval be 0 to turn it off, but not the message threshold", () => {
    assert.deepEqual(loadSettings(tmp('{"summaryIntervalMinutes":0}')).settings, { summaryIntervalMinutes: 0 });
    assert.match(loadSettings(tmp('{"summaryMinNewMessages":0}')).problems[0] as string, /at least 1/);
  });

  it("reads agentLanes (tier -> provider/id) and rejects unknown tiers and bare model names", () => {
    const ok = loadSettings(tmp('{"agentLanes":{"cheap":"litellm/local-model","expensive":"anthropic/claude-opus-5-5"}}'));
    assert.deepEqual(ok.settings.agentLanes, { cheap: "litellm/local-model", expensive: "anthropic/claude-opus-5-5" });
    assert.deepEqual(ok.problems, []);
    for (const bad of ['{"cheap":"local-model"}', '{"fast":"a/b"}', '["a/b"]', '"a/b"', '{"cheap":3}']) {
      const r = loadSettings(tmp(`{"agentLanes":${bad}}`));
      assert.equal(r.settings.agentLanes, undefined, bad);
      assert.match(r.problems[0] as string, /agentLanes must map cheap, medium, expensive/, bad);
    }
  });

  it("reads warnNoPermissionSystem as a boolean and rejects other types", () => {
    assert.equal(loadSettings(tmp('{"warnNoPermissionSystem":false}')).settings.warnNoPermissionSystem, false);
    assert.match(loadSettings(tmp('{"warnNoPermissionSystem":"no"}')).problems[0] as string, /true or false/);
  });

  it("reads scopeGuardAcceptedAllows, rejecting bad surfaces and non-lists", () => {
    const ok = loadSettings(tmp('{"scopeGuardAcceptedAllows":[{"surface":"external_directory_write","pattern":"/tmp/*"},{"surface":"*","pattern":"*"}]}'));
    assert.deepEqual(ok.settings, { scopeGuardAcceptedAllows: [{ surface: "external_directory_write", pattern: "/tmp/*" }, { surface: "*", pattern: "*" }] });
    assert.deepEqual(ok.problems, []);
    const complaint = 'scopeGuardAcceptedAllows must be a list of {surface, pattern} entries (surface: "external_directory_write", "external_directory" or "*")';
    const badSurface = loadSettings(tmp('{"scopeGuardAcceptedAllows":[{"surface":"external_directory_write","pattern":"/tmp/*"},{"surface":"nope","pattern":"/x"}]}'));
    assert.deepEqual(badSurface.settings, {});
    assert.equal(badSurface.problems[0], complaint);
    assert.equal(loadSettings(tmp('{"scopeGuardAcceptedAllows":"yes"}')).problems[0], complaint);
  });

  it("reads the scheduling and sleep settings, letting the usage pause be 0 (off)", () => {
    const s = loadSettings(tmp('{"scheduleUsagePause":0,"scheduleDailyLimit":50,"preventSleep":false}'));
    assert.deepEqual([s.settings.scheduleUsagePause, s.settings.scheduleDailyLimit, s.settings.preventSleep, s.problems], [0, 50, false, []]);
    assert.match(loadSettings(tmp('{"scheduleDailyLimit":0}')).problems[0] as string, /at least 1/);
    assert.match(loadSettings(tmp('{"preventSleep":"yes"}')).problems[0] as string, /true or false/);
    const grants = loadSettings(tmp('{"permissionGrantLimit":20,"permissionGrantDurations":["30m","1h","session"]}'));
    assert.deepEqual([grants.settings.permissionGrantLimit, grants.settings.permissionGrantDurations, grants.problems], [20, ["30m", "1h", "session"], []]);
    assert.deepEqual(loadSettings(tmp('{"permissionGrantDurations":[]}')).settings.permissionGrantDurations, []);
    const sandbox = loadSettings(tmp('{"sandbox":"bwrap","sandboxWritable":["~/.npm","/var/cache/x"]}'));
    assert.deepEqual([sandbox.settings.sandbox, sandbox.settings.sandboxWritable, sandbox.problems], ["bwrap", ["~/.npm", "/var/cache/x"], []]);
    assert.deepEqual(loadSettings(tmp('{"sandboxWritable":[]}')).settings.sandboxWritable, []);
    for (const bad of ['{"sandbox":"yes"}', '{"sandbox":true}', '{"sandboxWritable":["relative"]}', '{"sandboxWritable":["~/"]}', '{"sandboxWritable":"~/x"}']) {
      const r = loadSettings(tmp(bad));
      assert.deepEqual([r.settings.sandbox, r.settings.sandboxWritable], [undefined, undefined], bad);
      assert.equal(r.problems.length, 1, bad);
    }
    assert.match(loadSettings(tmp('{"permissionGrantLimit":0}')).problems[0] as string, /at least 1/);
    assert.match(loadSettings(tmp('{"permissionGrantDurations":["soon"]}')).problems[0] as string, /list of at most 5 durations/);
    assert.equal(loadSettings(tmp('{"permissionDenyAfter":"10m"}')).settings.permissionDenyAfter, "10m");
    for (const bad of ['"soon"', '"2 seconds"', '"3 days"', "5"]) {
      assert.match(loadSettings(tmp(`{"permissionDenyAfter":${bad}}`)).problems[0] as string, /between 10 seconds and 24 hours/, bad);
    }
    assert.match(loadSettings(tmp('{"permissionGrantDurations":"1h"}')).problems[0] as string, /list of at most 5 durations/);
    assert.match(loadSettings(tmp('{"permissionGrantDurations":["1h","2h","3h","4h","5h","6h"]}')).problems[0] as string, /at most 5/);
  });

  it("reads sleepDialogGrace as a duration between 10 seconds and 24 hours", () => {
    const ok = loadSettings(tmp('{"sleepDialogGrace":"10m"}'));
    assert.deepEqual([ok.settings.sleepDialogGrace, ok.problems], ["10m", []]);
    const complaint = 'sleepDialogGrace must be a duration between 10 seconds and 24 hours, such as "30m"';
    for (const bad of ['"9s"', '"48h"', '"soon"', "5", "true"]) {
      const r = loadSettings(tmp(`{"sleepDialogGrace":${bad}}`));
      assert.equal(r.settings.sleepDialogGrace, undefined, bad);
      assert.deepEqual(r.problems, [complaint], bad);
    }
    for (const atBound of ["10s", "24h"]) {
      assert.deepEqual(loadSettings(tmp(`{"sleepDialogGrace":"${atBound}"}`)).problems, [], atBound);
    }
  });

  it("reads the summary settings, and rejects bad numbers", () => {
    const ok = loadSettings(tmp('{"summaryModel":"a/b","summaryIntervalMinutes":30,"summaryMinNewMessages":4}'));
    assert.deepEqual(ok.settings, { summaryModel: "a/b", summaryIntervalMinutes: 30, summaryMinNewMessages: 4 });
    const bad = loadSettings(tmp('{"summaryIntervalMinutes":-5}'));
    assert.deepEqual(bad.settings, {});
    assert.match(bad.problems[0] as string, /summaryIntervalMinutes must be a number/);
  });

  it("keeps the valid keys and reports bad values and unknown keys", () => {
    const { settings, problems } = loadSettings(tmp('{"model":"m","steeringMode":"sideways","nope":1}'));
    assert.deepEqual(settings, { model: "m" });
    assert.equal(problems.length, 2);
  });

  it("reports unparseable text without throwing", () => {
    const { settings, problems } = loadSettings(tmp("{ not json"));
    assert.deepEqual(settings, {});
    assert.equal(problems.length, 1);
  });

  it("reads YAML with comments, and an old JSON file with tab indentation", () => {
    const yaml = loadSettings(tmp("# a comment\nmodel: m # trailing\npermissionGrantDurations: [1h, session]\nsandboxWritable:\n  - ~/.npm\n"));
    assert.deepEqual(yaml.problems, []);
    assert.deepEqual(yaml.settings, { model: "m", permissionGrantDurations: ["1h", "session"], sandboxWritable: ["~/.npm"] });
    assert.deepEqual(loadSettings(tmp('{\n\t"thinking": "low"\n}\n')).settings, { thinking: "low" });
  });

  it("treats an empty file, or one that is all comments, as no settings", () => {
    assert.deepEqual(loadSettings(tmp("")), { settings: {}, problems: [] });
    assert.deepEqual(loadSettings(tmp("# nothing set\n# model: x\n")), { settings: {}, problems: [] });
  });

  it("refuses a file that is not a mapping, and a duplicated key", () => {
    assert.match(loadSettings(tmp("- a\n- b\n")).problems[0] ?? "", /mapping/);
    assert.equal(loadSettings(tmp("model: a\nmodel: b\n")).problems.length, 1);
  });

  it("takes the subagent keys, with 0 allowed only for the keep time", () => {
    assert.deepEqual(loadSettings(tmp("subagentMaxConcurrent: 5\nsubagentKeepMinutes: 0\n")).settings, { subagentMaxConcurrent: 5, subagentKeepMinutes: 0 });
    assert.match(loadSettings(tmp("subagentMaxConcurrent: 0\n")).problems[0] ?? "", /at least 1/);
  });
});

describe("resolveChildConfig", () => {
  it("defaults to delivering all queued messages", () => {
    assert.equal(resolveChildConfig({}, {}).steeringMode, "all");
  });

  it("lets the environment override the file", () => {
    const cfg = resolveChildConfig({ model: "from-file", steeringMode: "all" }, { TORIEL_MODEL: "from-env", TORIEL_STEERING_MODE: "one-at-a-time" });
    assert.equal(cfg.model, "from-env");
    assert.equal(cfg.steeringMode, "one-at-a-time");
  });
});

describe("settingsFile / settingsMtime", () => {
  it("honors TORIEL_SETTINGS, then XDG_CONFIG_HOME", () => {
    assert.equal(settingsFile({ TORIEL_SETTINGS: "/x/s.json" }), "/x/s.json");
    assert.equal(settingsFile({ XDG_CONFIG_HOME: "/cfg", HOME: "/h" }), "/cfg/toriel/settings.yaml");
    assert.equal(settingsFile({ HOME: "/h" }), "/h/.config/toriel/settings.yaml");
  });

  it("reads a settings.json left from before the YAML switch until settings.yaml exists", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-set-"));
    const env = { XDG_CONFIG_HOME: dir };
    fs.mkdirSync(path.join(dir, "toriel"));
    assert.equal(settingsFile(env), path.join(dir, "toriel", "settings.yaml"), "neither: the new name");
    fs.writeFileSync(path.join(dir, "toriel", "settings.json"), '{"model":"old"}');
    assert.equal(settingsFile(env), path.join(dir, "toriel", "settings.json"));
    assert.equal(loadSettings(settingsFile(env)).settings.model, "old");
    fs.writeFileSync(path.join(dir, "toriel", "settings.yaml"), "model: new\n");
    assert.equal(settingsFile(env), path.join(dir, "toriel", "settings.yaml"), "both: the YAML one wins");
  });

  it("is null for a missing file", () => {
    assert.equal(settingsMtime(tmp()), null);
  });
});

const meta = (over: Partial<SessionMeta>): SessionMeta => ({ id: 1, active: true, settingsMtime: 100, ...over }) as SessionMeta;

describe("settingsNotice", () => {
  it("is silent when every running session has the current settings", () => {
    assert.equal(settingsNotice([meta({}), meta({ id: 2 })], 100), "");
  });

  it("counts running sessions started before the file changed", () => {
    assert.match(settingsNotice([meta({}), meta({ id: 2, settingsMtime: 50 })], 100), /1 running session uses the old values/);
    assert.match(settingsNotice([meta({ settingsMtime: 1 }), meta({ id: 2, settingsMtime: 2 })], 100), /2 running sessions use/);
  });

  it("ignores inactive sessions, which pick the new settings up when they start", () => {
    assert.equal(settingsNotice([meta({ active: false, settingsMtime: undefined })], 100), "");
  });

  it("treats a file created or removed since a session started as a change", () => {
    assert.match(settingsNotice([meta({ settingsMtime: null })], 100), /settings changed/);
    assert.match(settingsNotice([meta({ settingsMtime: 100 })], null), /settings changed/);
  });

  it("surfaces a settings problem when nothing is stale", () => {
    assert.match(settingsNotice([meta({ settingsProblem: "bad json" })], 100), /settings problem: bad json/);
  });
});

import { buildStatusLine, fleetStats } from "../src/status.ts";

describe("switcher status line", () => {
  const inputs = { switcherOpen: true, viewing: null, stats: fleetStats([]), flash: "", selectedName: "x" };
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

  it("puts a settings warning first, ahead of the key hints", () => {
    const line = plain(buildStatusLine({ ...inputs, notice: "settings changed - 1 running session uses the old values" }));
    assert.match(line, /^switcher \| settings changed/);
    assert.doesNotMatch(line, /enter open/);
  });

  it("shows the key hints when there is no warning", () => {
    assert.match(plain(buildStatusLine(inputs)), /enter open/);
  });
});

describe("bridgeNotice", () => {
  it("is silent when every running session has the bridge, or has not been checked yet", () => {
    assert.equal(bridgeNotice([meta({ sessionBridge: true }), meta({ id: 2 })]), "");
  });

  it("counts running sessions known to lack it and says to restart them", () => {
    assert.match(bridgeNotice([meta({ sessionBridge: false })]), /1 running session has no session bridge.*restart it/);
    assert.match(bridgeNotice([meta({ sessionBridge: false }), meta({ id: 2, sessionBridge: false })]), /2 running sessions have no session bridge.*restart them/);
  });

  it("ignores sessions that are not running", () => {
    assert.equal(bridgeNotice([meta({ active: false, sessionBridge: false })]), "");
  });
});
