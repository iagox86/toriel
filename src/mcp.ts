// pi's /mcp command prints its status as plain text; this reads it back into
// records toriel can list and complete from.
import * as fs from "node:fs";
import * as path from "node:path";
import { mcpYamlFile } from "./config-dir.ts";

export interface McpServer {
  name: string;
  /** Everything after "name: " on its line, e.g. "connected, 12 tools (direct)". */
  detail: string;
}

/** Lines of the /mcp status that are about the configuration, not about one server. */
const NOT_SERVERS = new Set(["config error", "overridden"]);

/** One unindented "name: state ..." line per server; indented lines continue the one above (e.g. an error's stderr tail). */
const SERVER_LINE = /^([^\s:][^:]*?): (.+)$/;

/**
 * Parse /mcp's status text: one unindented "name: state ..." line per server
 * (indented lines continue the one above, e.g. an error's stderr tail).
 */
export function parseMcpStatus(text: string): McpServer[] {
  const servers: McpServer[] = [];
  for (const line of text.split("\n")) {
    const m = SERVER_LINE.exec(line);
    if (m && !NOT_SERVERS.has(m[1] as string)) {
      servers.push({ name: m[1] as string, detail: m[2] as string });
    }
  }
  return servers;
}

export const MCP_ACTIONS = ["list", "status", "explore", "add", "remove", "token", "reconnect", "login", "logout"] as const;
export type McpAction = (typeof MCP_ACTIONS)[number];

export interface Completion {
  value: string;
  description?: string;
}

/**
 * What to offer after "/mcp ": the actions while the first word is being typed,
 * then (for actions that take one) the servers whose name starts with the
 * second word. A value replaces the whole text typed after the command, the way
 * pi's own completer builds them.
 */
export function mcpCompletions(typed: string, servers: readonly McpServer[]): Completion[] {
  const hasSpace = /\s/.test(typed.trimStart());
  const [action = "", prefix = ""] = typed.trimStart().split(/\s+/);
  if (!hasSpace) {
    return MCP_ACTIONS.filter((a) => a.startsWith(action.toLowerCase())).map((a) => ({
      value: a === "list" ? a : `${a} `,
      description:
        a === "list"
          ? "show every server with its state"
          : a === "status"
            ? "troubleshoot: state, error, configuration and checks for each server"
          : a === "add"
            ? "add a server: add <name> <url | command args...> [--token | --bearer-env VAR | --header NAME=VALUE]"
            : a === "token"
              ? "set the bearer token of a URL server (asks for it; or --bearer-env VAR to read it from the environment)"
            : a === "remove"
              ? "remove a server from mcp.yaml (tab completes its name)"
              : a === "explore"
                ? "have the agent introspect a server and write a skill for it (tab completes its name)"
                : `${a} a server (tab completes its name)`,
    }));
  }
  if (!(MCP_ACTIONS as readonly string[]).includes(action) || action === "list" || action === "add") {
    return [];
  }
  return servers
    .filter((s) => s.name.toLowerCase().startsWith(prefix.toLowerCase()))
    .map((s) => ({ value: `${action} ${s.name}`, description: s.detail }));
}

/**
 * pi's `/mcp login` reports a failed sign-in as "Sign-in failed: <the error's text>", and the text is often a
 * parser's complaint ("Unexpected token '<', "<!DOCTYPE "... is not valid JSON") that says nothing about the
 * cause. For the failures people actually hit, say what probably happened and what to check; undefined for any
 * other message, which is shown as pi wrote it.
 */
export function explainMcpFailure(text: string): string | undefined {
  const m = /^Sign-in failed:\s*([\s\S]*)$/.exec(text.trim());
  if (!m) {
    return undefined;
  }
  const reason = (m[1] ?? "").trim();
  const wrap = (what: string, checks: string[]) => [`MCP sign-in failed: ${what}`, "", ...checks.map((c) => `  - ${c}`), "", `pi's own message: ${reason}`].join("\n");
  if (/Unexpected token '?<|<!DOCTYPE|<html|is not valid JSON/i.test(reason)) {
    return wrap("the server answered with a web page where it should have sent JSON.", [
      "a reverse proxy or a single-sign-on page in front of the server is probably answering instead of it",
      "or the URL in mcp.yaml is a website's front page rather than the MCP endpoint",
      "sign-in asks the server for /.well-known/oauth-* documents: the proxy has to pass those through unchanged",
      "/mcp status <server> shows what the URL answers",
    ]);
  }
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET/i.test(reason)) {
    return wrap("the server could not be reached.", ["the URL in mcp.yaml, and that the server is up", "/mcp status <server> checks whether the URL answers"]);
  }
  if (/certificate|self[- ]signed|CERT_|UNABLE_TO_VERIFY/i.test(reason)) {
    return wrap("the server's TLS certificate was not accepted.", ["a self-signed or expired certificate, or one for another host name", "node uses its own CA list: NODE_EXTRA_CA_CERTS adds yours"]);
  }
  return undefined;
}

export interface McpEntry {
  url?: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
}

/** An mcp.yaml entry from /mcp add's arguments: a URL means a remote server, anything else is a command to run over stdio. */
export function mcpEntry(target: readonly string[]): McpEntry {
  const [first, ...rest] = target;
  if (!first) {
    throw new Error("give a URL or a command to run");
  }
  if (/^https?:\/\//i.test(first)) {
    if (rest.length > 0) {
      throw new Error("a URL takes no further arguments");
    }
    return { url: first };
  }
  return rest.length > 0 ? { command: first, args: rest } : { command: first };
}

/** What /mcp add and /mcp token were given for authentication. */
export interface McpAuthOptions {
  /** --token: ask for the bearer token. */
  token: boolean;
  /** --bearer-env VAR */
  bearerEnv?: string;
  /** --header NAME=VALUE, as typed. */
  headers: string[];
}

const ENV_NAME =/^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** The Authorization header for a bearer token read from the environment variable `name` when the session starts (pi substitutes ${NAME}). */
export function bearerEnvHeader(name: string): { Authorization: string } {
  if (!ENV_NAME.test(name)) {
    throw new Error(`"${name}" is not an environment variable name (letters, digits and _)`);
  }
  return { Authorization: `Bearer \${${name}}` };
}

/** The Authorization header for a bearer token written into mcp.yaml itself (the file is owner-only, like the env: values it already holds). */
export function bearerTokenHeader(token: string): { Authorization: string } {
  const t = token.trim();
  if (t === "" || /\s/.test(t)) {
    throw new Error("a bearer token is one word with no spaces or line breaks");
  }
  return { Authorization: `Bearer ${t}` };
}

/** One `--header NAME=VALUE`. The value may be ${VAR} (from the environment) or !command (its output), as pi reads them. */
export function parseHeaderArg(arg: string): [string, string] {
  const at = arg.indexOf("=");
  const name = at < 0 ? "" : arg.slice(0, at).trim();
  if (at < 0 || !HEADER_NAME.test(name) || arg.slice(at + 1) === "") {
    throw new Error(`--header wants NAME=VALUE (got "${name === "" ? arg.slice(0, 20) : name}")`);
  }
  return [name, arg.slice(at + 1)];
}

/** `entry` with `headers` merged into its own (a remote server only: a command server has no HTTP request to put them on). */
export function withHeaders(entry: McpEntry, headers: Record<string, string>): McpEntry {
  if (Object.keys(headers).length === 0) {
    return entry;
  }
  if (entry.url === undefined) {
    throw new Error("headers and tokens are for a server given as a URL; a command server takes its secrets in env: in mcp.yaml");
  }
  return { ...entry, headers: { ...(entry.headers ?? {}), ...headers } };
}

/** Where the MCP servers are configured: toriel's mcp.yaml (ticket 216). */
export function mcpConfigFile(): string {
  return mcpYamlFile();
}

/**
 * The skills dirs pi has: the agent dir's own skills/ plus any
 * extension-provided skills root (<dir>/skills for every subdirectory of the
 * agent dir). The dirs skillForServer searches; a missing dir means no skills.
 * Sorted, so the search's order does not ride readdir's.
 */
export function piSkillsDirs(agentDir: string): string[] {
  const dirs: string[] = [];
  try {
    const roots: string[] = [];
    for (const e of fs.readdirSync(agentDir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        roots.push(e.name);
      }
    }
    for (const root of roots.sort()) {
      dirs.push(path.join(agentDir, root, "skills"));
    }
  } catch {
    // no agent dir: only the own skills/ dir, which skillForServer treats as absent
  }
  return [path.join(agentDir, "skills"), ...dirs];
}

/**
 * The name of a skill for `name` under any of the skills dirs `dirs` (the
 * agent dir's own skills/ plus any extension-provided skills roots like
 * <extension>/skills): the entry whose name is the closest to it
 * (case-insensitive). A missing dir means no skills at all.
 * Earlier dirs win ties, and within a dir a closer name wins a weaker one.
 */
export function skillForServer(dirs: string[], name: string): string | undefined {
  return skillPathForServer(dirs, name)?.entry;
}

/**
 * When the skill skillForServer finds for `name` was last written (its SKILL.md's mtime, else the entry's own), as an ISO time;
 * undefined when there is no closely named skill (rank 3 counts a weak "contains" pairing of another server's skill, whose date
 * must not stand in for a record or an unexplored server looks fresh), or it cannot be read. The staleness check's stand-in for
 * an explore record a skill written before records were kept never got (ticket 381).
 */
export function skillWrittenAt(dirs: string[], name: string): string | undefined {
  const found = skillPathForServer(dirs, name);
  if (found === undefined || found.rank === 3) {
    return undefined;
  }
  const at = path.join(found.dir, found.entry);
  for (const file of [path.join(at, "SKILL.md"), at]) {
    try {
      return fs.statSync(file).mtime.toISOString();
    } catch {
      // try the next
    }
  }
  return undefined;
}

function skillPathForServer(dirs: string[], name: string): { dir: string; entry: string; rank: 0 | 1 | 2 | 3 } | undefined {
  // the closest name overall, not the first dir that matches anything: "git" with a weak github-mcp skills dir of its own and
  // git-mcp written by an explore elsewhere must still be git-mcp (a later dir's exact match beats an earlier dir's contains)
  let best: { dir: string; entry: string; rank: 0 | 1 | 2 | 3 } | undefined;
  for (const dir of dirs) {
    const hit = skillInDir(dir, name);
    if (hit !== undefined && (best === undefined || hit.rank < best.rank)) {
      best = hit;
    }
  }
  return best;
}

function skillInDir(dir: string, name: string): { dir: string; entry: string; rank: 0 | 1 | 2 | 3 } | undefined {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const needle = name.toLowerCase();
  // the closest name first, in a fixed order (readdir's is not): "git" is git-mcp, not github-mcp, whose date the
  // staleness check would otherwise borrow (ticket 381)
  const rank = (entry: string): number => {
    const e = entry.toLowerCase();
    return e === needle ? 0 : e === `${needle}-mcp` ? 1 : e.startsWith(`${needle}-`) ? 2 : e.includes(needle) ? 3 : 4;
  };
  const best = entries
    .filter((e) => rank(e) < 4)
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))[0];
  return best === undefined ? undefined : { dir, entry: best, rank: rank(best) as 0 | 1 | 2 | 3 };
}

/**
 * The /mcp list panel's lines: pi's status text with every server line
 * extended by that server's skill presence ("skill: <name>" or "no matching
 * skill (/mcp explore <name>)"; the state text is kept whole). Lines that are
 * not about one server (indented error tails, "config error", "overridden",
 * the none-configured message) pass through unchanged.
 */
export function mcpListLines(text: string, skillsDirs: string[]): string[] {
  // pi's own none-configured text sends people to its mcp.json, which toriel does not use (ticket 216)
  if (/^No MCP servers configured\./.test(text.trim())) {
    return [`No MCP servers are configured. /mcp add <name> <url | command args...> adds one to ${mcpConfigFile()}.`];
  }
  return text.split("\n").map((line) => {
    const m = SERVER_LINE.exec(line);
    if (!m || NOT_SERVERS.has(m[1] as string)) {
      return line;
    }
    const skill = skillForServer(skillsDirs, m[1] as string);
    return `${line} - ${skill ? `skill: ${skill}` : `no matching skill (/mcp explore ${m[1]})`}`;
  });
}

/** Whether `name` is listed as connected in /mcp's status text (as parsed by parseMcpStatus). */
export function mcpServerConnected(text: string, name: string): boolean {
  const server = parseMcpStatus(text).find((s) => s.name === name);
  return server !== undefined && /^connected/i.test(server.detail);
}

/** Why `name` cannot be used yet, with what to do, for a server that is not connected: still connecting (ticket 346) or not connected. */
export function mcpNotConnectedNote(text: string, name: string): string {
  const server = parseMcpStatus(text).find((s) => s.name === name);
  return server !== undefined && /^(connecting|starting)/i.test(server.detail)
    ? `still connecting - try again in a moment (pi waits up to 60s for a connect)`
    : `not connected - /mcp reconnect ${name}`;
}
