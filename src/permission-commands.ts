// The controller side of /permissions (docs/permissions.md): list, add, revoke and restore the
// permission grants the daemon keeps, and save or load them as presets (ticket 357). The daemon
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
  { value: "save", description: "keep this session's grants as a preset: save [NAME] (no NAME: the current preset)" },
  { value: "load", description: "grant a preset to this session: load [NAME] (no NAME: pick from a list)" },
  { value: "presets", description: "list the permission presets" },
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

const USAGE = "/permissions [list | add <surface> <pattern> [--for 1h] | revoke [id|pattern] | restore | save [NAME] [--force] | load [NAME] [--for 1h] | presets | preset delete NAME]";

/** The presets, the session's current one first. */
function ordered(choices: PresetChoices): PresetView[] {
  return [...choices.presets].sort((a, b) => Number(b.name === choices.current) - Number(a.name === choices.current) || a.name.localeCompare(b.name));
}

/**
 * Tab completion: the action word, then the surface after `add`, a preset name after `load`, `save` and `preset delete`, and a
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
  if (action === "save" && (words.length === 2 || (words.length === 3 && words[1] === "--force"))) {
    // the dropdown itself says what a save will do
    const lead = words.length === 3 ? "save --force " : "save ";
    return named(lead, (p) => (p.name === presets?.current ? "(current: adds this session's new grants)" : `(exists: replaces it, needs --force) ${presetSummary(p.grants, 40)}`));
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
    await revokeGrant(h, rest.join(" "), call.opts.all === true, session);
  } else if (action === "restore") {
    await restoreGrants(h, session);
  } else if (action === "save") {
    await savePreset(h, rest[0], call.opts.force === true, session);
  } else if (action === "load") {
    await loadPreset(h, rest[0], call.opts.for as string | undefined, session);
  } else if (action === "presets") {
    await showPresets(h, session);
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
  try {
    const r = (await h.request({ type: "permission_add", session, surface, pattern, for: call.opts.session === true ? "session" : forText, note: call.opts.note as string | undefined, source: "command" })) as { echo: string };
    h.notify(r.echo);
  } catch (err) {
    h.notify(`/permissions add: ${errText(err)}`);
  }
}

async function revokeGrant(h: Host, ref: string, all: boolean, session: number | undefined): Promise<void> {
  if (!ref && !all) {
    await pickGrant(h, session);
    return;
  }
  try {
    const r = (await h.request({ type: "permission_revoke", ref: ref || undefined, all, session })) as { grants: GrantView[]; count: number };
    h.notify(r.count === 0 ? "no grants to revoke" : r.count === 1 ? `revoked ${grantLabel(r.grants[0] as GrantView)}` : `revoked ${r.count} grants`);
  } catch (err) {
    h.notify(`/permissions revoke: ${errText(err)}`);
  }
}

/** With no grant named: a dropdown of the grants in scope; picking one revokes it. */
async function pickGrant(h: Host, session: number | undefined): Promise<void> {
  try {
    const r = (await h.request({ type: "permission_list", session })) as { grants: GrantView[] };
    if (r.grants.length === 0) {
      h.notify("no permission grants to revoke");
      return;
    }
    const now = new Date();
    const byLabel = new Map(r.grants.map((g) => [grantChoice(g, now, session === undefined), g.id]));
    h.choicePanel.open("Revoke which permission grant?", [...byLabel.keys()], undefined, (choice) => {
      const id = byLabel.get(choice);
      if (id !== undefined) {
        void revokeGrant(h, String(id), false, session);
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
    const r = (await h.request({ type: "permission_restore", session })) as { count: number };
    h.notify(r.count === 0 ? "no saved grants to turn on in this session" : `turned on ${r.count} saved grant${r.count === 1 ? "" : "s"}`);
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
    lines.push("No presets yet. /permissions load NAME starts one in a session; approve what the agent asks for, then /permissions save.");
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

/** The notice after a save: what changed in the preset. */
export function savedText(r: { name: string; created: boolean; count: number; added: string[]; removed: string[]; skipped: string[] }): string {
  const skipped = r.skipped.length > 0 ? `; ${r.skipped.length} grant${r.skipped.length === 1 ? "" : "s"} not saved (file-path and unknown-surface grants go only through a prompt or by hand; see the grant list)` : "";
  if (r.created) {
    return `saved preset ${r.name}: ${r.count} grant${r.count === 1 ? "" : "s"}${skipped}`;
  }
  if (r.added.length === 0 && r.removed.length === 0) {
    return `${r.name}: no change${skipped}`;
  }
  const parts = [
    ...(r.added.length > 0 ? [`+${r.added.length} grant${r.added.length === 1 ? "" : "s"} (${r.added.join(", ")})`] : []),
    ...(r.removed.length > 0 ? [`-${r.removed.length} grant${r.removed.length === 1 ? "" : "s"} (${r.removed.join(", ")})`] : []),
  ];
  return `${r.name}: ${parts.join(", ")}${skipped}`;
}

async function savePreset(h: Host, name: string | undefined, force: boolean, session: number | undefined): Promise<void> {
  if (session === undefined) {
    h.notify("/permissions save: open the session first - a preset is saved from one session's grants");
    return;
  }
  try {
    const r = (await h.request({ type: "permission_preset", action: "save", session, name, force })) as Parameters<typeof savedText>[0];
    h.presetsChanged();
    h.notify(savedText(r));
  } catch (err) {
    h.notify(`/permissions save: ${errText(err)}`);
  }
}

/** The notice after a load: what it granted and what it did not. */
export function loadedText(r: { name: string; created: boolean; suggest?: string; added: string[]; skipped: string[]; denied?: string[]; wildcardWarning?: string }): string {
  if (r.created) {
    return `${r.name} is a new preset: what you approve here goes into it on /permissions save${r.suggest ? ` (did you mean ${r.suggest}?)` : ""}`;
  }
  const parts = [`loaded ${r.name}: ${r.added.length === 0 ? "nothing new" : `granted ${r.added.join(", ")}`}`];
  if (r.skipped.length > 0) {
    parts.push(`skipped ${r.skipped.join(", ")}`);
  }
  if (r.denied && r.denied.length > 0) {
    parts.push(`your pi permission rules deny ${r.denied.join(", ")}, so ${r.denied.length === 1 ? "that grant" : "those grants"} can never take effect`);
  }
  if (r.wildcardWarning) {
    parts.push(`WARNING: the preset grants ${r.wildcardWarning}, allowing everything on that surface: this grant came from the preset file, not a prompt answer`);
  }
  return parts.join("; ");
}

async function loadPreset(h: Host, name: string | undefined, forText: string | undefined, session: number | undefined): Promise<void> {
  if (session === undefined) {
    h.notify("/permissions load: open the session first - a preset is granted to one session");
    return;
  }
  if (!name) {
    await pickPreset(h, session, "Load which permission preset?", (picked) => loadPreset(h, picked, forText, session));
    return;
  }
  try {
    const r = (await h.request({ type: "permission_preset", action: "load", session, name, for: forText })) as Parameters<typeof loadedText>[0];
    h.presetsChanged();
    h.notify(loadedText(r), 10_000);
  } catch (err) {
    h.notify(`/permissions load: ${errText(err)}`);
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
    h.notify(`deleted preset ${r.name}${r.cleared > 0 ? ` (it was the current preset of ${r.cleared} session${r.cleared === 1 ? "" : "s"}, which now have none)` : ""}`);
  } catch (err) {
    h.notify(`/permissions preset delete: ${errText(err)}`);
  }
}

/** A pick list of the presets, the current one first, each with what it grants; picking one runs `then`. */
async function pickPreset(h: Host, session: number | undefined, title: string, then: (name: string) => Promise<void>): Promise<void> {
  try {
    const r = await listPresets(h, session);
    if (r.presets.length === 0) {
      h.notify(r.problem ? `/permissions: ${r.problem}` : "no permission presets yet - /permissions load NAME starts one");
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
