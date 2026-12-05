// Permission grants (docs/permissions.md): "allow this for N minutes / this session",
// kept by the daemon so they outlive child restarts, /reload and daemon restarts. The
// store is pure apart from its file and an injected clock. A grant is only a record; the
// pi-permission-system authorizer link in each child (pi/extensions/toriel-grants.ts)
// asks the daemon whether an ask is covered, through `covers`.
//
// Grants read back from the file are DORMANT: the file is a stored "yes", and anything
// that can write it could otherwise self-grant across a restart. A dormant grant does
// nothing until the user restores it (`restore`); grants made in the running daemon are
// active at once.
import type { AskRule } from "./shared.ts";
import { readJsonOr, writeJsonAtomic } from "./util.ts";

export interface Grant {
  id: number;
  /** UUID of the session the grant belongs to. */
  session: string;
  /** pi-permission-system surface: bash, mcp, tool, skill ... */
  surface: string;
  /** The pattern pi suggested for the ask, or one typed by hand; a grant covers an ask when its pattern matches the ask's pattern as a glob (see `covers`). */
  pattern: string;
  createdAt: number;
  /** Epoch ms; null = until revoked or the session is deleted. */
  expiresAt: number | null;
  source: "dialog" | "command" | "spawn";
  note?: string;
  /** Set on a grant a session has through its preset (id 0; never stored, never revoked from the session alone). */
  preset?: string;
}

/** What a preset holds, as the grant store reads it through its preset source (a PresetBook in the daemon). */
export interface PresetEntry {
  surface: string;
  pattern: string;
  note?: string;
}

/** A surface and pattern pair, in the shape of pi's `sessionApproval.grants`. */
export interface GrantSpec {
  surface: string;
  pattern: string;
}

export interface GrantLimits {
  /** Most grants one session may hold. */
  perSession: number;
}

export const DEFAULT_GRANT_LIMITS: GrantLimits = { perSession: 100 };

export interface NewGrant {
  session: string;
  surface: string;
  pattern: string;
  /** Lifetime in ms; null or undefined = until revoked. */
  expiresIn?: number | null;
  source?: "dialog" | "command" | "spawn";
  note?: string;
}

/**
 * The preset a session works on (tickets 357, 364-367): the one it last loaded or made with /permissions new. Its grants are the
 * session's baseline, read live from the preset (a save from any session reaches every session on it), on top of which the
 * session has its own grants; it is where a prompt's "save it to preset" row, `/permissions add --save` and `revoke --from-preset`
 * write. /permissions unload and deleting the preset end it; the session's own grants stay either way.
 */
export interface SessionPreset {
  name: string;
}

interface StoreFile {
  version: 1;
  nextId: number;
  grants: Grant[];
  /** Each session's current preset, by session UUID (ticket 357). */
  presets?: Record<string, SessionPreset>;
}

/** The grant surfaces pi's permission system asks about, the set /permissions add offers and a preset file entry must use (ticket 357). */
export const GRANT_SURFACES: readonly string[] = ["bash", "mcp", "tool", "skill"];

/**
 * Surfaces pi's authorizer chain cannot grant: it downgrades a link's `allow` on the
 * `path` and `external_directory` families (and their read/write members) to `defer`.
 */
export function isCappedSurface(surface: string): boolean {
  return /^(path|external_directory)(_|$)/.test(surface);
}

/** Why a grant on `surface` cannot be made, or undefined when it can. */
export function cappedReason(surface: string): string | undefined {
  return isCappedSurface(surface)
    ? `pi does not let a grant cover "${surface}" (file-path) requests, so one is only made by answering a file-path prompt with a toriel "allow ..." row (tab on it edits the pattern); /permissions add cannot`
    : undefined;
}

/**
 * Why a typed grant's surface is one pi never asks about on its own, or undefined when it may be one (ticket 387). The usual slip
 * is the tool id first (`/permissions add mcp__github__get_me "*"`), which made a grant on a surface named after the tool that
 * matched nothing and looked right in the list: pi asks about MCP tools as surface "mcp" with the full tool id as the pattern, so
 * a surface shaped like a tool id (it has `__` or a colon) can never be asked on its own and is refused with the spelling that
 * would grant it. A bare word is NOT judged: pi also asks about tools and skills by their own names (a path-less ask collapses to
 * the tool's name), so a bare word may be a real surface even when no known tool has it. A file-path surface is not judged here
 * either: it has its own refusal (cappedReason).
 */
export function surfaceProblem(surface: string): string | undefined {
  const s = surface.trim();
  if (GRANT_SURFACES.includes(s) || isCappedSurface(s)) {
    return undefined;
  }
  if (!s.startsWith("mcp__") && !s.includes("__") && !s.includes(":")) {
    return undefined;
  }
  let id = s.replace(/:/g, "__");
  if (!id.startsWith("mcp__")) {
    id = `mcp__${id}`;
  }
  id = id.replace(/-/g, "_");
  const parts = id.split("__").filter((p) => p !== "");
  const hint = parts.length >= 3 ? parts.join("__") : `${parts[0] ?? "mcp"}__${parts[1] ?? "*"}__*`;
  return `"${s}" is not a surface on its own - pi asks about MCP tools as surface "mcp" with the full tool id as the pattern - so nothing was granted; /permissions add mcp "${hint}" would grant it`;
}

/**
 * Why a hand-written `mcp` grant would never match, or undefined when it can (ticket 356). pi asks about an MCP tool as the
 * single pattern `mcp__<server>__<tool>` (its full tool name, `-` in the server name turned into `_`), and the grants link is
 * handed only that pattern; pi's config rules also match spellings such as `github:*` or `github_get_*`, but a grant does not.
 */
export function mcpPatternHint(surface: string, pattern: string): string | undefined {
  const p = pattern.trim();
  if (surface.trim() !== "mcp" || p === "*" || p.startsWith("mcp__") || p.startsWith("mcp_*") || p.startsWith("mcp*")) {
    return undefined;
  }
  const colon = /^([A-Za-z0-9_-]+):(.*)$/.exec(p);
  const guess = colon ? `mcp__${(colon[1] as string).replace(/-/g, "_")}__${colon[2] || "*"}` : undefined;
  return `pi asks about MCP tools by their full name, mcp__<server>__<tool>, so "${p}" will never match one${guess ? ` - did you mean "${guess}"?` : ""}`;
}

/** The grant pi would record for an ask, as the link reported it, waiting for the dialog that follows. */
export interface Suggestion {
  grants: GrantSpec[];
  /** The command or target the ask is about; the dialog's title names it. */
  value?: string;
  at: number;
  /** Why the ask is an ask (ticket 213): a rule the user wrote, or the catch-all; absent when the link could not tell. */
  rule?: AskRule;
}

/** A suggestion older than this does not belong to the dialog that just arrived. */
export const SUGGESTION_TTL_MS = 60_000;

/** Whether an ask's value is a bare file path (not a command): what a grant is judged against once the user has narrowed it. */
export function isPathLike(value: string | undefined): value is string {
  return value !== undefined && /^(\/|~\/)/.test(value) && !/[\n]/.test(value);
}

/**
 * A pi `select` dialog carrying the grant it could record, as `toriel: { grants }`, when
 * the remembered suggestion is fresh and the dialog's title names the same value (pi wraps
 * long commands across lines, so whitespace is ignored). Anything else comes back as it was:
 * no extra rows are offered rather than guessing.
 */
export function withSuggestion(dialog: Record<string, unknown>, suggestion: Suggestion | undefined, now: number): Record<string, unknown> {
  if (!suggestion || suggestion.grants.length === 0 || !suggestion.value || dialog.method !== "select" || now - suggestion.at > SUGGESTION_TTL_MS) {
    return dialog;
  }
  const squash = (t: string) => t.replace(/\s+/g, "");
  if (typeof dialog.title !== "string" || !squash(dialog.title).includes(squash(suggestion.value))) {
    return dialog;
  }
  return { ...dialog, toriel: { grants: suggestion.grants, ...(isPathLike(suggestion.value) ? { value: suggestion.value } : {}) } };
}

/** The reason for the ask that a dialog is about, from the remembered suggestion: fresh, and the title names the same value. Undefined when it does not belong to this dialog or was not reported. */
export function ruleFor(dialog: Record<string, unknown>, suggestion: Suggestion | undefined, now: number): AskRule | undefined {
  if (!suggestion?.rule || !suggestion.value || dialog.method !== "select" || now - suggestion.at > SUGGESTION_TTL_MS) {
    return undefined;
  }
  const squash = (t: string) => t.replace(/\s+/g, "");
  return typeof dialog.title === "string" && squash(dialog.title).includes(squash(suggestion.value)) ? suggestion.rule : undefined;
}

export class GrantStore {
  private readonly file: string;
  private readonly now: () => number;
  private readonly limits: GrantLimits;
  private readonly grants = new Map<number, Grant>();
  /** Ids read from the file and not yet restored. */
  private readonly dormant = new Set<number>();
  private readonly presets = new Map<string, SessionPreset>();
  /** Sessions whose preset grants apply now. In memory only: after a daemon restart a bound session's preset grants are off until `restore`, like its own saved grants. */
  private readonly presetOn = new Set<string>();
  /** Where a preset's grants are read from (the daemon's PresetBook); none = presets grant nothing. */
  private presetSource: (name: string) => readonly PresetEntry[] | undefined = () => undefined;
  /** presetGrants' last answer per session, kept while the preset's list is the same object. */
  private readonly presetCache = new Map<string, { name: string | undefined; entries: readonly PresetEntry[]; grants: Grant[] }>();
  private nextId = 1;

  constructor(file: string, now: () => number = Date.now, limits: GrantLimits = DEFAULT_GRANT_LIMITS) {
    this.file = file;
    this.now = now;
    this.limits = limits;
  }

  /** Read the file; everything in it starts dormant, and what already expired is dropped. */
  load(): void {
    const data = readJsonOr<Partial<StoreFile>>(this.file, {});
    const now = this.now();
    this.nextId = typeof data.nextId === "number" && data.nextId >= 1 ? data.nextId : 1;
    for (const g of Array.isArray(data.grants) ? data.grants : []) {
      if (!isGrant(g) || (g.expiresAt !== null && g.expiresAt <= now)) {
        continue;
      }
      this.grants.set(g.id, g);
      this.dormant.add(g.id);
      this.nextId = Math.max(this.nextId, g.id + 1);
    }
    for (const [session, p] of Object.entries(data.presets && typeof data.presets === "object" ? data.presets : {})) {
      // a record from before (with a `loaded` list, or no name once its preset was deleted) keeps only a name it still has
      if (p && typeof p.name === "string" && p.name !== "") {
        this.presets.set(session, { name: p.name });
      }
    }
    this.save();
  }

  /** The preset a session is working with, if any (ticket 357). */
  preset(session: string): SessionPreset | undefined {
    const p = this.presets.get(session);
    return p ? { name: p.name } : undefined;
  }

  /** Read a preset's grants from here (the daemon's PresetBook). */
  setPresetSource(source: (name: string) => readonly PresetEntry[] | undefined): void {
    this.presetSource = source;
  }

  /** The session works on `name` from now on (it loaded it, or made it with /permissions new): its grants apply at once, the user asked. */
  presetSet(session: string, name: string): void {
    this.presets.set(session, { name });
    this.presetOn.add(session);
    this.save();
  }

  /** The session works on no preset any more (/permissions unload); its own grants stay. Returns the name it had. */
  presetCleared(session: string): string | undefined {
    const had = this.presets.get(session)?.name;
    this.presetOn.delete(session);
    this.presetCache.delete(session);
    if (this.presets.delete(session)) {
      this.save();
    }
    return had;
  }

  /** The grants a session has through its preset, whether they apply now or not (`presetIsOn`); id 0, marked with the preset. */
  presetGrants(session: string): Grant[] {
    const name = this.presets.get(session)?.name;
    const entries = name ? (this.presetSource(name) ?? []) : [];
    // every covered ask builds these (ticket 378): the source hands back the same list until the preset changes, so build once per list
    const cached = this.presetCache.get(session);
    if (cached && cached.entries === entries && cached.name === name) {
      return cached.grants;
    }
    const grants = entries.map((e) => ({ id: 0, session, surface: e.surface, pattern: e.pattern, createdAt: 0, expiresAt: null, source: "command" as const, ...(e.note ? { note: e.note } : {}), preset: name }));
    this.presetCache.set(session, { name, entries, grants });
    return grants;
  }

  /** The sessions working on a preset. */
  boundSessions(): string[] {
    return [...this.presets.keys()];
  }

  /** Do the session's preset grants apply now (it loaded or made the preset since the daemon started, or restored)? */
  presetIsOn(session: string): boolean {
    return this.presetOn.has(session);
  }

  /** What the session can do now: its own active grants, then its preset's while they apply. */
  effective(session: string): Grant[] {
    return [...this.active(session), ...(this.presetOn.has(session) ? this.presetGrants(session) : [])];
  }

  /** A preset was deleted: no session works on it any more. Returns the sessions that did. */
  presetGone(name: string): string[] {
    const had: string[] = [];
    for (const [session, p] of this.presets) {
      if (p.name !== name) {
        continue;
      }
      had.push(session);
      this.presets.delete(session);
      this.presetOn.delete(session);
      this.presetCache.delete(session);
    }
    if (had.length > 0) {
      this.save();
    }
    return had;
  }

  /** Live grants (expired ones are not listed), oldest first. */
  list(session?: string): Grant[] {
    const now = this.now();
    return [...this.grants.values()].filter((g) => (session === undefined || g.session === session) && !expired(g, now)).sort((a, b) => a.id - b.id);
  }

  get(id: number): Grant | undefined {
    const g = this.grants.get(id);
    return g && !expired(g, this.now()) ? g : undefined;
  }

  isDormant(id: number): boolean {
    return this.dormant.has(id);
  }

  /** Active (not dormant) live grants of a session. */
  active(session: string): Grant[] {
    return this.list(session).filter((g) => !this.dormant.has(g.id));
  }

  /** How many grants of a session wait for `restore`: its own read from the file, and its preset's while they are off. */
  dormantCount(session: string): number {
    return this.list(session).filter((g) => this.dormant.has(g.id)).length + (this.presetOn.has(session) ? 0 : this.presetGrants(session).length);
  }

  /** Turn on a session's saved grants and its preset's; returns what came on, so the user sees it (a planted line included). */
  restore(session: string): Grant[] {
    const on: Grant[] = [];
    for (const g of this.list(session)) {
      if (this.dormant.delete(g.id)) {
        on.push(g);
      }
    }
    if (this.presets.has(session) && !this.presetOn.has(session)) {
      this.presetOn.add(session);
      on.push(...this.presetGrants(session));
    }
    return on;
  }

  /**
   * Make a grant (active at once). The same surface and pattern in a session is updated, not duplicated.
   * A file-path surface is refused unless `fromPrompt`: the caller has checked that the user is answering a file-path
   * prompt the daemon is holding (see `handlePermissionAdd`), which is the only way such a grant comes about.
   */
  add(spec: NewGrant, fromPrompt = false): Grant {
    const surface = spec.surface.trim();
    const pattern = spec.pattern.trim();
    if (!surface || !pattern) {
      throw new Error("a grant needs a surface (bash, mcp, tool, skill) and a pattern");
    }
    const capped = cappedReason(surface);
    if (capped && !(fromPrompt && spec.source === "dialog")) {
      throw new Error(capped);
    }
    const now = this.now();
    const expiresAt = spec.expiresIn === undefined || spec.expiresIn === null ? null : now + spec.expiresIn;
    const same = this.list(spec.session).find((g) => g.surface === surface && g.pattern === pattern);
    if (same) {
      same.expiresAt = expiresAt;
      same.source = spec.source ?? same.source;
      if (spec.note !== undefined) {
        same.note = spec.note;
      }
      this.dormant.delete(same.id);
      this.save();
      return same;
    }
    if (this.list(spec.session).length >= this.limits.perSession) {
      throw new Error(`this session already has ${this.limits.perSession} permission grants; revoke some first (/permissions)`);
    }
    const grant: Grant = { id: this.nextId++, session: spec.session, surface, pattern, createdAt: now, expiresAt, source: spec.source ?? "command" };
    if (spec.note) {
      grant.note = spec.note;
    }
    this.grants.set(grant.id, grant);
    this.save();
    return grant;
  }

  /**
   * Give `to` its own copy of what `from` is allowed right now (a /fork copy has a new session id and would
   * otherwise ask for everything again). Saved-but-not-restored grants stay behind, expiry times are kept
   * as they are, and a copy that would pass the per-session limit stops there. Returns the copies.
   */
  copySession(from: string, to: string): Grant[] {
    const copies: Grant[] = [];
    for (const g of this.active(from)) {
      if (this.list(to).length >= this.limits.perSession) {
        break;
      }
      const copy: Grant = { ...g, id: this.nextId++, session: to, createdAt: this.now() };
      this.grants.set(copy.id, copy);
      copies.push(copy);
    }
    const preset = this.copyPreset(from, to, false);
    if (copies.length > 0 || preset) {
      this.save();
    }
    return copies;
  }

  /**
   * Put `to` on the preset `from` works on (a /fork copy: ticket 399, every fork, with or without --keep-permissions): its "save to"
   * answers go into that preset (ticket 357) and its preset grants apply if the original's do. The session's own grants are not
   * touched. Returns whether there was a preset to copy.
   */
  copyPreset(from: string, to: string, save = true): boolean {
    const preset = this.presets.get(from);
    if (!preset) {
      return false;
    }
    this.presets.set(to, { name: preset.name });
    if (this.presetOn.has(from)) {
      this.presetOn.add(to);
    }
    if (save) {
      this.save();
    }
    return true;
  }

  revoke(id: number): Grant | undefined {
    const g = this.grants.get(id);
    if (!g) {
      return undefined;
    }
    this.grants.delete(id);
    this.dormant.delete(id);
    this.save();
    return g;
  }

  /** Remove every grant of a session (the session was deleted, or the user asked). */
  removeSession(session: string): Grant[] {
    const gone = [...this.grants.values()].filter((g) => g.session === session);
    for (const g of gone) {
      this.grants.delete(g.id);
      this.dormant.delete(g.id);
    }
    this.presetOn.delete(session);
    if (this.presets.delete(session) || gone.length > 0) {
      this.save();
    }
    return gone;
  }

  /**
   * The active grants that together cover every pair in `asked`, or undefined when any
   * pair is uncovered. A grant covers a pair when the surfaces are equal and the ask's
   * pattern, treated as literal text, matches the grant's pattern as a glob (`*` = any
   * run of characters including `/`, `?` = one character); so a wider grant such as
   * `projects/code/*` covers narrower asks like `projects/code/tests/*`. An empty ask is
   * never covered, and neither is a capped surface unless `withPaths`: only the daemon answering a file-path
   * prompt itself asks that way (pi would downgrade a link's allow there, so the link never does).
   */
  covers(session: string, asked: readonly GrantSpec[], withPaths = false, value?: string): Grant[] | undefined {
    if (asked.length === 0) {
      return undefined;
    }
    const live = this.effective(session);
    const used: Grant[] = [];
    for (const a of asked) {
      if (isCappedSurface(a.surface) && !withPaths) {
        return undefined;
      }
      // a file-path grant counts only when it came from a prompt answer, whatever else a store file might hold - or from the session's
      // preset (ticket 400): the daemon's book holds it, written only by user commands, and a preset's entry came from a prompt answer's
      // save or from the preset file itself, trusted configuration whose obviously wide entries are named on load
      // a grant the user narrowed (`/etc/passwd` where pi suggested `/etc/*`) is not wider than the suggestion but covers the path itself
      const hit = live.find(
        (g) => g.surface === a.surface && (g.source === "dialog" || g.preset !== undefined || !isCappedSurface(g.surface)) && (coversPattern(g.pattern, a.pattern) || (withPaths && isCappedSurface(g.surface) && isPathLike(value) && coversPattern(g.pattern, value))),
      );
      if (!hit) {
        return undefined;
      }
      used.push(hit);
    }
    return used;
  }

  /** Drop grants whose time is up; returns them so the caller can say so. */
  sweep(): Grant[] {
    const now = this.now();
    const gone = [...this.grants.values()].filter((g) => expired(g, now));
    for (const g of gone) {
      this.grants.delete(g.id);
      this.dormant.delete(g.id);
    }
    if (gone.length > 0) {
      this.save();
    }
    return gone;
  }

  /** Soonest expiry among a session's active timed grants (the status marker). */
  soonestExpiry(session: string): number | undefined {
    const times = this.active(session).flatMap((g) => (g.expiresAt === null ? [] : [g.expiresAt]));
    return times.length > 0 ? Math.min(...times) : undefined;
  }

  private save(): void {
    const data: StoreFile = { version: 1, nextId: this.nextId, grants: [...this.grants.values()].sort((a, b) => a.id - b.id), ...(this.presets.size > 0 ? { presets: Object.fromEntries(this.presets) } : {}) };
    writeJsonAtomic(this.file, data, 0o600);
  }
}

/**
 * The ask pattern as literal text against the grant pattern as a glob: `*` matches any
 * run of characters (including `/`), `?` matches any single character, everything else
 * matches literally, and the match must span the whole ask. A `*` or `?` in the ask is
 * an ordinary character, not a wildcard.
 */
/** Whether `grant`, as a glob (`*` any run of characters, `?` one), matches the literal text `ask` in full. */
export function coversPattern(grant: string, ask: string): boolean {
  const escaped = [...grant]
    .map((c) => {
      if (c === "*") {
        return "[\\s\\S]*";
      }
      if (c === "?") {
        return "[\\s\\S]";
      }
      return c.replace(/[.*+?^${}()|[\]\\]/, "\\$&");
    })
    .join("");
  return new RegExp(`^${escaped}$`).test(ask);
}

function expired(g: Grant, now: number): boolean {
  return g.expiresAt !== null && g.expiresAt <= now;
}

function isGrant(v: unknown): v is Grant {
  const g = v as Partial<Grant> | null;
  return (
    typeof g === "object" &&
    g !== null &&
    typeof g.id === "number" &&
    typeof g.session === "string" &&
    typeof g.surface === "string" &&
    typeof g.pattern === "string" &&
    typeof g.createdAt === "number" &&
    (g.expiresAt === null || typeof g.expiresAt === "number") &&
    (g.source === "dialog" || g.source === "command" || g.source === "spawn") &&
    (!isCappedSurface(g.surface) || g.source === "dialog") // a file-path grant exists only as the answer to a prompt
  );
}
