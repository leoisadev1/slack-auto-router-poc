import { createInterface } from "node:readline";
import { SlackAiClient } from "./slack-ux.ts";
import { parseChannelId, parseThreadTs, type ChannelId, type ThreadTs } from "./types.ts";

/**
 * Minimal zero-dependency Slack MCP server (JSON-RPC 2.0 over stdio).
 *
 * Core idea: instead of a bot harness blindly echoing every agent stdout message
 * into Slack, the agent gets explicit Slack MCP tools scoped to the active thread
 * and DECIDES what (if anything) to send:
 *
 *   - slack_send       -> send a message to the thread (only when useful)
 *   - slack_ask_choice -> post 1-click Slack Block Kit buttons
 *   - slack_react      -> add an emoji reaction (e.g. thumbsup instead of noisy text)
 *   - slack_set_title  -> name the Slack AI thread
 *   - slack_set_status -> update subtle Slack working status without posting a message
 *
 * Env:
 *   SLACK_BOT_TOKEN   (required)
 *   SLACK_CHANNEL_ID  (required; locks server to this channel)
 *   SLACK_THREAD_TS   (required; locks server to this thread)
 *   SLACK_MESSAGE_TS  (optional; message ts to react to, defaults to SLACK_THREAD_TS)
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export const SLACK_MCP_TOOLS = [
  {
    name: "slack_send",
    description:
      "Send a message to the current Slack thread. Use sparingly: only send when you have a concise update, question, or final answer the user actually needs to read.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Slack mrkdwn message text (keep concise and direct).",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "slack_ask_choice",
    description:
      "Ask the user to pick between 2-4 options using 1-click Slack buttons (e.g. when a request is genuinely ambiguous between repos).",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Short plain-English question." },
        options: {
          type: "array",
          items: { type: "string" },
          minItems: 2,
          maxItems: 5,
          description: "Button labels (e.g. repo names or 'No repo (General)').",
        },
      },
      required: ["question", "options"],
    },
  },
  {
    name: "slack_react",
    description:
      "Add an emoji reaction to the user's Slack message instead of posting a noisy reply (e.g. 'eyes', 'thumbsup', 'white_check_mark').",
    inputSchema: {
      type: "object",
      properties: {
        emoji: {
          type: "string",
          description: "Slack emoji name without colons (e.g. 'thumbsup', 'eyes').",
        },
      },
      required: ["emoji"],
    },
  },
  {
    name: "slack_set_title",
    description: "Set a short 3-6 word title for this Slack thread (only call on new threads).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short thread title." },
      },
      required: ["title"],
    },
  },
  {
    name: "slack_set_status",
    description:
      "Show a subtle live status under the Slack thread while working (e.g. 'Checking islandcn...'), or empty string to clear. Does not post a message.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Short working status or empty string to clear." },
      },
      required: ["status"],
    },
  },
] as const;

export interface SlackToolContext {
  readonly slack: SlackAiClient;
  readonly channelId: ChannelId;
  readonly threadTs: ThreadTs;
  readonly messageTs: ThreadTs;
  readonly onSent?: () => void;
}

export async function executeSlackMcpTool(
  ctx: SlackToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly ok: boolean; readonly text: string }> {
  switch (name) {
    case "slack_send": {
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) {
        return { ok: false, text: "Missing non-empty 'text'" };
      }
      const ts = await ctx.slack.postThreadReply({
        channelId: ctx.channelId,
        threadTs: ctx.threadTs,
        text,
      });
      ctx.onSent?.();
      return { ok: ts !== null, text: ts ? `Sent to thread (ts=${ts})` : "Failed to send" };
    }

    case "slack_ask_choice": {
      const question = typeof args.question === "string" ? args.question.trim() : "";
      const options = Array.isArray(args.options)
        ? args.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
        : [];
      if (!question || options.length < 2) {
        return { ok: false, text: "Need 'question' and at least 2 'options'" };
      }
      const elements = options.slice(0, 5).map((label, idx) => ({
        type: "button",
        text: { type: "plain_text", text: label.slice(0, 75), emoji: true },
        action_id: `pick_repo_${idx}`,
        value: JSON.stringify({
          repo: label.toLowerCase().includes("no repo") ? null : label,
          threadTs: ctx.threadTs,
        }),
        ...(idx === 0 ? { style: "primary" } : {}),
      }));
      const blocks = [
        { type: "section", text: { type: "mrkdwn", text: question } },
        { type: "actions", block_id: "repo_disambiguation", elements },
      ];
      const ts = await ctx.slack.postThreadReply({
        channelId: ctx.channelId,
        threadTs: ctx.threadTs,
        text: question,
        blocks,
      });
      ctx.onSent?.();
      return { ok: ts !== null, text: ts ? `Posted ${elements.length} choice buttons` : "Failed" };
    }

    case "slack_react": {
      const emoji =
        typeof args.emoji === "string" ? args.emoji.replace(/^:|:$/g, "").trim() : "";
      if (!emoji) {
        return { ok: false, text: "Missing emoji name" };
      }
      const ok = await ctx.slack.addReaction({
        channelId: ctx.channelId,
        timestamp: ctx.messageTs,
        emoji,
      });
      ctx.onSent?.();
      return { ok, text: ok ? `Reacted with :${emoji}:` : `Failed to react with :${emoji}:` };
    }

    case "slack_set_title": {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!title) {
        return { ok: false, text: "Missing title" };
      }
      await ctx.slack.setThreadTitle({
        channelId: ctx.channelId,
        threadTs: ctx.threadTs,
        title: title.slice(0, 64),
      });
      return { ok: true, text: `Thread title set to "${title.slice(0, 64)}"` };
    }

    case "slack_set_status": {
      const status = typeof args.status === "string" ? args.status.trim() : "";
      await ctx.slack.setThreadStatus({
        channelId: ctx.channelId,
        threadTs: ctx.threadTs,
        status,
      });
      return { ok: true, text: status ? `Status set: "${status}"` : "Status cleared" };
    }

    default:
      return { ok: false, text: `Unknown tool: ${name}` };
  }
}

function writeJsonRpc(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function runStdioServer(): Promise<void> {
  const token = process.env.SLACK_BOT_TOKEN?.trim();
  const channelId = parseChannelId(process.env.SLACK_CHANNEL_ID ?? "");
  const threadTs = parseThreadTs(process.env.SLACK_THREAD_TS ?? "");
  const messageTs = parseThreadTs(process.env.SLACK_MESSAGE_TS ?? "") ?? threadTs;

  if (!token || !channelId || !threadTs || !messageTs) {
    process.stderr.write(
      "slack-mcp requires SLACK_BOT_TOKEN, SLACK_CHANNEL_ID, and SLACK_THREAD_TS\n",
    );
    process.exit(1);
  }

  const ctx: SlackToolContext = {
    slack: new SlackAiClient(token),
    channelId,
    threadTs,
    messageTs,
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    void handleLine(trimmed, ctx);
  });
}

async function handleLine(line: string, ctx: SlackToolContext): Promise<void> {
  let id: string | number | null | undefined;
  let method: string;
  let params: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed) || typeof parsed.method !== "string") {
      return;
    }
    method = parsed.method;
    if (
      typeof parsed.id === "string" ||
      typeof parsed.id === "number" ||
      parsed.id === null
    ) {
      id = parsed.id;
    }
    if (isRecord(parsed.params)) {
      params = parsed.params;
    }
  } catch {
    return;
  }

  // Notifications have no id
  if (id === undefined) {
    return;
  }

  if (method === "initialize") {
    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "slack-thread-mcp", version: "0.1.0" },
      },
    });
    return;
  }

  if (method === "tools/list") {
    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      result: { tools: SLACK_MCP_TOOLS },
    });
    return;
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};
    const res = await executeSlackMcpTool(ctx, toolName, toolArgs);
    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: res.text }],
        isError: !res.ok,
      },
    });
    return;
  }

  writeJsonRpc({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

if (import.meta.main) {
  runStdioServer().catch((err: unknown) => {
    process.stderr.write(`slack-mcp fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
