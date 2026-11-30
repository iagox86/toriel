// /diff (ticket 313): the panel text for one session, from its file history (the whole session, or one turn) or from git. Shared by the
// session view and the switcher; reads files and runs git only, so a sleeping session is not woken.
import { FILE_HISTORY_DIR } from "./config.ts";
import { type GitChanges, GitFailed, gitChanges, gitDiff } from "./git-diff.ts";
import { historyDirFor } from "./rewind-code.ts";
import { changingTurns, historyDiff, printable, renderDiff, shownPath, turnStarts } from "./session-diff.ts";
import { errText } from "./util.ts";

export interface DiffTarget {
  /** The session file (undefined before the daemon has written one). */
  file?: string;
  cwd: string;
  name: string;
}

export interface DiffOptions {
  /** true: the newest turn that changed files; a string: that many turns that changed files back (1 = the newest). */
  turn?: true | string;
  git?: boolean;
}

/** The panel to show, or a one-line notice when there is nothing to show. */
export type DiffResult = { panel: string } | { notice: string };

const truncate = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

async function gitView(target: DiffTarget): Promise<DiffResult> {
  let changes: GitChanges;
  try {
    changes = await gitChanges(target.cwd);
  } catch (err) {
    if (err instanceof GitFailed) {
      return { notice: `diff --git: git could not list the changes in ${shownPath(target.cwd, "/")}: ${errText(err)}` };
    }
    return { notice: `diff --git: ${shownPath(target.cwd, "/")} is not in a git repository (${errText(err)})` };
  }
  const files = changes.files.length === 0 ? [] : await gitDiff(changes);
  if (files.length === 0) {
    return { notice: `diff --git: nothing differs from HEAD in ${shownPath(changes.top, "/")}` };
  }
  const base = changes.base === "HEAD" ? "HEAD" : "an empty repository (no commit yet)";
  return {
    panel: renderDiff(`${target.name}: git diff against ${base}, untracked files included`, files, target.cwd, {
      footer: ["Source: git (every change in the working tree, whoever made it)."],
    }),
  };
}

/** Files git shows as changed that the session's history does not cover: a hint that /diff --git has more. Undefined outside a repo. */
async function gitExtra(cwd: string, covered: ReadonlySet<string>): Promise<number | undefined> {
  try {
    return (await gitChanges(cwd)).files.filter((f) => !covered.has(f.path)).length;
  } catch {
    return undefined;
  }
}

/** The /diff panel or notice for `target`. A notice names paths and the session, which can hold control characters: they are made visible. */
export async function diffReport(target: DiffTarget, opts: DiffOptions, historyRoot: string = FILE_HISTORY_DIR): Promise<DiffResult> {
  const r = await report(target, opts, historyRoot);
  return "notice" in r ? { notice: printable(r.notice) } : r;
}

async function report(target: DiffTarget, opts: DiffOptions, historyRoot: string): Promise<DiffResult> {
  if (opts.git) {
    return gitView(target);
  }
  const dir = target.file ? historyDirFor(target.file, historyRoot) : undefined;
  const none = "the file history records only the agent's write and edit tools; /diff --git shows every change in the repository";
  if (dir === undefined) {
    return { notice: `diff: ${target.name} has no file history yet (${none})` };
  }
  let title: string;
  let files: ReturnType<typeof historyDiff>;
  if (opts.turn !== undefined) {
    const back = opts.turn === true ? 1 : Number(opts.turn);
    if (!Number.isInteger(back) || back < 1) {
      return { notice: "diff: --turn takes a whole number of turns back, 1 or more (1 = the newest turn that changed files)" };
    }
    const turns = changingTurns(turnStarts(target.file as string), dir);
    const turn = turns[back - 1];
    if (turn === undefined) {
      return {
        notice:
          turns.length === 0
            ? `diff: no turn of ${target.name} changed files with the write or edit tools (${none})`
            : `diff: only ${turns.length} turn${turns.length === 1 ? "" : "s"} of ${target.name} changed files (--turn 1 to ${turns.length})`,
      };
    }
    files = historyDiff(dir, turn.ts, turn.until);
    const when = new Date(turn.ts).toLocaleString();
    title = `${target.name}: turn ${turn.number} (${back === 1 ? "the newest" : `${back} back among the ${turns.length}`} that changed files), ${when}: "${truncate(turn.text, 70)}"`;
  } else {
    files = historyDiff(dir, 0);
    title = `${target.name}: what the agent changed this session`;
  }
  if (files.length === 0) {
    return { notice: `diff: ${target.name} has no file changes left to show (none recorded, or they were undone; ${none})` };
  }
  const footer = ["Source: the file history (the agent's write and edit tools; a change made through bash is not in it)."];
  if (opts.turn === undefined) {
    const extra = await gitExtra(target.cwd, new Set(files.map((f) => f.path)));
    if (extra !== undefined && extra > 0) {
      footer.push(`git shows ${extra} more changed file${extra === 1 ? "" : "s"} here (a command, you, or from before this session): /diff --git`);
    }
  }
  return { panel: renderDiff(title, files, target.cwd, { footer }) };
}
