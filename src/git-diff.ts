// /diff --git (ticket 313): the working tree against HEAD, untracked files included, as FileDiffs painted like the file-history view.
// Git only lists the files and hands over HEAD's copies (cat-file: no textconv, no external diff driver, fsmonitor off), so nothing a
// repository configures runs; the line diff is toriel's own (text-diff.ts).
import { execFile } from "node:child_process";
import * as path from "node:path";
import { type Content, diskContent, type FileDiff, fileDiff } from "./session-diff.ts";

/** Most files the git view diffs line by line; the rest are listed with no lines. */
export const GIT_MAX_FILES = 200;
/** git's empty tree, for a repository with no commit yet. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

type Git = (args: string[], cwd: string) => Promise<Buffer>;

const runGit: Git = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "core.quotepath=off", ...args],
      { cwd, encoding: "buffer", timeout: 15_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      (err, stdout, stderr) => {
        if (err) {
          const text = stderr.toString("utf8").trim();
          reject(new Error(text.split("\n")[0] || err.message));
          return;
        }
        resolve(stdout);
      },
    );
  });

export interface GitFile {
  /** Absolute path. */
  path: string;
  /** Path from the repository's top, as git names it. */
  rel: string;
  /** In HEAD (modified or deleted) or not (added or untracked). */
  inHead: boolean;
  untracked: boolean;
}

export interface GitChanges {
  top: string;
  /** "HEAD", or the empty tree before the first commit. */
  base: string;
  files: GitFile[];
}

/** The files that differ from HEAD in the repository holding `cwd`, untracked ones included; throws when `cwd` is not in one. */
export async function gitChanges(cwd: string, git: Git = runGit): Promise<GitChanges> {
  const top = (await git(["rev-parse", "--show-toplevel"], cwd)).toString("utf8").trim();
  let base = "HEAD";
  try {
    await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], top);
  } catch {
    base = EMPTY_TREE;
  }
  const files: GitFile[] = [];
  const status = (await git(["diff", "--name-status", "-z", "--no-renames", base, "--"], top)).toString("utf8").split("\0");
  for (let i = 0; i + 1 < status.length; i += 2) {
    const code = status[i] as string;
    const rel = status[i + 1] as string;
    if (rel === "") {
      continue;
    }
    files.push({ path: path.join(top, rel), rel, inHead: !code.startsWith("A"), untracked: false });
  }
  const others = (await git(["ls-files", "-z", "--others", "--exclude-standard", "--full-name"], top)).toString("utf8").split("\0");
  for (const rel of others) {
    if (rel !== "") {
      files.push({ path: path.join(top, rel), rel, inHead: false, untracked: true });
    }
  }
  return { top, base, files: files.sort((a, b) => a.rel.localeCompare(b.rel)) };
}

/** The FileDiffs of `changes`: HEAD's copy against the file on disk, line by line for the first GIT_MAX_FILES. */
export async function gitDiff(changes: GitChanges, git: Git = runGit): Promise<FileDiff[]> {
  const out: FileDiff[] = [];
  for (const [i, f] of changes.files.entries()) {
    if (i >= GIT_MAX_FILES) {
      out.push({ path: f.path, status: f.inHead ? "modified" : "added", note: `not diffed (only the first ${GIT_MAX_FILES} files are)` });
      continue;
    }
    let before: Content = { kind: "absent" };
    if (f.inHead) {
      try {
        const data = await git(["cat-file", "blob", `${changes.base}:${f.rel}`], changes.top);
        before = data.subarray(0, 8000).includes(0) ? { kind: "binary" } : { kind: "text", text: data.toString("utf8") };
      } catch {
        before = { kind: "lost" };
      }
    }
    const d = fileDiff(f.path, before, diskContent(f.path), f.untracked ? "untracked" : undefined);
    if (d) {
      out.push(d);
    }
  }
  return out;
}
