// The daemon's tip command (ticket 300): a tip without a model, no repeats across requests, kept in tips.json, and none at startup with tips off.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { type Harness, startDaemon } from "./helpers.ts";

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

describe("daemon: tip (ticket 300)", () => {
  it("answers a tip at once with no cheap lane, does not repeat it, and keeps what was shown in tips.json", async () => {
    harness = await startDaemon();
    const c = await harness.connect();
    const first = (await c.request({ type: "tip", startup: true })) as { text?: string };
    const second = (await c.request({ type: "tip" })) as { text?: string };
    assert.ok(first.text && second.text, "two tips");
    assert.notEqual(first.text, second.text);
    const file = path.join(harness.dir, "data", "toriel", "tips.json");
    const state = JSON.parse(fs.readFileSync(file, "utf8")) as { shown: string[]; generated: unknown[] };
    assert.equal(state.shown.length, 2);
    assert.deepEqual(state.generated, [], "no cheap lane: no model tips, no model call");
  });

  it("with TORIEL_TIPS=0 the startup tip is empty, but /tip still answers", async () => {
    harness = await startDaemon({ TORIEL_TIPS: "0" });
    const c = await harness.connect();
    assert.deepEqual(await c.request({ type: "tip", startup: true }), {});
    const asked = (await c.request({ type: "tip" })) as { text?: string };
    assert.ok(asked.text);
  });
});
