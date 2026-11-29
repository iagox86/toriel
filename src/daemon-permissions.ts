// The daemon's side of permission grants (docs/permissions.md): the handlers for the
// permission_* commands. The store itself is pure (src/permissions.ts); the toriel-grants
// link in each child asks `permission_check` before pi's dialog opens.
import { join } from "node:path";
import * as os from "node:os";
import { MCP_EXPLORE_RECORDS_FILE, MCP_SUMMARIES_FILE, PERMISSIONS_FILE } from "./config.ts";
import { mcpYamlFile } from "./config-dir.ts";
import type { Cmd, DaemonContext, Responder } from "./daemon-context.ts";
import { scopeOf } from "./daemon-schedule.ts";
import { log } from "./log.ts";
import { coversPattern, type Grant, type GrantStore, isCappedSurface, mcpPatternHint } from "./permissions.ts";
import { didYouMean, loadNote, type PresetGrant, presetFromGrants, presetNameProblem, presetsFile, readPresets, unsaveable, writePresets } from "./permission-presets.ts";
import { piAgentDir } from "./pi-dir.ts";
import { pathActionAny, permissionConfig } from "./resources.ts";
import { loadSettings } from "./settings.ts";
import type { GrantView, PermissionGrantSpec, PresetView } from "./shared.ts";
import { fmtClock, parseDurationText } from "./when.ts";

export function viewOfGrant(ctx: DaemonContext, g: Grant): GrantView {
  return {
    id: g.id,
    session: g.session,
    sessionName: ctx.registry.all().find((x) => x.sessionId === g.session)?.sessionName,
    surface: g.surface,
    pattern: g.pattern,
    createdAt: g.createdAt,
    expiresAt: g.expiresAt,
    source: g.source,
    note: g.note,
    dormant: ctx.grants.isDormant(g.id),
  };
}

function specsOf(v: unknown): PermissionGrantSpec[] {
  if (!Array.isArray(v)) {
    return [];
  }
  return v.flatMap((x) => {
    const g = x as Partial<PermissionGrantSpec> | null;
    return g && typeof g.surface === "string" && typeof g.pattern === "string" && g.surface && g.pattern ? [{ surface: g.surface, pattern: g.pattern }] : [];
  });
}

/** From a child's link, before pi's dialog: is this ask covered? If not, keep pi's suggestion for the dialog. */
export function handlePermissionCheck(ctx: DaemonContext, cmd: Cmd<"permission_check">, res: Responder): void {
  const asked = specsOf(cmd.grants);
  const covered = typeof cmd.uuid === "string" ? ctx.grants.covers(cmd.uuid, asked) : undefined;
  if (cmd.probe === true) {
    // an agent asking whether it would be prompted (toriel_permission_check): no log line per probe, and no suggestion, which belongs to a real ask
    const timed = (covered ?? []).flatMap((g) => (g.expiresAt === null ? [] : [g.expiresAt]));
    res(true, undefined, covered ? { allow: true, grants: covered.map((g) => g.id), expiresAt: timed.length > 0 ? Math.min(...timed) : null } : { allow: false });
    return;
  }
  if (covered) {
    log(`permission granted by ${covered.map((g) => `#${g.id}`).join(", ")} for session ${cmd.uuid}: ${asked.map((a) => `${a.surface} ${JSON.stringify(a.pattern)}`).join(", ")}`);
    res(true, undefined, { allow: true, grants: covered.map((g) => g.id) });
    return;
  }
  const s = typeof cmd.uuid === "string" ? ctx.registry.all().find((x) => x.sessionId === cmd.uuid) : undefined;
  if (s) {
    // file-path asks too: their grant rows are made from the prompt itself (see handlePermissionAdd)
    // the reason for the ask (ticket 213) is kept even when there is no grant to suggest
    s.suggestion = asked.length > 0 || cmd.rule !== undefined ? { grants: asked, value: typeof cmd.value === "string" ? cmd.value : undefined, at: Date.now(), rule: cmd.rule } : undefined;
  }
  res(true, undefined, { allow: false });
}

/** Files a grant must never answer for: the grants themselves and the permission presets (a preset is a stored "yes" too, ticket 357), pi's own configuration (minus the agent-maintained memory subtrees, `exemptPaths` below), toriel's mcp.yaml (an entry there is a command the next session runs), the MCP summaries file (it feeds the system prompt of every future plain session, so text planted there is prompt injection that persists) and the MCP explore-records file (faking a sighting makes a stale skill look fresh). Such an ask always reaches the user. The extension writes both MCP files with in-process fs, so protecting them never stands between it and its own state. */
export function protectedPaths(): string[] {
  const token = chatTokenFile();
  return [PERMISSIONS_FILE, presetsFile(), piAgentDir(), mcpYamlFile(), MCP_SUMMARIES_FILE, MCP_EXPLORE_RECORDS_FILE, ...(token ? [token] : [])];
}

/**
 * The file holding the chat bridge's token (the `chatto.tokenFile` setting, `~/` expanded), or undefined when there is none. It is
 * the key to a bot that can answer permission prompts and start sessions, so an agent must not be given it by a click: it is
 * protected like the grants file (no "allow ..." row is ever offered for it, auto mode never answers for it, a grant never covers it).
 */
export function chatTokenFile(): string | undefined {
  try {
    const file = loadSettings().settings.chatto?.tokenFile;
    return file ? file.replace(/^~(?=\/|$)/, os.homedir()) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The agent-maintained content subtrees under pi's own directory that sessions write to constantly
 * (Hermes skills and project memory), carved out of the whole-tree protection of `piAgentDir()`,
 * ticket 246. Deliberately narrow: sessions.db, MEMORY.md, USER.md, the standing-instructions file,
 * pi's user `skills/`, `extensions/`, `bin/` and everything else under `~/.pi/agent` stay protected.
 */
/**
 * The files a sandboxed command sees as empty (ticket 365): the permission grants (every session's), the presets (stored yeses) and the
 * chat token. A read rule makes file tools and plain bash reads ask, but a command can build a path the permission package never sees
 * (a variable, a script); for a sandboxed session, these are simply not there to read.
 */
export function hiddenFromSandbox(): string[] {
  return [PERMISSIONS_FILE, presetsFile(), chatTokenFile()].filter((p): p is string => p !== undefined);
}

export function exemptPaths(): string[] {
  const dir = piAgentDir();
  return [join(dir, "pi-hermes-memory", "skills"), join(dir, "projects-memory")];
}

/**
 * Whether the daemon can answer a file-path prompt itself: every pair pi suggested for it is covered by a grant the user made from
 * an earlier prompt, and the ask is not about a protected file (`value` is what was asked about; the title is checked too, since
 * a command's value need not be the bare path). Only file-path surfaces: the grants link already settles every other kind.
 */
export function answerablePrompt(grants: GrantStore, uuid: string | undefined, request: Record<string, unknown>, value: string | undefined, protectedFiles: readonly string[] = protectedPaths(), exempt: readonly string[] = exemptPaths()): Grant[] | undefined {
  const asked = (request.toriel as { grants?: PermissionGrantSpec[] } | undefined)?.grants ?? [];
  const options = Array.isArray(request.options) ? request.options : [];
  if (!uuid || request.method !== "select" || !options.includes("Yes") || asked.length === 0 || !asked.every((a) => isCappedSurface(a.surface))) {
    return undefined;
  }
  return touchesProtected([value ?? "", typeof request.title === "string" ? request.title : ""].join("\n"), protectedFiles, exempt) ? undefined : grants.covers(uuid, asked, true, value);
}

/**
 * Whether `text` (what an ask is about) names a protected file. Three spellings count: the absolute path, the `~` form, and the
 * path's last two segments (`.pi/agent`), which is what a relative spelling such as `../.pi/agent/mcp.json` or a repo-local `.pi/`
 * directory still contains. The text is also tried with `..` and `.` segments collapsed, so `/home/u/x/../.pi/agent` is seen as
 * what it is. Whitespace is ignored, since pi wraps long commands across lines. Matching too much only means one more prompt.
 *
 * `exempt` (ticket 246, opt-in per caller) carves out the agent-maintained subtrees under a protected
 * directory: an occurrence of a protected needle counts as protected unless the text right after it is
 * one of the exempt sub-paths (`/pi-hermes-memory/skills`, `/projects-memory`) followed by `/` or the
 * end. Every occurrence in both the raw and the collapsed haystack is judged on its own, so a traversal
 * out of an exempt tree (`skills/x/../../../settings.json`) still fails closed - the collapsed form is
 * not exempt even when the raw one looks like it is.
 */
export function touchesProtected(text: string, protectedFiles: readonly string[] = protectedPaths(), exempt: readonly string[] = []): boolean {
  const home = os.homedir();
  const squash = (t: string) => t.replace(/\s+/g, "");
  const collapse = (t: string): string => {
    let cur = t.replace(/\/{2,}/g, "/").replace(/\/\.(?=\/)/g, "");
    for (let prev = ""; prev !== cur; ) {
      prev = cur;
      cur = cur.replace(/[^/]+\/\.\.(?=\/|$)\/?/, "");
    }
    return cur;
  };
  const flat = squash(text);
  const haystacks = [flat, collapse(flat)];
  const tail = (p: string) => p.split("/").filter(Boolean).slice(-2).join("/");
  const needles = protectedFiles.flatMap((p) => [squash(p), squash(p.startsWith(home) ? `~${p.slice(home.length)}` : p), squash(tail(p))]);
  // the sub-path of an exempt tree under the protected directory it belongs to: the remainder after a
  // needle match is the same for every spelling of the needle (absolute, ~, tail), so one set covers all
  const exemptSubs = exempt.flatMap((e) => protectedFiles.filter((p) => e.startsWith(p)).map((p) => squash(e.slice(p.length))));
  const exemptAt = (h: string, index: number, needle: string): boolean => {
    const rest = h.slice(index + needle.length);
    return exemptSubs.some((s) => rest.startsWith(s) && (rest.length === s.length || rest[s.length] === "/"));
  };
  return needles.some((n) => n.length > 0 && haystacks.some((h) => {
    for (let i = h.indexOf(n); i !== -1; i = h.indexOf(n, i + 1)) {
      if (!exemptAt(h, i, n)) {
        return true;
      }
    }
    return false;
  }));
}

/** A file-path grant comes only from answering the file-path prompt the daemon holds open for the session, for a surface it asked about, with the pattern the user chose. */
function checkPromptFor(ctx: DaemonContext, uuid: string, cmd: Cmd<"permission_add">): void {
  const s = ctx.registry.all().find((x) => x.sessionId === uuid);
  const open = s?.pendingDialog ? s.lastDialog : undefined;
  if (!open || cmd.dialog === undefined || open.id !== cmd.dialog) {
    throw new Error(`a "${cmd.surface}" (file-path) grant is made by answering the file-path prompt that is open for the session, and none matches`);
  }
  // such a prompt always reaches the user (see answerablePrompt), so a grant for it would sit in /permissions promising what never happens
  if (touchesProtected(typeof open.title === "string" ? open.title : "", protectedPaths(), exemptPaths())) {
    throw new Error("this prompt is about the permission grants file or pi's own configuration; those are always asked about, so no grant is made for it");
  }
  const asked = ((open.toriel as { grants?: PermissionGrantSpec[] } | undefined)?.grants ?? []).filter((g) => g.surface === cmd.surface);
  // The pattern itself is the user's to choose, narrower than the suggestion included (`/etc/passwd` for a suggested `/etc/*`): a grant that
  // misses what was asked only brings the prompt back. It used to have to cover every suggested pattern, which refused both halves of a
  // directory ask (`D` and `D/*`, stored one request each; ticket 249) and any narrowing. What is still required is that the prompt is open
  // and asked about this surface.
  if (asked.length === 0) {
    throw new Error(`the prompt asked about nothing on "${cmd.surface}" (file-path), so no grant for it is made`);
  }
}

export function handlePermissionList(ctx: DaemonContext, cmd: Cmd<"permission_list">, res: Responder): void {
  res(true, undefined, { grants: ctx.grants.list(scopeOf(ctx, cmd)).map((g) => viewOfGrant(ctx, g)) });
}

/** No expiry for "session" / "never" (and when unset); otherwise a duration. */
function lifetimeOf(text: string | undefined): number | null {
  const t = text?.trim().toLowerCase();
  if (!t || t === "session" || t === "never") {
    return null;
  }
  const d = parseDurationText(t);
  if (!d.ok) {
    throw new Error(d.error);
  }
  return d.ms;
}

export function handlePermissionAdd(ctx: DaemonContext, cmd: Cmd<"permission_add">, res: Responder): void {
  const uuid = scopeOf(ctx, cmd);
  if (!uuid) {
    throw new Error("a grant needs a session");
  }
  const expiresIn = lifetimeOf(cmd.for);
  const fromPrompt = isCappedSurface(cmd.surface);
  if (fromPrompt) {
    checkPromptFor(ctx, uuid, cmd);
  }
  // "save it to preset P" (tickets 364-367): every check before anything is granted, so a refused save grants nothing either
  const saveTo = cmd.preset !== undefined ? presetToSaveTo(ctx, uuid, cmd, expiresIn) : undefined;
  const g = ctx.grants.add({ session: uuid, surface: cmd.surface, pattern: cmd.pattern, expiresIn, source: fromPrompt ? "dialog" : cmd.source, note: cmd.note ?? (saveTo ? loadNote(saveTo.name) : undefined) }, fromPrompt);
  const now = new Date();
  log(`permission grant #${g.id} (${g.source}) for session ${uuid}: ${g.surface} ${JSON.stringify(g.pattern)}${g.expiresAt === null ? "" : ` until ${fmtClock(g.expiresAt, now)}`}`);
  let saved = "";
  if (saveTo) {
    const had = saveTo.grants.some((p) => p.surface === g.surface && p.pattern === g.pattern);
    if (!had) {
      saveTo.presets.set(saveTo.name, [...saveTo.grants, { surface: g.surface, pattern: g.pattern, ...(cmd.note ? { note: cmd.note } : {}) }]);
      writePresets(saveTo.presets, saveTo.file);
      log(`permission preset ${saveTo.name}: + ${specText(g)} (from session ${uuid})`);
    }
    saved = had ? `, already in preset ${saveTo.name}` : `, and saved to preset ${saveTo.name}`;
  }
  ctx.hub.broadcastSessions();
  // a pattern pi suggested always fits; a typed one may be in a shape pi never asks with (ticket 356)
  const hint = g.source === "dialog" ? undefined : mcpPatternHint(g.surface, g.pattern);
  res(true, undefined, { grant: viewOfGrant(ctx, g), echo: `granted ${g.surface} ${JSON.stringify(g.pattern)} ${g.expiresAt === null ? "until revoked" : `until ${fmtClock(g.expiresAt, now)}`}${saved}${hint ? `; note: ${hint}` : ""}` });
}

/**
 * The preset a grant is also saved to, read and checked (tickets 364-367): it must be the session's current preset (a prompt shown
 * before a load or an unload names a preset the session no longer works on), the grant must be one a preset can hold (no file-path
 * grant, no expiry), and the file must parse (a broken one is never overwritten).
 */
function presetToSaveTo(ctx: DaemonContext, uuid: string, cmd: Cmd<"permission_add">, expiresIn: number | null): { name: string; presets: Map<string, PresetGrant[]>; grants: PresetGrant[]; file: string } {
  const name = cmd.preset?.trim() ?? "";
  const current = ctx.grants.preset(uuid)?.name;
  if (name !== current) {
    throw new Error(current ? `this session works on preset ${current} now, not ${name}: nothing was granted` : `this session works on no preset now (it was ${name}): nothing was granted; /permissions load ${name} first`);
  }
  const why = unsaveable({ surface: cmd.surface, pattern: cmd.pattern, note: cmd.note, expiresAt: expiresIn === null ? null : Date.now() + expiresIn }, Date.now());
  if (why) {
    throw new Error(`cannot save to preset ${name}: ${why}`);
  }
  const file = presetsFile();
  const { presets, problem } = readPresets(file);
  if (problem) {
    throw new Error(`${problem} - fix the file first; nothing was granted`);
  }
  const grants = presets.get(name);
  if (!grants) {
    throw new Error(`preset ${name} is not in ${file} any more (deleted, or renamed by hand): nothing was granted; /permissions new ${name} makes it again`);
  }
  return { name, presets, grants, file };
}

/** The grants `ref` names within `scope`; throws on no match or an ambiguous pattern. */
function pickGrants(ctx: DaemonContext, scope: string | undefined, ref: string): Grant[] {
  const inScope = ctx.grants.list(scope);
  const key = ref.trim().replace(/^#/, "");
  if (/^\d+$/.test(key)) {
    const hit = inScope.find((g) => g.id === Number(key));
    if (!hit) {
      throw new Error(`no permission grant #${key}${scope ? " in this session" : ""} (/permissions lists them)`);
    }
    return [hit];
  }
  const typed = ref.trim();
  // a typed glob matches in reverse (ticket 366): every grant whose pattern it covers, in the same dialect grants use; revoke only removes
  // power, so a wide glob cannot widen anything. `*` alone is every grant in scope, like --all
  if (/[*?]/.test(typed)) {
    const covered = inScope.filter((g) => coversPattern(typed, g.pattern));
    if (covered.length === 0) {
      throw new Error(`no permission grant matches "${typed}"${scope ? " in this session" : ""} (/permissions lists them)`);
    }
    return covered;
  }
  const named = inScope.filter((g) => g.pattern === typed);
  if (named.length === 0) {
    throw new Error(`no permission grant for "${typed}"${scope ? " in this session" : ""} (/permissions lists them)`);
  }
  if (named.length > 1) {
    throw new Error(`${named.length} grants match "${typed}" (ids ${named.map((g) => `#${g.id}`).join(", ")}) - use the id, or a wildcard or --all to take them all`);
  }
  return named;
}

export function handlePermissionRevoke(ctx: DaemonContext, cmd: Cmd<"permission_revoke">, res: Responder): void {
  const scope = scopeOf(ctx, cmd);
  let targets: Grant[];
  if (cmd.all) {
    targets = ctx.grants.list(scope);
  } else if (cmd.ref) {
    targets = pickGrants(ctx, scope, cmd.ref);
  } else {
    throw new Error(`revoke which grant? Give an id or pattern (/permissions lists them)${scope ? ", or --all" : ""}`);
  }
  // --from-preset (tickets 364-367): the revoked grants also leave the session's current preset; checked first, so a refusal revokes nothing
  const fromPreset = cmd.fromPreset ? presetToShrink(ctx, scope) : undefined;
  const views = targets.map((g) => viewOfGrant(ctx, g));
  for (const g of targets) {
    ctx.grants.revoke(g.id);
  }
  log(`permission revoke: ${targets.map((g) => `#${g.id}`).join(", ") || "(none)"}`);
  let presetRemoved: string[] | undefined;
  if (fromPreset) {
    const gone = (p: PresetGrant) => targets.some((g) => g.surface === p.surface && g.pattern === p.pattern);
    presetRemoved = fromPreset.grants.filter(gone).map(specText);
    if (presetRemoved.length > 0) {
      fromPreset.presets.set(fromPreset.name, fromPreset.grants.filter((p) => !gone(p)));
      writePresets(fromPreset.presets, fromPreset.file);
      log(`permission preset ${fromPreset.name}: - ${presetRemoved.join(", ")}`);
    }
  }
  ctx.hub.broadcastSessions();
  res(true, undefined, { grants: views, count: targets.length, ...(fromPreset ? { preset: fromPreset.name, presetRemoved } : {}) });
}

/** The preset `revoke --from-preset` takes grants out of: the session's current one, from a file that parses. */
function presetToShrink(ctx: DaemonContext, scope: string | undefined): { name: string; presets: Map<string, PresetGrant[]>; grants: PresetGrant[]; file: string } {
  if (!scope) {
    throw new Error("--from-preset works in a session (its current preset): open one first");
  }
  const name = ctx.grants.preset(scope)?.name;
  if (!name) {
    throw new Error("this session works on no preset, so --from-preset has nothing to take the grants out of: nothing was revoked");
  }
  const file = presetsFile();
  const { presets, problem } = readPresets(file);
  if (problem) {
    throw new Error(`${problem} - fix the file first; nothing was revoked`);
  }
  return { name, presets, grants: presets.get(name) ?? [], file };
}

export function handlePermissionRestore(ctx: DaemonContext, cmd: Cmd<"permission_restore">, res: Responder): void {
  const uuid = scopeOf(ctx, cmd);
  if (!uuid) {
    throw new Error("restore needs a session");
  }
  const n = ctx.grants.restore(uuid);
  log(`permission restore: ${n} grant(s) for session ${uuid}`);
  ctx.hub.broadcastSessions();
  res(true, undefined, { count: n });
}

/** Tell the sessions whose timed grants just ran out, and refresh the markers. */
export function announceExpired(ctx: DaemonContext, gone: Grant[]): void {
  if (gone.length === 0) {
    return;
  }
  for (const g of gone) {
    const s = ctx.registry.all().find((x) => x.sessionId === g.session);
    log(`permission grant #${g.id} expired (session ${g.session}): ${g.surface} ${JSON.stringify(g.pattern)}`);
    if (s) {
      ctx.hub.broadcast({ type: "notice", session: s.id, text: `permission grant #${g.id} expired: ${g.surface} ${JSON.stringify(g.pattern)}`, durable: true });
    }
  }
  ctx.hub.broadcastSessions();
}

/** `surface pattern` for a message. */
function specText(g: { surface: string; pattern: string }): string {
  return `${g.surface} ${JSON.stringify(g.pattern)}`;
}

/**
 * The spellings pi matches its `mcp` rules against for a tool named `mcp__<server>__<tool>` (docs/permissions.md "MCP asks",
 * verified against pi-permission-system's createPiMcpToolTargets): `<server>_<tool>`, `<server>:<tool>`, `<server>`, `<tool>`,
 * the full name, and the generic `mcp_call`. A pattern that does not name a tool that way cannot be split, so it stands alone.
 */
function mcpAskSpellings(pattern: string): string[] {
  const p = pattern.trim();
  if (!p.startsWith("mcp__")) {
    return [p];
  }
  const rest = p.slice("mcp__".length);
  const sep = rest.indexOf("__");
  if (sep <= 0 || sep === rest.length - 2) {
    return [p];
  }
  const server = rest.slice(0, sep);
  const tool = rest.slice(sep + 2);
  return [`${server}_${tool}`, `${server}:${tool}`, server, tool, p, "mcp_call"];
}

/**
 * Whether pi's own policy denies a grant: a denied call never reaches a prompt, so the grant can never take effect. pi matches
 * its rules against several spellings of the ask, so the deny check goes over all of them with the last matching rule winning
 * across the set (as pi's evaluateAnyValue does); a grant on another surface is asked by its pattern alone.
 */
function deniedByPolicy(config: unknown, g: PresetGrant): boolean {
  return pathActionAny(config, g.surface === "mcp" ? mcpAskSpellings(g.pattern) : [g.pattern], g.surface) === "deny";
}

/**
 * Permission presets (tickets 357, 364-367): list, new, load, unload and delete. All of it is a user action (the server lets only a
 * controller send this), so an agent that got something approved once cannot make it permanent. Grants reach a preset only when the
 * user says so: /permissions new, a prompt's "save it to preset" row, /permissions add --save.
 */
export function handlePermissionPreset(ctx: DaemonContext, cmd: Cmd<"permission_preset">, res: Responder): void {
  const file = presetsFile();
  const { presets, problem } = readPresets(file);
  // listing never fails for a session that has no id yet (tab completion asks in any session); the rest needs one
  let uuid: string | undefined;
  try {
    uuid = scopeOf(ctx, cmd);
  } catch (err) {
    if (cmd.action !== "list") {
      throw err;
    }
  }
  const current = uuid ? ctx.grants.preset(uuid) : undefined;
  const names = () => ([...presets.keys()].length > 0 ? `presets: ${[...presets.keys()].join(", ")}` : "there are no presets yet");
  if (cmd.action === "list") {
    const views: PresetView[] = [...presets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, grants]) => ({ name, grants }));
    res(true, undefined, { presets: views, current: current?.name, problem, file });
    return;
  }
  if (problem) {
    // a broken file is not overwritten: what could not be read would be lost
    throw new Error(`${problem} - fix the file first`);
  }
  if (cmd.action === "delete") {
    const name = cmd.name?.trim() ?? "";
    if (!presets.has(name)) {
      throw new Error(`no preset "${name}" (${names()})`);
    }
    presets.delete(name);
    writePresets(presets, file);
    const cleared = ctx.grants.presetGone(name);
    log(`permission preset ${name} deleted${cleared.length > 0 ? `; it was current in ${cleared.length} session(s)` : ""}`);
    ctx.hub.broadcastSessions();
    res(true, undefined, { name, cleared: cleared.length });
    return;
  }
  if (!uuid) {
    throw new Error(`${cmd.action} needs a session: open one first`);
  }
  if (cmd.action === "unload") {
    const typed = cmd.name?.trim() || undefined;
    if (typed !== undefined && typed !== current?.name) {
      throw new Error(current ? `this session works on preset ${current.name}, not ${typed}` : "this session works on no preset");
    }
    const had = ctx.grants.presetCleared(uuid);
    if (had) {
      log(`permission preset ${had} unloaded from session ${uuid}`);
    }
    ctx.hub.broadcastSessions();
    res(true, undefined, { name: had, grants: ctx.grants.active(uuid).length });
    return;
  }
  const name = cmd.name?.trim() ?? "";
  const bad = presetNameProblem(name);
  if (bad) {
    throw new Error(bad);
  }
  if (cmd.action === "new") {
    newPreset(ctx, res, uuid, name, presets, file);
    return;
  }
  const grants = presets.get(name);
  if (!grants) {
    const suggest = didYouMean(name, presets.keys());
    throw new Error(`no preset ${name}${suggest ? ` (did you mean ${suggest}?)` : ""}: /permissions new ${name} makes one from this session's grants`);
  }
  const lifetime = lifetimeOf(cmd.for);
  const config = permissionConfig(piAgentDir());
  const added: string[] = [];
  const skipped: string[] = [];
  const denied: string[] = [];
  const wildcards: string[] = [];
  const active = ctx.grants.active(uuid);
  for (const g of grants) {
    if (isCappedSurface(g.surface)) {
      skipped.push(`${specText(g)} (a file-path grant comes only from answering a prompt)`);
      continue;
    }
    if (active.some((a) => a.surface === g.surface && a.pattern === g.pattern)) {
      skipped.push(`${specText(g)} (already granted)`);
      continue;
    }
    try {
      ctx.grants.add({ session: uuid, surface: g.surface, pattern: g.pattern, expiresIn: lifetime, source: "command", note: g.note ?? loadNote(name) });
      added.push(specText(g));
      if (deniedByPolicy(config, g)) {
        denied.push(specText(g));
      }
      if (g.pattern === "*") {
        // a planted bare "*" is a stored blanket yes: the user typed the load, but the file sourced the grant
        wildcards.push(specText(g));
      }
    } catch (err) {
      skipped.push(`${specText(g)} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  ctx.grants.presetSet(uuid, name);
  log(`permission preset ${name} loaded in session ${uuid}: ${added.length} added, ${skipped.length} skipped`);
  ctx.hub.broadcastSessions();
  res(true, undefined, { name, added, skipped, denied, ...(wildcards.length > 0 ? { wildcardWarning: wildcards.join(", ") } : {}) });
}

/**
 * /permissions new NAME (tickets 364-367): a preset made from the session's lasting grants (timed and file-path grants stay out, each
 * said with why), which the session then works on. An existing name is refused: a preset changes only by what you save into it.
 */
function newPreset(ctx: DaemonContext, res: Responder, uuid: string, name: string, presets: Map<string, PresetGrant[]>, file: string): void {
  if (presets.has(name)) {
    throw new Error(`preset ${name} exists: /permissions load ${name} works on it, or /permissions preset delete ${name} first`);
  }
  const { keep, skipped } = presetFromGrants(ctx.grants.active(uuid));
  presets.set(name, keep);
  writePresets(presets, file);
  ctx.grants.presetSet(uuid, name);
  log(`permission preset ${name} made from session ${uuid}: ${keep.length} grant(s), ${skipped.length} left out`);
  ctx.hub.broadcastSessions();
  res(true, undefined, { name, kept: keep.map(specText), skipped: skipped.map((s) => `${specText(s.grant)} (${s.reason})`) });
}

