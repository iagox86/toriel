// `toriel doctor [--fix] [--yes]`: the setup report on the command line. It has to work when node
// or the dependencies are missing, so it imports only node modules and preflight.ts statically and
// loads doctor.ts (which needs the dependencies) once the preflight checks have passed.
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { DoctorOptions } from "./doctor.ts";
import { startupProblems } from "./preflight.ts";

export const DOCTOR_USAGE = `usage: toriel doctor [--fix] [--yes]

Checks what toriel needs and prints what is wrong, with the fix for each.
  --fix        apply the fixes that are safe to automate: edits to pi-permission-system's
               config.json, shown as a diff first, the original kept as config.json.bak-<time>
  -y, --yes    with --fix: apply without asking
Exits 1 when something required is wrong (toriel will not work), else 0. Inside toriel, /doctor
shows the same report. It never installs packages and never writes a policy of its own.`;

export interface DoctorIo {
  write(text: string): void;
  /** Ask a yes/no question; false when nobody can answer. */
  confirm(question: string): Promise<boolean>;
  /** Whether a person is at the terminal (otherwise --fix needs --yes). */
  interactive: boolean;
  /** Colour the report (stdout is a terminal and NO_COLOR is unset). */
  color?: boolean;
  /** The report goes to a real terminal: the terminal checks (truecolor) run. */
  tty?: boolean;
}

/** Whether the command line should colour: only for a person at a terminal, and never when NO_COLOR is set (no-color.org). */
export function wantsColor(env: NodeJS.ProcessEnv, isTty: boolean): boolean {
  return isTty && (env.NO_COLOR === undefined || env.NO_COLOR === "");
}

/** The terminal as the real command uses it. */
export function realIo(): DoctorIo {
  return {
    write: (text) => void process.stdout.write(text),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    color: wantsColor(process.env, Boolean(process.stdout.isTTY)),
    tty: Boolean(process.stdout.isTTY),
    confirm: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return /^y(es)?$/i.test((await rl.question(question)).trim());
      } finally {
        rl.close();
      }
    },
  };
}

/** Run the command; returns the exit code. `opts` lets tests point it at a temporary setup. */
export async function doctorMain(args: readonly string[], io: DoctorIo, opts: DoctorOptions = {}, daemonReport?: () => Promise<string | undefined>): Promise<number> {
  const known = new Set(["--fix", "--yes", "-y", "--help", "-h"]);
  const unknown = args.find((a) => !known.has(a));
  if (unknown !== undefined) {
    io.write(`toriel doctor: unknown argument "${unknown}"\n${DOCTOR_USAGE}\n`);
    return 2;
  }
  if (args.includes("--help") || args.includes("-h")) {
    io.write(`${DOCTOR_USAGE}\n`);
    return 0;
  }
  const early = opts.startup ?? startupProblems();
  if (early.length > 0) {
    io.write(`toriel doctor\n\nRequired (toriel does not work without these)\n${early.map((p) => `  PROBLEM  ${p}`).join("\n")}\n\nFix these first; the other checks need them.\n`);
    return 1;
  }
  const doctor = await import("./doctor.ts");
  // the CLI may spend a few seconds asking the litellm proxy about its routes (ticket 215); the in-app /doctor never does
  const { probeLitellm } = await import("./litellm-models.ts");
  // and the chat server, when the chat bridge is set up (ticket 293): a child process, at most 20 s
  const { probeChatServer } = await import("./bridge/probe-sync.ts");
  // and how much recent sessions used each MCP server (ticket 304): it reads pi's session files, so the in-app /doctor skips it
  const { scanMcpUsage } = await import("./mcp-usage.ts");
  const { piAgentDir } = await import("./pi-dir.ts");
  // agent-profile sessions and forks are left out of the usage (the former declare their servers whatever mcp.yaml says; a fork repeats its parent's calls; ticket 304). The two state files resolve from the ambient environment like every other state path in config.ts, not from opts.env: opts.env carries only the config-dir and pi-dir overrides it names (piAgentDir honors PI_CODING_AGENT_DIR, the fixture passes {env: {}} with nothing else), and every caller today leaves the two sources identical, so the mix this could make cannot happen. If an env-passing doctor ever needs otherwise, session-agents and lineage resolve per-env like config-dir's files do.
  const { loadSessionAgents } = await import("./session-agents.ts");
  const { forkIds, loadLineage } = await import("./lineage.ts");
  const mcpUsage = () => scanMcpUsage(join(piAgentDir(opts.env ?? process.env), "sessions"), { agents: new Set(Object.keys(loadSessionAgents())), forks: forkIds(loadLineage()) });
  // and whether each model's calls report cache reads (ticket 311): the same session files
  const { scanCacheReporting } = await import("./cache-reporting.ts");
  const cacheReport = () => scanCacheReporting(join(piAgentDir(opts.env ?? process.env), "sessions"));
  const { TIPS_FILE } = await import("./config.ts");
  const { checksFile } = await import("./checks.ts");
  const { macrosYamlFile } = await import("./config-dir.ts");
  const options = { probeLitellm, probeChat: probeChatServer, mcpUsage, cacheReport, tipsFile: TIPS_FILE, checksFile: checksFile(), macrosFile: macrosYamlFile(), ...opts, startup: [], tty: io.tty === true };
  const checks = doctor.runDoctor(options);
  const style = io.color ? doctor.ANSI_STYLE : undefined;
  io.write(`${doctor.renderDoctor(checks, { style })}\n`);
  // informational: a running daemon of another build is worth knowing about, but it is not a setup problem and does not change the exit code
  const daemon = await daemonReport?.();
  if (daemon) {
    io.write(`\n${daemon}\n`);
  }
  if (!args.includes("--fix")) {
    return doctor.exitCode(checks);
  }
  const plan = doctor.plannedFixes(checks);
  if (plan.length === 0) {
    io.write("\nNothing here can be fixed automatically.\n");
    return doctor.exitCode(checks);
  }
  const yes = args.includes("--yes") || args.includes("-y");
  for (const { file, fixes } of plan) {
    io.write(`\n${file}\n${fixes.map((f) => `  - ${f.summary}`).join("\n")}\n`);
    try {
      io.write(`${doctor.previewFixes(file, fixes)}\n`);
    } catch (err) {
      // not errText from util.ts: this file may import nothing but node modules and preflight (see the header)
      io.write(`  cannot change this file: ${err instanceof Error ? err.message : err}\n`);
      continue;
    }
    if (!yes && !io.interactive) {
      io.write("Not applied: nobody is at the terminal to confirm (pass --yes to apply).\n");
      continue;
    }
    if (!yes && !(await io.confirm(`Apply this to ${file}? [y/N] `))) {
      io.write("Not applied.\n");
      continue;
    }
    let backup: string | undefined;
    try {
      backup = doctor.applyFixes(file, fixes);
    } catch (err) {
      // a fix the preview could not foresee (a file that turned out invalid, an entry added by a fix just before): not a crash, the next file goes on
      // not errText from util.ts: this file may import nothing but node modules and preflight (see the header)
      io.write(`  cannot change this file: ${err instanceof Error ? err.message : err}\n`);
      continue;
    }
    io.write(`Applied.${backup ? ` The original is at ${backup}` : ""}\n`);
  }
  const after = doctor.runDoctor(options);
  io.write(`\nAfter fixing:\n\n${doctor.renderDoctor(after, { style })}\n`);
  return doctor.exitCode(after);
}
