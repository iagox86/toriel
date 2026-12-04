import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChildManager } from "../src/daemon-children.ts";

/** A ChildManager with only what awaitMcpReady touches: the commands the child lists and the /mcp question. */
function manager(commands: Array<{ name: string }>, ask: () => Promise<string>) {
  const asked: Array<{ graceMs: number; capMs: number }> = [];
  const m = Object.create(ChildManager.prototype) as ChildManager;
  (m as unknown as { mcp: unknown }).mcp = {
    ask: (_id: string, _child: unknown, graceMs: number, capMs: number) => {
      asked.push({ graceMs, capMs });
      return ask();
    },
  };
  const session = { id: "s1", child: { getCommands: async () => commands } } as never;
  return { m, session, asked };
}

describe("waiting for the MCP servers before the first prompt (ticket 390)", () => {
  it("holds until pi's /mcp answers, and never asks for toriel's early 'connecting' answer", async () => {
    let answer: (s: string) => void = () => {};
    const { m, session, asked } = manager(
      [{ name: "mcp" }],
      () =>
        new Promise<string>((r) => {
          answer = r;
        }),
    );
    let done = false;
    const wait = m.awaitMcpReady(session, 1000).then(() => {
      done = true;
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(done, false);
    answer("servers");
    await wait;
    assert.equal(done, true);
    assert.ok((asked[0]?.graceMs ?? 0) > (asked[0]?.capMs ?? 0), "the grace is past the cap, so the pending answer never settles it");
  });

  it("lets the prompt go when /mcp fails or times out", async () => {
    const { m, session } = manager([{ name: "mcp" }], () => Promise.reject(new Error("no answer from /mcp yet")));
    await m.awaitMcpReady(session, 50);
  });

  it("does not ask a child that has no /mcp command (its text would reach the model)", async () => {
    const { m, session, asked } = manager([{ name: "compact" }], async () => "x");
    await m.awaitMcpReady(session, 50);
    assert.equal(asked.length, 0);
  });

  it("does nothing for a session with no child", async () => {
    const { m } = manager([], async () => "x");
    await m.awaitMcpReady({ id: "s2", child: undefined } as never, 50);
  });
});
