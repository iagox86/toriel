// The transcript model: one renderer for both live event streams and replays
// of session files, so the two views cannot drift apart. Items are pi's own
// message/tool components; this module builds and updates them.
import { readActiveEntries, type SessionEntryLike } from "./session-file.ts";
import { Text, type TuiAltScreen } from "@earendil-works/pi-tui";
import { AssistantMessage, BashRow, CompactionRow, ToolRow, UserMessage } from "./components.ts";
import { type ActivityState, reduceActivity } from "./activity.ts";
import { messagesAdded } from "./drift.ts";
import { repairFences } from "./fence-repair.ts";
import { printable } from "./session-diff.ts";
import { CHECK_TYPE } from "./checks.ts";
import { BUDGET_WARNING_TYPE } from "./subagent-budget.ts";
import { COMMAND_PROMPT_TYPE, checkReportOf, idleReminderOf, INJECT_TYPE, LOCAL_COMMAND_TYPE, promptCommandOf } from "./daemon-bridge.ts";
import { IDLE_REMINDER_TYPE } from "./goal-idle.ts";
import { binaryReadDisplay } from "./binary-view.ts";
import { prettyError } from "./error-format.ts";
import { toolDefinitionFor } from "./tool-defs.ts";
import { type ToolCall, ToolRun } from "./tool-run.ts";
import type { DialogRequest } from "./dialogs.ts";
import { parseLocalCommand } from "./local-command.ts";
import { displayText } from "./received.ts";
import { displayScheduled } from "./schedule-label.ts";
import { type ImageBlock, imageBlocks, messageText, oneLineFlat } from "./format.ts";
import { mdTheme } from "./pi-theme.ts";
import { accent, attention, dim } from "./theme.ts";
import { SKILL_LOADED_NOTICE } from "./shared.ts";
import { skillNameFromPath } from "./skill-notice.ts";
import { stripControls } from "./util.ts";

interface ItemBase {
  /** Shown faint: the model no longer has it (before a compaction). */
  dimmed?: boolean;
  /** When it happened (ms since epoch): its message's time on replay, its arrival live. Goal rows are placed by it (goal-lines.ts). */
  at?: number;
  /** A goal row placeGoalLines put here, so a later placement can take it out again. */
  goalLine?: boolean;
}
export interface UserItem extends ItemBase {
  kind: "user";
  component: UserMessage;
}
export interface CompactionItem extends ItemBase {
  kind: "compaction";
  component: CompactionRow;
}
export interface AssistantItem extends ItemBase {
  kind: "assistant";
  component: AssistantMessage;
  partial: Record<string, unknown> & { content: unknown[] };
  text: Map<number, string>;
  thinking: Map<number, string>;
}
export interface ToolItem extends ItemBase {
  kind: "tools";
  component: ToolRun;
}
/** A `!command` and its output (pi's own component, collapsed to a preview until expanded). */
export interface BashItem extends ItemBase {
  kind: "bash";
  component: BashRow;
}
export interface OtherItem extends ItemBase {
  kind: "other";
  component: Text;
  /** Set on provider-error rows: the unprocessed text, shown instead of the tidy one while tools are expanded. */
  rawError?: string;
  /** Set on a generated command prompt's row (ticket 302): the command, and the prompt it sent, shown while tools are expanded. */
  commandPrompt?: { command: string; prompt: string };
}
export type Item = UserItem | AssistantItem | ToolItem | BashItem | OtherItem | CompactionItem;

/** pi's own compaction row (collapsed summary, expandable). */
/**
 * Whether a tool reported failure in its own words: some tools (e.g. the Hermes
 * memory tool) return `{"success":false,...}` as ordinary text, which pi does not
 * flag. Only that exact shape counts, so ordinary JSON output is never recolored.
 */
export function softFailure(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  const first = (content as Array<{ type?: string; text?: string }>).find((c) => c?.type === "text" && typeof c.text === "string");
  const text = first?.text?.trim() ?? "";
  if (!text.startsWith("{") || !text.includes('"success"')) {
    return false;
  }
  try {
    return (JSON.parse(text) as { success?: unknown }).success === false;
  } catch {
    return false;
  }
}

const errorText = (raw: string, showRaw: boolean) => attention(`Error: ${showRaw ? raw : prettyError(raw)}`);

/** A provider-error row: tidy by default, the original text on request (see showRawError). */
export function errorRow(raw: string): OtherItem {
  return { kind: "other", component: new Text(errorText(raw, false), 1, 0), rawError: raw };
}

/** Switch an error row between the tidy and the original provider text, and a command prompt's row between the command and the prompt. */
export function showRawError(item: OtherItem, showRaw: boolean): void {
  if (item.rawError !== undefined) {
    item.component.setText(errorText(item.rawError, showRaw));
  }
  if (item.commandPrompt !== undefined) {
    item.component.setText(commandPromptText(item.commandPrompt, showRaw));
  }
}

/** The row of a prompt a command generated: what the user typed; with tools expanded, the prompt the model got under it. */
function commandPromptText(p: { command: string; prompt: string }, expanded: boolean): string {
  return expanded ? `${accent(p.command)}\n${dim(p.prompt)}` : `${accent(p.command)} ${dim("(sent a generated prompt; ctrl-o shows it)")}`;
}

/** The transcript row for a `toriel-command-prompt` custom message (ticket 302), collapsed; applyDisplay expands it with the tools. */
export function commandPromptRow(command: string, prompt: string): OtherItem {
  const commandPrompt = { command, prompt };
  return { kind: "other", component: new Text(commandPromptText(commandPrompt, false), 1, 0), commandPrompt };
}

/** A dim row for something toriel did that the transcript would not otherwise say (a grant answered a prompt, a child exited). */
export function noteRow(text: string): OtherItem {
  return { kind: "other", component: new Text(dim(`toriel: ${text}`), 1, 0) };
}

function printableLines(text: string): string {
  return text.split("\n").map(printable).join("\n");
}

/** The context a session holds for its first prompt. It came from another app, so it is made safe to draw. */
export function stagedRow(context: string, untrusted = false): OtherItem {
  // an untrusted hold names itself: the caller handed over text it did not vouch for, and a human decides when it runs
  const lead = untrusted ? "UNTRUSTED (via MCP) - review, then send it with your first prompt" : "staged context, sent with your first prompt";
  return { kind: "other", component: new Text(dim(`toriel: ${lead}\n\n${printableLines(context)}`), 1, 0) };
}

/** Why a turn that ended on the output-token limit shows nothing: the model spent it all (usually thinking). */
export function lengthNotice(m: { usage?: { output?: number; reasoning?: number } }): string {
  const out = m.usage?.output;
  const spent = out ? ` (${out.toLocaleString("en-US")} output tokens${m.usage?.reasoning ? `, ${m.usage.reasoning.toLocaleString("en-US")} of them thinking` : ""})` : "";
  return `Stopped: hit the model's output limit${spent} before finishing. Raise maxTokens for this model in ~/.pi/agent/models.json.`;
}

export function compactionItem(summary: string, tokensBefore: number, timestamp: number): CompactionItem {
  const message = { role: "compactionSummary" as const, summary, tokensBefore, timestamp };
  return { kind: "compaction", component: new CompactionRow(message, mdTheme, 1) };
}

export interface SessionView extends ActivityState {
  items: Item[];
  /** Tool calls of this view by toolCallId, across all runs. */
  tools: Map<string, ToolCall>;
  dialog?: DialogRequest;
  /** Deny reason typed inline on a select; answers the input dialog the package chains next. */
  pendingReason?: { text: string; at: number };
  /** Prompts shown on send, before pi echoed them back as user messages. */
  /** `text` is what pi will send back; `typed` is what the user sent (they differ when the staged `context` rode along). */
  echoes: Array<{ text: string; typed: string; context?: string; item: UserItem }>;
  /** Rows toriel added about what it did (see noteRow); they are not in pi's history, so a reload puts them back at the end. */
  notes?: OtherItem[];
  /** What toriel did about a tool call (see attachCallNote), by toolCallId: kept here so a history reload can put each back on its call. */
  callNotes?: Map<string, string[]>;
  /** The "working" spinner was started by a sent prompt, not by anything pi reported (yet). */
  echoActivity?: boolean;
  /**
   * The assistant item the open message_start made. Updates and the message_end
   * apply to this item only: anchoring them on "the last assistant item in the list"
   * rewrote an older item (above newer output) whenever a message_start was missed.
   */
  streaming?: AssistantItem;
  /** Transcript messages seen (history length plus message events since); see drift.ts. */
  messages?: number;
}

export function newView(): SessionView {
  return { items: [], tools: new Map(), queue: [], echoes: [] };
}

/**
 * Attach a note to a tool call, so it reads under that call instead of floating as a row of its own. With `toolCallId` (a skill's
 * load notice names its read call, ticket 317) the call is found by id whatever state it is in - it may be long done - and the
 * text is appended to what the call already carries. Without one (a grant's or auto mode's answer, ticket 205) it belongs to the
 * newest call that has not finished and has no note yet: the prompt is raised while pi prepares a call, after that call's start
 * was reported and before any later call's. False when there is none (the view was rebuilt from history, or the call is gone):
 * the caller shows the note as a row then.
 */
export function attachCallNote(view: SessionView, text: string, toolCallId?: string): boolean {
  if (toolCallId !== undefined) {
    const call = view.tools.get(toolCallId);
    if (!call) {
      return false;
    }
    call.notes = [...(call.notes ?? []), text];
    call.cachedLines = undefined;
    view.callNotes = new Map(view.callNotes ?? []).set(toolCallId, call.notes);
    return true;
  }
  const latest = [...view.tools.values()].at(-1);
  if (!latest?.id || latest.done || latest.notes?.length) {
    return false;
  }
  latest.notes = [text];
  latest.cachedLines = undefined;
  view.callNotes = new Map(view.callNotes ?? []).set(latest.id, latest.notes);
  return true;
}

/** Put the notes in `callNotes` back on the calls of rebuilt `items` that have those ids. */
export function reapplyCallNotes(items: Item[], callNotes: Map<string, string[]> | undefined): void {
  if (!callNotes?.size) {
    return;
  }
  for (const item of items) {
    if (item.kind === "tools") {
      for (const call of item.component.calls) {
        const notes = call.id ? callNotes.get(call.id) : undefined;
        if (notes) {
          // merged, not replaced: a rebuilt call may already carry a note the replay derived (a skill load, ticket 347)
          call.notes = [...new Set([...notes, ...(call.notes ?? [])])];
          call.cachedLines = undefined;
        }
      }
    }
  }
}

/** Show a just-sent prompt at once; pi's own user message later adopts it instead of adding a second. */
export function echoUser(view: SessionView, text: string, env: Pick<EventEnv, "addItem">, images: ImageBlock[] = [], staged?: string): void {
  // the daemon puts a staged context ahead of the first prompt, so the echo must too or pi's copy of the message would not match it
  const context = view.echoes.length === 0 && !text.startsWith("/") ? staged : undefined;
  const component = new UserMessage(repairFences(context === undefined ? text : `${printableLines(context)}\n\n${text}`), mdTheme, 1);
  component.images = images;
  const item: UserItem = { kind: "user", component };
  view.echoes.push({ text: (context === undefined ? text : `${context}\n\n${text}`).trim(), typed: text.trim(), context, item });
  env.addItem(item);
  if (!view.activity) {
    view.activity = { label: "working", since: Date.now() };
    view.echoActivity = true;
  }
}

/** The prompt never went through: take its echo back out. Returns false if there was none. */
export function dropEcho(view: SessionView, text: string): boolean {
  const i = view.echoes.findIndex((e) => e.typed === text.trim());
  if (i === -1) {
    return false;
  }
  const [echo] = view.echoes.splice(i, 1);
  view.items = view.items.filter((it) => it !== echo.item);
  // only the spinner this prompt started: a compaction or run already going keeps its own
  if (view.echoes.length === 0 && view.echoActivity) {
    view.activity = undefined;
  }
  return true;
}

function assistantItem(message: Record<string, unknown>): AssistantItem {
  const partial = message as AssistantItem["partial"];
  return {
    kind: "assistant",
    component: new AssistantMessage(partial as never, true, mdTheme, undefined, 1),
    partial,
    text: new Map(),
    thinking: new Map(),
  };
}

/** Fold one streaming delta into the assistant item's partial message. */
export function applyDelta(item: AssistantItem, delta: Record<string, unknown>): void {
  const idx = (delta.contentIndex as number) ?? 0;
  const content = item.partial.content;
  const type = delta.type as string;
  if (type === "text_delta") {
    let block = content[idx] as { type: string; text: string } | undefined;
    if (block?.type !== "text") {
      block = { type: "text", text: "" };
      content[idx] = block;
    }
    block.text = (item.text.get(idx) ?? "") + (delta.delta as string);
    item.text.set(idx, block.text);
  } else if (type === "thinking_delta") {
    let block = content[idx] as { type: string; thinking: string } | undefined;
    if (block?.type !== "thinking") {
      block = { type: "thinking", thinking: "" };
      content[idx] = block;
    }
    block.thinking = (item.thinking.get(idx) ?? "") + (delta.delta as string);
    item.thinking.set(idx, block.thinking);
  } else if (type === "text_end" || type === "thinking_end") {
    const block = content[idx] as { type: string; text?: string; thinking?: string } | undefined;
    const finalText = delta.content as string | undefined;
    if (block && typeof finalText === "string") {
      if (block.type === "text") {
        block.text = finalText;
        item.text.set(idx, finalText);
      } else if (block.type === "thinking") {
        block.thinking = finalText;
        item.thinking.set(idx, finalText);
      }
    }
  }
  // toolcall_* deltas are skipped: tools render from tool_execution_* events
}

export interface EventEnv {
  tui: TuiAltScreen;
  /** Working directory of the session, for relative tool paths. */
  cwd: string;
  /** Append an item to the view (and mount it if the view is on screen). */
  addItem(item: Item): void;
}

export interface EventEffects {
  /** One-line text of a finished user/assistant message (switcher description). */
  summary?: string;
  /** A user/assistant message finished: the session file was just written. */
  messageEnded?: boolean;
  /** An item already on screen was replaced: the view must be mounted again. */
  rebuild?: boolean;
}

/**
 * An assistant message with nothing to show: a tool call alone (with or without
 * thinking), or blank text. Thinking does not count: it is hidden by default
 * (pi's hideThinkingBlock) and ctrl-t only restyles items in place, so folding
 * is decided without it - with thinking shown the blocks still render, just
 * after the run row that aggregates their calls.
 */
function rendersNothing(item: AssistantItem): boolean {
  return !item.partial.content.some((b) => {
    const block = b as { type?: string; text?: string };
    return block.type === "text" && Boolean(block.text?.trim());
  });
}

/**
 * The tool run a new call joins: the last item, looking back past assistant
 * messages that show no text (each call of an agent loop sits in its own,
 * usually with a thinking block attached).
 */
function lastToolRun(items: readonly Item[]): ToolItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as Item;
    if (item.kind === "tools") {
      return item;
    }
    if (item.kind !== "assistant" || !rendersNothing(item)) {
      return undefined;
    }
  }
  return undefined;
}

/** Add a call to the trailing tool run, or start a new run. */
function appendCall(view: SessionView, env: EventEnv, call: ToolCall): void {
  const last = lastToolRun(view.items);
  if (last) {
    last.component.calls.push(call);
    return;
  }
  const run = new ToolRun();
  run.calls.push(call);
  env.addItem({ kind: "tools", component: run });
}

/** The custom message type sessions recorded before the rename; they still render as injections. */
const LEGACY_INJECT_TYPE = "ronpi-inject";

/** The custom message the jobs extension sends when a background job ends (pi/extensions/toriel-jobs.ts). */
const JOB_TYPE = "toriel-job";

/** True for the custom message type of a session-bridge injection (current or pre-rename) or a background job's exit notice: all show like a received message. */
export function isInjectType(customType: string | undefined): boolean {
  return customType === INJECT_TYPE || customType === LEGACY_INJECT_TYPE || customType === JOB_TYPE || customType === LOCAL_COMMAND_TYPE || customType === COMMAND_PROMPT_TYPE || customType === IDLE_REMINDER_TYPE || customType === CHECK_TYPE || customType === BUDGET_WARNING_TYPE;
}

/** A session-bridge injection: a custom message the daemon delivered, shown like a received user message. */
function isInject(m: { role?: string; customType?: string } | undefined): m is { role: "custom"; customType: string; content?: unknown } {
  return m?.role === "custom" && isInjectType(m?.customType);
}

/** Apply one live pi event to a session view. */
export function applyEvent(view: SessionView, ev: Record<string, unknown>, env: EventEnv): EventEffects {
  const effects: EventEffects = {};
  reduceActivity(view, ev, Date.now());
  if (view.messages !== undefined) {
    view.messages += messagesAdded(ev);
  }
  view.echoActivity = false; // whatever the spinner shows now is pi's
  switch (ev.type as string) {
    case "entry_appended": {
      // an inject delivered at a turn boundary arrives as an appended entry, not as message events
      const e = ev.entry as { type?: string; customType?: string; content?: unknown } | undefined;
      if (e?.type === "custom_message" && isInjectType(e.customType)) {
        env.addItem(injectItem(e as { customType?: string; content?: unknown; details?: unknown }, env.tui));
        effects.messageEnded = true;
      }
      break;
    }
    case "message_start": {
      const m = ev.message as { role?: string; content?: unknown } | undefined;
      if (isInject(m)) {
        env.addItem(injectItem(m as { customType?: string; content?: unknown; details?: unknown }, env.tui));
      } else if (m?.role === "user") {
        const text = messageText(m).trim();
        const echoed = view.echoes.findIndex((e) => e.text === text);
        if (echoed !== -1) {
          view.echoes.splice(echoed, 1);
          break;
        }
        // a stale controller echoed a staged context another client consumed first, or missed one the daemon added
        const stale = view.echoes.findIndex((e) => e.typed === text || (e.typed !== "" && text.endsWith(`\n\n${e.typed}`)));
        if (stale === -1) {
          env.addItem(userItem(messageText(m), env.tui, imageBlocks(m)));
          break;
        }
        const [echo] = view.echoes.splice(stale, 1);
        view.items[view.items.indexOf(echo.item)] = { ...userItem(messageText(m), env.tui, imageBlocks(m)), at: echo.item.at };
        effects.rebuild = true;
      } else if (m?.role === "assistant") {
        const item = assistantItem(m as Record<string, unknown>);
        view.streaming = item;
        env.addItem(item);
      }
      break;
    }
    case "message_update": {
      // no open message (attached mid-message): updates are deltas only, message_end brings the whole message
      const item = view.streaming;
      if (item) {
        applyDelta(item, ev.assistantMessageEvent as Record<string, unknown>);
        item.component.updateContent(item.partial as never, true);
        item.component.invalidate();
      }
      break;
    }
    case "compaction_end": {
      const r = ev.result as { summary?: string; tokensBefore?: number } | undefined;
      if (r?.summary) {
        env.addItem(compactionItem(r.summary, r.tokensBefore ?? 0, Date.now()));
      }
      break;
    }
    case "message_end": {
      const m = ev.message as { role?: string; stopReason?: string; content?: unknown } | undefined;
      if (m?.role === "assistant" || m?.role === "user" || isInject(m)) {
        effects.messageEnded = true;
        if (messageText(m).trim()) {
          const local = parseLocalCommand(messageText(m));
          const command = promptCommandOf(m as { customType?: string; details?: unknown }) ?? idleReminderOf(m as { customType?: string; details?: unknown }) ?? checkReportOf(m as { customType?: string; details?: unknown });
          effects.summary = oneLineFlat(command ?? (local ? `$ ${local.command}` : messageText(m)), 80);
        }
      }
      if (m?.role === "assistant") {
        const item = view.streaming;
        view.streaming = undefined;
        if (item) {
          item.partial = m as AssistantItem["partial"];
          item.component.updateContent(item.partial as never, false);
        } else {
          // attached mid-run: the completed message never streamed here
          env.addItem(assistantItem(m as Record<string, unknown>));
        }
        // pi's component draws errors itself, except on messages with tool calls
        const hasToolCalls = Array.isArray(m.content) && (m.content as Array<{ type?: string }>).some((c) => c?.type === "toolCall");
        if (m.stopReason === "error" && hasToolCalls) {
          env.addItem(errorRow((m as { errorMessage?: string }).errorMessage || "provider error"));
        }
        if (m.stopReason === "length") {
          env.addItem({ kind: "other", component: new Text(attention(lengthNotice(m as { usage?: { output?: number; reasoning?: number } })), 1, 0) });
        }
      }
      break;
    }
    case "tool_execution_start": {
      const component = new ToolRow(
        ev.toolName as string,
        ev.toolCallId as string,
        ev.args,
        undefined,
        toolDefinitionFor(ev.toolName as string, env.cwd) as never,
        env.tui,
        env.cwd,
      );
      component.markExecutionStarted();
      const call: ToolCall = { name: ev.toolName as string, args: ev.args, component, failed: false, id: ev.toolCallId as string };
      appendCall(view, env, call);
      view.tools.set(ev.toolCallId as string, call);
      break;
    }
    case "tool_execution_update": {
      const item = view.tools.get(ev.toolCallId as string);
      if (item) {
        item.args = ev.args;
        item.component.updateArgs(ev.args);
        const partial = ev.partialResult as { content?: unknown } | undefined;
        if (partial) {
          item.component.updateResult({ ...partial, isError: false } as never, true);
        }
      }
      break;
    }
    case "tool_execution_end": {
      const item = view.tools.get(ev.toolCallId as string);
      if (item) {
        item.component.setArgsComplete();
        // the event carries isError beside the result; pi's block colors itself red from the result's own flag
        const base = ev.result as { content?: unknown };
        const failed = Boolean(ev.isError) || softFailure(base?.content);
        const result = { ...base, isError: failed };
        item.component.updateResult((binaryReadDisplay(item.name, item.args, result, env.cwd) ?? result) as never, false);
        item.failed = failed;
        item.done = true;
      }
      break;
    }
  }
  return effects;
}

/** A `bashExecution` message as pi writes it to the session file (the type is not exported). */
interface BashExecutionMessage {
  command: string;
  output?: string;
  exitCode?: number;
  cancelled?: boolean;
  fullOutputPath?: string;
  excludeFromContext?: boolean;
}

/** A user message as shown: a `!command` result as a command block, a message from another session labelled, anything else as typed. */
function userItem(raw: string, tui: TuiAltScreen, images: ImageBlock[] = []): UserItem | BashItem {
  const text = stripControls(raw);
  const local = parseLocalCommand(text);
  if (local) {
    return bashItem(local, tui);
  }
  const component = new UserMessage(repairFences(displayScheduled(displayText(text))), mdTheme, 1);
  component.images = images;
  return { kind: "user", component };
}

/** A custom message of the inject kinds as shown: a `!command` result from its `details`, the others like a received message. */
function injectItem(m: { customType?: string; content?: unknown; details?: unknown }, tui: TuiAltScreen): UserItem | BashItem | OtherItem {
  const command = promptCommandOf(m);
  if (command !== undefined) {
    return commandPromptRow(stripControls(command), stripControls(messageText(m)));
  }
  // the idle goal reminder (ticket 361): what woke the agent, as one toriel line, not as a message the user wrote
  const reminder = idleReminderOf(m);
  if (reminder !== undefined) {
    return noteRow(stripControls(reminder));
  }
  // a check report (ticket 314): the agent reads the failures; the transcript shows which checks failed, in one toriel line
  const checks = checkReportOf(m);
  if (checks !== undefined) {
    return noteRow(stripControls(checks));
  }
  if (m.customType === LOCAL_COMMAND_TYPE) {
    const d = m.details as { command?: unknown; output?: unknown; exitCode?: unknown; cancelled?: unknown } | undefined;
    if (typeof d?.command === "string") {
      return bashItem(
        { command: stripControls(d.command), output: typeof d.output === "string" ? stripControls(d.output) : "", exitCode: typeof d.exitCode === "number" ? d.exitCode : undefined, cancelled: d.cancelled === true },
        tui,
      );
    }
  }
  return userItem(messageText(m), tui, imageBlocks(m)); // also a result whose details were lost: the wrapper text still parses
}

/** A finished `!command` replayed from the session. */
function bashItem(m: BashExecutionMessage, tui: TuiAltScreen): BashItem {
  const component = new BashRow(m.command, tui, m.excludeFromContext === true, 1);
  component.appendOutput(m.output ?? "");
  component.setComplete(m.exitCode, m.cancelled === true, undefined, m.fullOutputPath);
  return { kind: "bash", component };
}

/** Build items from stored messages (history from the daemon, or a file). */
export function itemsFromMessages(messages: unknown[], tui: TuiAltScreen, cwd: string): Item[] {
  const items: Item[] = [];
  // toolCall blocks from assistant messages, matched to toolResults on replay
  const argsById = new Map<string, { name?: string; args: unknown }>();
  const skillsSeen = new Set<string>();
  for (const raw of messages) {
    const startLen = items.length;
    const m = raw as {
      outOfContext?: boolean;
      summary?: string;
      tokensBefore?: number;
      timestamp?: number;
      role?: string;
      customType?: string;
      content?: unknown;
      toolName?: string;
      toolCallId?: string;
      isError?: boolean;
      details?: unknown;
    };
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const block of m.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
        if (block?.type === "toolCall" && block.id) {
          argsById.set(block.id, { name: block.name, args: block.arguments ?? {} });
        }
      }
    }
    if (m.role === "compactionSummary") {
      items.push(compactionItem(m.summary ?? "", m.tokensBefore ?? 0, m.timestamp ?? Date.now()));
    } else if (m.role === "bashExecution") {
      items.push(bashItem(m as unknown as BashExecutionMessage, tui));
    } else if (m.role === "user") {
      items.push(userItem(messageText(m), tui, imageBlocks(m)));
    } else if (m.role === "custom" && isInjectType(m.customType)) {
      items.push(injectItem(m, tui));
    } else if (m.role === "assistant") {
      items.push(assistantItem(m as Record<string, unknown>));
    } else if (m.role === "toolResult") {
      // Render tool results the way live does - a stub would hide the
      // interesting output (command results, file contents).
      if (m.toolName) {
        const call = m.toolCallId ? argsById.get(m.toolCallId) : undefined;
        const component = new ToolRow(
          m.toolName,
          m.toolCallId ?? `replay-${items.length}`,
          call?.args ?? {},
          undefined,
          toolDefinitionFor(m.toolName, cwd) as never,
          tui,
          cwd,
        );
        component.setArgsComplete();
        const failed = (m.isError ?? false) || softFailure(m.content);
        const result = { content: (m.content ?? []) as never, details: m.details, isError: failed };
        component.updateResult((binaryReadDisplay(m.toolName, call?.args, result, cwd) ?? result) as never, false);
        const toolCall: ToolCall = { name: m.toolName, args: call?.args, component, failed, done: true, id: m.toolCallId };
        // the daemon's skill-load notice is live only, so a replay finds the loads itself: same rule (a successful read of a
        // skill's SKILL.md), same once-per-conversation dedupe (/clear empties the file), ticket 347
        const skill = m.toolName === "read" && !failed ? skillNameFromPath((call?.args as { path?: unknown } | undefined)?.path) : undefined;
        if (skill !== undefined && !skillsSeen.has(skill)) {
          skillsSeen.add(skill);
          toolCall.notes = [`${SKILL_LOADED_NOTICE}${skill})`];
        }
        const last = lastToolRun(items);
        // a run is dimmed as a whole, so a call joins it only when it is on the same side of the compaction
        if (last && Boolean(last.dimmed) === Boolean(m.outOfContext)) {
          last.component.calls.push(toolCall);
        } else {
          const run = new ToolRun();
          run.calls.push(toolCall);
          items.push({ kind: "tools", component: run });
        }
      } else {
        const text = messageText(m).trim();
        items.push({ kind: "other", component: new Text(dim(`(tool result) ${text.slice(0, 300)}`), 1, 0) });
      }
    }
    if (m.outOfContext) {
      for (let i = startLen; i < items.length; i++) {
        (items[i] as Item).dimmed = true;
      }
    }
    if (typeof m.timestamp === "number") {
      for (let i = startLen; i < items.length; i++) {
        (items[i] as Item).at = m.timestamp;
      }
    }
  }
  return items;
}

/**
 * The conversation of a session JSONL file, tolerating a torn last line. Pi keeps
 * every entry after a compaction, but the model only has the summary plus the
 * entries from `firstKeptEntryId` on: a compaction becomes a summary marker where it
 * happened, and the messages the summary replaces are flagged `outOfContext`.
 */
export function messagesFromFile(file: string): unknown[] {
  const entries: Array<{ id?: string; message: Record<string, unknown> }> = [];
  type FileEntry = SessionEntryLike & {
    message?: Record<string, unknown>;
    customType?: string;
    content?: unknown;
    display?: boolean;
    details?: unknown;
    summary?: string;
    firstKeptEntryId?: string;
    tokensBefore?: number;
    timestamp?: string;
  };
  for (const e of readActiveEntries<FileEntry>(file)) {
    if (typeof e !== "object" || e === null) {
      continue;
    }
    if (e.type === "message" && e.message) {
      entries.push({ id: e.id, message: e.message });
    } else if (e.type === "custom_message") {
      entries.push({
        id: e.id,
        message: { role: "custom", customType: e.customType, content: e.content, display: e.display, details: e.details },
      });
    } else if (e.type === "compaction" && typeof e.summary === "string") {
      const marker = {
        role: "compactionSummary",
        summary: e.summary,
        tokensBefore: e.tokensBefore ?? 0,
        timestamp: Date.parse(e.timestamp ?? "") || Date.now(),
      };
      const keptAt = e.firstKeptEntryId ? entries.findIndex((x) => x.id === e.firstKeptEntryId) : -1;
      const summarized = keptAt === -1 ? entries.length : keptAt;
      for (let i = 0; i < summarized; i++) {
        entries[i] = { ...entries[i]!, message: { ...entries[i]!.message, outOfContext: true } };
      }
      // where it happened, so it is the thing seen at the bottom right after compacting
      entries.push({ message: marker });
    }
  }
  return entries.map((x) => x.message);
}

/** Replay a session file into items; an unreadable file yields a notice row. */
export function itemsFromFile(file: string, tui: TuiAltScreen, cwd: string): Item[] {
  try {
    return itemsFromMessages(messagesFromFile(file), tui, cwd);
  } catch {
    return [{ kind: "other", component: new Text(dim("(session file unreadable)"), 1, 0) }];
  }
}
