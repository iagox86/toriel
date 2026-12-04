// The MCP servers toriel carries (ticket 294): toriel-git-mcp and toriel-claude-mcp are separate repositories that belong beside
// toriel, so package.json depends on them (a GitHub dependency without a ref: package-lock.json holds the commit, so a fresh
// `npm install` is reproducible and `npm update <name>` is the deliberate bump) and they land in toriel's own node_modules. That gives
// every machine a known path to put in mcp.yaml, so the doctor can write the entry itself instead of asking for a machine-specific
// command. What runs is each package's committed dist/, plain JavaScript: node refuses to strip types from a file under node_modules
// (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so the TypeScript in src/ cannot start from there. An entry the user pointed
// somewhere else on purpose (their own clone of a server, run from src/) is left alone.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { McpServerConfig } from "../pi/extensions/lib/mcp-config.ts";
import { NODE_MODULES_DIR } from "./bundled-packages.ts";

export interface BundledServer {
  /** The mcp.yaml entry name, which is also the server part of the tool ids (`mcp__git__...`). */
  name: string;
  /** The npm package that carries it (package.json), installed under node_modules. */
  pkg: string;
  /** What it gives, for the doctor. */
  gives: string;
  /** Started without `--repository`: toriel's agents work in many repositories, so each call names its own (`repo`). */
  unpinned: boolean;
}

export const BUNDLED_SERVERS: readonly BundledServer[] = [
  { name: "git", pkg: "toriel-git-mcp", gives: "git as permission-scoped tools (git_read, git_write, git_net, typed read verbs, git_add and git_commit); the code-review, git-archaeology and advisory-diff agents use it", unpinned: true },
  { name: "claude-code", pkg: "toriel-claude-mcp", gives: "the Claude Code CLI as synchronous and asynchronous job tools", unpinned: false },
];

/** Where a server's entry point is inside its package: the built JavaScript, since node will not run the TypeScript under node_modules. */
const ENTRY_POINT = join("dist", "index.js");

/** `~` and `~/x` as the shell would have them, for judging an entry written with a tilde: nothing in the launch expands one (args are
 * passed verbatim), so the expanded path is only ever more than what would run, and the check errs toward "it is there", never the reverse. */
function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/**
 * The bundled copy's entry point. A symlinked node_modules (a git worktree of toriel shares its checkout's) is followed, so the
 * path written into mcp.yaml is the checkout's own and does not die with the worktree.
 */
export function bundledServerFile(server: BundledServer, root: string = NODE_MODULES_DIR): string {
  const file = join(root, server.pkg, ENTRY_POINT);
  try {
    return realpathSync(file);
  } catch {
    // not installed (or no real path yet): say where it would be rather than fail
    return file;
  }
}

/** Whether `npm install` has put the server's package in place. */
export function bundledServerInstalled(server: BundledServer, root: string = NODE_MODULES_DIR): boolean {
  return existsSync(join(root, server.pkg, ENTRY_POINT));
}

/** The mcp.yaml entry that runs the bundled copy: declared at once, since the agents that name its tools need them on every call (ticket 298). */
export function bundledServerEntry(server: BundledServer, root: string = NODE_MODULES_DIR): McpServerConfig {
  return { command: "node", args: [bundledServerFile(server, root)], exposure: "direct" };
}

/** node options that take the next argument as their value (`node -r pre script.js`: `pre` is not the script). */
const VALUE_OPTIONS: ReadonlySet<string> = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--input-type", "--title"]);
/** node options whose value is the program itself: there is no script file to look at. */
const CODE_OPTIONS: ReadonlySet<string> = new Set(["-e", "--eval", "-p", "--print"]);
/** A short option cluster with e or p in it (`node -pe '1+1'`) evaluates code: no script to look at. */
const CODE_CLUSTER = /^-[a-zA-Z]*[ep]/;
/** What a script path looks like: node also runs extension-less paths (it adds one), so a bare word cannot be told apart from an option's value and is left alone. */
const SCRIPT_NAME = /(?:[cm]?[jt]s)$/;

/**
 * The script file a `node <script>` entry runs, or undefined when there is nothing to judge: an entry that is not that shape (a URL,
 * another runner), code given with -e or a short cluster like -pe, a token that does not name a script file (node runs those fine, so
 * it could as well be an option's value), or a relative path whose directory is unknowable. A relative script is the server's cwd's, so
 * it is looked for there when the entry sets `cwd`; without one the server's own cwd is not something doctor can know. Silence beats
 * a false alarm about an entry that works.
 */
export function entryScript(entry: McpServerConfig): string | undefined {
  const runner = entry.command?.split("/").pop();
  if (runner !== "node" || entry.args === undefined) {
    return undefined;
  }
  let script: string | undefined;
  for (let i = 0; i < entry.args.length; i++) {
    const arg = entry.args[i] as string;
    if (CODE_OPTIONS.has(arg) || CODE_CLUSTER.test(arg)) {
      return undefined;
    }
    if (VALUE_OPTIONS.has(arg)) {
      i++; // its value is not the script
    } else if (!arg.startsWith("-")) {
      script = arg;
      break;
    }
  }
  if (script === undefined) {
    return undefined;
  }
  const path = expandHome(script);
  // judging is answering "is it there?" about a working entry - the one bad failure - so anything that does not name a script file stays silent
  if (!SCRIPT_NAME.test(path)) {
    return undefined;
  }
  if (isAbsolute(path)) {
    return path;
  }
  return entry.cwd === undefined ? undefined : resolve(expandHome(entry.cwd), path);
}

/** Whether the entry pins the server to one repository (`--repository <path>` or `--repository=<path>`). */
export function entryPinsRepository(entry: McpServerConfig): boolean {
  return (entry.args ?? []).some((a) => a === "--repository" || a.startsWith("--repository="));
}

/** What is wrong with an entry for a bundled server, in words, or nothing. A copy the user chose elsewhere is fine so long as it is there.
 * `root` (toriel's node_modules; the doctor passes its own) is where the bundled copy should be: when the package is missing entirely,
 * "the entry runs toriel's own not-yet-installed copy" is one cause with the package finding, so it adds nothing. */
export function entryProblems(server: BundledServer, entry: McpServerConfig, root: string = NODE_MODULES_DIR): string[] {
  const out: string[] = [];
  const script = entryScript(entry);
  if (script !== undefined && !existsSync(script)) {
    if (script !== bundledServerFile(server, root) || bundledServerInstalled(server, root)) {
      out.push(`it runs ${script}, which is not there (a moved or deleted clone; the bundled copy is under toriel's node_modules once npm install has run)`);
    }
  }
  if (server.unpinned && entryPinsRepository(entry)) {
    out.push("it is started with --repository, which pins every call to one repository, while toriel's agents work in whichever one they are started in (each call names its own with repo)");
  }
  return out;
}
