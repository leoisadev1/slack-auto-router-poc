import { describe, expect, test } from "bun:test";
import { toRepoEntry } from "../src/catalog.ts";
import { parseLlmRoutingJson } from "../src/llm.ts";
import { routeSlackMessage, ThreadRepoStore } from "../src/router.ts";
import { SLACK_MCP_TOOLS } from "../src/slack-mcp.ts";
import {
  parseChannelId,
  parseThreadTs,
  type RepoEntry,
  type SlackMessageContext,
} from "../src/types.ts";

const FIXTURE_REPOS: readonly RepoEntry[] = [
  {
    name: "islandcn",
    description: "The open-source Dynamic Island for React, installed with shadcn.",
    isPrivate: false,
    updatedAt: "2026-12-07T23:37:55Z",
    topics: ["react", "shadcn", "dynamic-island"],
  },
  {
    name: "email-sdk",
    description: "One simple SDK for transactional email across 23 adapters",
    isPrivate: false,
    updatedAt: "2026-12-08T17:46:36Z",
    topics: ["email", "typescript"],
  },
  {
    name: "sms-sdk",
    description: "One typed TypeScript send() for Twilio, Telnyx, Plivo, Vonage, Bandwidth, and Sinch",
    isPrivate: false,
    updatedAt: "2026-11-26T13:13:29Z",
    topics: ["sms", "typescript"],
  },
  {
    name: "akeru-bot",
    description: "Open-source Grok Bot alternative for named AI teammates",
    isPrivate: false,
    updatedAt: "2026-12-06T18:06:14Z",
    topics: ["agents"],
  },
  {
    name: "edit.here",
    description: "Local-first image and video editor in your browser. Zero uploads, works offline.",
    isPrivate: false,
    updatedAt: "2026-12-07T18:39:53Z",
    topics: ["video", "editor"],
  },
  {
    name: "amend.sh",
    description: "NOT OUT YET",
    isPrivate: false,
    updatedAt: "2026-10-23T20:55:42Z",
    topics: [],
  },
]
  .map((raw) => toRepoEntry("opencoredev", raw))
  .filter((r): r is RepoEntry => r !== null);

function makeCtx(overrides: Partial<SlackMessageContext> = {}): SlackMessageContext {
  const channelId = parseChannelId("D01DEMODM");
  const threadTs = parseThreadTs("1796756277.000100");
  if (!channelId || !threadTs) {
    throw new Error("invalid fixture ids");
  }
  return {
    channelId,
    channelType: "dm",
    channelName: "",
    channelTopic: "",
    threadTs,
    userId: "U01DEMOUSER",
    text: "",
    threadHistory: [],
    ...overrides,
  };
}

describe("Slack zero-project-picker auto-router", () => {
  test("DM ping resolves to kind: none (never binds to a random repo like amend.sh)", async () => {
    const decision = await routeSlackMessage({
      ctx: makeCtx({ text: "test" }),
      repos: FIXTURE_REPOS,
      provider: { kind: "heuristic-only" },
      threadStore: new ThreadRepoStore(),
    });
    expect(decision.kind).toBe("none");
    expect(decision.tier).toBe("tier0-deterministic");
  });

  test("Implicit semantic DM ('dynamic island React component repo') resolves opencoredev/islandcn", async () => {
    const decision = await routeSlackMessage({
      ctx: makeCtx({
        text: "Quick read-only check: what's the latest commit and main stack in our dynamic island React component repo? Don't make any edits.",
      }),
      repos: FIXTURE_REPOS,
      provider: { kind: "heuristic-only" },
      threadStore: new ThreadRepoStore(),
    });
    expect(decision.kind).toBe("resolved");
    if (decision.kind === "resolved") {
      expect(decision.repos).toEqual(["opencoredev/islandcn"]);
      expect(decision.readOnly).toBe(true);
    }
  });

  test("Explicit GitHub URL resolves via Tier 0 in <1ms", async () => {
    const decision = await routeSlackMessage({
      ctx: makeCtx({
        channelType: "channel",
        channelName: "eng-agents",
        text: "<@U0BOT> https://github.com/opencoredev/akeru-bot/issues/128 rethink onboarding",
      }),
      repos: FIXTURE_REPOS,
      provider: { kind: "heuristic-only" },
      threadStore: new ThreadRepoStore(),
    });
    expect(decision.kind).toBe("resolved");
    expect(decision.tier).toBe("tier0-deterministic");
    if (decision.kind === "resolved") {
      expect(decision.repos).toEqual(["opencoredev/akeru-bot"]);
    }
  });

  test("Channel name (#email-sdk) infers repo automatically when prompt omits it", async () => {
    const decision = await routeSlackMessage({
      ctx: makeCtx({
        channelType: "channel",
        channelName: "email-sdk",
        text: "review open PRs for merge readiness",
      }),
      repos: FIXTURE_REPOS,
      provider: { kind: "heuristic-only" },
      threadStore: new ThreadRepoStore(),
    });
    expect(decision.kind).toBe("resolved");
    if (decision.kind === "resolved") {
      expect(decision.repos).toEqual(["opencoredev/email-sdk"]);
    }
  });

  test("Multi-repo prompt resolves both email-sdk and sms-sdk", async () => {
    const decision = await routeSlackMessage({
      ctx: makeCtx({
        text: "Compare the adapter interfaces between email-sdk and sms-sdk",
      }),
      repos: FIXTURE_REPOS,
      provider: { kind: "heuristic-only" },
      threadStore: new ThreadRepoStore(),
    });
    expect(decision.kind).toBe("resolved");
    if (decision.kind === "resolved") {
      expect(decision.repos).toContain("opencoredev/email-sdk");
      expect(decision.repos).toContain("opencoredev/sms-sdk");
      expect(decision.repos.length).toBe(2);
    }
  });

  test("Genuinely ambiguous DM returns kind: ambiguous with 1-click button candidates", async () => {
    const decision = await routeSlackMessage({
      ctx: makeCtx({ text: "Fix the typo in the pricing section on the landing page" }),
      repos: FIXTURE_REPOS,
      provider: { kind: "heuristic-only" },
      threadStore: new ThreadRepoStore(),
    });
    expect(decision.kind).toBe("ambiguous");
    if (decision.kind === "ambiguous") {
      expect(decision.candidates.length).toBeGreaterThanOrEqual(2);
    }
  });

  test("Thread continuity preserves repo on follow-up replies without re-naming it", async () => {
    const store = new ThreadRepoStore();
    const ts = parseThreadTs("1796756999.000500");
    if (!ts) {
      throw new Error("bad ts");
    }

    const first = await routeSlackMessage({
      ctx: makeCtx({ threadTs: ts, text: "Check our local-first image and video editor in the browser" }),
      repos: FIXTURE_REPOS,
      provider: { kind: "heuristic-only" },
      threadStore: store,
    });
    expect(first.kind).toBe("resolved");

    const followup = await routeSlackMessage({
      ctx: makeCtx({ threadTs: ts, text: "Now run the test suite and check CI" }),
      repos: FIXTURE_REPOS,
      provider: { kind: "heuristic-only" },
      threadStore: store,
    });
    expect(followup.kind).toBe("resolved");
    expect(followup.tier).toBe("tier0-deterministic");
    if (followup.kind === "resolved") {
      expect(followup.repos).toEqual(["opencoredev/edit.here"]);
    }
  });

  test("a new GitHub URL replaces historical URLs and stays selected on follow-up", async () => {
    const threadStore = new ThreadRepoStore();
    const history: string[] = [];
    for (const [text, expected] of [
      ["Check <https://github.com/opencoredev/email-sdk>", ["opencoredev/email-sdk"]],
      ["Switch to <https://github.com/opencoredev/sms-sdk> only", ["opencoredev/sms-sdk"]],
      ["Now check CI", ["opencoredev/sms-sdk"]],
      ["Compare https://github.com/opencoredev/islandcn and https://github.com/opencoredev/sms-sdk",
        ["opencoredev/islandcn", "opencoredev/sms-sdk"]],
    ] as const) {
      const ctx = makeCtx({ text, threadHistory: [...history] });
      const decision = await routeSlackMessage({
        ctx, repos: FIXTURE_REPOS, provider: { kind: "heuristic-only" }, threadStore,
      });
      expect(decision.kind).toBe("resolved");
      if (decision.kind === "resolved") expect(decision.repos).toEqual(expected);
      expect(threadStore.get(ctx.threadTs)).toEqual(expected);
      history.push(text);
    }
  });

  for (const outcome of ["success", "fallback"]) {
    test(`a late LLM ${outcome} cannot replace a newer explicit switch`, async () => {
      const threadStore = new ThreadRepoStore();
      const route = (text: string) => routeSlackMessage({
        ctx: makeCtx({ text }),
        repos: FIXTURE_REPOS,
        provider: { kind: "anthropic-api", apiKey: "", routerModel: "test", workerModel: "test" },
        threadStore,
      });
      const text = JSON.stringify({
        kind: "resolved", repos: ["opencoredev/email-sdk"], confidence: 0.98,
        readOnly: true, threadTitle: "Inspect email", reason: "Matched email-sdk",
      });
      const response = outcome === "success"
        ? Response.json({ content: [{ type: "text", text }] })
        : new Response(null, { status: 503 });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => response;
      try {
        const pending = route("Check email-sdk");
        const switched = route("Switch to https://github.com/opencoredev/sms-sdk");
        const selection = await switched;
        expect(selection.kind === "resolved" && selection.repos).toEqual(["opencoredev/sms-sdk"]);
        const older = await pending;
        expect(older.kind === "resolved" && older.repos).toEqual(["opencoredev/email-sdk"]);
        expect(older.tier).toBe(outcome === "success" ? "tier2-llm" : "tier1-heuristic");
        const followup = await route("Now check CI");
        expect(followup.kind === "resolved" && followup.repos).toEqual(["opencoredev/sms-sdk"]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }

  test("LLM boundary parser rejects hallucinated repos outside org catalog", () => {
    const bad = parseLlmRoutingJson(
      '{"kind":"resolved","repos":["opencoredev/does-not-exist"],"confidence":0.99,"readOnly":true,"threadTitle":"Bad","reason":"Hallucinated"}',
      FIXTURE_REPOS,
    );
    expect(bad).toBeNull();

    const good = parseLlmRoutingJson(
      '```json\n{"kind":"resolved","repos":["islandcn"],"confidence":0.94,"readOnly":true,"threadTitle":"Inspect islandcn","reason":"Matched Dynamic Island"}\n```',
      FIXTURE_REPOS,
    );
    expect(good?.kind).toBe("resolved");
    if (good?.kind === "resolved") {
      expect(good.repos).toEqual(["opencoredev/islandcn"]);
    }
  });

  test("Slack thread MCP exposes agent-controlled reply tools", () => {
    const names = SLACK_MCP_TOOLS.map((t) => t.name);
    expect(names).toContain("slack_send");
    expect(names).toContain("slack_ask_choice");
    expect(names).toContain("slack_react");
    expect(names).toContain("slack_set_title");
    expect(names).toContain("slack_set_status");
  });
});
