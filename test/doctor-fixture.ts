// A complete, healthy toriel setup under a temporary HOME, for the doctor tests; `over` breaks pieces of it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DoctorOptions } from "../src/doctor.ts";
import { BUNDLED_PACKAGES } from "../src/bundled-packages.ts";
import { RESOURCES } from "../src/resources.ts";
import { renderSettings } from "../src/settings-file.ts";

export const GRANTS_RULE = "~/.local/share/toriel/permissions.json";
export const PRESETS_RULE = "~/.config/toriel/permission-presets.yaml";
/** Covers each setup's own settings file (it lives in the setup's directory, not under the shared temp home). */
export const SETTINGS_RULE = "*toriel-settings.yaml";
export const CHECKS_RULE = "~/.config/toriel/checks.yaml";
export const GOOD_CONFIG = { authorizerChain: ["toriel-grants"], permission: { "*": "ask", path: { "*": "ask", [GRANTS_RULE]: "ask" } } };

const mk = (p: string) => fs.mkdirSync(p, { recursive: true });

/** Point HOME at a fresh temp directory (the grants-file rule is written with ~); `done()` puts everything back. */
export function tempHome(): { home: string; done(): void } {
  const saved = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-doctor-"));
  process.env.HOME = home;
  return {
    home,
    done: () => {
      process.env.HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

export interface Over {
  config?: unknown;
  settings?: string;
  /** No toriel settings file at all (the default is the commented defaults file, a healthy setup). */
  noSettings?: boolean;
  noPackage?: boolean;
  noPiDir?: boolean;
  stale?: boolean;
  noResources?: boolean;
  noCli?: boolean;
  noInhibit?: boolean;
  /** Leave `ss` off the fixture's PATH (ticket 375). */
  noSs?: boolean;
  /** The git MCP server in mcp.yaml: "direct" (default, healthy), another exposure, or "none" for no mcp.yaml at all. */
  gitMcp?: string;
  /** Leave pi-web-access out of toriel's bundled packages (and out of pi's own). */
  noWeb?: boolean;
  /** Leave every bundled package out of toriel's node_modules (an install that did not run). */
  noBundled?: boolean;
  /** Leave the bundled MCP servers (toriel-git-mcp, toriel-claude-mcp) out of toriel's node_modules, as an install from before ticket 294 would. */
  noBundledServers?: boolean;
  /** What the git entry runs: the bundled copy (default), or this script path (a clone the user keeps). */
  gitScript?: string;
  /** Extra arguments after the git entry's script (`--repository x`). */
  gitArgs?: string[];
  /** Add the web package to pi's own packages, as a user who installed it themselves has. */
  userWeb?: boolean;
  /** Same for the gdb and binaryninja servers (the debug and re-* agents). */
  gdbMcp?: string;
  bnMcp?: string;
  /** Extra servers for mcp.yaml (name -> entry), or raw text to append (a broken entry). */
  mcpExtra?: Record<string, unknown>;
  /** What pi's own mcp.json holds (the file toriel no longer reads: the doctor offers to move it). */
  piMcpJson?: unknown;
}

export function setup(home: string, over: Over = {}) {
  const base = fs.mkdtempSync(path.join(home, "s-"));
  const agentDir = path.join(base, "agent");
  const mcpFile = path.join(base, "mcp.yaml");
  if (!over.noPiDir) {
    mk(path.join(agentDir, "extensions", "pi-permission-system"));
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [...(over.noPackage ? [] : ["npm:@gotgenes/pi-permission-system"]), ...(over.userWeb ? ["npm:pi-web-access"] : [])] }));
    if (!over.noPackage) {
      fs.writeFileSync(path.join(agentDir, "extensions", "pi-permission-system", "config.json"), typeof over.config === "string" ? over.config : JSON.stringify(over.config ?? GOOD_CONFIG));
    }
  }
  if (over.stale) {
    mk(path.join(agentDir, "extensions"));
    fs.symlinkSync("/nowhere", path.join(agentDir, "extensions", "toriel-agents.ts"));
  }
  // the packages toriel carries: a directory each in a stand-in node_modules; the MCP servers have their entry point too
  const bundledRoot = path.join(base, "bundled");
  mk(bundledRoot);
  const serverScript = (pkg: string) => path.join(bundledRoot, pkg, "dist", "index.js");
  if (!over.noBundledServers) {
    for (const pkg of ["toriel-git-mcp", "toriel-claude-mcp"]) {
      mk(path.dirname(serverScript(pkg)));
      fs.writeFileSync(serverScript(pkg), "");
    }
  }
  if (over.gitMcp !== "none" && !over.noPiDir) {
    mk(agentDir);
    const server = (exposure: string | undefined, args: string[] = ["x"]) => ({ command: "node", args, ...(exposure === "default" ? {} : { exposure: exposure ?? "direct" }) });
    const mcpServers: Record<string, unknown> = { git: server(over.gitMcp, [over.gitScript ?? serverScript("toriel-git-mcp"), ...(over.gitArgs ?? [])]) };
    for (const [name, exposure] of [["gdb", over.gdbMcp], ["binaryninja", over.bnMcp]] as const) {
      if (exposure !== "none") {
        mcpServers[name] = server(exposure);
      }
    }
    Object.assign(mcpServers, over.mcpExtra ?? {});
    fs.writeFileSync(mcpFile, JSON.stringify({ servers: mcpServers }));
  }
  if (over.piMcpJson !== undefined && !over.noPiDir) {
    mk(agentDir);
    fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify(over.piMcpJson));
  }
  for (const pkg of BUNDLED_PACKAGES) {
    if (!over.noBundled && !(over.noWeb && pkg.name === "pi-web-access")) {
      mk(path.join(bundledRoot, pkg.name));
    }
  }
  const root = path.join(base, "pi");
  if (!over.noResources) {
    for (const r of RESOURCES) {
      mk(path.dirname(path.join(root, r.path)));
      fs.writeFileSync(path.join(root, r.path), "");
    }
  }
  const bin = path.join(base, "bin");
  mk(bin);
  if (!over.noInhibit) {
    fs.writeFileSync(path.join(bin, "systemd-inhibit"), "#!/bin/sh\n", { mode: 0o755 });
  }
  if (!over.noSs) {
    fs.writeFileSync(path.join(bin, "ss"), "#!/bin/sh\n", { mode: 0o755 });
  }
  const piCli = path.join(base, "cli.js");
  if (!over.noCli) {
    fs.writeFileSync(piCli, "");
  }
  const settingsFile = path.join(base, "toriel-settings.yaml");
  if (over.settings !== undefined) {
    fs.writeFileSync(settingsFile, over.settings);
  } else if (!over.noSettings) {
    fs.writeFileSync(settingsFile, renderSettings());
  }
  const grantsFile = path.join(home, ".local", "share", "toriel", "permissions.json");
  // the presets file is audited even when it does not exist (it is a stored yes the moment one is planted); keep it under the temp home
  const presetsFile = path.join(home, ".config", "toriel", "permission-presets.yaml");
  // checks.yaml likewise (ticket 314): audited for its path rule whether or not it exists
  const checksFile = path.join(home, ".config", "toriel", "checks.yaml");
  const opts: DoctorOptions = { agentDir, mcpFile, root, bundledRoot, grantsFile, presetsFile, settingsFile, checksFile, piCli, pathDirs: [bin], platform: "linux", startup: [], probeLitellm: () => "not asked in this test", env: {} };
  return { agentDir, mcpFile, opts, config: path.join(agentDir, "extensions", "pi-permission-system", "config.json"), grantsFile, presetsFile };
}
