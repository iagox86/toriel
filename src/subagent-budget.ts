// How a running subagent's budget reads in the UI ("budget 38k/150k, turn 7/25"). Pure.
import { fmtTokens } from "./format.ts";

export interface BudgetFigures {
  tokens: number;
  budget: number;
  turns: number;
  maxTurns?: number;
}

/** From this share of the budget on, the figure is drawn as a warning. */
export const BUDGET_WARN = 0.8;

/** "budget 38k/150k" plus "turn 7/25" when its profile caps turns; says so when nothing is left to spend. */
export function budgetText(b: BudgetFigures): string {
  const turns = b.maxTurns !== undefined ? `, turn ${b.turns}/${b.maxTurns}` : "";
  if (b.budget <= 0) {
    return `budget none left${turns}`;
  }
  return `budget ${fmtTokens(b.tokens)}/${fmtTokens(b.budget)}${turns}`;
}

/** Whether to draw it as a warning: close to the token cap, or on the last turns. */
export function budgetNearCap(b: BudgetFigures): boolean {
  if (b.budget <= 0 || b.tokens >= b.budget * BUDGET_WARN) {
    return true;
  }
  return b.maxTurns !== undefined && b.turns >= b.maxTurns * BUDGET_WARN;
}

/** The custom message type of the warning (the session bridge's BUDGET_TYPE; a drift test keeps them equal). */
export const BUDGET_WARNING_TYPE = "toriel-budget";
/** Tokens left at which a run is warned, unless 20% of its budget is more (ticket 382). */
export const WARN_TOKENS_LEFT = 25_000;
/**
 * Below this many tokens left a warning is pointless: there is no room for the report it asks for. So a budget under twice
 * this (the line is at most half the budget) gets no token warning, and one big step can jump past the line and this floor
 * at once, leaving none.
 */
export const REPORT_ROOM = 8_000;
/** Turns left at which a run with maxTurns is warned, unless 20% of maxTurns is fewer. */
export const WARN_TURNS_LEFT = 10;

/**
 * The once-per-run warning to a subagent that its budget is nearly spent (ticket 382), or undefined when it is not due. Due
 * when the tokens left fall to the larger of WARN_TOKENS_LEFT and 20% of the budget (never more than half of it, so a small
 * budget is not warned from the start), or, with maxTurns, the turns left to the smaller of WARN_TURNS_LEFT and 20% of them.
 * Not when there is no room left for a report anyway.
 */
export function budgetWarning(b: BudgetFigures): string | undefined {
  if (b.budget <= 0) {
    return undefined;
  }
  const left = b.budget - b.tokens;
  const tokenLine = Math.min(Math.max(WARN_TOKENS_LEFT, b.budget * 0.2), b.budget * 0.5);
  const turnsLeft = b.maxTurns === undefined ? undefined : b.maxTurns - b.turns;
  const turnLine = b.maxTurns === undefined ? undefined : Math.min(WARN_TURNS_LEFT, Math.ceil(b.maxTurns * 0.2));
  const byTokens = left <= tokenLine;
  const byTurns = turnsLeft !== undefined && turnLine !== undefined && turnsLeft <= turnLine;
  if (!byTokens && !byTurns) {
    return undefined;
  }
  if (left < REPORT_ROOM || (turnsLeft !== undefined && turnsLeft < 1)) {
    return undefined;
  }
  const parts = [`about ${fmtTokens(left)} tokens`];
  if (turnsLeft !== undefined) {
    parts.push(`${turnsLeft} turn${turnsLeft === 1 ? "" : "s"}`);
  }
  return [
    `You have ${parts.join(" and ")} of your budget left; at the limit you are stopped mid-step.`,
    "Finish the step you are on, then write your final report: what you found or changed, what is left undone, and anything your parent must know.",
    "Your last message is what your parent receives.",
  ].join(" ");
}
