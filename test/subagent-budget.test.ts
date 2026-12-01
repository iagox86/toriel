import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BUDGET_TYPE, RIDE_ALONG_TYPES } from "../pi/extensions/toriel-session-bridge.ts";
import { BUDGET_WARNING_TYPE, budgetNearCap, budgetText, budgetWarning, REPORT_ROOM } from "../src/subagent-budget.ts";

const f = (over: Partial<Parameters<typeof budgetText>[0]> = {}) => ({ tokens: 38_000, budget: 150_000, turns: 7, ...over });

describe("budgetText", () => {
  it("reads tokens used against the cap", () => {
    assert.equal(budgetText(f()), "budget 38.0k/150.0k");
    assert.equal(budgetText(f({ tokens: 900 })), "budget 900/150.0k");
  });

  it("adds the turn count only when the profile caps turns", () => {
    assert.equal(budgetText(f({ maxTurns: 25 })), "budget 38.0k/150.0k, turn 7/25");
  });

  it("says when its parent left nothing to spend", () => {
    assert.equal(budgetText(f({ budget: 0, tokens: 0 })), "budget none left");
  });
});

describe("budgetNearCap", () => {
  it("warns from 80% of the tokens or of the turns on", () => {
    assert.equal(budgetNearCap(f()), false);
    assert.equal(budgetNearCap(f({ tokens: 120_000 })), true);
    assert.equal(budgetNearCap(f({ maxTurns: 25, turns: 19 })), false);
    assert.equal(budgetNearCap(f({ maxTurns: 25, turns: 20 })), true);
    assert.equal(budgetNearCap(f({ budget: 0 })), true);
  });
});

describe("budgetWarning (ticket 382)", () => {
  it("is due once the tokens left fall to 20% of the budget, or 25k when that is more", () => {
    assert.equal(budgetWarning(f({ tokens: 119_999 })), undefined, "31k left of 150k: not yet");
    assert.match(budgetWarning(f({ tokens: 120_000 })) ?? "", /^You have about 30\.0k tokens of your budget left; at the limit you are stopped mid-step\. Finish the step you are on, then write your final report/);
    assert.equal(budgetWarning(f({ budget: 1_000_000, tokens: 799_999 })), undefined);
    assert.ok(budgetWarning(f({ budget: 1_000_000, tokens: 800_000 })), "a big budget warns at 20% left");
    assert.equal(budgetWarning(f({ budget: 100_000, tokens: 74_999 })), undefined);
    assert.ok(budgetWarning(f({ budget: 100_000, tokens: 75_000 })), "a smaller one at 25k left");
  });

  it("does not warn a small budget from its start: the line is never above half of it", () => {
    assert.equal(budgetWarning(f({ budget: 30_000, tokens: 14_999 })), undefined);
    assert.ok(budgetWarning(f({ budget: 30_000, tokens: 15_000 })));
  });

  it("is due on turns too when the profile caps them: at 20% of maxTurns left, 10 at most", () => {
    assert.equal(budgetWarning(f({ tokens: 0, maxTurns: 10, turns: 7 })), undefined);
    assert.match(budgetWarning(f({ tokens: 0, maxTurns: 10, turns: 8 })) ?? "", /^You have about 150\.0k tokens and 2 turns of your budget left/);
    assert.equal(budgetWarning(f({ tokens: 0, maxTurns: 100, turns: 89 })), undefined);
    assert.ok(budgetWarning(f({ tokens: 0, maxTurns: 100, turns: 90 })), "10 left of 100");
    assert.match(budgetWarning(f({ tokens: 0, maxTurns: 3, turns: 2 })) ?? "", /and 1 turn of/);
  });

  it("stays quiet when no room is left for the report it would ask for, or nothing is left at all", () => {
    assert.equal(budgetWarning(f({ tokens: 150_000 - REPORT_ROOM + 1 })), undefined);
    assert.ok(budgetWarning(f({ tokens: 150_000 - REPORT_ROOM })));
    assert.equal(budgetWarning(f({ tokens: 0, maxTurns: 10, turns: 10 })), undefined);
    assert.equal(budgetWarning(f({ budget: 0, tokens: 0 })), undefined);
  });

  it("uses the session bridge's message type, one that only rides along a run that goes on", () => {
    assert.equal(BUDGET_WARNING_TYPE, BUDGET_TYPE);
    assert.ok(RIDE_ALONG_TYPES.has(BUDGET_TYPE));
  });
});
