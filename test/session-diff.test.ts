import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { recordAfter, recordBefore } from "../pi/extensions/lib/file-history.ts";
import { diffReport } from "../src/diff-command.ts";
import { gitChanges, gitDiff } from "../src/git-diff.ts";
import { changingTurns, historyDiff, renderDiff, shownPath, turnStarts } from "../src/session-diff.ts";

const plain = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

let tmp: string;
let work: string;
let root: string;
let hist: string;
let sessionFile: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-diff-"));
  work = path.join(tmp, "work");
  root = path.join(tmp, "history");
  hist = path.join(root, "sess1");
  fs.mkdirSync(work);
  sessionFile = path.join(tmp, "session.jsonl");
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** One write/edit call as the extension records it: the file before, the tool's write, the file after. */
function edit(file: string, content: string | undefined, ts: number, call: string): void {
  recordBefore(hist, call, "write", file, ts);
  if (content === undefined) {
    fs.rmSync(file, { force: true });
  } else {
    fs.writeFileSync(file, content);
  }
  recordAfter(hist, call, file, ts + 1);
}

/** A session file whose user messages start turns at these times. */
function writeSession(turns: Array<[number, string]>): void {
  const lines = [{ type: "session", version: 3, id: "sess1", timestamp: new Date(0).toISOString(), cwd: work }];
  for (const [ts, text] of turns) {
    lines.push({ type: "message", id: `m${ts}`, timestamp: new Date(ts).toISOString(), message: { role: "user", content: [{ type: "text", text }] } } as never);
  }
  lines.push({ type: "custom_message", id: "c1", timestamp: new Date(9000).toISOString(), customType: "toriel-check", content: "check failed" } as never);
  fs.writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}

describe("session diff from the file history (ticket 313)", () => {
  it("shows the whole session as the first state of each file against the file now, and flags a file changed after the agent's edit", () => {
    const a = path.join(work, "a.txt");
    const b = path.join(work, "b.txt");
    fs.writeFileSync(a, "one\n");
    edit(a, "two\n", 1100, "c1");
    edit(a, "three\n", 2100, "c2");
    edit(b, "new\n", 2200, "c3");
    let files = historyDiff(hist, 0);
    assert.deepEqual(
      files.map((f) => [path.basename(f.path), f.status, f.diff?.added, f.diff?.removed, f.note]),
      [
        ["a.txt", "modified", 1, 1, undefined],
        ["b.txt", "added", 1, 0, undefined],
      ],
    );
    fs.writeFileSync(a, "four\n");
    files = historyDiff(hist, 0);
    assert.match(files[0]?.note ?? "", /changed after the agent's last edit \(by you or a command\): shown as it is now/);
    assert.deepEqual(files[0]?.diff?.hunks[0]?.lines.map((l) => l.op + l.text), ["-one", "+four"], "the whole session is the net change, what a commit would take");
    fs.writeFileSync(a, "one\n");
    fs.rmSync(b);
    assert.deepEqual(historyDiff(hist, 0), [], "changes that were undone leave nothing to show");
  });

  it("shows one turn as it ended, even when a later turn rewrote the same file", () => {
    const a = path.join(work, "a.txt");
    fs.writeFileSync(a, "one\n");
    edit(a, "two\n", 1100, "c1");
    edit(a, "three\n", 2100, "c2");
    const first = historyDiff(hist, 1000, 2000);
    assert.equal(first.length, 1);
    assert.deepEqual(first[0]?.diff?.hunks[0]?.lines, [
      { op: "-", text: "one" },
      { op: "+", text: "two" },
    ]);
    assert.equal(first[0]?.note, undefined);
    // the newest turn ends with what the agent left, even when the file changed since
    fs.writeFileSync(a, "four\n");
    const last = historyDiff(hist, 2000, 9999);
    assert.deepEqual(last[0]?.diff?.hunks[0]?.lines.map((l) => l.op + l.text), ["-two", "+three"]);
    assert.match(last[0]?.note ?? "", /shown as the agent left it/);
    // a journal from before those copies were kept: the file as it is now stands in
    for (const blob of fs.readdirSync(path.join(hist, "blobs"))) {
      if (fs.readFileSync(path.join(hist, "blobs", blob), "utf8") === "three\n") {
        fs.rmSync(path.join(hist, "blobs", blob));
      }
    }
    assert.match(historyDiff(hist, 2000, 9999)[0]?.note ?? "", /shown as it is now/);
  });

  it("finds turn starts in the session file (user messages and messages that wake the agent) and the turns that changed files, newest first", () => {
    writeSession([
      [1000, "make it two"],
      [2000, "just a question"],
      [3000, "make it three"],
    ]);
    const a = path.join(work, "a.txt");
    fs.writeFileSync(a, "one\n");
    edit(a, "two\n", 1100, "c1");
    edit(a, "three\n", 3100, "c2");
    const turns = turnStarts(sessionFile);
    assert.deepEqual(
      turns.map((t) => [t.ts, t.text]),
      [
        [1000, "make it two"],
        [2000, "just a question"],
        [3000, "make it three"],
        [9000, "check failed"],
      ],
    );
    assert.deepEqual(
      changingTurns(turns, hist).map((t) => [t.number, t.ts, t.until]),
      [
        [3, 3000, 9000],
        [1, 1000, 2000],
      ],
    );
  });

  it("answers /diff and /diff --turn N from a session file, and says when a turn number is out of range", async () => {
    writeSession([
      [1000, "make it two"],
      [3000, "make it three"],
    ]);
    const a = path.join(work, "a.txt");
    fs.writeFileSync(a, "one\n");
    edit(a, "two\n", 1100, "c1");
    edit(a, "three\n", 3100, "c2");
    const target = { file: sessionFile, cwd: work, name: "demo" };
    const whole = await diffReport(target, {}, root);
    assert.ok("panel" in whole);
    assert.match(plain(whole.panel), /demo: what the agent changed this session\n1 file changed, \+1 -1\n\n {2}\+1 -1 {2}a\.txt/);
    assert.match(plain(whole.panel), /-one\n\+three/);
    const older = await diffReport(target, { turn: "2" }, root);
    assert.ok("panel" in older);
    assert.match(plain(older.panel), /turn 1 \(2 back among the 2 that changed files\).*"make it two"/);
    assert.match(plain(older.panel), /-one\n\+two/);
    const newest = await diffReport(target, { turn: true }, root);
    assert.ok("panel" in newest);
    assert.match(plain(newest.panel), /-two\n\+three/);
    assert.deepEqual(await diffReport(target, { turn: "3" }, root), { notice: "diff: only 2 turns of demo changed files (--turn 1 to 2)" });
    assert.match(((await diffReport(target, { turn: "x" }, root)) as { notice: string }).notice, /whole number/);
    assert.match(((await diffReport({ ...target, file: undefined }, {}, root)) as { notice: string }).notice, /has no file history yet/);
  });

  it("lists every file first and cuts a long diff after the line limit", () => {
    const files = Array.from({ length: 3 }, (_, i) => {
      const file = path.join(work, `f${i}.txt`);
      edit(file, `${Array.from({ length: 50 }, (_, j) => `l${j}`).join("\n")}\n`, 1000 + i * 10, `c${i}`);
      return file;
    });
    const text = plain(renderDiff("t", historyDiff(hist, 0), work, { maxLines: 40 }));
    for (const f of files) {
      assert.match(text, new RegExp(`\\+50 -0 {2}${path.basename(f)} \\(new\\)`));
    }
    assert.match(text, /more lines not shown/);
  });

  it("shows a path inside the directory relative to it, one under home with ~, and others as they are", () => {
    assert.equal(shownPath("/w/src/a.ts", "/w", "/home/u"), "src/a.ts");
    assert.equal(shownPath("/home/u/notes.md", "/w", "/home/u"), "~/notes.md");
    assert.equal(shownPath("/etc/hosts", "/w", "/home/u"), "/etc/hosts");
  });
});

describe("git diff view (ticket 313)", () => {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: work, stdio: "pipe" });

  it("diffs the working tree against HEAD, untracked files included, without a commit too", async () => {
    git("init", "-q");
    fs.writeFileSync(path.join(work, "kept.txt"), "a\n");
    fs.writeFileSync(path.join(work, "gone.txt"), "x\n");
    const before = await gitChanges(work);
    assert.notEqual(before.base, "HEAD", "no commit yet: compared with the empty tree");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    fs.writeFileSync(path.join(work, "kept.txt"), "b\n");
    fs.rmSync(path.join(work, "gone.txt"));
    fs.mkdirSync(path.join(work, "sub"));
    fs.writeFileSync(path.join(work, "sub", "new.txt"), "n\n");
    const changes = await gitChanges(path.join(work, "sub"));
    const files = await gitDiff(changes);
    assert.deepEqual(
      files.map((f) => [path.relative(work, f.path), f.status, f.diff?.added, f.diff?.removed, f.note]),
      [
        ["gone.txt", "deleted", 0, 1, undefined],
        ["kept.txt", "modified", 1, 1, undefined],
        ["sub/new.txt", "added", 1, 0, "untracked"],
      ],
    );
    const report = await diffReport({ cwd: work, name: "demo" }, { git: true }, root);
    assert.ok("panel" in report);
    assert.match(plain(report.panel), /git diff against HEAD, untracked files included\n3 files changed, \+2 -2/);
  });

  it("says so outside a repository", async () => {
    const report = await diffReport({ cwd: work, name: "demo" }, { git: true }, root);
    assert.match((report as { notice: string }).notice, /is not in a git repository/);
  });
});
