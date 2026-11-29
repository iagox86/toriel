// The daemon's side of the tips (ticket 300): the backlog in tips.json, the next tip for a controller, and the
// background refill that has the cheap lane write more. Startup and /tip never wait on a model: they read the
// backlog and the derived tips; a refill runs only between them, one at a time, and only while no session works.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentDirs, loadAgents } from "./agents.ts";
import { CHAT_COMMANDS } from "./bridge/chat-commands.ts";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "./commands.ts";
import { SETTINGS_TEMPLATE } from "./settings-file.ts";
import { loadSettings, resolveChildConfig, settingsFile } from "./settings.ts";
import { runSummarizer } from "./summarize.ts";
import {
  EMPTY_TIPS,
  SHIPPED_TIPS,
  TIP_PROMPT,
  type Tip,
  type TipsState,
  type TipVocabulary,
  agentTips,
  chatTips,
  commandTips,
  docsVocabulary,
  hashText,
  keyTips,
  normalizeTipsState,
  parseTipBatch,
  pickTip,
  referenceSections,
  refillDue,
  settingTips,
  tipInput,
  tipPool,
  withBatch,
  withFailure,
} from "./tips.ts";
import { errText, readJsonOr, writeJsonAtomic } from "./util.ts";

const REPO = path.join(import.meta.dirname, "..");
const REFILL_TIMEOUT_MS = 3 * 60_000;

/** Every command name, for checking what a model-written tip names. */
export const COMMAND_NAMES: ReadonlySet<string> = new Set([...SWITCHER_COMMANDS, ...SESSION_COMMANDS].map((c) => c.name));

/** What a model-written tip may name (ticket 372): the commands, the keys and camelCase names the docs use, every settings key, the chat commands. */
export function tipVocabulary(docs: TipDocs): TipVocabulary {
  const fromDocs = docsVocabulary(`${docs.readme}\n${docs.reference}`);
  for (const group of SETTINGS_TEMPLATE) {
    for (const e of group.entries) {
      fromDocs.identifiers.add(e.key);
    }
  }
  return { commands: COMMAND_NAMES, ...fromDocs, chat: new Set(CHAT_COMMANDS.map((c) => c.name).filter((n) => n !== "")) };
}

export interface TipDocs {
  readme: string;
  reference: string;
}

export interface TipServiceOptions {
  file: string;
  /** One model call: the input text and the instruction; resolves with the reply. Defaults to a print-mode pi run on `model()`. */
  generate?: (input: string, prompt: string, model: string) => Promise<string>;
  /** The cheap lane's provider/id; undefined = no model tips. */
  model?: () => string | undefined;
  /** Tips on at all (the `tips` setting and TORIEL_TIPS). */
  enabled?: () => boolean;
  /** Some session is working: a refill waits for a quiet moment. */
  busy?: () => boolean;
  docs?: () => TipDocs;
  /** The tips made from the code and docs, with no model. */
  derived?: (readme: string) => Tip[];
  /** What else the derived tips depend on, as a string that changes when it does (default: settings and agent profile times; ticket 370). */
  derivedStamp?: () => string;
  log?: (line: string) => void;
  now?: () => number;
  random?: () => number;
}

function readDocs(): TipDocs {
  const read = (f: string) => {
    try {
      return fs.readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  return { readme: read(path.join(REPO, "README.md")), reference: read(path.join(REPO, "docs", "reference.md")) };
}

/** The derived tips on this machine: commands and options, settings, keys, agent profiles, and chat when it is set up. */
export function derivedTips(readme: string): Tip[] {
  const settings = loadSettings().settings;
  return [
    ...commandTips(SWITCHER_COMMANDS, SESSION_COMMANDS),
    ...keyTips(readme),
    ...settingTips(SETTINGS_TEMPLATE),
    ...agentTips(loadAgents(os.homedir()).agents),
    ...(settings.chatto ? chatTips(CHAT_COMMANDS) : []),
  ];
}

/**
 * A stamp of what derivedTips reads besides the README (ticket 370): the settings file (chat tips) and the agent profile files.
 * Their modification times, so a new profile or chat set up shows in the tips without a daemon restart.
 */
export function derivedStamp(): string {
  const mtime = (p: string): string => {
    try {
      return String(fs.statSync(p).mtimeMs);
    } catch {
      return "-";
    }
  };
  // every directory loadAgents(os.homedir()) reads in derivedTips, so the stamp covers exactly what the tips were made from
  const profiles = agentDirs(os.homedir()).dirs.flatMap(([dir]) => {
    try {
      return fs.readdirSync(dir).sort().map((f) => `${f}:${mtime(path.join(dir, f))}`);
    } catch {
      return [`${dir}:-`];
    }
  });
  return [mtime(settingsFile()), ...profiles].join("|");
}

export function tipsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TORIEL_TIPS !== "0" && loadSettings().settings.tips !== false;
}

export class TipService {
  private state: TipsState;
  private running?: Promise<void>;
  private derivedCache?: { readme: string; stamp: string; tips: Tip[] };
  private readonly o: Required<Omit<TipServiceOptions, "file">> & { file: string };

  constructor(opts: TipServiceOptions) {
    this.o = {
      file: opts.file,
      model: opts.model ?? (() => loadSettings().settings.agentLanes?.cheap),
      generate:
        opts.generate ??
        ((input, prompt, model) => runSummarizer({ piCli: resolveChildConfig(loadSettings().settings).piCli, model, transcript: input, prompt, multiline: true, timeoutMs: REFILL_TIMEOUT_MS })),
      enabled: opts.enabled ?? (() => tipsEnabled()),
      busy: opts.busy ?? (() => false),
      docs: opts.docs ?? readDocs,
      derived: opts.derived ?? derivedTips,
      derivedStamp: opts.derivedStamp ?? (opts.derived ? () => "" : derivedStamp),
      log: opts.log ?? (() => {}),
      now: opts.now ?? Date.now,
      random: opts.random ?? Math.random,
    };
    this.state = normalizeTipsState(readJsonOr<unknown>(opts.file, EMPTY_TIPS));
  }

  /** What tips.json holds now (the doctor reads the file itself; this is for tests). */
  snapshot(): TipsState {
    return this.state;
  }

  private save(): void {
    try {
      writeJsonAtomic(this.o.file, this.state);
    } catch (err) {
      this.o.log(`tips: could not write ${this.o.file}: ${errText(err)}`);
    }
  }

  private pool(readme: string): Tip[] {
    const stamp = this.o.derivedStamp();
    if (this.derivedCache?.readme !== readme || this.derivedCache.stamp !== stamp) {
      let derived: Tip[];
      try {
        derived = this.o.derived(readme);
      } catch (err) {
        this.o.log(`tips: the derived tips failed: ${errText(err)}`);
        derived = [];
      }
      this.derivedCache = { readme, stamp, tips: derived };
    }
    const model = this.state.generated.map((t) => ({ text: t.text, source: "model" as const }));
    return tipPool([model, SHIPPED_TIPS.map((text) => ({ text, source: "shipped" as const })), this.derivedCache.tips]);
  }

  /**
   * The next tip, never the same one twice until all have been shown. `startup` is the tip a controller shows when it
   * opens: none when tips are off. Asks for a refill afterwards when one is due (it runs in the background).
   */
  next(opts: { startup?: boolean } = {}): Tip | undefined {
    if (opts.startup && !this.o.enabled()) {
      return undefined;
    }
    const { readme } = this.o.docs();
    const picked = pickTip(this.pool(readme), this.state.shown, this.o.random);
    this.state = { ...this.state, shown: picked.shown };
    this.save();
    void this.maybeRefill();
    return picked.tip;
  }

  /** Start a refill if one is due and allowed; resolves when it is over (for tests and the timer; callers do not wait). */
  maybeRefill(): Promise<void> {
    if (this.running) {
      return this.running;
    }
    const model = this.o.model();
    if (!this.o.enabled() || model === undefined || this.o.busy()) {
      return Promise.resolve();
    }
    const docs = this.o.docs();
    if (!docs.readme) {
      return Promise.resolve();
    }
    const readmeHash = hashText(docs.readme);
    if (!refillDue(this.state, readmeHash, this.o.now())) {
      return Promise.resolve();
    }
    this.running = this.refill(model, docs, readmeHash).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async refill(model: string, docs: TipDocs, readmeHash: string): Promise<void> {
    const sections = referenceSections(docs.reference);
    const section = sections.length > 0 ? sections[this.state.sectionCursor % sections.length] : undefined;
    try {
      const reply = await this.o.generate(tipInput(docs.readme, section), TIP_PROMPT, model);
      const { tips, rejected } = parseTipBatch(reply, tipVocabulary(docs));
      if (tips.length === 0) {
        throw new Error(`no usable tips in the reply (${rejected} rejected)`);
      }
      this.state = withBatch(this.state, tips, readmeHash, section?.heading, sections.length, this.o.now());
      this.o.log(`tips: ${model} wrote ${tips.length} tips${section ? ` from the README and "${section.heading}"` : ""}${rejected > 0 ? ` (${rejected} rejected)` : ""}${this.state.failures > 0 ? `; ${this.state.lastError}, so the next refill waits (${this.state.failures} in a row)` : ""}`);
    } catch (err) {
      this.state = withFailure(this.state, errText(err), this.o.now());
      this.o.log(`tips: refill with ${model} failed (${this.state.failures} in a row): ${errText(err)}`);
    }
    this.save();
  }
}
