// /diff --git (ticket 313): the working tree against HEAD, untracked files included, as FileDiffs painted like the file-history view.
// Git only lists the files and hands over HEAD's copies (cat-file: no textconv, no external diff driver, fsmonitor off, and every
// clean/smudge/process filter the configuration names emptied for the call), so nothing a repository configures runs; the line diff
// is toriel's own (text-diff.ts).
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Content, diskContent, type FileDiff, fileDiff } from "./session-diff.ts";

/** Most files the git view diffs line by line; the rest are listed with no lines. */
export const GIT_MAX_FILES = 200;

type Git = (args: string[], cwd: string) => Promise<Buffer>;

/** Variables that would point git at another repository or index than the session's directory holds (a toriel started from a hook). */
const REPO_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_EXTERNAL_DIFF"];

const runGit: Git = (args, cwd) =>
  new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
    for (const name of REPO_ENV) {
      delete env[name];
    }
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "core.quotepath=off", ...args],
      { cwd, encoding: "buffer", timeout: 15_000, maxBuffer: 64 * 1024 * 1024, env },
      (err, stdout, stderr) => {
        if (err) {
          const text = stderr.toString("utf8").trim();
          // the exit status rides along: `git config --get-regexp` exits 1 for "nothing matched", anything else is a failure
          reject(Object.assign(new Error(text.split("\n")[0] || err.message), { status: typeof err.code === "number" ? err.code : undefined }));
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
  /** Git's mode in HEAD and in the working tree ("100644", "120000" a symlink, "160000" a submodule; "000000" absent), when known. */
  headMode?: string;
  treeMode?: string;
}

/** A repository a git call could not read (it exists: `cwd` is in it), as opposed to `cwd` not being in one. */
export class GitFailed extends Error {}

export interface GitChanges {
  top: string;
  /** "HEAD", or the empty tree before the first commit. */
  base: string;
  files: GitFile[];
  /** `-c` settings that empty the repository's content filters, for every later call on it. */
  safe: string[];
}

/**
 * `-c` settings that turn off every filter driver the configuration defines (`filter.<name>.clean`, `smudge`, `process` emptied,
 * `required` off): git diff can run a clean filter on a working-tree file to compare it, and a repository's own config (one that
 * came in a tarball, say) must not get a program run by looking at it.
 */
async function filterOff(top: string, git: Git): Promise<string[]> {
  let names: string[];
  try {
    names = (await git(["config", "--name-only", "-z", "--get-regexp", "^filter\\."], top)).toString("utf8").split("\0");
  } catch (err) {
    // exit 1 is "no filter set"; any other failure must not pass for that, or the filters would run (fail closed)
    if ((err as { status?: unknown }).status === 1) {
      return [];
    }
    throw new GitFailed(`could not read the repository's filter settings: ${err instanceof Error ? err.message : String(err)}`);
  }
  const drivers = new Set<string>();
  for (const name of names) {
    const m = /^filter\.(.+)\.[^.]+$/s.exec(name);
    if (m) {
      drivers.add(m[1] as string);
    }
  }
  return [...drivers].flatMap((d) => ["-c", `filter.${d}.clean=`, "-c", `filter.${d}.smudge=`, "-c", `filter.${d}.process=`, "-c", `filter.${d}.required=false`]);
}

/**
 * The files that differ from HEAD in the repository holding `cwd`, untracked ones included. Throws a plain Error when `cwd` is not in
 * a repository, GitFailed when it is but git could not list the changes.
 */
export async function gitChanges(cwd: string, git: Git = runGit): Promise<GitChanges> {
  let top: string;
  try {
    top = (await git(["rev-parse", "--show-toplevel"], cwd)).toString("utf8").trim();
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    // only "not a git repository" means there is none; a repository git refuses (dubious ownership, a broken config) is a failure
    if (/not a git repository/i.test(text)) {
      throw err;
    }
    throw new GitFailed(text);
  }
  try {
    const safe = await filterOff(top, git);
    const run = (args: string[]): Promise<Buffer> => git([...safe, ...args], top);
    let base = "HEAD";
    try {
      await run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    } catch {
      // no commit yet: the empty tree, in the repository's own hash (a sha256 repository's differs)
      base = (await run(["hash-object", "-t", "tree", "--no-filters", "/dev/null"])).toString("utf8").trim();
    }
    const byRel = new Map<string, GitFile>();
    // --raw for the modes (a submodule or a symlink is not a file to read); dirty submodules are left out: their insides are not
    // this repository's files, and looking would run git in them
    const raw = (await run(["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", base, "--"])).toString("utf8").split("\0");
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const head = (raw[i] as string).replace(/^:/, "").split(" ");
      const rel = raw[i + 1] as string;
      if (rel === "" || head.length < 5) {
        continue;
      }
      const [headMode, treeMode, , , code = ""] = head;
      byRel.set(rel, { path: path.join(top, rel), rel, inHead: !code.startsWith("A"), untracked: false, headMode, treeMode });
    }
    const others = (await run(["ls-files", "-z", "--others", "--exclude-standard", "--full-name"])).toString("utf8").split("\0");
    for (const rel of others) {
      if (rel === "") {
        continue;
      }
      const known = byRel.get(rel);
      if (known) {
        // removed from the index (git rm --cached) but still on disk: one file, in HEAD and untracked now
        known.untracked = true;
      } else {
        byRel.set(rel, { path: path.join(top, rel), rel, inHead: false, untracked: true });
      }
    }
    return { top, base, safe, files: [...byRel.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)) };
  } catch (err) {
    throw new GitFailed(err instanceof Error ? err.message : String(err));
  }
}

const SUBMODULE = "160000";
const SYMLINK = "120000";

/** What a symlink on disk points at, as git keeps it (the target, no newline); undefined when `file` is not a symlink. */
function linkContent(file: string): Content | undefined {
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) {
      return undefined;
    }
    return { kind: "text", text: fs.readlinkSync(file) };
  } catch {
    return undefined;
  }
}

/** The FileDiffs of `changes`: HEAD's copy against the file on disk, line by line for the first GIT_MAX_FILES. */
export async function gitDiff(changes: GitChanges, git: Git = runGit): Promise<FileDiff[]> {
  const out: FileDiff[] = [];
  for (const [i, f] of changes.files.entries()) {
    const status = f.inHead ? "modified" : "added";
    if (f.headMode === SUBMODULE || f.treeMode === SUBMODULE) {
      out.push({ path: f.path, status, note: "a submodule: its commit changed, not diffed" });
      continue;
    }
    if (i >= GIT_MAX_FILES) {
      out.push({ path: f.path, status, note: `not diffed (only the first ${GIT_MAX_FILES} files are)` });
      continue;
    }
    let before: Content = { kind: "absent" };
    if (f.inHead) {
      try {
        const data = await git([...changes.safe, "cat-file", "blob", `${changes.base}:${f.rel}`], changes.top);
        before = data.subarray(0, 8000).includes(0) ? { kind: "binary" } : { kind: "text", text: data.toString("utf8") };
      } catch {
        before = { kind: "lost" };
      }
    }
    // a symlink is its target, as git stores it, not the file it points at
    const link = linkContent(f.path);
    const after = link ?? diskContent(f.path);
    const notes = [f.untracked ? "untracked" : "", f.headMode === SYMLINK || link ? "a symlink: its target" : ""].filter((n) => n !== "");
    const d = fileDiff(f.path, before, after, notes.join("; ") || undefined);
    if (d) {
      out.push(d);
    } else if (f.headMode !== undefined && f.treeMode !== undefined && f.headMode !== f.treeMode && f.treeMode !== "000000") {
      out.push({ path: f.path, status: "modified", diff: { hunks: [], added: 0, removed: 0, coarse: false }, note: `only its mode changed (${f.headMode} to ${f.treeMode})` });
    }
  }
  return out;
}
