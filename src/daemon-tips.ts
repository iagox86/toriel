// The daemon's side of the tips (ticket 300): the backlog in tips.json, the next tip for a controller, and the
// background refill that has the cheap lane write more. Startup and /tip never wait on a model: they read the
// backlog and the derived tips; a refill runs only between them, one at a time, and only while no session works.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadAgents } from "./agents.ts";
import { CHAT_COMMANDS } from "./bridge/chat-commands.ts";
import { SESSION_COMMANDS, SWITCHER_COMMANDS } from "./commands.ts";
import { SETTINGS_TEMPLATE } from "./settings-file.ts";
import { loadSettings, resolveChildConfig } from "./settings.ts";
import { runSummarizer } from "./summarize.ts";
import {
  EMPTY_TIPS,
  SHIPPED_TIPS,
  TIP_PROMPT,
  type Tip,
  type TipsState,
  agentTips,
  chatTips,
  commandTips,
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

export function tipsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TORIEL_TIPS !== "0" && loadSettings().settings.tips !== false;
}

export class TipService {
  private state: TipsState;
  private running?: Promise<void>;
  private derivedCache?: { readme: string; tips: Tip[] };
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
    if (this.derivedCache?.readme !== readme) {
      let derived: Tip[];
      try {
        derived = this.o.derived(readme);
      } catch (err) {
        this.o.log(`tips: the derived tips failed: ${errText(err)}`);
        derived = [];
      }
      this.derivedCache = { readme, tips: derived };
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
      const { tips, rejected } = parseTipBatch(reply, COMMAND_NAMES);
      if (tips.length === 0) {
        throw new Error(`no usable tips in the reply (${rejected} rejected)`);
      }
      this.state = withBatch(this.state, tips, readmeHash, section?.heading, sections.length, this.o.now());
      this.o.log(`tips: ${model} wrote ${tips.length} tips${section ? ` from the README and "${section.heading}"` : ""}${rejected > 0 ? ` (${rejected} rejected)` : ""}`);
    } catch (err) {
      this.state = withFailure(this.state, errText(err), this.o.now());
      this.o.log(`tips: refill with ${model} failed (${this.state.failures} in a row): ${errText(err)}`);
    }
    this.save();
  }
}
