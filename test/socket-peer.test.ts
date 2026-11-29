import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyPeer, type Hosted, parentOf, parseSs, type PeerIo, peerPids } from "../src/socket-peer.ts";

const SS = [
  "u_str ESTAB 0      0      /run/user/1000/toriel.sock 500 * 501",
  "u_str ESTAB 0      0      * 501 * 500 users:((\"node\",pid=40,fd=21),(\"bash\",pid=41,fd=3))",
  "u_str ESTAB 0      0      /run/user/1000/toriel.sock 600 * 601",
  "u_str ESTAB 0      0      /run/user/1000/toriel.sock 700 * 701",
  "u_str ESTAB 0      0      * 701 * 700",
  "garbage",
].join("\n");

/** A fake /proc: pid -> [ppid, environ]. */
function io(procs: Record<number, [number, string]>, ss: string | Error = SS): PeerIo {
  return {
    ss: async () => {
      if (ss instanceof Error) {
        throw ss;
      }
      return ss;
    },
    selfFd: (fd) => `socket:[${fd}]`,
    stat: (pid) => (procs[pid] ? `${pid} (we) ird) name) S ${procs[pid][0]} 1 1` : undefined),
    environ: (pid) => procs[pid]?.[1],
  };
}

const hosted: Hosted = { childPids: new Map([[10, "abc"]]), sessionIds: new Set(["abc", "def"]) };

describe("socket peer lookup", () => {
  it("reads ss lines, including several holders and a local path, and finds the peer's pids", () => {
    const lines = parseSs(SS);
    assert.equal(lines.length, 5);
    assert.deepEqual(peerPids(lines, 500), [40, 41]);
    assert.equal(peerPids(lines, 999), undefined, "a connection ss does not list");
    assert.deepEqual(peerPids(lines, 700), [], "the peer end is held by no process");
  });

  it("reads the parent pid past a command name holding spaces and parentheses", () => {
    assert.equal(parentOf("42 (a) b (c)) S 7 1 1"), 7);
  });
});

describe("who is on the other end of the daemon socket", () => {
  it("says a process under one of the daemon's pi children is inside a session", async () => {
    const v = await classifyPeer(io({ 40: [30, ""], 41: [40, ""], 30: [10, ""], 10: [1, ""] }), 500, hosted);
    assert.equal(v.kind, "session");
    assert.match(v.kind === "session" ? v.why : "", /under session process 10/);
    assert.equal(v.kind === "session" ? v.sessionId : "", "abc", "and names that session (ticket 379)");
  });

  it("says a process that left its pi parent but kept the session's environment is inside a session", async () => {
    const v = await classifyPeer(io({ 40: [1, "PATH=/bin\0TORIEL_SESSION_ID=abc\0"], 41: [1, ""] }), 500, hosted);
    assert.equal(v.kind, "session");
    assert.equal(v.kind === "session" ? v.sessionId : "", "abc");
  });

  it("names the session a process runs under, whatever session id its environment claims (ticket 379)", async () => {
    const v = await classifyPeer(io({ 40: [10, "TORIEL_SESSION_ID=def\0"], 41: [40, "TORIEL_SESSION_ID=def\0"], 10: [1, ""] }), 500, hosted);
    assert.equal(v.kind, "session");
    assert.equal(v.kind === "session" ? v.sessionId : "", "abc", "the ancestry, not the forgeable environment");
  });

  it("names no session when the holders sit in two sessions, or under a child whose id is not known yet", async () => {
    const two = await classifyPeer(io({ 40: [10, ""], 41: [1, "TORIEL_SESSION_ID=def\0"], 10: [1, ""] }), 500, hosted);
    assert.equal(two.kind, "session");
    assert.equal(two.kind === "session" ? two.sessionId : "x", undefined);
    const young = await classifyPeer(io({ 40: [11, ""], 41: [11, ""], 11: [1, ""] }), 500, { childPids: new Map([[11, undefined]]), sessionIds: new Set() });
    assert.equal(young.kind, "session");
    assert.equal(young.kind === "session" ? young.sessionId : "x", undefined);
  });

  it("trusts a process outside every session, and one carrying an id this daemon does not host", async () => {
    assert.deepEqual(await classifyPeer(io({ 40: [2, "TORIEL_SESSION_ID=other\0"], 41: [2, ""], 2: [1, ""] }), 500, hosted), { kind: "outside" });
  });

  it("does not trust a connection whose process is gone", async () => {
    assert.deepEqual(await classifyPeer(io({}), 700, hosted), { kind: "gone" });
    assert.deepEqual(await classifyPeer(io({}), 500, hosted), { kind: "gone" }, "holders listed by ss but gone from /proc are not trusted either");
    assert.equal((await classifyPeer(io({}), 600, hosted)).kind, "gone", "a peer end ss does not list is held by no one we can see");
  });

  it("skips the check, refusing nothing, when it cannot run", async () => {
    assert.equal((await classifyPeer(io({}, new Error("spawn ss ENOENT")), 500, hosted)).kind, "unchecked");
    assert.equal((await classifyPeer(io({}), undefined, hosted)).kind, "unchecked");
    assert.equal((await classifyPeer(io({}), 999, hosted)).kind, "unchecked", "the connection itself not listed");
  });
});
