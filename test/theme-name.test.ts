import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { DEFAULT_THEME_NAME, loadTheme, readTheme, themeFile, themeName } from "../src/theme-name.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-theme-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
fs.mkdirSync(path.join(root, "themes"));

const shipped = fs.readFileSync(themeFile(path.join(import.meta.dirname, "..", "pi"), DEFAULT_THEME_NAME), "utf8");
const put = (name: string, text: string): void => fs.writeFileSync(themeFile(root, name), text);
put(DEFAULT_THEME_NAME, shipped);
put("custom", shipped);
put("malformed", "{ broken");
put("incomplete", '{"vars":{"green":"#000000"},"colors":{},"export":{"pageBg":"#000000"}}');

/** A settings file naming `theme`, or naming none. */
const settings = (theme?: string): string => {
  const file = path.join(root, `settings-${fs.readdirSync(root).length}.json`);
  fs.writeFileSync(file, JSON.stringify(theme === undefined ? {} : { theme }));
  return file;
};

describe("the theme setting", () => {
  it("means the shipped theme when unset or blank, and is trimmed otherwise", () => {
    assert.equal(themeName(settings()), DEFAULT_THEME_NAME);
    assert.equal(themeName(settings("   ")), DEFAULT_THEME_NAME);
    assert.equal(themeName(settings(" custom ")), "custom");
  });

  it("names a file in themes/", () => {
    assert.equal(themeFile("/r", "night"), path.join("/r", "themes", "night.json"));
  });

  it("refuses a theme file that is not JSON or lacks what toriel draws with", () => {
    const malformed = readTheme(root, "malformed");
    assert.ok(!malformed.ok);
    assert.match(malformed.problem, /malformed\.json/);
    const incomplete = readTheme(root, "incomplete");
    assert.ok(!incomplete.ok);
    assert.match(incomplete.problem, /vars\.base3.*colors\.accent/);
  });

  it("refuses a theme that lacks a color only pi draws with, or misspells one", () => {
    const copy = (name: string, mdHeading: string | undefined): void => {
      const theme = JSON.parse(shipped);
      theme.colors.mdHeading = mdHeading;
      put(name, JSON.stringify(theme));
    };
    copy("no-heading", undefined);
    copy("typo", "yelow");
    for (const name of ["no-heading", "typo"]) {
      const check = readTheme(root, name);
      assert.ok(!check.ok);
      assert.match(check.problem, /colors\.mdHeading/);
    }
    assert.ok(readTheme(root, "custom").ok);
  });

  it("refuses a colors key pi does not know", () => {
    const theme = JSON.parse(shipped);
    theme.colors.mdHeadng = theme.colors.mdHeading;
    put("unknown-token", JSON.stringify(theme));
    const check = readTheme(root, "unknown-token");
    assert.ok(!check.ok);
    assert.match(check.problem, /colors\.mdHeadng/);
  });

  it("accepts every color form pi resolves, and refuses a var cycle", () => {
    const theme = JSON.parse(shipped);
    Object.assign(theme.vars, { alias: "chained", chained: "#abc", loop: "back", back: "loop" });
    Object.assign(theme.colors, { mdHeading: 12, mdLink: "", mdCode: "alias", mdQuote: "oklch(50% 0.1 200)", mdHr: "okhsl(200 50% 50%)" });
    put("forms", JSON.stringify(theme));
    assert.ok(readTheme(root, "forms").ok);
    theme.colors.mdHeading = "loop";
    put("cycle", JSON.stringify(theme));
    assert.ok(!readTheme(root, "cycle").ok);
  });

  it("refuses the names pi keeps for its own themes, even with a file there", () => {
    put("dark", shipped);
    const dark = readTheme(root, "dark");
    assert.ok(!dark.ok);
    assert.match(dark.problem, /reserves/);
  });

  it("loads a usable custom theme under its own name", () => {
    const loaded = loadTheme(root, settings("custom"));
    assert.equal(loaded.name, "custom");
    assert.equal(loaded.problem, undefined);
  });

  it("falls back to the shipped theme and says why when the named one cannot be used", () => {
    for (const name of ["missing", "malformed", "incomplete"]) {
      const loaded = loadTheme(root, settings(name));
      assert.equal(loaded.name, DEFAULT_THEME_NAME);
      assert.match(loaded.problem ?? "", new RegExp(`"${name}".*drawing with ${DEFAULT_THEME_NAME}`));
    }
  });
});
