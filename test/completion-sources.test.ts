import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CompletionSources } from "../src/completion-sources.ts";
import type { Host } from "../src/host.ts";

/** A host over a session on screen; every preset list request is counted, so the cache is observable. */
function fakeHost() {
  const requests: Array<Record<string, unknown>> = [];
  const host = {
    switching: { isOpen: false },
    viewing: "a.md",
    metaForPath: (key: string) => (key === "a.md" ? { id: 7, active: true, sessionFile: "a" } : undefined),
    sessions: new Map(),
    request: async (cmd: Record<string, unknown>) => {
      requests.push(cmd);
      return { presets: [{ name: "review", grants: [{ surface: "bash", pattern: "make test" }] }], current: "review" };
    },
  };
  return { host: host as unknown as Host, requests };
}

describe("completion sources", () => {
  it("serves the preset list from the cache again, and refetches once an action has dropped it", async () => {
    const f = fakeHost();
    const s = new CompletionSources(f.host);
    const first = await s.presets();
    const second = await s.presets();
    assert.deepEqual(second, first);
    assert.equal(f.requests.length, 1, "the second completion within the ttl asks nothing");

    s.presetsChanged();
    const third = await s.presets();
    assert.deepEqual(third, first, "the list the daemon gives is what a refetch shows");
    assert.equal(f.requests.length, 2, "after a save, load or delete the next completion refetches");
    assert.deepEqual(f.requests.at(-1), { type: "permission_preset", action: "list", session: 7 });
  });

  it("dropping the cache before anything is fetched is harmless", async () => {
    const f = fakeHost();
    const s = new CompletionSources(f.host);
    s.presetsChanged();
    assert.match((await s.presets()).presets.map((p) => p.name).join(","), /review/);
    assert.equal(f.requests.length, 1);
  });
});
