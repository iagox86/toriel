// Which theme the controller draws with (ticket 413), and whether its file can be used. The name is a bare
// name, never a path. theme.ts draws from what loadTheme returns and pi-theme.ts hands the same name to pi's
// initTheme, so one setting moves both. Deliberately not part of theme.ts: the doctor has to ask about a
// theme file without loading the controller's colors.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseColor } from "@earendil-works/pi-tui";
import { loadSettings, settingsFile } from "./settings.ts";
import { errText } from "./util.ts";

/** The theme toriel ships, and draws with while the settings name none. */
export const DEFAULT_THEME_NAME = "solarized-dark";

/** pi answers these names with its own themes, so a file of that name would color only toriel's half of the screen. */
const RESERVED_NAMES: readonly string[] = ["system", "dark", "light"];

/** The `vars` theme.ts reads by name. docs/reference.md lists these for theme authors. */
const REQUIRED_VARS = ["base3", "green", "yellow", "orange", "red"] as const;
/** The `colors` tokens theme.ts reads. docs/reference.md lists these for theme authors. */
const REQUIRED_TOKENS = ["accent", "muted", "warning", "error", "success", "toolTitle", "text", "selectedBg"] as const;

export interface ThemeFile {
  vars: Record<string, string>;
  colors: Record<string, string>;
  export: { pageBg: string };
}

export type ThemeCheck = { ok: true; theme: ThemeFile } | { ok: false; problem: string };

export interface LoadedTheme {
  /** The theme actually loaded, which is the default when the named one could not be used. */
  name: string;
  theme: ThemeFile;
  /** Why the named theme is not the one loaded. */
  problem?: string;
}

/** The theme a `theme` setting value asks for: trimmed, or the shipped default when it is unset or blank. */
export function wantedTheme(value: string | undefined): string {
  return value?.trim() || DEFAULT_THEME_NAME;
}

/**
 * The theme the settings ask for. The settings file is a parameter, as it is in `loadSettings`, so a caller
 * holding one or a test can ask about a particular file; the default is the user's own.
 */
export function themeName(file: string = settingsFile()): string {
  return wantedTheme(loadSettings(file).settings.theme);
}

/** Where a named theme's file lives: `themes/<name>.json` under a pi/ resources directory. */
export function themeFile(root: string, name: string): string {
  return join(root, "themes", `${name}.json`);
}

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Whether pi can turn a `colors` entry into a color: its var refs followed as theme.js resolveVarRefs does,
 * and the end of the chain accepted by pi's own parseColor ("" is the terminal default).
 */
function piResolves(value: unknown, vars: Record<string, unknown>): boolean {
  const seen = new Set<string>();
  let v = value;
  while (typeof v === "string" && v !== "" && !v.startsWith("#") && !/^ok(lch|hsl)\(/i.test(v)) {
    if (seen.has(v) || !Object.hasOwn(vars, v)) {
      return false;
    }
    seen.add(v);
    v = vars[v];
  }
  if (v === "") {
    return true;
  }
  if (typeof v !== "string" && typeof v !== "number") {
    return false;
  }
  try {
    parseColor(v);
    return true;
  } catch {
    return false;
  }
}

/**
 * The `colors` keys of the shipped theme: pi throws on a token it draws with and the theme lacks. Read from
 * this checkout, not from the caller's root, so no other root can weaken the check.
 */
function shippedTokens(): string[] {
  const shipped = JSON.parse(readFileSync(themeFile(join(import.meta.dirname, "..", "pi"), DEFAULT_THEME_NAME), "utf8"));
  return Object.keys(shipped.colors);
}

/** What theme.ts or pi needs and `json` lacks or gets wrong; undefined when it has everything. */
function contractProblem(json: unknown): string | undefined {
  if (!isMapping(json) || !isMapping(json.vars) || !isMapping(json.colors) || !isMapping(json.export)) {
    return 'it needs "vars", "colors" and "export" objects';
  }
  const vars = json.vars;
  const colors = json.colors;
  const isColor = (ref: unknown): boolean => {
    if (typeof ref !== "string") {
      return false;
    }
    const value = Object.hasOwn(vars, ref) ? vars[ref] : ref;
    return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
  };
  const bad = [
    ...REQUIRED_VARS.filter((name) => !Object.hasOwn(vars, name) || !isColor(name)).map((name) => `vars.${name}`),
    ...REQUIRED_TOKENS.filter((name) => !isColor(colors[name])).map((name) => `colors.${name}`),
    ...(isColor(json.export.pageBg) ? [] : ["export.pageBg"]),
  ];
  if (bad.length > 0) {
    return `missing or not a #rrggbb color: ${bad.join(", ")}`;
  }
  const shipped = shippedTokens();
  const unknown = Object.keys(colors).filter((name) => !shipped.includes(name));
  if (unknown.length > 0) {
    return `colors has tokens pi does not know (a misspelling draws pi's own theme instead): ${unknown.map((name) => `colors.${name}`).join(", ")}`;
  }
  const unusable = shipped.filter((name) => !Object.hasOwn(colors, name) || !piResolves(colors[name], vars));
  return unusable.length > 0 ? `missing or not a color pi can resolve: ${unusable.map((name) => `colors.${name}`).join(", ")}` : undefined;
}

/** Read the theme `name` under `root` and check that theme.ts can draw with it. Never throws. */
export function readTheme(root: string, name: string): ThemeCheck {
  if (RESERVED_NAMES.includes(name)) {
    return { ok: false, problem: `theme "${name}": pi reserves that name for its own theme` };
  }
  const path = themeFile(root, name);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { ok: false, problem: `theme "${name}": cannot read ${path}: ${errText(err)}` };
  }
  let problem: string | undefined;
  try {
    problem = contractProblem(json);
  } catch (err) {
    problem = `cannot check it against the shipped theme: ${errText(err)}`;
  }
  return problem === undefined ? { ok: true, theme: json as ThemeFile } : { ok: false, problem: `theme "${name}" (${path}): ${problem}` };
}

/**
 * The theme to draw with: the one the settings ask for, or the shipped default with the reason why. Throws only
 * when the default itself cannot be used, which is a broken checkout that no setting can cause.
 */
export function loadTheme(root: string, settings: string = settingsFile()): LoadedTheme {
  let problem: string;
  try {
    const name = themeName(settings);
    const check = readTheme(root, name);
    if (check.ok) {
      return { name, theme: check.theme };
    }
    problem = check.problem;
  } catch (err) {
    problem = `theme: cannot read the settings: ${errText(err)}`;
  }
  const fallback = readTheme(root, DEFAULT_THEME_NAME);
  if (!fallback.ok) {
    throw new Error(fallback.problem);
  }
  return { name: DEFAULT_THEME_NAME, theme: fallback.theme, problem: `${problem}; drawing with ${DEFAULT_THEME_NAME}` };
}
