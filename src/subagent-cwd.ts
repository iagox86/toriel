// Where a subagent may be spawned. Delegating never widens what a session may
// do: a child's cwd must be inside the parent's cwd (after symlinks) or a
// worktree of the same repository, because a child's scope root is its cwd and
// a child in $HOME or a sibling repo gets silent writes there. The repository
// identity is the realpath of the shared git directory (a main checkout's
// .git, or a linked worktree's gitdir resolved through its commondir file), so
// symlinked paths, relative gitdirs and worktrees of a bare repo all compare
// correctly.
import * as fs from "node:fs";
import * as path from "node:path";
import { isLinkedWorktreeRoot } from "./scope-root.ts";

type FsApi = {
  statSync: (p: string) => { isDirectory: () => boolean };
  lstatSync: (p: string) => { isFile: () => boolean };
  realpathSync: (p: string) => string;
  readFileSync: (p: string, encoding: string) => string;
};

const defaultFsApi: FsApi = {
  statSync: fs.statSync,
  lstatSync: fs.lstatSync,
  // native: the JS version collapses `..` as text before following symlinks, unlike the kernel and so unlike pi
  realpathSync: fs.realpathSync.native,
  readFileSync: (p) => fs.readFileSync(p, "utf8"),
};

/** The realpath of the shared git directory for a repo checkout, or undefined
 * when the directory is not a repo checkout. A main checkout's .git is a
 * directory; a linked worktree's .git file points at <main>/.git/worktrees/<name>
 * (relative allowed), and that gitdir's commondir file points at the shared
 * .git. Both forms are compared as realpaths so symlinked paths and worktrees
 * of a bare repo (the shared dir is the bare directory) match between the
 * parent and the child. The match only works at a checkout's root: cwd/.git is
 * the only probe, so a subdirectory of a worktree is not recognized as a
 * worktree (conservative: it must be inside the parent's cwd instead). */
export function sharedGitDir(cwd: string, fsApi: FsApi = defaultFsApi): string | undefined {
  const git = path.join(cwd, ".git");
  let st: { isDirectory: () => boolean };
  try {
    st = fsApi.statSync(git);
  } catch {
    return undefined;
  }
  if (st.isDirectory()) {
    try {
      return fsApi.realpathSync(git);
    } catch {
      return undefined;
    }
  }
  if (!isLinkedWorktreeRoot(cwd, fsApi)) {
    return undefined;
  }
  try {
    const raw = fsApi.readFileSync(git, "utf8").split("\n")[0].replace(/^gitdir: /, "").trim();
    const gitdir = path.resolve(cwd, raw);
    const commonFile = path.join(gitdir, "commondir");
    const common = fsApi.readFileSync(commonFile, "utf8").split("\n")[0].trim();
    return fsApi.realpathSync(path.resolve(gitdir, common));
  } catch {
    return undefined;
  }
}

export type CwdCheck = { ok: true } | { ok: false; error: string };

/** Absolute, an existing directory, and inside the parent's cwd or a worktree of the same repository. */
export function validateSubagentCwd(cwd: string, parentCwd: string, fsApi: FsApi = defaultFsApi): CwdCheck {
  if (!path.isAbsolute(cwd)) {
    return { ok: false, error: `subagent cwd must be an absolute path (got ${cwd}); a relative path resolves against the daemon's cwd, not the parent's` };
  }
  let st: { isDirectory: () => boolean };
  try {
    st = fsApi.statSync(cwd);
  } catch {
    return { ok: false, error: `working directory no longer exists: ${cwd}` };
  }
  if (!st.isDirectory()) {
    return { ok: false, error: `subagent cwd is not a directory: ${cwd}` };
  }
  let parentReal: string;
  try {
    parentReal = fsApi.realpathSync(parentCwd);
  } catch {
    return { ok: false, error: `parent working directory no longer exists: ${parentCwd}` };
  }
  const real = fsApi.realpathSync(cwd);
  if (real === parentReal || real.startsWith(parentReal + path.sep)) {
    return { ok: true };
  }
  const childGit = sharedGitDir(cwd, fsApi);
  const parentGit = sharedGitDir(parentCwd, fsApi);
  if (childGit !== undefined && parentGit !== undefined && childGit === parentGit) {
    return { ok: true };
  }
  return { ok: false, error: `subagent cwd must be inside the parent's directory (${parentCwd}) or a worktree of the same repository; refusing ${cwd} (delegating never widens what a session may do)` };
}

/** pi's trust.json: canonical directory path -> decision (null is no decision). */
export type TrustMap = Record<string, boolean | null>;

/** The saved decision for `dir` (a realpath) by pi's rule: the nearest of it and its parent directories wins. */
export function savedTrust(trust: TrustMap, dir: string): boolean | undefined {
  let current = path.resolve(dir);
  while (true) {
    // exact keys only, as pi looks them up
    const value = Object.hasOwn(trust, current) ? trust[current] : undefined;
    if (typeof value === "boolean") {
      return value;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/** Reads `<agentDir>/trust.json`; a missing file is no decisions, an unreadable or malformed one throws. */
export function readTrustStore(agentDir: string, fsApi: FsApi = defaultFsApi): TrustMap {
  const file = path.join(agentDir, "trust.json");
  let text: string;
  try {
    text = fsApi.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw err;
  }
  const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Object.values(parsed).every((v) => v === null || typeof v === "boolean")) {
    throw new Error(`invalid trust store ${file}: expected an object of true, false or null`);
  }
  return parsed as TrustMap;
}

/**
 * Whether `cwd` is the parent's own checkout root or a linked worktree of its repository that git itself registered.
 * Stricter than `validateSubagentCwd`, which only scopes writes: this one decides whether project code runs, so the
 * worktree's `.git` must be a regular file, its gitdir must sit directly under the shared `worktrees/`, and that
 * gitdir must point back at it. So a lone hand-written `.git` file does not pass, but this is no defence against
 * someone who can write the shared `.git`: they can forge the whole registration.
 */
export function isTrustCheckout(cwd: string, parentCwd: string, fsApi: FsApi = defaultFsApi): boolean {
  if (!path.isAbsolute(cwd)) {
    return false;
  }
  const parentGit = sharedGitDir(parentCwd, fsApi);
  if (parentGit === undefined) {
    return false;
  }
  try {
    const real = fsApi.realpathSync(cwd);
    if (real === fsApi.realpathSync(parentCwd)) {
      return true;
    }
    const dotGit = path.join(real, ".git");
    if (!fsApi.lstatSync(dotGit).isFile() || sharedGitDir(real, fsApi) !== parentGit) {
      return false;
    }
    const pointer = /^gitdir: (.+)$/.exec(fsApi.readFileSync(dotGit, "utf8").split("\n")[0].trim());
    if (pointer === null) {
      return false;
    }
    const gitdir = fsApi.realpathSync(path.resolve(real, pointer[1]));
    if (path.dirname(gitdir) !== path.join(parentGit, "worktrees")) {
      return false;
    }
    const back = fsApi.readFileSync(path.join(gitdir, "gitdir"), "utf8").split("\n")[0].trim();
    return fsApi.realpathSync(path.resolve(gitdir, back)) === dotGit;
  } catch {
    return false;
  }
}

function hasPiDir(dir: string, fsApi: FsApi): boolean {
  try {
    fsApi.lstatSync(path.join(dir, ".pi"));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * The pi arguments that start a child in `cwd` project-trusted (ticket 430). pi's RPC mode cannot show its trust
 * prompt, so a fresh worktree with no saved decision silently skips the project's protected resources. `--approve`
 * is checked before extensions, saved decisions and `defaultProjectTrust`, so it is passed only when the user has
 * saved "trusted" for the parent's directory and has not declined the child's. A `.pi` in the child tree gets no
 * flag either: a sandboxed agent can write `.pi/extensions/x.ts`, which a trusted child would load outside the
 * sandbox and the permission gate.
 */
export function trustArgs(cwd: string, parentCwd: string, trust: TrustMap, fsApi: FsApi = defaultFsApi): string[] {
  if (!path.isAbsolute(cwd)) {
    return [];
  }
  // resolve before any path.join, which would collapse `link/..` to a directory other than the one pi runs in
  let child: string;
  let parent: string;
  try {
    child = fsApi.realpathSync(cwd);
    parent = fsApi.realpathSync(parentCwd);
  } catch {
    return [];
  }
  if (!isTrustCheckout(child, parent, fsApi) || hasPiDir(child, fsApi)) {
    return [];
  }
  return savedTrust(trust, parent) === true && savedTrust(trust, child) !== false ? ["--approve"] : [];
}
