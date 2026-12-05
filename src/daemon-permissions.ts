// The daemon's side of permission grants (docs/permissions.md): the handlers for the
// permission_* commands. The store itself is pure (src/permissions.ts); the toriel-grants
// link in each child asks `permission_check` before pi's dialog opens.
import { join } from "node:path";
import * as os from "node:os";
import type { Cmd, DaemonContext, Responder } from "./daemon-context.ts";
import { scopeOf } from "./daemon-schedule.ts";
import { log } from "./log.ts";
import { coversPattern, type Grant, type GrantStore, isCappedSurface, mcpPatternHint, surfaceProblem } from "./permissions.ts";
import { riskyPathPattern } from "./path-grant-risk.ts";
import { didYouMean, type PresetGrant, presetFromGrants, presetNameProblem, unsaveable } from "./permission-presets.ts";
import { piAgentDir } from "./pi-dir.ts";
import { chatTokenFile, sensitiveFiles } from "./sensitive-files.ts";
import { pathActionAny, permissionConfig } from "./resources.ts";
import type { GrantView, PermissionGrantSpec, PresetLoadSummary, PresetView } from "./shared.ts";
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
    // a preset grant is off while the session's preset grants wait for /permissions restore (after a daemon restart)
    dormant: g.preset !== undefined ? !ctx.grants.presetIsOn(g.session) : ctx.grants.isDormant(g.id),
    ...(g.preset !== undefined ? { preset: g.preset } : {}),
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

/**
 * Files a grant must never answer for (ticket 376 classifies them, in sensitive-files.ts): the grants and presets (stored yeses), the
 * chat token, the daemon socket, toriel's config directory (settings, agent profiles, mcp.yaml), pi's own configuration (minus the
 * agent-maintained memory subtrees, `exemptPaths` below), the MCP summaries and explore records, and the state files that steer later
 * sessions (schedules, publishing, profiles, lineage, the pid file). Such an ask always reaches the user. The extension writes the
 * MCP files with in-process fs, so protecting them never stands between it and its own state.
 */
export function protectedPaths(): string[] {
  return sensitiveFiles()
    .filter((f) => f.protect && f.path !== undefined)
    .map((f) => f.path as string);
}

export { chatTokenFile };

/**
 * The agent-maintained content subtrees under pi's own directory that sessions write to constantly
 * (Hermes skills and project memory), carved out of the whole-tree protection of `piAgentDir()`,
 * ticket 246. Deliberately narrow: sessions.db, MEMORY.md, USER.md, the standing-instructions file,
 * pi's user `skills/`, `extensions/`, `bin/` and everything else under `~/.pi/agent` stay protected.
 */
/**
 * The files a sandboxed command sees as empty (tickets 365, 376): the grants, the presets, the chat token, pi's auth.json and
 * models.json, the typed-prompt history and the key log. The `path` rule makes a file tool's reads of the grants and presets ask,
 * but not plain bash reads (ticket 377: the package's bash-path gate does not fire for a `cat`), and a command can build a path
 * the permission package never sees; for a sandboxed session, these are simply not there to read.
 */
export function hiddenFromSandbox(): string[] {
  return sensitiveFiles()
    .filter((f) => f.hide && f.path !== undefined)
    .map((f) => f.path as string);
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
    throw new Error("this prompt is about the permission grants file, a configuration file or a dot-entry of your home (~/.ssh, ~/.zshrc, ~/.config, and where they link to); those are always asked about, so no grant is made for it");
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
  res(true, undefined, { grants: grantsInScope(ctx, scopeOf(ctx, cmd)).map((g) => viewOfGrant(ctx, g)) });
}

/** A session's own grants and, after them, the ones it has through its preset (every session's when `scope` is undefined). */
function grantsInScope(ctx: DaemonContext, scope: string | undefined): Grant[] {
  const own = ctx.grants.list(scope);
  const sessions = scope !== undefined ? [scope] : ctx.grants.boundSessions();
  return [...own, ...sessions.flatMap((s) => ctx.grants.presetGrants(s))];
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
  // one trim up front: surfaceProblem, the grant and any preset save see the same value (a JSON sender can send quote-whitespace)
  cmd.surface = cmd.surface.trim();
  cmd.pattern = cmd.pattern.trim();
  const uuid = scopeOf(ctx, cmd);
  if (!uuid) {
    throw new Error("a grant needs a session");
  }
  // a dialog's row carries the surface pi asked about; a typed one that is shaped like a tool id names a surface pi never asks about (ticket 387)
  const badSurface = cmd.source === "dialog" ? undefined : surfaceProblem(cmd.surface);
  if (badSurface) {
    throw new Error(badSurface);
  }
  const expiresIn = lifetimeOf(cmd.for);
  if (cmd.preset !== undefined) {
    // "save it to preset P": the grant goes into the preset, not the session, so every session on the preset has it at once
    saveToPreset(ctx, uuid, cmd, expiresIn, res);
    return;
  }
  const fromPrompt = isCappedSurface(cmd.surface);
  if (fromPrompt) {
    checkPromptFor(ctx, uuid, cmd);
  }
  const g = ctx.grants.add({ session: uuid, surface: cmd.surface, pattern: cmd.pattern, expiresIn, source: fromPrompt ? "dialog" : cmd.source, note: cmd.note }, fromPrompt);
  const now = new Date();
  log(`permission grant #${g.id} (${g.source}) for session ${uuid}: ${g.surface} ${JSON.stringify(g.pattern)}${g.expiresAt === null ? "" : ` until ${fmtClock(g.expiresAt, now)}`}`);
  ctx.hub.broadcastSessions();
  // a pattern pi suggested always fits; a typed one may be in a shape pi never asks with (ticket 356)
  const hint = g.source === "dialog" ? undefined : mcpPatternHint(g.surface, g.pattern);
  res(true, undefined, { grant: viewOfGrant(ctx, g), echo: `granted ${g.surface} ${JSON.stringify(g.pattern)} ${g.expiresAt === null ? "until revoked" : `until ${fmtClock(g.expiresAt, now)}`}${hint ? `; note: ${hint}` : ""}` });
}

/**
 * Save a grant into the session's preset (tickets 364-367, by reference). Every check comes before the write: the preset must still be
 * the session's current one (a prompt shown before a load or an unload names one the session no longer works on), the grant one a
 * preset can hold (no expiry; a file-path grant needs the open prompt, ticket 400), and the file one the daemon may write (it parsed, and nobody changed it outside).
 */
function saveToPreset(ctx: DaemonContext, uuid: string, cmd: Cmd<"permission_add">, expiresIn: number | null, res: Responder): void {
  const name = cmd.preset?.trim() ?? "";
  const current = ctx.grants.preset(uuid)?.name;
  if (name !== current) {
    throw new Error(current ? `this session works on preset ${current} now, not ${name}: nothing was granted` : `this session works on no preset now (it was ${name}): nothing was granted; /permissions load ${name} first`);
  }
  const why = unsaveable({ surface: cmd.surface, pattern: cmd.pattern, note: cmd.note, expiresAt: expiresIn === null ? null : Date.now() + expiresIn }, Date.now());
  if (why) {
    throw new Error(`cannot save to preset ${name}: ${why}`);
  }
  // a file-path grant is the user's answer to the file-path prompt open for the session, here as for a grant of its own (ticket 400)
  if (isCappedSurface(cmd.surface)) {
    checkPromptFor(ctx, uuid, cmd);
  }
  const risk = isCappedSurface(cmd.surface) ? riskyPathPattern(cmd.pattern) : undefined;
  const entries = ctx.presets.get(name);
  if (!entries) {
    throw new Error(`preset ${name} is gone (deleted, or taken out of the file): nothing was granted; /permissions new ${name} makes it again`);
  }
  const spec = specText({ surface: cmd.surface, pattern: cmd.pattern });
  const had = entries.some((p) => p.surface === cmd.surface && p.pattern === cmd.pattern);
  if (!had) {
    ctx.presets.put(name, [...entries, { surface: cmd.surface, pattern: cmd.pattern, ...(cmd.note ? { note: cmd.note } : {}) }]);
    log(`permission preset ${name}: + ${spec} (from session ${uuid})`);
    ctx.hub.broadcastSessions();
  }
  const off = ctx.grants.presetIsOn(uuid) ? "" : "; this session's preset grants are off until /permissions restore";
  const warn = risk ? `; WARNING: this covers ${risk}, for every session on the preset` : "";
  res(true, undefined, { echo: had ? `${spec} is already in preset ${name}${off}${warn}` : `saved ${spec} to preset ${name}: every session on it has it now${off}${warn}` });
}

/** The grants `ref` names within `scope`, preset ones included; throws on no match or an ambiguous pattern. */
function pickGrants(ctx: DaemonContext, scope: string | undefined, ref: string): Grant[] {
  const inScope = grantsInScope(ctx, scope);
  const key = ref.trim().replace(/^#/, "");
  if (/^\d+$/.test(key)) {
    const hit = inScope.find((g) => g.preset === undefined && g.id === Number(key));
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
  if (named.filter((g) => g.preset === undefined).length > 1) {
    const ids = named.filter((g) => g.preset === undefined).map((g) => `#${g.id}`);
    throw new Error(`${ids.length} grants match "${typed}" (ids ${ids.join(", ")}) - use the id, or a wildcard or --all to take them all`);
  }
  return named;
}

/**
 * Revoke (tickets 366, 367). A session's own grants go; a grant it has through its preset is the preset's, so revoking it from one
 * session alone is refused (Ron: that would be the drift by-reference presets remove): `--from-preset` takes it out of the preset, for
 * every session on it, or `/permissions unload` drops the preset. A glob or --all that also covers preset grants revokes the session's
 * own and says which preset grants stayed.
 */
export function handlePermissionRevoke(ctx: DaemonContext, cmd: Cmd<"permission_revoke">, res: Responder): void {
  const scope = scopeOf(ctx, cmd);
  let targets: Grant[];
  if (cmd.all) {
    targets = grantsInScope(ctx, scope);
  } else if (cmd.pair) {
    if (!scope) {
      throw new Error("a preset grant is revoked in its session (the every-session list leaves the preset rows out): open one first");
    }
    // the revoke pick list's preset rows: exactly one surface and pattern among the PRESET grants, any `*` in the pattern literal - a
    // pattern ref would be read as a glob and revoke everything it covers, which is not what picking one row means, and the session's
    // own grants of the same pair have their own rows (and a preset grant cannot be revoked from one session alone anyway)
    targets = grantsInScope(ctx, scope).filter((g) => g.preset !== undefined && g.surface === cmd.pair?.surface && g.pattern === cmd.pair?.pattern);
    if (targets.length === 0) {
      throw new Error(`no permission grant for ${specText(cmd.pair)}${scope ? " in this session" : ""} (/permissions lists them)`);
    }
  } else if (cmd.ref) {
    targets = pickGrants(ctx, scope, cmd.ref);
  } else {
    throw new Error(`revoke which grant? Give an id or pattern (/permissions lists them)${scope ? ", or --all" : ""}`);
  }
  const own = targets.filter((g) => g.preset === undefined);
  const fromThePreset = targets.filter((g) => g.preset !== undefined);
  // checked before anything is revoked, so a refusal revokes nothing
  const shrink = cmd.fromPreset ? presetToShrink(ctx, scope) : undefined;
  if (!shrink && own.length === 0 && fromThePreset.length > 0) {
    const names = [...new Set(fromThePreset.map((g) => g.preset))].join(", ");
    throw new Error(`${fromThePreset.map(specText).join(", ")} ${fromThePreset.length === 1 ? "comes" : "come"} from preset ${names}, which every session on it shares: add --from-preset to take ${fromThePreset.length === 1 ? "it" : "them"} out of the preset, or /permissions unload to drop the preset from this session`);
  }
  // the preset first (ticket 378): a write that fails (a full disk) throws before anything is revoked, so the two never part
  let presetRemoved: string[] | undefined;
  if (shrink) {
    const gone = (p: PresetGrant) => targets.some((g) => g.surface === p.surface && g.pattern === p.pattern);
    presetRemoved = shrink.entries.filter(gone).map(specText);
    if (presetRemoved.length > 0) {
      ctx.presets.put(shrink.name, shrink.entries.filter((p) => !gone(p)));
      log(`permission preset ${shrink.name}: - ${presetRemoved.join(", ")}`);
    }
  }
  const views = own.map((g) => viewOfGrant(ctx, g));
  for (const g of own) {
    ctx.grants.revoke(g.id);
  }
  log(`permission revoke: ${own.map((g) => `#${g.id}`).join(", ") || "(none)"}`);
  ctx.hub.broadcastSessions();
  res(true, undefined, {
    grants: views,
    count: own.length,
    ...(shrink ? { preset: shrink.name, presetRemoved } : {}),
    ...(!shrink && fromThePreset.length > 0 ? { presetKept: fromThePreset.map(specText) } : {}),
  });
}

/** The preset `revoke --from-preset` takes grants out of: the session's current one, in a file the daemon may write. */
function presetToShrink(ctx: DaemonContext, scope: string | undefined): { name: string; entries: readonly PresetGrant[] } {
  if (!scope) {
    throw new Error("--from-preset works in a session (its current preset): open one first");
  }
  const name = ctx.grants.preset(scope)?.name;
  if (!name) {
    throw new Error("this session works on no preset, so --from-preset has nothing to take the grants out of: nothing was revoked");
  }
  const why = ctx.presets.writeProblem();
  if (why) {
    throw new Error(`${why}; nothing was revoked`);
  }
  return { name, entries: ctx.presets.get(name) ?? [] };
}

/** /permissions restore: the session's saved grants and its preset's come on, and the reply lists them so the user sees what (a planted line included). */
export function handlePermissionRestore(ctx: DaemonContext, cmd: Cmd<"permission_restore">, res: Responder): void {
  const uuid = scopeOf(ctx, cmd);
  if (!uuid) {
    throw new Error("restore needs a session");
  }
  const on = ctx.grants.restore(uuid);
  log(`permission restore: ${on.length} grant(s) for session ${uuid}`);
  ctx.hub.broadcastSessions();
  res(true, undefined, { count: on.length, grants: on.map((g) => viewOfGrant(ctx, g)) });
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

/** `specText`, with the obviously-wide file-path patterns named (a preset's entries apply with no prompt; ticket 400). */
function specWithRisk(g: { surface: string; pattern: string }): string {
  const risk = isCappedSurface(g.surface) ? riskyPathPattern(g.pattern) : undefined;
  return risk === undefined ? specText(g) : `${specText(g)} (WARNING: covers ${risk})`;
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
 * Permission presets (tickets 357, 364-367): list, new, load, unload, delete and reload. All of it is a user action (the server lets
 * only a controller send this), so an agent that got something approved once cannot make it permanent. Presets work by reference: a
 * session on a preset has its grants live as a baseline (ctx.presets, the PresetBook), plus its own. Grants reach a preset only when
 * the user says so: /permissions new, a prompt's "save it to preset" row, /permissions add --save.
 */
export function handlePermissionPreset(ctx: DaemonContext, cmd: Cmd<"permission_preset">, res: Responder): void {
  const book = ctx.presets;
  // listing never fails for a session that has no id yet (tab completion asks in any session); the rest needs one
  let uuid: string | undefined;
  try {
    uuid = scopeOf(ctx, cmd);
  } catch (err) {
    if (cmd.action !== "list" && cmd.action !== "reload") {
      throw err;
    }
  }
  const current = uuid ? ctx.grants.preset(uuid) : undefined;
  const names = () => (book.names().length > 0 ? `presets: ${book.names().join(", ")}` : "there are no presets yet");
  if (cmd.action === "list") {
    const views: PresetView[] = book.names().map((name) => ({ name, grants: [...(book.get(name) ?? [])] }));
    const changed = book.problem === undefined && book.changedOutside() ? `${book.file} was changed outside toriel: /permissions presets reload reads it` : undefined;
    res(true, undefined, { presets: views, current: current?.name, problem: book.problem ?? changed, file: book.file });
    return;
  }
  if (cmd.action === "reload") {
    // the user's reload: what the file says now becomes what every session on a preset has, and the reply says what changed; an
    // obviously wide file-path entry applies through the reload exactly as through a load, and says so on its line
    const { added, removed } = book.load();
    const lines = (m: Map<string, PresetGrant[]>) => [...m.entries()].map(([name, gs]) => `${name}: ${gs.map(specWithRisk).join(", ")}`);
    log(`permission presets reloaded from ${book.file}: ${added.size} preset(s) gained, ${removed.size} lost grants`);
    ctx.hub.broadcastSessions();
    res(true, undefined, { added: lines(added), removed: lines(removed), problem: book.problem });
    return;
  }
  if (cmd.action === "delete") {
    const name = cmd.name?.trim() ?? "";
    if (!book.get(name)) {
      throw new Error(`no preset "${name}" (${names()})`);
    }
    book.put(name, undefined);
    const cleared = ctx.grants.presetGone(name);
    log(`permission preset ${name} deleted${cleared.length > 0 ? `; ${cleared.length} session(s) worked on it and lost its grants` : ""}`);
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
    const lost = ctx.grants.presetIsOn(uuid) ? ctx.grants.presetGrants(uuid).length : 0;
    const had = ctx.grants.presetCleared(uuid);
    if (had) {
      log(`permission preset ${had} unloaded from session ${uuid}`);
    }
    ctx.hub.broadcastSessions();
    res(true, undefined, { name: had, grants: ctx.grants.active(uuid).length, lost });
    return;
  }
  const name = cmd.name?.trim() ?? "";
  const bad = presetNameProblem(name);
  if (bad) {
    throw new Error(bad);
  }
  if (cmd.action === "new") {
    newPreset(ctx, res, uuid, name);
    return;
  }
  const summary = presetLoadSummary(ctx, name);
  ctx.grants.presetSet(uuid, name);
  log(`permission preset ${name} loaded in session ${uuid}: ${summary.added.length + summary.skipped.length} grant(s)`);
  ctx.hub.broadcastSessions();
  res(true, undefined, summary);
}

/** What loading preset `name` grants, with its warnings (`load`, and `/new --permissions`, ticket 358); throws for a preset that cannot be used. */
export function presetLoadSummary(ctx: DaemonContext, name: string): PresetLoadSummary {
  const book = ctx.presets;
  if (book.problem) {
    throw new Error(`${book.problem} - fix the file, then /permissions presets reload`);
  }
  const grants = book.get(name);
  if (!grants) {
    const suggest = didYouMean(name, book.names());
    throw new Error(`no preset ${name}${suggest ? ` (did you mean ${suggest}?)` : ""}: /permissions new ${name} makes one from a session's grants`);
  }
  const config = permissionConfig(piAgentDir());
  const denied = grants.filter((g) => deniedByPolicy(config, g)).map(specText);
  // a planted bare "*" is a stored blanket yes: the user typed the load, but the file sourced the grant
  const wildcards = grants.filter((g) => g.pattern === "*").map(specText);
  // a file-path entry applies like any other since ticket 400 (it applies with no prompt in this session); the obviously wide ones are named
  const risky = grants.filter((g) => isCappedSurface(g.surface) && riskyPathPattern(g.pattern) !== undefined).map((g) => `${specText(g)} (${riskyPathPattern(g.pattern)})`);
  return { name, added: grants.map(specText), skipped: [], denied, ...(wildcards.length > 0 ? { wildcardWarning: wildcards.join(", ") } : {}), ...(risky.length > 0 ? { riskyPaths: risky } : {}) };
}

/**
 * /permissions new NAME (tickets 364-367, with 400): a preset made from the session's lasting grants, which then move into it (the
 * session has them through the preset from now on, so they are not held twice); timed grants, and file-path grants no prompt answer
 * made, stay the session's own, each said with why. A file-path grant the prompt's answer made moves in too, and an obviously wide
 * one is named in the reply. An existing name is refused: a preset changes only by what you save into it.
 */
function newPreset(ctx: DaemonContext, res: Responder, uuid: string, name: string): void {
  if (ctx.presets.get(name)) {
    throw new Error(`preset ${name} exists: /permissions load ${name} works on it, or /permissions preset delete ${name} first`);
  }
  const own = ctx.grants.active(uuid);
  const { keep, skipped } = presetFromGrants(own);
  ctx.presets.put(name, keep);
  const moved = own.filter((g) => keep.some((k) => k.surface === g.surface && k.pattern === g.pattern));
  for (const g of moved) {
    ctx.grants.revoke(g.id);
  }
  ctx.grants.presetSet(uuid, name);
  log(`permission preset ${name} made from session ${uuid}: ${keep.length} grant(s) moved in, ${skipped.length} kept as the session's own`);
  ctx.hub.broadcastSessions();
  const risky = keep
    .filter((k) => isCappedSurface(k.surface) && riskyPathPattern(k.pattern) !== undefined)
    .map((k) => `${specText(k)} (${riskyPathPattern(k.pattern) as string})`);
  res(true, undefined, { name, kept: keep.map(specText), skipped: skipped.map((s) => `${specText(s.grant)} (${s.reason})`), ...(risky.length > 0 ? { riskyPaths: risky } : {}) });
}

