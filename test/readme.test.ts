// Keeps the user docs in step with the code (ticket 301): every /command in src/commands.ts is mentioned in
// README.md, and every settings key is documented in docs/reference.md. The startup tips (ticket 300) are written from
// the README, so a command missing there is also a command no tip can teach.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "../src/commands.ts";
import { SETTING_KEYS } from "../src/settings.ts";

const ROOT = path.join(import.meta.dirname, "..");
const README = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
const REFERENCE = fs.readFileSync(path.join(ROOT, "docs", "reference.md"), "utf8");

/**
 * Commands deliberately left out of README.md, each with the reason. Keep this short: a command a user can type
 * belongs in the README, and the detail goes in docs/reference.md.
 */
const NOT_IN_README: Readonly<Record<string, string>> = {};

/** The names in `names` that `text` never writes as `/name` (followed by something that cannot extend the name). */
function unmentionedCommands(names: Iterable<string>, text: string): string[] {
  const missing: string[] = [];
  for (const name of new Set(names)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`(?<![\\w./~-])/${escaped}(?![\\w-])`).test(text)) {
      missing.push(name);
    }
  }
  return missing.sort();
}

const commandNames = [...SWITCHER_COMMANDS, ...SESSION_COMMANDS].map((c) => c.name);

describe("README.md and the command registries", () => {
  it("mentions every /command a user can type", () => {
    const missing = unmentionedCommands(commandNames, README).filter((n) => !(n in NOT_IN_README));
    assert.deepEqual(missing, [], `add these to README.md (or to NOT_IN_README in this test, with a reason): ${missing.map((n) => `/${n}`).join(", ")}`);
  });

  it("allowlists only commands that exist and that the README really leaves out", () => {
    for (const name of Object.keys(NOT_IN_README)) {
      assert.ok(commandNames.includes(name), `NOT_IN_README names /${name}, which is not a command`);
      assert.deepEqual(unmentionedCommands([name], README), [name], `/${name} is in README.md now: take it out of NOT_IN_README`);
    }
  });

  it("reports a command the text never names", () => {
    const text = "Use `/new` to start, `/new-thing` is not it, and /model, too.";
    assert.deepEqual(unmentionedCommands(["new", "model", "dummy-command", "mod"], text), ["dummy-command", "mod"]);
  });
});

describe("docs/reference.md and the settings keys", () => {
  it("documents every settings key", () => {
    const missing = SETTING_KEYS.filter((k) => !REFERENCE.includes(`\`${k}\``));
    assert.deepEqual(missing, [], `document these settings in docs/reference.md "Settings": ${missing.join(", ")}`);
  });
});
