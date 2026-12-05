// Which agent profiles already cover an MCP request a plain session is asking about (ticket 396). The permission prompt for an MCP
// tool offers "restart this session as profile X" for each profile whose tool list covers it, most recently modified first: a profile
// is a deliberate grant (tools, model, scope, prompt), where "allow" hands the raw server to whatever session asked.
import { type AgentProfile, projectProfileWidens } from "./agents.ts";
import { coversPattern } from "./permissions.ts";
import type { CoveringProfile } from "./shared.ts";

/**
 * The profiles that cover every MCP tool the prompt asks about, newest first. `asked` is the prompt's grant list (an MCP ask is
 * surface "mcp" with the full tool id as the pattern); a prompt about anything else, or with an ask no profile covers, gives none.
 * A profile covers a tool when it can reach MCP at all (extensions on) and one of its tool entries matches the id as a glob, so
 * `mcp__ghidra__*` covers `mcp__ghidra__list_functions`. `modified` is a profile file's modification time in ms (0 when unknown).
 */
export function coveringProfiles(agents: readonly AgentProfile[], asked: ReadonlyArray<{ surface: string; pattern: string }>, modified: (file: string) => number): CoveringProfile[] {
  if (asked.length === 0 || !asked.every((a) => a.surface === "mcp")) {
    return [];
  }
  return agents
    // a project profile lives under the session's own write root, so an agent could plant one: never offer one that loosens its limits (ticket 376)
    .filter((p) => projectProfileWidens(p) === undefined)
    .filter((p) => p.extensions && p.tools !== undefined && asked.every((a) => p.tools?.some((t) => coversPattern(t, a.pattern))))
    .map((p) => ({ name: p.name, description: p.description, source: p.source, modified: modified(p.file) }))
    .sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
}

/** A session this big re-sends its whole history uncached when it restarts as another profile: the tokens above which the user is warned first. */
export const PROFILE_RESTART_WARN_TOKENS = 40_000;

/** The warning shown before a restart, or undefined for a small session. */
export function restartCostWarning(ctxTokens: number | undefined, profile: string): string | undefined {
  if (ctxTokens === undefined || ctxTokens < PROFILE_RESTART_WARN_TOKENS) {
    return undefined;
  }
  const k = Math.round(ctxTokens / 1000);
  return `this session holds about ${k}k tokens; restarting it as profile ${profile} sends them all again, uncached. Pick the row again to restart`;
}
