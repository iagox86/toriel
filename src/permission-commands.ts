// The controller side of /permissions (docs/permissions.md): list, add, revoke and restore the
// permission grants the daemon keeps, and the presets (tickets 357, 364-367): new, load, unload, list, delete. The daemon
// does the work and owns the grants and the preset file; these functions turn a parsed command
// into a request and its answer into a notice or panel. Shared by the session and switcher command tables.
import type { Choice, Invocation, PresetChoices } from "./cli.ts";
import type { Host } from "./host.ts";
import { grantChoice, grantLabel, grantListing } from "./permission-format.ts";
import { presetSummary } from "./permission-presets.ts";
import { GRANT_SURFACES } from "./permissions.ts";
import type { GrantView, PresetView } from "./shared.ts";
import { errText } from "./util.ts";

const ACTIONS = [
  { value: "list", description: "show the grants (the default)" },
  { value: "add", description: "allow something without asking: add <surface> <pattern> [--for 1h]" },
  { value: "revoke", description: "take a grant away (no argument: pick from a list)" },
  { value: "restore", description: "turn on the grants saved before the daemon restarted" },
  { value: "new", description: "make a preset from this session's lasting grants, and work on it: new NAME" },
  { value: "load", description: "work on a preset: its grants apply to this session, live: load [NAME] (no NAME: pick from a list)" },
  { value: "unload", description: "stop working on the session's preset: its grants no longer apply, the session's own stay" },
  { value: "presets", description: "list the permission presets; presets reload reads the file after an edit outside toriel" },
  { value: "preset", description: "preset delete NAME: delete a preset" },
];
/** What each grant surface is, for the completion menu; the set itself is GRANT_SURFACES in permissions.ts. */
const SURFACE_DESCRIPTIONS: Record<string, string> = {
  bash: "a shell command, as pi's prompt suggests it",
  mcp: "an MCP tool by its full name, e.g. mcp__github__* (pi asks as mcp__<server>__<tool>)",
  tool: "another tool",
  skill: "a skill",
};
const SURFACES = GRANT_SURFACES.map((value) => ({ value, description: SURFACE_DESCRIPTIONS[value] }));
const LIFETIMES = ["30m", "1h", "8h", "session"];

const USAGE = "/permissions [list | add <surface> <pattern> [--for 1h | --save] | revoke [id|pattern|glob] [--from-preset] | restore | new NAME | load [NAME] | unload | presets [reload] | preset delete NAME]";

/** The presets, the session's current one first. */
function ordered(choices: PresetChoices): PresetView[] {
  return [...choices.presets].sort((a, b) => Number(b.name === choices.current) - Number(a.name === choices.current) || a.name.localeCompare(b.name));
}

/**
 * Tab completion: the action word, then the surface after `add`, a preset name after `load` and `preset delete`, and a
 * `--for` lifetime. The value replaces the whole line after the command. `presets` is the preset list, fetched only for the
 * actions that take a name.
 */
export function permissionCompletions(typed: string, presets?: PresetChoices): Choice[] {
  const life = /^(.*--for[ =])(\S*)$/.exec(typed);
  if (life) {
    return LIFETIMES.filter((l) => l.startsWith((life[2] as string).toLowerCase())).map((l) => ({ value: `${life[1]}${l}` }));
  }
  const words = typed.trimStart().split(/\s+/);
  const action = (words[0] as string).toLowerCase();
  if (words.length === 1) {
    return ACTIONS.filter((a) => a.value.startsWith(action)).map((a) => ({ value: a.value, description: a.description }));
  }
  if (words.length === 2 && action === "add") {
    return SURFACES.filter((s) => s.value.startsWith((words[1] as string).toLowerCase())).map((s) => ({ value: `add ${s.value}`, description: s.description }));
  }
  const list = presets ? ordered(presets) : [];
  const prefix = (words[words.length - 1] as string).toLowerCase();
  const named = (lead: string, describe: (p: PresetView) => string): Choice[] =>
    list.filter((p) => p.name.toLowerCase().startsWith(prefix)).map((p) => ({ value: `${lead}${p.name}`, description: describe(p) }));
  if (words.length === 2 && action === "load") {
    return named("load ", (p) => `${p.name === presets?.current ? "(current) " : ""}${presetSummary(p.grants)}`);
  }
  if (action === "presets" && words.length === 2) {
    return "reload".startsWith(prefix) ? [{ value: "presets reload", description: "read the presets file again after an edit outside toriel" }] : [];
  }
  if (action === "preset") {
    if (words.length === 2) {
      return "delete".startsWith(prefix) ? [{ value: "preset delete ", description: "delete a preset" }] : [];
    }
    if (words.length === 3 && (words[1] as string).toLowerCase() === "delete") {
      return named("preset delete ", (p) => presetSummary(p.grants));
    }
  }
  return [];
}

/** `/permissions [action] ...` in the session with daemon number `session` (undefined in the switcher: all sessions). */
export async function runPermissions(h: Host, call: Invocation, session: number | undefined): Promise<void> {
  const action = (call.args[0] ?? "list").toLowerCase();
  const rest = call.args.slice(1);
  if (action === "list") {
    await showGrants(h, call.opts.all === true ? undefined : session);
  } else if (action === "add") {
    await addGrant(h, call, rest, session);
  } else if (action === "revoke" || action === "remove") {
    await revokeGrant(h, rest.join(" "), call.opts.all === true, session, call.opts.fromPreset === true);
  } else if (action === "restore") {
    await restoreGrants(h, session);
  } else if (action === "new") {
    await newPreset(h, rest[0], session);
  } else if (action === "load") {
    await loadPreset(h, rest[0], session);
  } else if (action === "unload") {
    await unloadPreset(h, rest[0], session);
  } else if (action === "presets") {
    if ((rest[0] ?? "").toLowerCase() === "reload") {
      await reloadPresets(h, session);
    } else {
      await showPresets(h, session);
    }
  } else if (action === "preset") {
    if ((rest[0] ?? "").toLowerCase() !== "delete") {
      h.notify(`/permissions preset: the action is delete, e.g. /permissions preset delete NAME. ${USAGE}`);
      return;
    }
    await deletePreset(h, rest[1], session);
  } else {
    h.notify(`/permissions: "${action}" is not an action. ${USAGE}`);
  }
}

async function showGrants(h: Host, session: number | undefined): Promise<void> {
  try {
    const r = (await h.request({ type: "permission_list", session })) as { grants: GrantView[] };
    if (r.grants.length === 0) {
      h.notify(session === undefined ? "no permission grants (in a session: /permissions add bash \"git status\" --for 1h; /permissions --help)" : "no permission grants in this session - /permissions add <surface> <pattern> [--for 1h] makes one, or pick \"allow for 1 hour\" in a permission prompt (/permissions --all lists every session's)");
      return;
    }
    h.infoPanel.show(grantListing(r.grants, new Date(), session === undefined));
    h.tui.requestRender();
  } catch (err) {
    h.notify(`/permissions: ${errText(err)}`);
  }
}

async function addGrant(h: Host, call: Invocation, rest: string[], session: number | undefined): Promise<void> {
  if (session === undefined) {
    h.notify("/permissions add: open the session first - a grant belongs to one session");
    return;
  }
  const [surface, ...words] = rest;
  const pattern = words.join(" ");
  if (!surface || !pattern) {
    h.notify(`/permissions add needs a surface and a pattern, e.g. /permissions add bash "git status" --for 1h (surfaces: bash, mcp, tool, skill)`);
    return;
  }
  const forText = call.opts.for as string | undefined;
  if (forText !== undefined && call.opts.session === true) {
    h.notify("/permissions add: use --for <time> or --session, not both");
    return;
  }
  const save = call.opts.save === true;
  if (save && forText !== undefined) {
    h.notify("/permissions add: --save keeps the grant in the preset until revoked, so it takes no --for");
    return;
  }
  try {
    // --save: the session's current preset, which the daemon checks is still current (the status line shows it)
    const preset = save ? await currentPreset(h, session) : undefined;
    if (save && preset === undefined) {
      h.notify("/permissions add --save: this session works on no preset - /permissions new NAME or /permissions load NAME first");
      return;
    }
    const r = (await h.request({ type: "permission_add", session, surface, pattern, for: call.opts.session === true ? "session" : forText, note: call.opts.note as string | undefined, source: "command", ...(preset ? { preset } : {}) })) as { echo: string };
    h.notify(r.echo);
  } catch (err) {
    h.notify(`/permissions add: ${errText(err)}`);
  }
}

/** The session's current preset, if any (the daemon's preset list says it). */
async function currentPreset(h: Host, session: number): Promise<string | undefined> {
  return (await listPresets(h, session)).current;
}

/** The notice after a revoke: what fell, and what left the preset with --from-preset. */
export function revokedText(r: { grants: GrantView[]; count: number; preset?: string; presetRemoved?: string[]; presetKept?: string[] }): string {
  const what = r.count === 0 ? "revoked none of the session's own grants" : r.count === 1 ? `revoked ${grantLabel(r.grants[0] as GrantView)}` : `revoked ${r.count} grants (${r.grants.map((g) => grantLabel(g)).join(", ")})`;
  if (r.preset === undefined) {
    const kept = r.presetKept ?? [];
    return kept.length === 0 ? what : `${what}; the preset's ${kept.join(", ")} stay${kept.length === 1 ? "s" : ""} (--from-preset takes ${kept.length === 1 ? "it" : "them"} out of the preset, /permissions unload drops the preset)`;
  }
  const removed = r.presetRemoved ?? [];
  return `${what}; ${removed.length === 0 ? `preset ${r.preset} did not hold ${r.count === 1 ? "it" : "them"}` : `removed from preset ${r.preset}: ${removed.join(", ")}`}`;
}

async function revokeGrant(h: Host, ref: string | undefined, all: boolean, session: number | undefined, fromPreset = false, pair?: { surface: string; pattern: string }): Promise<void> {
  if (!ref && !all && pair === undefined) {
    await pickGrant(h, session, fromPreset);
    return;
  }
  try {
    const r = (await h.request({ type: "permission_revoke", ref: ref || undefined, all, session, ...(fromPreset ? { fromPreset } : {}), ...(pair ? { pair } : {}) })) as Parameters<typeof revokedText>[0];
    if (fromPreset) {
      h.presetsChanged();
    }
    h.notify(revokedText(r));
  } catch (err) {
    h.notify(`/permissions revoke: ${errText(err)}`);
  }
}

/** With no grant named: a dropdown of the grants in scope; picking one revokes it. */
async function pickGrant(h: Host, session: number | undefined, fromPreset = false): Promise<void> {
  try {
    const r = (await h.request({ type: "permission_list", session })) as { grants: GrantView[] };
    // a preset grant has no id of its own (it is the preset's, and pickGrants refuses "#0"): in a session it is picked as an exact
    // `pair` (a preset pattern usually holds `*`, and a pattern ref would revoke every grant it covers), and the daemon answers
    // with the --from-preset or /permissions unload hint when that is what it needs; the switcher's every-session scope offers
    // only id grants, since --from-preset works in a session and an exact pair would be ambiguous across sessions
    const choices = r.grants.filter((g) => session !== undefined || g.preset === undefined);
    if (choices.length === 0) {
      h.notify(session === undefined && r.grants.length > 0 ? "only preset grants are listed here, and revoking one needs a session (/permissions revoke in a session; --from-preset takes it out of the preset)" : "no permission grants to revoke");
      return;
    }
    const now = new Date();
    const byLabel = new Map(choices.map((g): [string, { ref?: string; pair?: { surface: string; pattern: string } }] => [grantChoice(g, now, session === undefined), g.preset === undefined ? { ref: String(g.id) } : { pair: { surface: g.surface, pattern: g.pattern } }]));
    h.choicePanel.open("Revoke which permission grant?", [...byLabel.keys()], undefined, (choice) => {
      const pick = byLabel.get(choice);
      if (pick !== undefined) {
        void revokeGrant(h, pick.ref, false, session, fromPreset, pick.pair);
      }
    });
    h.tui.requestRender();
  } catch (err) {
    h.notify(`/permissions revoke: ${errText(err)}`);
  }
}

async function restoreGrants(h: Host, session: number | undefined): Promise<void> {
  if (session === undefined) {
    h.notify("/permissions restore: open the session first - saved grants are turned on per session");
    return;
  }
  try {
    const r = (await h.request({ type: "permission_restore", session })) as { count: number; grants: GrantView[] };
    if (r.count === 0) {
      h.notify("no saved grants to turn on in this session");
      return;
    }
    // restore is the user's yes to what was read from disk at the restart: show all of it, a line planted in the file included
    h.infoPanel.show([`Turned on ${r.count} saved grant${r.count === 1 ? "" : "s"}:`, "", ...r.grants.map((g) => `  ${grantLabel(g)}${g.note ? `  - ${g.note}` : ""}`), "", "Anything here you did not grant? /permissions revoke it (a preset's: --from-preset)."].join("\n"));
    h.tui.requestRender();
  } catch (err) {
    h.notify(`/permissions restore: ${errText(err)}`);
  }
}

interface PresetList {
  presets: PresetView[];
  current?: string;
  problem?: string;
  file: string;
}

async function listPresets(h: Host, session: number | undefined): Promise<PresetList> {
  return (await h.request({ type: "permission_preset", action: "list", session })) as PresetList;
}

/** The panel /permissions presets shows. */
export function presetListing(r: PresetList): string {
  const lines = [`Permission presets (${r.file})`, ""];
  if (r.problem) {
    lines.push(`problem: ${r.problem}`, "");
  }
  if (r.presets.length === 0) {
    lines.push("No presets yet. In a session, /permissions new NAME makes one from its lasting grants; then a prompt's \"save it to preset\" row adds to it.");
  }
  for (const p of r.presets) {
    lines.push(`${p.name}${p.name === r.current ? " (current)" : ""}`);
    for (const g of p.grants) {
      lines.push(`  ${g.surface} ${JSON.stringify(g.pattern)}${g.note ? `  - ${g.note}` : ""}`);
    }
    if (p.grants.length === 0) {
      lines.push("  (no grants)");
    }
  }
  return lines.join("\n");
}

async function showPresets(h: Host, session: number | undefined): Promise<void> {
  try {
    h.infoPanel.show(presetListing(await listPresets(h, session)));
    h.tui.requestRender();
  } catch (err) {
    h.notify(`/permissions presets: ${errText(err)}`);
  }
}

/** The notice after /permissions new: what went in, and what stayed out and why. */
export function newText(r: { name: string; kept: string[]; skipped: string[]; riskyPaths?: string[] }): string {
  const kept = r.kept.length === 0 ? "no grants yet" : `${r.kept.length} grant${r.kept.length === 1 ? "" : "s"} (${r.kept.join(", ")})`;
  const skipped = r.skipped.length > 0 ? `; kept as this session's own: ${r.skipped.join(", ")}` : "";
  const risky = r.riskyPaths && r.riskyPaths.length > 0 ? `; ${riskyWarning(r.riskyPaths, "in every session working on this preset")}` : "";
  return `made preset ${r.name} with ${kept}, and this session works on it: a prompt's "save it to preset ${r.name}" row adds to it, for every session on it${skipped}${risky}`;
}

async function newPreset(h: Host, name: string | undefined, session: number | undefined): Promise<void> {
  if (session === undefined) {
    h.notify("/permissions new: open the session first - a preset is made from one session's grants");
    return;
  }
  if (!name) {
    h.notify("/permissions new NAME: name the preset (letters, digits, - and _)");
    return;
  }
  try {
    const r = (await h.request({ type: "permission_preset", action: "new", session, name })) as Parameters<typeof newText>[0];
    h.presetsChanged();
    h.notify(newText(r), 10_000);
  } catch (err) {
    h.notify(`/permissions new: ${errText(err)}`);
  }
}

async function unloadPreset(h: Host, name: string | undefined, session: number | undefined): Promise<void> {
  if (session === undefined) {
    h.notify("/permissions unload: open the session first - a session works on a preset, the switcher does not");
    return;
  }
  try {
    const r = (await h.request({ type: "permission_preset", action: "unload", session, ...(name ? { name } : {}) })) as { name?: string; grants: number; lost: number };
    h.presetsChanged();
    h.notify(r.name ? `this session no longer works on preset ${r.name}: its ${r.lost} grant${r.lost === 1 ? "" : "s"} no longer apply here; the session's own ${r.grants} stay (the preset is unchanged)` : "this session works on no preset");
  } catch (err) {
    h.notify(`/permissions unload: ${errText(err)}`);
  }
}

/** The warning about a preset's obviously wide file-path entries, and who now has them (ticket 400). */
function riskyWarning(riskyPaths: string[], appliesTo: string): string {
  return `WARNING: the preset grants file access that is obviously wide: ${riskyPaths.join(", ")}; it applies with no prompt ${appliesTo}`;
}

/** The notice after a load: what it granted and what it did not. */
export function loadedText(r: { name: string; added: string[]; skipped: string[]; denied?: string[]; wildcardWarning?: string; riskyPaths?: string[] }): string {
  const parts = [`this session works on preset ${r.name}: ${r.added.length === 0 ? "it grants nothing yet" : `it grants ${r.added.join(", ")}`}`];
  if (r.skipped.length > 0) {
    parts.push(`skipped ${r.skipped.join(", ")}`);
  }
  if (r.denied && r.denied.length > 0) {
    parts.push(`your pi permission rules deny ${r.denied.join(", ")}, so ${r.denied.length === 1 ? "that grant" : "those grants"} can never take effect`);
  }
  if (r.wildcardWarning) {
    parts.push(`WARNING: the preset grants ${r.wildcardWarning}, allowing everything on that surface: this grant came from the preset file, not a prompt answer`);
  }
  if (r.riskyPaths && r.riskyPaths.length > 0) {
    parts.push(riskyWarning(r.riskyPaths, "in this session"));
  }
  return parts.join("; ");
}

async function loadPreset(h: Host, name: string | undefined, session: number | undefined): Promise<void> {
  if (session === undefined) {
    h.notify("/permissions load: open the session first - a preset is granted to one session");
    return;
  }
  if (!name) {
    await pickPreset(h, session, "Load which permission preset?", (picked) => loadPreset(h, picked, session));
    return;
  }
  try {
    const r = (await h.request({ type: "permission_preset", action: "load", session, name })) as Parameters<typeof loadedText>[0];
    h.presetsChanged();
    h.notify(loadedText(r), 10_000);
  } catch (err) {
    h.notify(`/permissions load: ${errText(err)}`);
  }
}

/** /permissions presets reload: read the file again after an edit outside toriel; every session on a preset has what it says now. */
async function reloadPresets(h: Host, session: number | undefined): Promise<void> {
  try {
    const r = (await h.request({ type: "permission_preset", action: "reload", session })) as { added: string[]; removed: string[]; problem?: string };
    h.presetsChanged();
    const lines = [
      ...(r.added.length > 0 ? ["Added (every session on these presets has them now):", ...r.added.map((l) => `  ${l}`)] : []),
      ...(r.removed.length > 0 ? ["Removed:", ...r.removed.map((l) => `  ${l}`)] : []),
      ...(r.problem ? [`Problem: ${r.problem}`] : []),
    ];
    if (lines.length === 0) {
      h.notify("presets reloaded: no change");
      return;
    }
    h.infoPanel.show(["Permission presets reloaded", "", ...lines].join("\n"));
    h.tui.requestRender();
  } catch (err) {
    h.notify(`/permissions presets reload: ${errText(err)}`);
  }
}

async function deletePreset(h: Host, name: string | undefined, session: number | undefined): Promise<void> {
  if (!name) {
    await pickPreset(h, session, "Delete which permission preset?", (picked) => deletePreset(h, picked, session));
    return;
  }
  try {
    const r = (await h.request({ type: "permission_preset", action: "delete", name, session })) as { name: string; cleared: number };
    h.presetsChanged();
    h.notify(`deleted preset ${r.name}${r.cleared > 0 ? ` (${r.cleared} session${r.cleared === 1 ? " worked" : "s worked"} on it and no longer ${r.cleared === 1 ? "has" : "have"} its grants)` : ""}`);
  } catch (err) {
    h.notify(`/permissions preset delete: ${errText(err)}`);
  }
}

/** A pick list of the presets, the current one first, each with what it grants; picking one runs `then`. */
async function pickPreset(h: Host, session: number | undefined, title: string, then: (name: string) => Promise<void>): Promise<void> {
  try {
    const r = await listPresets(h, session);
    if (r.presets.length === 0) {
      h.notify(r.problem ? `/permissions: ${r.problem}` : "no permission presets yet - /permissions new NAME makes one from this session's grants");
      return;
    }
    const byLabel = new Map(ordered(r).map((p) => [`${p.name}${p.name === r.current ? " (current)" : ""}  ${presetSummary(p.grants)}`, p.name]));
    h.choicePanel.open(title, [...byLabel.keys()], undefined, (choice) => {
      const name = byLabel.get(choice);
      if (name !== undefined) {
        void then(name);
      }
    });
    h.tui.requestRender();
  } catch (err) {
    h.notify(`/permissions: ${errText(err)}`);
  }
}
