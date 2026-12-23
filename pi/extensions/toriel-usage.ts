// toriel usage: reports the account's quota / spend for the session's provider
// to toriel, which shows it in its status bar. Runs only in children the toriel
// daemon starts (TORIEL_CHILD), so plain pi sessions are untouched.
//
// The API key never leaves this process: the key is looked up through pi's own
// model registry, used for one request to the provider, and only the resulting
// percentages go back, as a setStatus record under "toriel-usage" (JSON, see
// UsageReport in src/shared.ts). toriel normalizes by provider, so a new
// provider is one adapter here, and a non-pi backend (Claude Code) can produce
// the same report from its own data.
//
// Adapters (provider chosen by the model's base URL):
//   z.ai / bigmodel.cn  GET <origin>/api/monitor/usage/quota/limit  (5h and weekly token windows)
//   LiteLLM             GET <origin>/key/info                        (spend vs max_budget)
//                       or, when the key may not call that route, the x-litellm-key-spend
//                       header on every ordinary response (spend only; the budget is unknown)
//   AgentGateway        GET <origin>/api/budgets/status              (per-key budgets, USD or Tokens,
//                       decimals as strings; the key as bearer, which the gateway's UI access
//                       policy must accept, or the endpoint only answers a login redirect)
// Bifrost has no documented read endpoint for a virtual key's usage yet.
//
// The same numbers are offered to the agent as the `toriel_usage` tool, so it can
// check how much of the budget is left before starting something large.

// Only the slice of pi's extension API this file uses, so it type-checks (and is
// testable) without pi's packages on its import path.
interface Ctx {
  model?: { provider: string; baseUrl: string };
  sessionManager?: { getBranch(): Array<{ type?: string; message?: { role?: string; usage?: { totalTokens?: number; cost?: { total?: number } } } }> };
  modelRegistry: { getApiKeyForProvider(provider: string): Promise<string | undefined> };
  ui: { setStatus(key: string, text: string | undefined): void };
}
interface Pi {
  on(event: "session_start" | "model_select" | "agent_end", handler: (event: unknown, ctx: Ctx) => void): unknown;
  on(event: "after_provider_response", handler: (event: { headers: Record<string, string> }, ctx: Ctx) => void): unknown;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    parameters: unknown;
    execute(toolCallId: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: Ctx): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }>;
  }): void;
}

export const STATUS_KEY = "toriel-usage";
const MIN_INTERVAL_MS = 60_000;
const TIMEOUT_MS = 5_000;

export interface UsageWindow {
  label: string;
  pct: number;
  resetsAt?: number;
  /** Credits used and the window's allowance, when the provider says (z.ai plans are credit-based, AgentGateway budgets their unit). */
  used?: number;
  limit?: number;
  /** The unit of used/limit when they are money or tokens (AgentGateway budgets), or credits when absent (z.ai). */
  unit?: "usd" | "tokens";
}

export interface UsageReport {
  v: 1;
  provider: string;
  source: "zai" | "litellm" | "agentgateway";
  plan?: string;
  windows: UsageWindow[];
  spend?: { used: number; max?: number; resetsAt?: number };
  at: number;
}

export type AdapterName = "zai" | "litellm" | "agentgateway";

/**
 * Which adapter, if any, serves a provider. z.ai is recognised by its hosts;
 * LiteLLM and AgentGateway by the provider id or host containing "litellm"
 * or "agentgateway" (both are self-hosted proxies, so there is no fixed host
 * to match).
 */
export function adapterFor(provider: string, baseUrl: string | undefined): AdapterName | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl ?? "");
  } catch {
    return undefined;
  }
  if (url.hostname === "api.z.ai" || url.hostname === "open.bigmodel.cn") {
    return "zai";
  }
  if (/litellm/i.test(provider) || /litellm/i.test(url.hostname)) {
    return "litellm";
  }
  if (/agentgateway|agent-gateway/i.test(provider) || /agentgateway|agent-gateway/i.test(url.hostname)) {
    return "agentgateway";
  }
  return undefined;
}

/** z.ai's coding-plan quota: unit 3 = rolling 5h, 6 = weekly (5 = monthly, not shown). */
export function parseZai(json: unknown): { plan?: string; windows: UsageWindow[] } | undefined {
  const body = json as { code?: number; data?: { level?: string; limits?: Array<{ unit?: number; percentage?: number; nextResetTime?: number; usage?: number; currentValue?: number }> } };
  if (body?.code !== 200 || !Array.isArray(body.data?.limits)) {
    return undefined;
  }
  const labels: Record<number, string> = { 3: "5h", 6: "7d" };
  const windows: UsageWindow[] = [];
  for (const limit of body.data.limits) {
    const label = limit.unit === undefined ? undefined : labels[limit.unit];
    if (label && typeof limit.percentage === "number") {
      // z.ai's "usage" is the allowance and "currentValue" what has been used
      const credits = typeof limit.usage === "number" && typeof limit.currentValue === "number" ? { used: limit.currentValue, limit: limit.usage } : {};
      windows.push({ label, pct: limit.percentage, resetsAt: limit.nextResetTime, ...credits });
    }
  }
  windows.sort((a, b) => a.label.localeCompare(b.label)); // "5h" before "7d"
  return { plan: body.data?.level, windows };
}

/** LiteLLM /key/info: spend against max_budget (the budget may be unset). */
export function parseLitellm(json: unknown): { used: number; max?: number; resetsAt?: number } | undefined {
  const info = (json as { info?: { spend?: number; max_budget?: number | null; budget_reset_at?: string | null } })?.info;
  if (typeof info?.spend !== "number") {
    return undefined;
  }
  const reset = info.budget_reset_at ? Date.parse(info.budget_reset_at) : NaN;
  return {
    used: info.spend,
    max: typeof info.max_budget === "number" ? info.max_budget : undefined,
    resetsAt: Number.isNaN(reset) ? undefined : reset,
  };
}

/**
 * AgentGateway /api/budgets/status: every budget the gateway tracks, decimals arriving as
 * strings (camelCase). A budget without a window never resets, and an expired one reports
 * zero use. Rows that cannot be parsed - and units the gateway does not name USD or
 * Tokens - are skipped, and no usable budget, no report. The reply covers every API key's
 * budgets (labels lead with the key's name when there are several), and the USD budget
 * that is the furthest along carries the $spend figure; token budgets render as windows
 * only.
 */
export function parseAgentgateway(json: unknown): { windows: UsageWindow[]; spend?: { used: number; max: number; resetsAt?: number } } | undefined {
  const rows = (json as { budgets?: unknown } | undefined)?.budgets;
  if (!Array.isArray(rows) || rows.length === 0) {
    return undefined;
  }
  const budgets: Array<{ apiKey: string; name: string; unit: "usd" | "tokens"; amount: number; used: number; resetsAt?: number }> = [];
  for (const row of rows) {
    const r = row as { apiKeyName?: unknown; name?: unknown; limit?: { unit?: unknown; amount?: unknown }; usage?: { used?: unknown }; window?: { end?: unknown } } | null | undefined;
    // the decimals arrive as strings; a blank or missing one is not a 0
    if (typeof r?.limit?.amount !== "string" || typeof r?.usage?.used !== "string") {
      continue;
    }
    const amount = Number(r.limit.amount);
    const used = Number(r.usage.used);
    const unitRaw = typeof r.limit.unit === "string" ? r.limit.unit.toUpperCase() : "";
    const unit = unitRaw === "USD" ? ("usd" as const) : unitRaw === "TOKENS" ? ("tokens" as const) : undefined;
    if (unit === undefined || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(used) || used < 0) {
      continue;
    }
    const resetsAt = typeof r.window?.end === "number" && r.window.end > 0 ? r.window.end : undefined;
    // server text reaches the status bar as-is: keep ALL control characters (\p{Cc} is C0 and
    // C1: escape, CSI, OSC) out and the label short
    const clean = (s: string) => s.replace(/\p{Cc}/gu, "").slice(0, 32);
    budgets.push({ apiKey: typeof r.apiKeyName === "string" ? clean(r.apiKeyName) : "", name: clean(typeof r.name === "string" && r.name.trim() !== "" ? r.name.trim() : "budget"), unit, amount, used, resetsAt });
  }
  if (budgets.length === 0) {
    return undefined;
  }
  // CLI-made budget names lead with the unit ("usd-24h"): the label is the window it covers; a
  // stripped name that two budgets share falls back to the full name for every one of them, and
  // when the gateway holds more than one API key every label leads with its key's name
  const manyKeys = new Set(budgets.map((b) => b.apiKey).filter(Boolean)).size > 1;
  const lead = (b: { apiKey: string }) => (manyKeys && b.apiKey ? `${b.apiKey}/` : "");
  // the key prefix joins the short name BEFORE collisions are counted, so two keys that each
  // have a "24h" budget keep their clean labels and only true same-key ties fall back
  const shorts = budgets.map((b) => lead(b) + (b.name.replace(/^(usd|tokens)[-._\s]+/i, "") || b.name));
  const reused = (label: string) => shorts.filter((s) => s === label).length > 1;
  const bases = budgets.map((b, i) => (reused(shorts[i]) ? lead(b) + b.name : shorts[i]));
  const taken = new Set<string>();
  const windows = budgets.map((b, i) => {
    let label = bases[i];
    let n = 2;
    while (taken.has(label)) {
      label = `${bases[i]} ${n++}`;
    }
    taken.add(label);
    return { label, unit: b.unit, pct: (b.used / b.amount) * 100, used: b.used, limit: b.amount, resetsAt: b.resetsAt };
  });
  const usd = budgets.filter((b) => b.unit === "usd");
  const spend = usd.length === 0 ? undefined : usd.reduce((a, b) => (b.used / b.amount > a.used / a.amount ? b : a));
  return { windows, spend: spend ? { used: spend.used, max: spend.amount, resetsAt: spend.resetsAt } : undefined };
}

const fmtLeft = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) {
    return `${m}m`;
  }
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${m % 60 ? ` ${m % 60}m` : ""}` : `${Math.floor(h / 24)}d`;
};

/** What the agent is told: plain sentences, with the time until each limit resets. */
export function describeUsage(report: UsageReport, now = Date.now()): string {
  const reset = (at: number | undefined) => (at && at > now ? `, resets in ${fmtLeft(at - now)}` : "");
  const lines = [`Provider ${report.provider}${report.plan ? ` (plan: ${report.plan})` : ""}:`];
  if (report.source === "zai") {
    for (const w of report.windows) {
      const credits = w.used !== undefined && w.limit !== undefined ? ` (${w.used.toLocaleString("en-US")} of ${w.limit.toLocaleString("en-US")} credits, ${Math.max(0, w.limit - w.used).toLocaleString("en-US")} left)` : "";
      lines.push(`- ${w.label} window: ${Math.round(w.pct)}% used${credits}${reset(w.resetsAt)}`);
    }
  } else if (report.source === "agentgateway") {
    for (const w of report.windows) {
      const figure =
        w.unit === "usd" && w.used !== undefined && w.limit !== undefined
          ? `$${w.used.toFixed(2)} of $${w.limit.toFixed(2)} used`
          : w.used !== undefined && w.limit !== undefined
            ? `${w.used.toLocaleString("en-US")} of ${w.limit.toLocaleString("en-US")} tokens used`
            : "";
      lines.push(`- ${w.label}: ${figure}${figure ? " " : ""}(${Math.round(w.pct)}%)${reset(w.resetsAt)}`);
    }
  } else if (report.spend) {
    const { used, max, resetsAt } = report.spend;
    lines.push(
      max
        ? `- budget: $${used.toFixed(2)} of $${max.toFixed(2)} used (${Math.round((used / max) * 100)}%)${reset(resetsAt)}`
        : `- spend: $${used.toFixed(2)} so far in the current budget period (no budget limit set)${reset(resetsAt)}`,
    );
  }
  lines.push(`(checked ${fmtLeft(Math.max(0, now - report.at))} ago)`);
  return lines.join("\n");
}

/**
 * LiteLLM reports the key's running spend on every response. The budget is not
 * in the headers (unless a newer version adds x-litellm-key-max-budget), so it
 * is carried over from an earlier /key/info report when there was one.
 */
export function reportFromHeaders(provider: string, headers: Record<string, string>, prev: UsageReport | undefined, now = Date.now()): UsageReport | undefined {
  const get = (name: string) => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
  const used = Number.parseFloat(get("x-litellm-key-spend") ?? "");
  if (!Number.isFinite(used)) {
    return undefined;
  }
  const headerMax = Number.parseFloat(get("x-litellm-key-max-budget") ?? "");
  // the budget an earlier lookup found is only this key's: it must not describe another
  // gateway's spend that a model switch left behind in this session
  const own = prev?.source === "litellm" && prev.provider === provider ? prev.spend : undefined;
  const max = Number.isFinite(headerMax) ? headerMax : own?.max;
  const resetsAt = own?.resetsAt;
  const windows = max ? [{ label: "budget", pct: (used / max) * 100, resetsAt }] : [];
  return { v: 1, provider, source: "litellm", windows, spend: { used, max, resetsAt }, at: now };
}

async function getJson(url: string, headers: Record<string, string>, opts: { redirect?: "follow" | "error" | "manual" } = {}): Promise<unknown | undefined> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: opts.redirect });
  if (!res.ok) {
    return res.status === 401 ? Symbol.for("unauthorized") : undefined;
  }
  return res.json();
}

export async function fetchReport(adapter: AdapterName, provider: string, baseUrl: string, key: string): Promise<UsageReport | undefined> {
  const origin = new URL(baseUrl).origin;
  const now = Date.now();
  if (adapter === "agentgateway") {
    // UI/admin API on the gateway's own origin. It sits behind the UI access policy: a request it
    // will not take answers a redirect to the login page, so redirects are not followed and a
    // refused key is a plain 401 - both leave the status bar as it was
    const json = await getJson(`${origin}/api/budgets/status`, { Authorization: `Bearer ${key}` }, { redirect: "manual" });
    const parsed = typeof json === "object" && json !== null ? parseAgentgateway(json) : undefined;
    return parsed ? { v: 1, provider, source: "agentgateway", ...parsed, at: now } : undefined;
  }
  if (adapter === "zai") {
    const url = `${origin}/api/monitor/usage/quota/limit`;
    // docs disagree on whether the key takes a Bearer prefix: try it, then the bare key
    let json = await getJson(url, { Authorization: `Bearer ${key}` });
    if (json === Symbol.for("unauthorized")) {
      json = await getJson(url, { Authorization: key });
    }
    const parsed = typeof json === "object" ? parseZai(json) : undefined;
    return parsed && parsed.windows.length > 0 ? { v: 1, provider, source: "zai", ...parsed, at: now } : undefined;
  }
  const json = await getJson(`${origin}/key/info`, { Authorization: `Bearer ${key}` });
  const spend = typeof json === "object" ? parseLitellm(json) : undefined;
  if (!spend) {
    return undefined;
  }
  const windows = spend.max ? [{ label: "budget", pct: (spend.used / spend.max) * 100, resetsAt: spend.resetsAt }] : [];
  return { v: 1, provider, source: "litellm", windows, spend, at: now };
}

export default function (pi: Pi) {
  if (!process.env.TORIEL_CHILD) {
    return;
  }
  let last = 0;
  let inFlight = false;
  let latest: UsageReport | undefined;

  const refresh = async (ctx: Ctx, force = false, minIntervalMs = MIN_INTERVAL_MS): Promise<UsageReport | undefined> => {
    const model = ctx.model;
    if (!model || inFlight || (!force && Date.now() - last < minIntervalMs)) {
      return latest;
    }
    const adapter = adapterFor(model.provider, model.baseUrl);
    if (!adapter) {
      return undefined;
    }
    inFlight = true;
    last = Date.now();
    try {
      const key = await ctx.modelRegistry.getApiKeyForProvider(model.provider);
      if (!key) {
        return latest;
      }
      const report = await fetchReport(adapter, model.provider, model.baseUrl, key);
      if (report) {
        latest = report;
        ctx.ui.setStatus(STATUS_KEY, JSON.stringify(report));
      }
    } catch {
      // usage is a nicety: a failed lookup must never disturb the session
    } finally {
      inFlight = false;
    }
    return latest;
  };

  pi.on("session_start", (_event, ctx) => void refresh(ctx, true));
  pi.on("model_select", (_event, ctx) => void refresh(ctx, true));
  pi.on("agent_end", (_event, ctx) => void refresh(ctx));

  // Free numbers from ordinary traffic: also covers keys that may not call /key/info.
  let lastHeaderReport = 0;
  pi.on("after_provider_response", (event, ctx) => {
    const model = ctx.model;
    if (!model || adapterFor(model.provider, model.baseUrl) !== "litellm" || Date.now() - lastHeaderReport < 5_000) {
      return;
    }
    const report = reportFromHeaders(model.provider, event.headers, latest);
    if (report) {
      lastHeaderReport = Date.now();
      latest = report;
      ctx.ui.setStatus(STATUS_KEY, JSON.stringify(report));
    }
  });

  pi.registerTool({
    name: "toriel_usage",
    label: "Usage",
    description:
      "Shows how much of the account's quota or budget is used for the current model's provider (percent per window, or spend against the budget, and when it resets), plus this session's token and cost totals. Use it before starting something large or expensive.",
    promptSnippet: "how much of the provider quota/budget is used",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const report = await refresh(ctx, false, 15_000);
      const turns = (ctx.sessionManager?.getBranch() ?? []).filter((e) => e.type === "message" && e.message?.role === "assistant");
      const tokens = turns.reduce((sum, e) => sum + (e.message?.usage?.totalTokens ?? 0), 0);
      const cost = turns.reduce((sum, e) => sum + (e.message?.usage?.cost?.total ?? 0), 0);
      const session = `This session so far: ${tokens.toLocaleString("en-US")} tokens processed over ${turns.length} model calls${cost > 0 ? `, $${cost.toFixed(2)}` : ""}.`;
      const provider = ctx.model?.provider ?? "unknown";
      const quota = report
        ? describeUsage(report)
        : `No quota or budget information is available for provider ${provider} (only z.ai, LiteLLM and AgentGateway are supported; for LiteLLM the figure appears after the first model response, and the key needs no special route; for AgentGateway the gateway's budgets API must accept this key as the bearer, and the figures come from the budgets it reports).`;
      return { content: [{ type: "text", text: `${quota}\n${session}` }], details: { report } };
    },
  });
}
