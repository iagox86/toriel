// The switcher: full-screen session browser, styled after Claude Code's
// agent list - a quiet two-column table (name | last activity) under dim
// group headers, selection shown by brightness alone. Rendered at a fixed
// height (the terminal's) with a tinted background so its bounds are always
// visible; content is windowed inside that. Input flows through the
// controller's chat box (the editor): this component only renders and moves.
import { spinnerFrame } from "./activity.ts";
import { appendFileSync } from "node:fs";
import type { SpawnRow } from "./spawn-placement.ts";
import { Container, truncateToWidth, type Focusable } from "@earendil-works/pi-tui";
import { fmtTokens, oneLine } from "./format.ts";
import { fmtClockShort } from "./when.ts";
import { groupTldr } from "./session-list.ts";
import { childNote, visibleRows, WAITING_NOTE } from "./session-tree.ts";
import type { GoalState } from "./goals.ts";
import {
  attention,
  byAge,
  paintLine,
  dim as themeDim,
  groupTitle,
  header,
  selected,
  streaming as streamingStyle,
  success,
} from "./theme.ts";

/** " @14:05" (the soonest scheduled run), plus " x3" when a session has several; empty when it has none. ASCII on purpose: a clock glyph has an unpredictable width. */
export function scheduleBadge(s: Pick<SwitcherSession, "schedules" | "nextFire">, now: Date): string {
  if (s.nextFire === undefined) {
    return "";
  }
  return ` @${fmtClockShort(s.nextFire, now)}${(s.schedules ?? 0) > 1 ? ` x${s.schedules}` : ""}`;
}

/** The text after a row's name: the schedule clock, then " chat", then the goal last (` goal: ` and its text, dimmed once done or failed; ticket 258) - the goal badge is last so a colour it ends with never affects what follows. */
export function rowBadge(s: Pick<SwitcherSession, "schedules" | "nextFire" | "published" | "goal" | "goalState">, now: Date): string {
  // a leading space and an ASCII prefix, no glyph: ambiguous-width glyphs break the width math the row does on its badge (see scheduleBadge)
  let badge = scheduleBadge(s, now);
  if (s.published) {
    badge += " chat";
  }
  if (s.goal) {
    const flagged = ` goal: ${truncateToWidth(s.goal, 14)}`;
    badge += s.goalState === "done" || s.goalState === "failed" ? dim(flagged) : flagged;
  }
  return badge;
}

/**
 * The one-column marker before a row's name, by priority (tickets 324, 350, 355, 360): a prompt waiting on the user ("!") first,
 * then something that ended badly (a red "x": a failed subagent, or a goal the agent gave up on), then a goal that needs the
 * user's help (an amber "?"), then a done goal (a green check), then the session's activity.
 */
export function rowMarker(s: Pick<SwitcherSession, "note" | "descendantsWaiting" | "subagentFail" | "goalState" | "state" | "starting">, now = Date.now()): string {
  if (s.note === WAITING_NOTE || s.descendantsWaiting) {
    return attention("!");
  }
  if (s.subagentFail || s.goalState === "failed") {
    return attention("x");
  }
  if (s.goalState === "needs-help") {
    return streamingStyle("?");
  }
  if (s.goalState === "done") {
    return success("\u2713");
  }
  return s.state === "streaming" || s.starting ? streamingStyle(spinnerFrame(now)) : MARKERS[s.state];
}

export type SessionState = "streaming" | "idle" | "inactive" | "dead" | "compacting";

/** Has a live pi child (as opposed to a file on disk, or a child that died). */
export function isLiveState(state: SessionState): boolean {
  return state === "streaming" || state === "idle" || state === "compacting";
}

export interface SwitcherSession {
  /** Canonical key: absolute session file path (or daemon:N before flush). */
  key: string;
  name: string;
  group?: string;
  state: SessionState;
  /** Daemon session id when the session is live. */
  daemonId?: number;
  /** Session UUID, for group assignments. */
  sessionId?: string;
  cwd?: string;
  note?: string;
  /** Active schedules and the soonest next fire (epoch ms), for the row's clock marker. */
  schedules?: number;
  /** Published to chat (ticket 269): the row says so. */
  published?: boolean;
  nextFire?: number;
  /** The session's goal (ticket 258), flagged in the badge, dimmed once done or failed; its state (tickets 355, 360) also picks the row's marker, and its stamp is what opening the row acknowledges. */
  goal?: string;
  goalState?: GoalState;
  goalAt?: number;
  /** The /comment text: not drawn, only searched by the filter. */
  comment?: string;
  /** Preformatted age of the last request/response, e.g. "30s", "2h". */
  age?: string;
  /** The same age in ms, for colouring; undefined when never used. */
  ageMs?: number;
  /** Parked with /park: shown in the oldest colour until used again. */
  parked?: boolean;
  /** Short model id, e.g. "glm-5.3-flash". */
  model?: string;
  /** Live in an external pi process: [pi] prefix + dimmed until selected. */
  muted?: boolean;
  /** A subagent that has ended and whose parent has the result: dimmed until selected. undefined = not known to be one. */
  finished?: boolean;
  /** A subagent that ended badly (limit, failed, stopped): the row shows the dead glyph in the attention style - the same glyph as a crashed session, on purpose, with the description saying why - and dimmed like other finished rows. */
  subagentFail?: boolean;
  /** Tree fields (session-tree.ts): set when the list is arranged under parents. */
  depth?: number;
  parentId?: string;
  descendants?: number;
  descendantsWorking?: number;
  descendantsParked?: number;
  descendantsWaiting?: number;
  /** Subagent spawns this session asked for that wait for a free slot (ticket 345): counted on the row, never rows of their own. */
  spawnsQueued?: number;
  /** Its child is being started (ticket 352): the row spins though the session is not active yet. */
  starting?: boolean;
  /** First user message, shown in the description column when idle-ish. */
  description?: string;
}

const MARKERS: Record<SessionState, string> = {
  streaming: "*",
  idle: "·",
  inactive: "-",
  dead: "x",
  compacting: "c",
};

const DESC_MIN = 20;
const dim = (s: string) => (s ? themeDim(s) : "");

function visibleLen(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

type Row = { kind: "header"; title: string; count: number; collapsed: boolean; tldr: string } | { kind: "session"; s: SwitcherSession };

export class Switcher extends Container implements Focusable {
  focused = false;
  sessions: SwitcherSession[] = [];
  /** Every session row arranged and sorted, before external and /filter hiding - parked lookups and below-maps need the whole list. */
  orderedAll: SwitcherSession[] = [];
  groups: string[] = [];
  assignments: Record<string, string | null> = {};
  counts = { running: 0, waiting: 0 };
  /** Aggregate token/cost rollup across all sessions (daemon-tracked). */
  budget = { cost: 0, tokens: 0 };
  private hintText = "";
  private hintIsAlert = false;

  get hint(): string {
    return this.hintText;
  }

  /** Any plain hint replaces an alert. */
  set hint(text: string) {
    this.hintText = text;
    this.hintIsAlert = false;
  }

  /** Show `text` in the error colour: the command just typed cannot do what it says. */
  alert(text: string): void {
    this.hintText = text;
    this.hintIsAlert = true;
  }
  /** Group titles whose sessions are hidden (ignored while a filter is on, so matches show). */
  collapsed = new Set<string>();
  /** Shown in the title line while a filter is on; the filter also hides groups with no matching sessions, and while it is set nothing is folded. Only a filter may set it: see hiddenNote. */
  filterNote = "";
  /** Shown beside the filter note: sessions left out of the list (outside sessions, /external). Not a filter, so folding and empty groups behave as usual (ticket 248). */
  hiddenNote = "";
  /** With a filter on: whether an empty group's name matches it (such a group still shows). */
  groupMatches?: (title: string) => boolean;
  /** Terminal rows; the controller injects a live provider (resize-safe). */
  height = 24;
  heightProvider?: () => number;

  onShiftSession?: (delta: number, s: SwitcherSession) => void;
  onShiftGroup?: (delta: number, title: string) => void;

  private rows: Row[] = [];
  private selRow = 0;
  selectedKey: string | null = null;
  /** Set when a group header is highlighted (group-reorder mode). */
  private selectedHeader: string | null = null;

  /** Rebuild rows, keeping the selection on the same session. */
  refresh(): void {
    const byGroup = new Map<string, SwitcherSession[]>();
    for (const s of this.sessions) {
      const g = s.group ?? "";
      const list = byGroup.get(g) ?? [];
      list.push(s);
      byGroup.set(g, list);
    }
    const ordered: SwitcherSession[] = [];
    const rows: Row[] = [];
    // Empty groups stay visible (deletable, usable as move targets).
    const pushGroup = (title: string, list: SwitcherSession[] | undefined, isGroup = true) => {
      if (this.filterNote && !list?.length && !(isGroup && this.groupMatches?.(title))) {
        return;
      }
      const collapsed = !this.filterNote && this.collapsed.has(title) && (list?.length ?? 0) > 0;
      rows.push({ kind: "header", title, count: list?.length ?? 0, collapsed, tldr: collapsed ? groupTldr(list ?? []) : "" });
      // hidden sessions (group folded, a parent folded, a parked child) stay in `ordered`
      // - their order and group still count - but get no row
      const shown = collapsed ? new Set<SwitcherSession>() : new Set(visibleRows(list ?? [], this.collapsed, !!this.filterNote));
      for (const s of list ?? []) {
        if (shown.has(s)) {
          rows.push({ kind: "session", s });
        }
        ordered.push(s);
      }
    };
    pushGroup("(ungrouped)", byGroup.get(""), false);
    for (const g of this.groups) {
      pushGroup(g, byGroup.get(g));
    }
    if (this.debugLog) {
      try {
        appendFileSync(this.debugLog, `REFRESH rows=${rows.length} ordered=${ordered.length} selKey=${JSON.stringify(this.selectedKey)}\n`);
      } catch {
        // debug only
      }
    }
    this.rows = rows;
    this.sessions = ordered;
    if (this.selectedHeader !== null) {
      // Keep the grabbed header highlighted across its own reorder.
      const hr = rows.findIndex((r) => r.kind === "header" && r.title === this.selectedHeader);
      if (hr !== -1) {
        this.selRow = hr;
        return;
      }
      this.selectedHeader = null;
    }
    let at = rows.findIndex((r) => r.kind === "session" && r.s.key === this.selectedKey);
    if (at === -1) {
      const hidden = ordered.find((s) => s.key === this.selectedKey);
      // a folded parent stands in for the child that vanished into it
      let cover = hidden?.parentId;
      while (hidden && cover) {
        const parent = ordered.find((s) => s.sessionId === cover);
        const row = parent ? rows.findIndex((r) => r.kind === "session" && r.s === parent) : -1;
        if (parent && row !== -1) {
          this.selectedKey = parent.key;
          this.selRow = row;
          return;
        }
        cover = parent?.parentId;
      }
      if (hidden) {
        // its group was collapsed: the header stands in for it
        const title = hidden.group ?? "(ungrouped)";
        this.selectedKey = null;
        this.selectedHeader = title;
        this.selRow = Math.max(0, rows.findIndex((r) => r.kind === "header" && r.title === title));
        return;
      }
      // No/stale selection: default to the first session shown (row 0 is a header).
      at = rows.findIndex((r) => r.kind === "session");
      this.selectedKey = at === -1 ? null : (rows[at] as { s: SwitcherSession }).s.key;
    }
    this.selRow = Math.max(0, at);
  }

  /** Move the highlight to the session with this UUID, if it has a row. */
  selectSessionId(uuid: string): void {
    const at = this.rows.findIndex((r) => r.kind === "session" && r.s.sessionId === uuid);
    const row = this.rows[at];
    if (row?.kind === "session") {
      this.selRow = at;
      this.selectedKey = row.s.key;
      this.selectedHeader = null;
    }
  }

  /** Select the entry that follows `key` in display order (or the previous
   * one when it is last) - called before a delete so the cursor stays put. */
  selectNextAfter(key: string): void {
    const at = this.sessions.findIndex((s) => s.key === key);
    if (at === -1) {
      return;
    }
    const next = this.sessions[at + 1] ?? this.sessions[at - 1];
    if (next) {
      this.selectedKey = next.key;
      this.selectedHeader = null;
    }
  }

  current(): SwitcherSession | undefined {
    const row = this.rows[this.selRow];
    return row?.kind === "session" ? row.s : undefined;
  }

  /** The currently highlighted row as a spawn anchor (a header's title, a session's group), or nothing (ticket 326). */
  spawnAnchor(): SpawnRow | undefined {
    const row = this.rows[this.selRow];
    if (!row) {
      return undefined;
    }
    if (row.kind === "header") {
      return { kind: "header", title: row.title };
    }
    return { kind: "session", group: row.s.group };
  }

  currentIsHeader(): boolean {
    return this.rows[this.selRow]?.kind === "header";
  }

  /** Whether the highlighted group header is folded; undefined when a session (or nothing) is highlighted. */
  currentHeaderFolded(): boolean | undefined {
    const row = this.rows[this.selRow];
    return row?.kind === "header" ? row.collapsed : undefined;
  }

  /** True when the highlighted group header has no sessions (nothing to fold). */
  currentHeaderEmpty(): boolean {
    const row = this.rows[this.selRow];
    return row?.kind === "header" && row.count === 0;
  }

  currentHeaderTitle(): string {
    const row = this.rows[this.selRow];
    return row?.kind === "header" ? row.title : "";
  }

  debugLog?: string;

  move(delta: number): void {
    // Headers ARE selectable: a highlighted header is how you grab a group
    // for shift+up/down reordering.
    const next = Math.max(0, Math.min(this.selRow + delta, this.rows.length - 1));
    if (this.debugLog) {
      try {
        appendFileSync(this.debugLog, `MOVE d=${delta} selRow=${this.selRow} rows=${this.rows.length} next=${next}\n`);
      } catch {
        // debug only
      }
    }
    if (next === this.selRow) {
      return;
    }
    this.selRow = next;
    const row = this.rows[next];
    if (row.kind === "session") {
      this.selectedKey = row.s.key;
      this.selectedHeader = null;
    } else {
      this.selectedKey = null;
      this.selectedHeader = row.title;
    }
  }

  /** shift+up/down on the current row: relocate a session or reorder a group. */
  shiftMove(delta: number): void {
    if (this.currentIsHeader()) {
      const title = this.currentHeaderTitle();
      if (title === "(ungrouped)") {
        this.hint = "(ungrouped) always stays on top";
        return;
      }
      this.selectedHeader = title;
      this.onShiftGroup?.(delta, title);
      return;
    }
    const s = this.current();
    if (s) {
      this.onShiftSession?.(delta, s);
    }
  }

  render(width: number): string[] {
    const height = Math.max(6, this.heightProvider?.() ?? this.height);
    const notice = [this.filterNote, this.hiddenNote].filter(Boolean).join("   ");
    const budget = Math.max(4, height - 6 - (notice ? 1 : 0));

    // The session column is fixed at the longest name's width - names are
    // never cut. When the window is too narrow, columns drop in order:
    // summary first, then model. Age always stays.
    let maxName = 0;
    for (const s of this.sessions) {
      maxName = Math.max(maxName, visibleLen(`${MARKERS[s.state]} ${this.treePrefix(s)}${s.name}${rowBadge(s, new Date())}`) + 3);
    }
    const nameWidth = Math.max(18, maxName + 1);
    const hasModel = this.sessions.some((s) => s.model);
    const GAP = "    ";
    const ageW = 5;
    const modelW = 14;
    let showModel = hasModel;
    let showSummary = true;
    let summaryWidth =
      width - nameWidth - GAP.length - ageW - GAP.length - (showModel ? modelW + GAP.length : 0) - GAP.length;
    if (summaryWidth < DESC_MIN) {
      showModel = false;
      summaryWidth = width - nameWidth - GAP.length - ageW - GAP.length;
    }
    if (summaryWidth < DESC_MIN) {
      showSummary = false;
    }

    const lines: string[] = [];
    const budgetText =
      this.budget.cost > 0 ? ` \u00b7 $${this.budget.cost.toFixed(2)} \u00b7 ${fmtTokens(this.budget.tokens)} tok` : "";
    lines.push(dim(`toriel  ${this.counts.running} running, ${this.counts.waiting} waiting on permission${budgetText}`));
    if (notice) {
      lines.push(attention(truncateToWidth(notice, width)));
    }

    const labelCells: string[] = ["Session".padEnd(nameWidth), "Age".padEnd(ageW)];
    if (showModel) {
      labelCells.push("Model".padEnd(modelW));
    }
    if (showSummary) {
      labelCells.push("Summary");
    }
    lines.push(header(truncateToWidth(labelCells.join(GAP), width)));
    lines.push(dim("\u2500".repeat(width)));

    let start = 0;
    if (this.rows.length > budget) {
      start = Math.max(0, Math.min(this.selRow - Math.floor(budget / 2), this.rows.length - budget));
    }
    const visible = this.rows.slice(start, start + budget);
    for (let i = 0; i < budget; i++) {
      const row = visible[i];
      if (!row) {
        lines.push("");
        continue;
      }
      if (row.kind === "header") {
        const isSelHeader = this.selectedHeader === row.title && this.selectedKey === null;
        // an empty group has nothing to fold but still gets the open arrow, so it reads as a group, not a session
        const glyph = row.collapsed ? "\u25b8" : "\u25be";
        const title = `${glyph} ${oneLine(row.title)}`;
        const tldr = row.collapsed ? `   ${row.tldr}` : "";
        lines.push(truncateToWidth(isSelHeader ? selected(title + tldr) : groupTitle(title) + dim(tldr), width));
        continue;
      }
      const s = row.s;
      const isSel = s.key === this.selectedKey;
      const marker = rowMarker(s);
      const markerText = isSel ? marker : dim(marker);
      const displayName = this.treePrefix(s) + (s.muted ? `[pi] ${oneLine(s.name)}` : oneLine(s.name));
      const badge = rowBadge(s, new Date());
      // only the badge's visible width counts: its dim styling is escape codes, which padEnd and truncate would count as columns
      const badgeWidth = nameWidth - 3 - visibleLen(badge);
      const bodyCell = truncateToWidth(displayName, badgeWidth).padEnd(badgeWidth);
      // recency colours; the selected row keeps its accent, external ones stay dim
      const body = (isSel ? bodyCell : s.muted || s.finished ? dim(bodyCell) : byAge(s.ageMs, bodyCell)) + (isSel ? badge : dim(badge));
      const ageText = truncateToWidth(s.age ?? "-", ageW).padEnd(ageW);
      const ageCell = isSel ? dim(ageText) : byAge(s.muted || s.finished ? undefined : s.ageMs, ageText);
      let line = `${markerText}  ${body}`;
      line += GAP + ageCell;
      if (showModel) {
        const modelCell = dim(truncateToWidth(s.model ?? "-", modelW).padEnd(modelW));
        line += GAP + modelCell;
      }
      if (showSummary) {
        const desc = this.descriptionFor(s);
        if (desc) {
          line += GAP + dim(truncateToWidth(desc, Math.max(DESC_MIN, summaryWidth)));
        }
      }
      lines.push(isSel ? selected(line) : line);
    }

    lines.push("");
    const hintLine = truncateToWidth(this.hintText, width);
    lines.push(this.hintIsAlert ? attention(hintLine) : dim(hintLine));

    // Pad to a constant height and tint every line so the switcher's bounds
    // are visible against whatever is behind it.
    while (lines.length < height) {
      lines.push("");
    }
    return lines.slice(0, height).map((line) => paintLine(line, width));
  }

  /** Indent and fold arrow in front of a name: children hang one indent step past their parent's fold arrow (so the fold triangle and the branch mark never share a column, at any depth); parents show whether they are open. */
  private treePrefix(s: SwitcherSession): string {
    const depth = s.depth ?? 0;
    const branch = depth > 0 ? `${"  ".repeat(2 * depth - 1)}\u2514 ` : "";
    const hasKids = (s.descendants ?? 0) > 0;
    const folded = hasKids && !this.filterNote && s.sessionId !== undefined && this.collapsed.has(s.sessionId);
    return branch + (hasKids ? (folded ? "\u25b8 " : "\u25be ") : "");
  }

  private descriptionFor(s: SwitcherSession): string {
    const kids = childNote(s);
    const own = this.ownDescription(s);
    return kids ? (own ? `${kids} - ${own}` : kids) : own;
  }

  private ownDescription(s: SwitcherSession): string {
    if (s.note === "waiting on permission" || s.note === "view-only") {
      return s.note;
    }
    if (s.state === "dead") {
      return "crashed - prompt respawns";
    }
    if (s.state === "compacting") {
      return "compacting";
    }
    const desc = oneLine(s.description ?? "");
    if (desc) {
      return desc;
    }
    if (s.state === "inactive") {
      return "inactive";
    }
    return "working";
  }
}
