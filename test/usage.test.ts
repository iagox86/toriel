import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import http from "node:http";
import { describe, it } from "node:test";
import { adapterFor, describeUsage, fetchReport, reportFromHeaders, parseAgentgateway, parseLitellm, parseZai } from "../pi/extensions/toriel-usage.ts";
import type { SessionMeta, UsageReport } from "../src/shared.ts";
import { buildStatusLine, usageText } from "../src/status.ts";

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("usage adapters", () => {
  it("recognise z.ai on both its hosts and LiteLLM by name, and nothing else", () => {
    assert.equal(adapterFor("zai", "https://api.z.ai/api/coding/paas/v4"), "zai");
    assert.equal(adapterFor("zai-coding-cn", "https://open.bigmodel.cn/api/coding/paas/v4"), "zai");
    assert.equal(adapterFor("litellm", "https://litellm.example.com/v1"), "litellm");
    assert.equal(adapterFor("gw", "https://litellm.example.com/v1"), "litellm");
    assert.equal(adapterFor("agentgateway", "https://agentgateway.shiverthorn.com/v1"), "agentgateway");
    assert.equal(adapterFor("work-agent-gateway", "https://gw.example.com/v1"), "agentgateway");
    assert.equal(adapterFor("gw", "https://agentgateway.example.com/v1"), "agentgateway");
    assert.equal(adapterFor("agw", "https://open.example.com/v1"), undefined);
    assert.equal(adapterFor("x", undefined), undefined);
  });

  it("read z.ai's 5h and weekly windows by unit, not by position, ignoring the monthly one", () => {
    const parsed = parseZai({
      code: 200,
      data: {
        level: "lite",
        limits: [
          { type: "TOKENS_LIMIT", unit: 6, percentage: 4, nextResetTime: 2000 },
          { type: "TIME_LIMIT", unit: 5, percentage: 12, nextResetTime: 3000 },
          { type: "TOKENS_LIMIT", unit: 3, percentage: 16.5, nextResetTime: 1000 },
        ],
      },
    });
    assert.deepEqual(parsed, {
      plan: "lite",
      windows: [
        { label: "5h", pct: 16.5, resetsAt: 1000 },
        { label: "7d", pct: 4, resetsAt: 2000 },
      ],
    });
  });

  it("reject a z.ai reply that is not a success envelope", () => {
    assert.equal(parseZai({ code: 401, msg: "bad key" }), undefined);
    assert.equal(parseZai(null), undefined);
  });

  it("read LiteLLM spend and an optional budget", () => {
    assert.deepEqual(parseLitellm({ info: { spend: 3.5, max_budget: 25, budget_reset_at: "2026-11-01T00:00:00Z" } }), {
      used: 3.5,
      max: 25,
      resetsAt: Date.parse("2026-11-01T00:00:00Z"),
    });
    assert.deepEqual(parseLitellm({ info: { spend: 1, max_budget: null } }), { used: 1, max: undefined, resetsAt: undefined });
    assert.equal(parseLitellm({ info: {} }), undefined);
  });

  it("read AgentGateway's budgets: strings to numbers, the unit prefix stripped from the label", () => {
    const parsed = parseAgentgateway({
      observedAt: 1,
      budgets: [
        { apiKeyName: "ron", name: "tokens-24h", limit: { unit: "Tokens", amount: "500000" }, usage: { used: "12500", remaining: "487500", exceeded: false }, window: { start: 0, end: 900, durationMs: 86_400_000, expired: false }, onBudgetExceeded: "Block", updatedAt: 1 },
        { apiKeyName: "ron", name: "usd-month", limit: { unit: "USD", amount: "100" }, usage: { used: "2.50", remaining: "97.50", exceeded: false }, window: { start: 0, end: null, durationMs: null, expired: false }, onBudgetExceeded: "Audit", updatedAt: 1 },
      ],
    });
    assert.deepEqual(parsed, {
      windows: [
        { label: "24h", unit: "tokens", pct: 2.5, used: 12500, limit: 500000, resetsAt: 900 },
        { label: "month", unit: "usd", pct: 2.5, used: 2.5, limit: 100, resetsAt: undefined },
      ],
      spend: { used: 2.5, max: 100, resetsAt: undefined },
    });
  });

  it("carry the spend of the AgentGateway budget that is furthest along when a key has several", () => {
    const parsed = parseAgentgateway({
      budgets: [
        { name: "usd-slow", limit: { unit: "USD", amount: "100000" }, usage: { used: "2.50" } },
        { name: "usd-fast", limit: { unit: "USD", amount: "10" }, usage: { used: "2.50" } },
      ],
    });
    assert.equal(parsed?.spend && parsed.spend.used / parsed.spend.max, 0.25);
    assert.equal(parsed?.spend?.max, 10);
    assert.deepEqual(parsed?.windows.map((w) => [w.label, w.unit]), [["slow", "usd"], ["fast", "usd"]]);
  });

  it("carry the same spend when the furthest-along budget comes first, not last", () => {
    const parsed = parseAgentgateway({
      budgets: [
        { name: "usd-fast", limit: { unit: "USD", amount: "10" }, usage: { used: "2.50" } },
        { name: "usd-slow", limit: { unit: "USD", amount: "100000" }, usage: { used: "2.50" } },
      ],
    });
    assert.equal(parsed?.spend?.max, 10);
  });

  it("keep the full budget name when stripped labels would collide", () => {
    const parsed = parseAgentgateway({
      budgets: [
        { name: "usd-24h", limit: { unit: "USD", amount: "100" }, usage: { used: "2.50" } },
        { name: "tokens-24h", limit: { unit: "Tokens", amount: "400" }, usage: { used: "1" } },
      ],
    });
    assert.deepEqual(parsed?.windows.map((w) => w.label), ["usd-24h", "tokens-24h"]);
  });

  it("lead each label with the key's name when the gateway holds more than one", () => {
    const parsed = parseAgentgateway({
      budgets: [
        { apiKeyName: "ron", name: "tokens-24h", limit: { unit: "Tokens", amount: "400" }, usage: { used: "1" } },
        { apiKeyName: "friend", name: "usd-24h", limit: { unit: "USD", amount: "100" }, usage: { used: "2.50" } },
      ],
    });
    assert.deepEqual(parsed?.windows.map((w) => w.label), ["ron/24h", "friend/24h"]);
  });

  it("strip control characters out of the server-supplied budget and key names", () => {
    const parsed = parseAgentgateway({
      budgets: [
        { apiKeyName: "ron\u001b-1", name: "tokens-\u001b24h", limit: { unit: "Tokens", amount: "400" }, usage: { used: "1" } },
        { apiKeyName: "friend", name: "usd-24h", limit: { unit: "USD", amount: "100" }, usage: { used: "2.50" } },
      ],
    });
    assert.deepEqual(parsed?.windows.map((w) => w.label), ["ron-1/24h", "friend/24h"]);
  });

  it("skip a malformed budget beside usable ones, and a blank decimal is not a zero", () => {
    const parsed = parseAgentgateway({
      budgets: [
        { name: "junk", limit: { unit: "USD", amount: "" }, usage: { used: "0" } },
        { name: "usd-ok", limit: { unit: "USD", amount: "50" }, usage: { used: "12.5" } },
      ],
    });
    assert.deepEqual(parsed?.windows, [{ label: "ok", unit: "usd", pct: 25, used: 12.5, limit: 50, resetsAt: undefined }]);
    assert.deepEqual(parsed?.spend, { used: 12.5, max: 50, resetsAt: undefined });
  });

  it("leave spend unset for token-only AgentGateway budgets", () => {
    const parsed = parseAgentgateway({ budgets: [{ name: "tokens-24h", limit: { unit: "Tokens", amount: "1000" }, usage: { used: "19" } }] });
    assert.equal(parsed?.spend, undefined);
    assert.deepEqual(parsed?.windows, [{ label: "24h", unit: "tokens", pct: 1.9, used: 19, limit: 1000, resetsAt: undefined }]);
  });

  it("reject an AgentGateway reply with no usable budget", () => {
    assert.equal(parseAgentgateway({ budgets: [] }), undefined);
    assert.equal(parseAgentgateway({ budgets: [{ name: "x", limit: { unit: "USD", amount: "abc" } }] }), undefined);
    assert.equal(parseAgentgateway({}), undefined);
    assert.equal(parseAgentgateway(null), undefined);
  });
});

describe("usage in the status bar", () => {
  const now = 10_000_000;
  const report = (over: Partial<UsageReport> = {}): UsageReport => ({
    v: 1,
    provider: "zai",
    source: "zai",
    windows: [
      { label: "5h", pct: 16 },
      { label: "7d", pct: 4 },
    ],
    at: now,
    ...over,
  });

  it("shows each window as a percent", () => {
    assert.equal(plain(usageText(report(), now)!), "5h 16% 7d 4%");
  });

  it("shows spend against a budget, or plain spend without one", () => {
    const budget = report({ source: "litellm", windows: [{ label: "budget", pct: 14 }], spend: { used: 3.5, max: 25 } });
    assert.equal(plain(usageText(budget, now)!), "budget 14% ($3.50/$25.00)");
    const open = report({ source: "litellm", windows: [], spend: { used: 3.5 } });
    assert.equal(plain(usageText(open, now)!), "spend $3.50");
  });

  it("hides a report that is too old to trust", () => {
    assert.equal(usageText(report({ at: now - 31 * 60_000 }), now), undefined);
    assert.equal(usageText(undefined, now), undefined);
  });

  it("puts usage between the context and the cost in the session bar", () => {
    const meta: SessionMeta = {
      id: 1,
      cwd: "/w",
      model: "zai/glm-5.3-flash",
      provider: "zai",
      messageCount: 0,
      streaming: false,
      compacting: false,
      dead: false,
      active: true,
      pendingDialog: false,
      attachedToYou: true,
      attachedElsewhere: false,
      ctxTokens: 1000,
      ctxMax: 200_000,
      cost: 2,
      usage: report({ at: Date.now() }),
    };
    const line = plain(buildStatusLine({ switcherOpen: false, viewing: "/a", stats: { running: 0, waiting: 0, tokens: 0, cost: 0 }, flash: "", meta }));
    assert.match(line, /ctx 1\.0k\/200\.0k 1% \| 5h 16% 7d 4% \| \$2\.00$/);
  });
});

describe("describeUsage", () => {
  const NOW = 1_800_000_000_000;

  it("tells the agent each z.ai window's percent used and when it resets", () => {
    const text = describeUsage(
      { v: 1, provider: "zai", source: "zai", plan: "pro", windows: [{ label: "5h", pct: 16.4, resetsAt: NOW + 130 * 60_000 }, { label: "7d", pct: 4 }], at: NOW - 30_000 },
      NOW,
    );
    assert.match(text, /plan: pro/);
    assert.match(text, /5h window: 16% used, resets in 2h 10m/);
    assert.match(text, /7d window: 4% used\n/);
  });

  it("includes the credits left when z.ai reports them, and parses the real response shape", () => {
    const parsed = parseZai({
      code: 200,
      data: { level: "lite", limits: [{ type: "CREDIT_LIMIT", unit: 6, number: 1, usage: 10000, currentValue: 2500, remaining: 7500, percentage: 25, nextResetTime: NOW + 3600_000 }] },
    });
    const text = describeUsage({ v: 1, provider: "zai", source: "zai", plan: parsed?.plan, windows: parsed?.windows ?? [], at: NOW }, NOW);
    assert.match(text, /7d window: 25% used \(2,500 of 10,000 credits, 7,500 left\), resets in 1h/);
  });

  it("reports LiteLLM spend against its budget, or plain spend when there is no limit", () => {
    const base = { v: 1 as const, provider: "litellm", source: "litellm" as const, windows: [], at: NOW };
    assert.match(describeUsage({ ...base, spend: { used: 12.5, max: 50 } }, NOW), /\$12\.50 of \$50\.00 used \(25%\)/);
    assert.match(describeUsage({ ...base, spend: { used: 3 } }, NOW), /spend: \$3\.00 so far in the current budget period \(no budget limit set\)$/m);
    assert.match(describeUsage({ ...base, spend: { used: 3, resetsAt: NOW + 5 * 3600_000 } }, NOW), /no budget limit set\), resets in 5h/);
  });

  it("tells the agent each AgentGateway budget, dollars from a USD one and tokens from a Tokens one", () => {
    const text = describeUsage(
      {
        v: 1,
        provider: "agentgateway",
        source: "agentgateway",
        windows: [
          { label: "month", unit: "usd", pct: 14, used: 3.5, limit: 25, resetsAt: NOW + 130 * 60_000 },
          { label: "24h", unit: "tokens", pct: 2, used: 7000, limit: 350000, resetsAt: undefined },
        ],
        at: NOW,
      },
      NOW,
    );
    assert.match(text, /- month: \$3\.50 of \$25\.00 used \(14%\), resets in 2h 10m/);
    assert.match(text, /- 24h: 7,000 of 350,000 tokens used \(2%\)\n/);
    assert.doesNotMatch(text, /credits/);
  });
});

describe("reportFromHeaders", () => {
  const NOW = 1_800_000_000_000;

  it("reads LiteLLM's running key spend from a response, whatever the header case", () => {
    const report = reportFromHeaders("litellm", { "X-LiteLLM-Key-Spend": "1.80" }, undefined, NOW);
    assert.equal(report?.spend?.used, 1.8);
    assert.deepEqual(report?.windows, []);
  });

  it("keeps the budget an earlier /key/info lookup found, so the percentage survives", () => {
    const prev = { v: 1 as const, provider: "litellm", source: "litellm" as const, windows: [], spend: { used: 1, max: 10 }, at: NOW - 1 };
    const report = reportFromHeaders("litellm", { "x-litellm-key-spend": "2.5" }, prev, NOW);
    assert.equal(report?.windows[0]?.pct, 25);
  });

  it("does not carry another gateway's budget forward into a LiteLLM header report", () => {
    const prev = { v: 1 as const, provider: "agentgateway", source: "agentgateway" as const, windows: [{ label: "24h", pct: 50, unit: "usd" as const, used: 5, limit: 10 }], spend: { used: 5, max: 10 }, at: NOW - 1 };
    const report = reportFromHeaders("litellm", { "x-litellm-key-spend": "2.5" }, prev, NOW);
    assert.deepEqual(report?.windows, []);
    assert.equal(report?.spend?.max, undefined);
    assert.equal(report?.spend?.resetsAt, undefined);
  });

  it("ignores responses without the header", () => {
    assert.equal(reportFromHeaders("litellm", { "content-type": "json" }, undefined, NOW), undefined);
  });
});

describe("fetchReport against a stand-in AgentGateway", () => {
  type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
  const standIn = async (handler: Handler) => {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };

  it("asks /api/budgets/status with the key as a bearer, and builds the report", async () => {
    let seenPath = "";
    let seenAuth = "";
    const { server, url } = await standIn((req, res) => {
      seenPath = req.url ?? "";
      seenAuth = req.headers.authorization ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ budgets: [{ name: "usd-month", limit: { unit: "USD", amount: "100" }, usage: { used: "2.50" }, window: { end: null } }] }));
    });
    try {
      const report = await fetchReport("agentgateway", "agentgateway", `${url}/v1`, "vk-test");
      assert.equal(seenPath, "/api/budgets/status");
      assert.equal(seenAuth, "Bearer vk-test");
      assert.equal(report?.source, "agentgateway");
      assert.equal(report?.provider, "agentgateway");
      assert.equal(report?.spend?.max, 100);
      assert.deepEqual(report?.windows, [{ label: "month", unit: "usd", pct: 2.5, used: 2.5, limit: 100, resetsAt: undefined }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("gives up silently on a login redirect or a refused key", async () => {
    let loginHits = 0;
    const toLogin = await standIn((req, res) => {
      if (req.url === "/ui/login") {
        loginHits++;
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>sign in</html>");
        return;
      }
      res.writeHead(302, { location: "/ui/login" });
      res.end();
    });
    const html = await standIn((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html></html>");
    });
    const refused = await standIn((_req, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("authentication failed");
    });
    try {
      assert.equal(await fetchReport("agentgateway", "agentgateway", `${toLogin.url}/v1`, "whatever"), undefined, "the redirect is not followed, so no report");
      assert.equal(loginHits, 0, "the login page the redirect names is never fetched");
      assert.equal(await fetchReport("agentgateway", "agentgateway", `${refused.url}/v1`, "vk-wrong"), undefined, "401 for a refused bearer");
      await assert.rejects(() => fetchReport("agentgateway", "agentgateway", `${html.url}/v1`, "k"), SyntaxError, "a 200 non-JSON reply propagates for the caller's catch");
    } finally {
      for (const s of [toLogin.server, html.server, refused.server]) {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    }
  });
});
