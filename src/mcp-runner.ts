import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatCatalogSummary } from "./catalog.ts";
import { executeSlackMcpTool, SLACK_MCP_TOOLS } from "./slack-mcp.ts";
import type { SlackAiClient } from "./slack-ux.ts";
import type {
  LlmProviderConfig,
  RepoEntry,
  RoutingDecision,
  SlackMessageContext,
  ThreadTs,
} from "./types.ts";

/**
 * Agent-controlled Slack reply runner via MCP.
 *
 * Unlike traditional Slack bots that blindly echo every agent output into Slack,
 * this runner suppresses raw agent stdout and gives the agent scoped Slack MCP tools
 * (`slack_send`, `slack_ask_choice`, `slack_react`, `slack_set_title`, `slack_set_status`).
 *
 * The agent decides:
 *  - Ping/greeting -> single short `slack_send` (no double ack + reply)
 *  - "thanks" -> `slack_react("thumbsup")` or stay silent
 *  - Repo lookup -> set thread status, inspect repo, send ONE crisp answer
 *  - Ambiguous -> `slack_ask_choice` with 1-click buttons
 */

function buildAgentPrompt(params: {
  readonly ctx: SlackMessageContext;
  readonly decision: RoutingDecision;
  readonly repos: readonly RepoEntry[];
  readonly repoFacts?: string;
}): string {
  const { ctx, decision, repos, repoFacts } = params;
  const isNewThread = ctx.threadHistory.length === 0;
  return [
    "You are a Slack coding teammate. Your stdout is NOT sent to Slack.",
    "You control what goes to Slack ONLY through the `slack_thread` MCP tools:",
    "- `slack_send({ text })`: send a concise Slack mrkdwn message to this thread.",
    "- `slack_ask_choice({ question, options })`: show 1-click Slack buttons when genuinely ambiguous.",
    "- `slack_react({ emoji })`: react with an emoji when no text reply is needed (e.g. 'thumbsup').",
    "- `slack_set_title({ title })`: set a 3-6 word thread title (only if this is a new thread).",
    "- `slack_set_status({ status })`: optional subtle working status (clear with '' when done).",
    "",
    "Rules:",
    "1. NEVER send a noisy 'On it...' message if you already have the answer ready right now — send ONE clean reply.",
    "2. Keep replies short, direct, and plain-English. No filler.",
    "3. If the user just says 'thanks' / 'ok', react or stay silent instead of spamming.",
    "4. If the router marked this 'ambiguous', call `slack_ask_choice` with the candidate repos plus 'No repo (General)'.",
    isNewThread ? "5. This is a new thread — call `slack_set_title` once with a crisp 3-6 word title." : "5. This is a follow-up in an existing thread — do NOT rename the thread.",
    "",
    `Channel: ${ctx.channelType === "dm" ? "DM" : `#${ctx.channelName}`}`,
    `Thread history: ${ctx.threadHistory.length > 0 ? ctx.threadHistory.join(" | ") : "(new thread)"}`,
    `User message: ${ctx.text}`,
    `Router decision: ${JSON.stringify(decision)}`,
    repoFacts ? `\nVerified read-only repo facts:\n${repoFacts}` : "",
    `\nOrg repo catalog (${repos.length} repos):\n${formatCatalogSummary(repos.slice(0, 40))}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function runAgentWithSlackMcp(params: {
  readonly provider: LlmProviderConfig;
  readonly botToken: string;
  readonly slack: SlackAiClient;
  readonly ctx: SlackMessageContext;
  readonly messageTs: ThreadTs;
  readonly decision: RoutingDecision;
  readonly repos: readonly RepoEntry[];
  readonly repoFacts?: string;
}): Promise<{ readonly durationMs: number }> {
  const started = Date.now();
  const prompt = buildAgentPrompt(params);
  const mcpScriptPath = join(import.meta.dir, "slack-mcp.ts");

  switch (params.provider.kind) {
    case "anthropic-api":
      await runAnthropicToolLoop({
        provider: params.provider,
        prompt,
        slack: params.slack,
        ctx: params.ctx,
        messageTs: params.messageTs,
      });
      return { durationMs: Date.now() - started };

    case "claude-cli":
      await runClaudeWithMcp({
        provider: params.provider,
        prompt,
        mcpScriptPath,
        botToken: params.botToken,
        ctx: params.ctx,
        messageTs: params.messageTs,
      });
      return { durationMs: Date.now() - started };

    case "codex-cli":
      await runCodexWithMcp({
        provider: params.provider,
        prompt,
        mcpScriptPath,
        botToken: params.botToken,
        ctx: params.ctx,
        messageTs: params.messageTs,
      });
      return { durationMs: Date.now() - started };

    case "heuristic-only":
      // Offline fallback: post directly through the same MCP tool handler
      if (params.decision.kind === "ambiguous") {
        await executeSlackMcpTool(
          {
            slack: params.slack,
            channelId: params.ctx.channelId,
            threadTs: params.ctx.threadTs,
            messageTs: params.messageTs,
          },
          "slack_ask_choice",
          {
            question: params.decision.question,
            options: [...params.decision.candidates.map((r) => r.split("/")[1] ?? r), "No repo (General)"],
          },
        );
      } else {
        await executeSlackMcpTool(
          {
            slack: params.slack,
            channelId: params.ctx.channelId,
            threadTs: params.ctx.threadTs,
            messageTs: params.messageTs,
          },
          "slack_send",
          { text: params.repoFacts || "Ready — what do you need?" },
        );
      }
      return { durationMs: Date.now() - started };

    default: {
      const _exhaustive: never = params.provider;
      return _exhaustive;
    }
  }
}

async function runAnthropicToolLoop(params: {
  readonly provider: Extract<LlmProviderConfig, { readonly kind: "anthropic-api" }>;
  readonly prompt: string;
  readonly slack: SlackAiClient;
  readonly ctx: SlackMessageContext;
  readonly messageTs: ThreadTs;
}): Promise<void> {
  const tools = SLACK_MCP_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));

  const messages: Record<string, unknown>[] = [{ role: "user", content: params.prompt }];

  for (let step = 0; step < 5; step++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": params.provider.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: params.provider.workerModel,
        max_tokens: 700,
        tools,
        messages,
      }),
    });
    if (!res.ok) {
      throw new Error(`Anthropic tool loop failed (${res.status})`);
    }
    const body: unknown = await res.json();
    if (!isRecord(body) || !Array.isArray(body.content)) {
      return;
    }
    messages.push({ role: "assistant", content: body.content });

    const toolUses = body.content.filter(
      (b): b is Record<string, unknown> => isRecord(b) && b.type === "tool_use",
    );
    if (toolUses.length === 0) {
      return;
    }

    const toolResults: Record<string, unknown>[] = [];
    for (const use of toolUses) {
      const id = typeof use.id === "string" ? use.id : "";
      const name = typeof use.name === "string" ? use.name : "";
      const input = isRecord(use.input) ? use.input : {};
      const out = await executeSlackMcpTool(
        {
          slack: params.slack,
          channelId: params.ctx.channelId,
          threadTs: params.ctx.threadTs,
          messageTs: params.messageTs,
        },
        name,
        input,
      );
      toolResults.push({
        type: "tool_result",
        tool_use_id: id,
        content: out.text,
        is_error: !out.ok,
      });
    }
    messages.push({ role: "user", content: toolResults });
  }
}

async function runClaudeWithMcp(params: {
  readonly provider: Extract<LlmProviderConfig, { readonly kind: "claude-cli" }>;
  readonly prompt: string;
  readonly mcpScriptPath: string;
  readonly botToken: string;
  readonly ctx: SlackMessageContext;
  readonly messageTs: ThreadTs;
}): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "slack-mcp-cfg-"));
  try {
    const cfgPath = join(dir, "mcp.json");
    const cfg = {
      mcpServers: {
        slack_thread: {
          command: process.execPath,
          args: ["run", params.mcpScriptPath],
          env: {
            SLACK_BOT_TOKEN: params.botToken,
            SLACK_CHANNEL_ID: params.ctx.channelId,
            SLACK_THREAD_TS: params.ctx.threadTs,
            SLACK_MESSAGE_TS: params.messageTs,
          },
        },
      },
    };
    await writeFile(cfgPath, JSON.stringify(cfg), "utf8");
    const env = { ...process.env };
    delete env.CLAUDE_AGENT_SDK_VERSION;

    const proc = Bun.spawn(
      [
        "claude",
        "-p",
        params.prompt,
        "--model",
        params.provider.workerModel,
        "--mcp-config",
        cfgPath,
        "--allowedTools",
        "mcp__slack_thread__*",
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (exitCode !== 0) {
      throw new Error(`claude MCP run failed (${exitCode}): ${stderr.slice(0, 300)}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runCodexWithMcp(params: {
  readonly provider: Extract<LlmProviderConfig, { readonly kind: "codex-cli" }>;
  readonly prompt: string;
  readonly mcpScriptPath: string;
  readonly botToken: string;
  readonly ctx: SlackMessageContext;
  readonly messageTs: ThreadTs;
}): Promise<void> {
  const env = {
    ...process.env,
    SLACK_BOT_TOKEN: params.botToken,
    SLACK_CHANNEL_ID: params.ctx.channelId,
    SLACK_THREAD_TS: params.ctx.threadTs,
    SLACK_MESSAGE_TS: params.messageTs,
  };
  const args = [
    "codex",
    "exec",
    "--skip-git-repo-check",
    "--dangerously-bypass-approvals-and-sandbox",
    "-c",
    `mcp_servers.slack_thread.command=${JSON.stringify(process.execPath)}`,
    "-c",
    `mcp_servers.slack_thread.args=["run", ${JSON.stringify(params.mcpScriptPath)}]`,
    "-c",
    'mcp_servers.slack_thread.env_vars=["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID", "SLACK_THREAD_TS", "SLACK_MESSAGE_TS"]',
  ];
  if (params.provider.model) {
    args.push("-m", params.provider.model);
  }
  args.push(params.prompt);

  const proc = Bun.spawn(args, { env, stdout: "pipe", stderr: "pipe" });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) {
    throw new Error(`codex MCP run failed (${exitCode}): ${stderr.slice(0, 300)}`);
  }
}
