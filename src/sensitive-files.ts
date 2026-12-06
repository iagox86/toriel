// Which of toriel's files an agent must not write or read unasked, and why (ticket 376). One table, so a new file gets a decision:
// `protectedPaths()` and `hiddenFromSandbox()` in daemon-permissions.ts are built from it, test/sensitive-files.test.ts fails when
// a file constant in config.ts is in neither SENSITIVE nor OPEN, and docs/permissions.md "Sensitive files" is the same table in prose.
//
// What each protection does:
// - protect: an ask about the file always reaches the user (no "allow ..." row, auto mode never answers, no grant covers it). It does
//   not create an ask: a write the pi rules allow is not asked about at all; the sandbox (writes only under the session's root) and
//   the doctor's path rules are what make one ask.
// - hide: a sandboxed command sees the file as empty (`/dev/null` bound over it). Unsandboxed bash reads are not gated by anything
//   toriel controls (pi-permission-system's bash path gate does not fire for a `cat`, ticket 377).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  HISTORY_FILE,
  KEY_LOG,
  LINEAGE_FILE,
  MCP_EXPLORE_RECORDS_FILE,
  MCP_SUMMARIES_FILE,
  PERMISSIONS_FILE,
  PID_FILE,
  PUBLISHED_FILE,
  SCHEDULES_FILE,
  SESSION_AGENTS_FILE,
  SOCK,
} from "./config.ts";
import { checksFile } from "./checks.ts";
import { configDir, macrosYamlFile, mcpYamlFile, yamlSettingsFile } from "./config-dir.ts";
import { presetsFile } from "./permission-presets.ts";
import { piAgentDir } from "./pi-dir.ts";
import { loadSettings } from "./settings.ts";

export interface SensitiveFile {
  /** The config.ts constant it comes from, or a short name for one that has none. */
  name: string;
  path: string | undefined;
  protect: boolean;
  hide: boolean;
  why: string;
}

/**
 * The file holding the chat bridge's token (the `chatto.tokenFile` setting, `~/` expanded), or undefined when there is none. It is
 * the key to a bot that can answer permission prompts and start sessions.
 */
export function chatTokenFile(): string | undefined {
  try {
    const file = loadSettings().settings.chatto?.tokenFile;
    return file ? file.replace(/^~(?=\/|$)/, os.homedir()) : undefined;
  } catch {
    return undefined;
  }
}

/** The dot-directories that hold keys and credentials themselves (ticket 400): an ask about one is a credential ask, not one about toriel's own files, so auto mode words it that way. `~/.config` holds configuration, which is protected but words differently. */
const CREDENTIAL_DOT_ENTRIES: readonly string[] = [".ssh", ".aws", ".gnupg"];

/** `keyDirectories`: the credential directories above, spelled out (auto mode's floor wording). */
export function keyDirectories(): string[] {
  const home = os.homedir();
  return CREDENTIAL_DOT_ENTRIES.map((d) => path.join(home, d));
}

/** The dot-entries of a home that sessions are meant to write (the default `sandboxWritable` caches): the rest of `~/.*` is sensitive. */
export const OPEN_DOT_ENTRIES: readonly string[] = [".cache", ".npm"];

/** Always protected, whether or not they exist yet: the places keys and credentials live, and the configuration tree. */
const KEY_DOT_ENTRIES: readonly string[] = [...CREDENTIAL_DOT_ENTRIES, ".config"];

/**
 * Shell startup files and token files (ticket 400), protected before they exist too: a fresh machine has no `~/.zshenv` yet, and the
 * first write to it is exactly the persistence route this guards. The dot-entries that do exist are found on disk; these names close
 * the gap for the ones that often do not exist yet.
 */
const ABSENT_DOT_ENTRIES: readonly string[] =
  [".zshenv", ".zprofile", ".zlogin", ".profile", ".bash_profile", ".bash_login", ".bashrc", ".zshrc", ".gitconfig", ".netrc", ".npmrc", ".git-credentials", ".wgetrc", ".curlrc", ".bash_logout", ".zlogout", ".inputrc", ".xinitrc", ".xprofile", ".pam_environment"];

/**
 * Everything dotted directly under the home (ticket 400), protected like toriel's own files: shell startup files (a persistence
 * route), tokens (.npmrc, .netrc, .git-credentials), keys, and every tool's configuration. No grant answers an ask about them and auto
 * mode never does, however wide a grant is, so a preset holding `~/*` still leaves them asking. A dot-entry that is a symlink also
 * protects the path it points to, because a write to `~/stuff/dotfiles/zshrc` is a write to `~/.zshrc`; reading stays as free as pi
 * makes it (protecting only decides what an ask that pi raises can be answered by). The credential and startup names in
 * `ABSENT_DOT_ENTRIES` are protected before they exist, so closing a fresh machine stays a decision. `~/.cache` and `~/.npm` are
 * left open.
 */
export function homeDotfiles(home: string = os.homedir()): SensitiveFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(home).filter((n) => n.startsWith(".") && n !== "." && n !== "..");
  } catch {
    names = [];
  }
  const found = new Set([...KEY_DOT_ENTRIES, ...ABSENT_DOT_ENTRIES, ...names].filter((n) => !OPEN_DOT_ENTRIES.includes(n)));
  const out: SensitiveFile[] = [];
  const seen = new Set<string>();
  const add = (name: string, p: string, why: string): void => {
    if (!seen.has(p)) {
      seen.add(p);
      out.push({ name, path: p, protect: true, hide: false, why });
    }
  };
  // the home may itself be reached through a link (/home -> /var/home): a target is judged against both spellings
  let realHome = home;
  try {
    realHome = fs.realpathSync(home);
  } catch {
    // the home as given is all there is
  }
  const isHomeOrAbove = (p: string): boolean => [home, realHome].some((h) => p === h || h.startsWith(`${p}${path.sep}`));
  for (const n of [...found].sort()) {
    const p = path.join(home, n);
    add(`~/${n}`, p, "a dot-entry of the home: keys, tokens, shell startup files and tool configuration (ticket 400)");
    try {
      if (fs.lstatSync(p).isSymbolicLink()) {
        let real: string | undefined;
        try {
          real = fs.realpathSync(p);
        } catch {
          // a dangling link has no target yet, but a write through the link would create the one it names: spell it out
          try {
            real = path.resolve(path.dirname(p), fs.readlinkSync(p));
          } catch {
            // a link whose target cannot be read points nowhere to protect
          }
        }
        // a link to the home itself or above it protects everything, and a target of fewer than three segments (`/usr`, `/opt/venv`)
        // would be matched by its last two segments inside any ask that merely mentions them: neither is worth the noise
        if (real !== undefined && !isHomeOrAbove(real) && real.split(path.sep).filter(Boolean).length >= 3) {
          add(`~/${n} (target)`, real, "where a dot-entry of the home links to: writing there is writing the dot-entry");
        }
      }
    } catch {
      // a dot-entry that vanished between readdir and lstat points nowhere to protect
    }
  }
  return out;
}

/** Every file or directory that gets a protection, with why. */
export function sensitiveFiles(env: NodeJS.ProcessEnv = process.env): SensitiveFile[] {
  const pi = piAgentDir(env);
  return [
    { name: "PERMISSIONS_FILE", path: PERMISSIONS_FILE, protect: true, hide: true, why: "every session's grants: a stored yes" },
    { name: "presets", path: presetsFile(env), protect: true, hide: true, why: "permission presets: stored yeses every session on one has" },
    { name: "chat token", path: chatTokenFile(), protect: true, hide: true, why: "the key to a bot that answers prompts and starts sessions" },
    { name: "SOCK", path: SOCK, protect: true, hide: false, why: "the daemon socket: a controller answers prompts and changes grants (the sandbox hides it on its own; ticket 375)" },
    {
      name: "config dir",
      path: configDir(env),
      protect: true,
      hide: false,
      why: "settings.yaml (sandbox, codemode, the bundled permission gate, chat), user agent profiles (scope, extensions, tools), mcp.yaml (commands the next session runs), checks.yaml (commands the daemon runs), macros.yaml (commands with presets and agents they name), presets: an edit weakens every later session",
    },
    { name: "settings", path: yamlSettingsFile(env), protect: true, hide: false, why: "the settings file, wherever TORIEL_SETTINGS puts it" },
    { name: "mcp.yaml", path: mcpYamlFile(env), protect: true, hide: false, why: "an entry is a command the next session runs" },
    { name: "checks.yaml", path: checksFile(env), protect: true, hide: false, why: "an entry is a command the daemon runs, unsandboxed, after a run that changed files (ticket 314), wherever TORIEL_CHECKS puts it" },
    { name: "macros.yaml", path: macrosYamlFile(env), protect: true, hide: false, why: "a macro runs toriel commands with the options it names, a permission preset among them (ticket 405), wherever TORIEL_MACROS puts it" },
    ...(env.TORIEL_AGENTS_DIR ? [{ name: "agents dir", path: env.TORIEL_AGENTS_DIR, protect: true, hide: false, why: "user agent profiles, wherever TORIEL_AGENTS_DIR puts them" }] : []),
    { name: "pi agent dir", path: pi, protect: true, hide: false, why: "pi's own configuration, extensions and permission policy (the memory subtrees are exempt, exemptPaths)" },
    { name: "pi auth", path: path.join(pi, "auth.json"), protect: true, hide: true, why: "API keys and OAuth tokens (pi reads them itself; no command needs them)" },
    { name: "pi models", path: path.join(pi, "models.json"), protect: true, hide: true, why: "provider API keys" },
    { name: "MCP_SUMMARIES_FILE", path: MCP_SUMMARIES_FILE, protect: true, hide: false, why: "feeds every later plain session's system prompt: planted text is persistent prompt injection" },
    { name: "MCP_EXPLORE_RECORDS_FILE", path: MCP_EXPLORE_RECORDS_FILE, protect: true, hide: false, why: "a faked sighting makes a stale skill look fresh" },
    { name: "SCHEDULES_FILE", path: SCHEDULES_FILE, protect: true, hide: false, why: "scheduled prompts run later as sent; a hand-made entry could claim the user made it" },
    { name: "PUBLISHED_FILE", path: PUBLISHED_FILE, protect: true, hide: false, why: "which sessions are mirrored to chat: an entry sends a transcript out" },
    { name: "SESSION_AGENTS_FILE", path: SESSION_AGENTS_FILE, protect: true, hide: false, why: "which profile a session respawns with" },
    { name: "LINEAGE_FILE", path: LINEAGE_FILE, protect: true, hide: false, why: "parent and subagent relations: spawn depth and budgets are counted from it" },
    { name: "PID_FILE", path: PID_FILE, protect: true, hide: false, why: "toriel kill-server signals the pid written there" },
    ...homeDotfiles(),
    { name: "HISTORY_FILE", path: HISTORY_FILE, protect: false, hide: true, why: "every prompt the user typed, pasted secrets included" },
    ...(KEY_LOG ? [{ name: "KEY_LOG", path: KEY_LOG, protect: false, hide: true, why: "a keystroke debug log: what the user typed" }] : []),
  ];
}

/**
 * The config.ts file constants that get no protection, with why. Together with the names in `sensitiveFiles()` this must cover every
 * `export const ..._FILE / _DIR` in config.ts (test/sensitive-files.test.ts): a new file is a decision, not an accident.
 */
export const OPEN: Readonly<Record<string, string>> = {
  PROFILE_DIR: "a root; the files under it are classified one by one",
  DATA_DIR: "a root; the files under it are classified one by one",
  STATE_DIR: "a root; the files under it are classified one by one",
  SHARED_DIR: "agents write it by design (the shared directory)",
  SANDBOX_TMP_DIR: "the sandbox's own /tmp: agents write it by design",
  PLAN_DIR: "plan-mode files the agent writes",
  TRASH_DIR: "deleted sessions: the same transcripts pi's session directory holds, readable anyway",
  FEEDBACK_FILE: "feedback notes; the bundles hold session copies, readable anyway",
  FEEDBACK_DIR: "feedback bundles: session copies, readable anyway",
  FILE_HISTORY_DIR: "earlier contents of files the session itself edited",
  DECISIONS_FILE: "the permission decision log: what was asked and answered, no stored yes",
  LOG: "the daemon log; debugging toriel from a session needs it",
  GOALS_FILE: "a session sets its own goal through toriel_goal anyway",
  TIPS_FILE: "startup tip text; shown to the user, never sent to an agent",
  HANDLED_FILE: "which handled-file notices were seen",
  LITELLM_CACHE_FILE: "the litellm proxy's routes, no keys",
};
