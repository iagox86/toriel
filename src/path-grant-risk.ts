// Which file-path grant patterns are obviously too wide to hand out (ticket 400). A preset holds directory grants that apply with no
// prompt, so a pattern that covers a whole root or a home's dot-directories (`/*`, `~/*`, `~/.ssh/*`, `~/.*`) is flagged: in the
// "save it to preset" row, when it is saved, and in the load summary. A flag is a warning, never a refusal: the user's own click or
// their own preset file made the grant (Ron, 2026-12-04: trust the preset, flag the obvious).
import * as os from "node:os";
import * as path from "node:path";

/** `~` and `$HOME` spelled out, so `~/*` and `/home/u/*` read the same. */
function expandHome(pattern: string, home: string): string {
  return pattern.replace(/^~(?=\/|$)/, home).replace(/^\$HOME(?=\/|$)/, home);
}

/** The directories that hold all the homes of their users; the parent-of-home rule applies only to these. */
const HOME_PARENTS: readonly string[] = ["/home", "/Users", "/var/home"];

/**
 * Why `pattern` is too wide for a standing grant, or undefined when it is not an obvious case. Flagged: every path (`*`, `/*`,
 * `/**`), everything under the directory that holds the homes (/home, /var/home on an atomic distro), a whole home directory
 * (`~/*`), and any dot-directory or dot-file of a home (`~/.ssh/*`, `~/.aws`, `~/.*`: keys, tokens and configuration live there).
 */
export function riskyPathPattern(pattern: string, home: string = os.homedir()): string | undefined {
  const p = expandHome(pattern.trim(), home).replace(/\/+/g, "/");
  const root = home.replace(/\/+$/, "");
  const parent = path.dirname(root);
  if (p === "*" || p === "**" || /^\/\*{1,2}$/.test(p)) {
    return "every file on the machine";
  }
  if (p === "/home" || /^\/home\/\*{1,2}$/.test(p)) {
    return "every user's home directory";
  }
  // the parent rule holds only for the standard home parents: under a custom home (/srv/ron, a sandbox) the parent need not hold homes at all
  if ((p === parent || new RegExp(`^${escapeRegExp(parent)}/\\*{1,2}$`).test(p)) && HOME_PARENTS.includes(parent)) {
    return "every user's home directory";
  }
  if (p === root || new RegExp(`^${escapeRegExp(root)}/\\*{1,2}$`).test(p)) {
    return "your whole home directory, including its keys and configuration";
  }
  if (p.startsWith(`${root}/.`)) {
    return "a dot-directory of your home, where keys, tokens and configuration live";
  }
  return undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
