import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { recordAfter, recordBefore } from "../pi/extensions/lib/file-history.ts";
import { diffReport } from "../src/diff-command.ts";
import { GitFailed, gitChanges, gitDiff } from "../src/git-diff.ts";
import { changingTurns, historyDiff, printable, renderDiff, shownPath, turnStarts } from "../src/session-diff.ts";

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

  it("does not count a message steered into a running turn as a turn of its own", () => {
    const entry = (ts: number, message: Record<string, unknown>) => ({ type: "message", id: `m${ts}`, timestamp: new Date(ts).toISOString(), message });
    const lines = [
      { type: "session", version: 3, id: "sess1", timestamp: new Date(0).toISOString(), cwd: work },
      entry(1000, { role: "user", content: [{ type: "text", text: "do it" }] }),
      entry(1100, { role: "assistant", content: [], stopReason: "toolUse" }),
      entry(1200, { role: "toolResult", toolCallId: "t1", content: [] }),
      entry(1300, { role: "user", content: [{ type: "text", text: "also this" }] }),
      { type: "custom_message", id: "c1", timestamp: new Date(1350).toISOString(), customType: "toriel-check", content: "check failed" },
      entry(1400, { role: "assistant", content: [], stopReason: "stop" }),
      entry(2000, { role: "user", content: [{ type: "text", text: "next" }] }),
    ];
    fs.writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    assert.deepEqual(
      turnStarts(sessionFile).map((t) => [t.ts, t.text]),
      [
        [1000, "do it"],
        [2000, "next"],
      ],
      "the steered message and the check report delivered mid-run belong to the run that was going",
    );
  });

  it("starts a new turn after an aborted run, since pi closes the run with an aborted assistant message", () => {
    const entry = (ts: number, message: Record<string, unknown>) => ({ type: "message", id: `m${ts}`, timestamp: new Date(ts).toISOString(), message });
    const lines = [
      { type: "session", version: 3, id: "sess1", timestamp: new Date(0).toISOString(), cwd: work },
      entry(1000, { role: "user", content: [{ type: "text", text: "do it" }] }),
      entry(1100, { role: "assistant", content: [], stopReason: "toolUse" }),
      entry(1200, { role: "toolResult", toolCallId: "t1", content: [] }),
      entry(1300, { role: "assistant", content: [], stopReason: "aborted" }),
      entry(2000, { role: "user", content: [{ type: "text", text: "try again" }] }),
    ];
    fs.writeFileSync(sessionFile, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    assert.deepEqual(
      turnStarts(sessionFile).map((t) => t.ts),
      [1000, 2000],
    );
  });

  it("shows control characters in file text, paths and titles visibly instead of sending them to the terminal", () => {
    assert.equal(printable("a\x1b]52;c;aGk=\x07b"), "a^[]52;c;aGk=^Gb");
    assert.equal(printable("crlf line\r"), "crlf line");
    assert.equal(printable("\tx\ty"), "    x   y");
    assert.equal(printable("evil‮txt.exe \x9b31m"), "evil<U+202E>txt.exe <U+009B>31m");
    const a = path.join(work, "a\x1b[2Jb.txt");
    edit(a, "one\x1b]0;pwned\x07\n", 1000, "c1");
    const text = renderDiff("title \x1b[31m", historyDiff(hist, 0), work);
    // only the panel's own colours (SGR) remain
    assert.equal(text.replace(/\x1b\[[0-9;]*m/g, "").includes("\x1b"), false);
    assert.equal(text.includes("\x07"), false);
    assert.match(plain(text), /\+one\^\[\]0;pwned\^G/);
  });

  it("marks a last line that lost or gained its newline", () => {
    const a = path.join(work, "a.txt");
    fs.writeFileSync(a, "x\ny");
    edit(a, "x\ny\n", 1000, "c1");
    assert.match(plain(renderDiff("t", historyDiff(hist, 0), work)), /-y\n\\ No newline at end of file\n\+y/);
  });

  it("names at most the listed-file limit and says how many more there are", () => {
    const files = Array.from({ length: 5 }, (_, i) => ({ path: path.join(work, `f${i}`), status: "added" as const, note: "x" }));
    const text = plain(renderDiff("t", files, work, { maxFiles: 2 }));
    assert.match(text, /5 files changed/);
    assert.match(text, /f1 \(new\)/);
    assert.doesNotMatch(text, / {2}f2 \(new\)/);
    assert.match(text, /\.\.\. 3 more files not listed/);
  });

  it("paints a file list far longer than a function call takes arguments", () => {
    const files = Array.from({ length: 300_000 }, (_, i) => ({ path: path.join(work, `f${i}`), status: "added" as const, note: "untracked" }));
    assert.match(plain(renderDiff("t", files, work)), /300000 files changed/);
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

  it("never runs a filter the repository's config names, which plain git diff would", async () => {
    git("init", "-q");
    const marker = path.join(tmp, "filter-ran");
    git("config", "filter.evil.clean", `touch '${marker}'; cat`);
    git("config", "filter.evil.required", "true");
    fs.writeFileSync(path.join(work, ".gitattributes"), "*.txt filter=evil\n");
    fs.writeFileSync(path.join(work, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    fs.rmSync(marker, { force: true });
    // same content, new mtime: git has to read the file to know whether it changed
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(work, "a.txt"), later, later);
    fs.writeFileSync(path.join(work, "b.txt"), "b\n");
    const files = await gitDiff(await gitChanges(work));
    assert.deepEqual(files.map((f) => path.basename(f.path)), ["b.txt"]);
    assert.equal(fs.existsSync(marker), false, "the clean filter did not run");
    git("diff", "--name-status", "HEAD");
    assert.equal(fs.existsSync(marker), true, "the check is real: plain git diff runs it");
  });

  it("lists a file removed from the index but still on disk once, and a symlink by its target", async () => {
    git("init", "-q");
    fs.writeFileSync(path.join(work, "kept.txt"), "a\n");
    fs.symlinkSync("kept.txt", path.join(work, "link"));
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("rm", "-q", "--cached", "kept.txt");
    fs.rmSync(path.join(work, "link"));
    fs.symlinkSync("elsewhere.txt", path.join(work, "link"));
    const files = await gitDiff(await gitChanges(work));
    assert.deepEqual(
      files.map((f) => [path.basename(f.path), f.status, f.note]),
      [["link", "modified", "a symlink: its target"]],
      "kept.txt is unchanged on disk, so it has no diff; it is not listed as a new untracked file either",
    );
    assert.deepEqual(files[0]?.diff?.hunks[0]?.lines.map((l) => l.op + l.text), ["-kept.txt", "+elsewhere.txt"]);
    const changes = await gitChanges(work);
    assert.deepEqual(
      changes.files.map((f) => [f.rel, f.inHead, f.untracked]),
      [
        ["kept.txt", true, true],
        ["link", true, false],
      ],
    );
  });

  it("works in a repository with no commit yet whatever its hash", async () => {
    try {
      git("init", "-q", "--object-format=sha256");
    } catch {
      return; // a git without sha256 support
    }
    fs.writeFileSync(path.join(work, "new.txt"), "n\n");
    git("add", "new.txt");
    const files = await gitDiff(await gitChanges(work));
    assert.deepEqual(files.map((f) => [path.basename(f.path), f.status]), [["new.txt", "added"]]);
  });

  it("refuses to go on when the repository's filter settings cannot be read, rather than run git with its filters live", async () => {
    const calls: string[][] = [];
    const fake = async (args: string[]): Promise<Buffer> => {
      calls.push(args);
      if (args[0] === "rev-parse") {
        return Buffer.from(`${work}\n`);
      }
      if (args[0] === "config") {
        throw Object.assign(new Error("fatal: bad config line 3"), { status: 128 });
      }
      return Buffer.from("");
    };
    await assert.rejects(gitChanges(work, fake), (err: unknown) => err instanceof GitFailed && /filter settings: fatal: bad config/.test((err as Error).message));
    assert.ok(!calls.some((a) => a.includes("diff")), "git diff never ran");
    // exit 1 is git config's "nothing matched": no filters, carry on
    const none = async (args: string[]): Promise<Buffer> => {
      if (args[0] === "rev-parse") {
        return Buffer.from(`${work}\n`);
      }
      if (args[0] === "config") {
        throw Object.assign(new Error(""), { status: 1 });
      }
      return Buffer.from("");
    };
    assert.deepEqual((await gitChanges(work, none)).safe, []);
  });

  it("tells a repository git refuses from a directory that is in none", async () => {
    const refused = async (): Promise<Buffer> => {
      throw Object.assign(new Error("fatal: detected dubious ownership in repository at '/x'"), { status: 128 });
    };
    await assert.rejects(gitChanges(work, refused), GitFailed);
    const none = async (): Promise<Buffer> => {
      throw Object.assign(new Error("fatal: not a git repository (or any of the parent directories): .git"), { status: 128 });
    };
    await assert.rejects(gitChanges(work, none), (err: unknown) => !(err instanceof GitFailed));
  });

  it("says so outside a repository", async () => {
    const report = await diffReport({ cwd: work, name: "demo" }, { git: true }, root);
    assert.match((report as { notice: string }).notice, /is not in a git repository/);
  });
});
