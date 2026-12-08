import { OrgRepoCatalog } from "./catalog.ts";
import { executeDecision, formatAckMessage, inspectReposFacts } from "./executor.ts";
import { detectProviderFromEnv } from "./llm.ts";
import { runAgentWithSlackMcp } from "./mcp-runner.ts";
import { routeSlackMessage, ThreadRepoStore } from "./router.ts";
import { SlackAiClient } from "./slack-ux.ts";
import {
  isRepoFullName,
  parseChannelId,
  parseThreadTs,
  type RepoFullName,
  type RoutingDecision,
  type SlackMessageContext,
} from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Runnable Slack Socket Mode daemon (zero external packages).
 *
 * Required env:
 *   SLACK_BOT_TOKEN=xoxb-...
 *   SLACK_APP_TOKEN=xapp-...   (Socket Mode token with connections:write)
 *   GITHUB_ORG=opencoredev     (uses `gh` CLI auth or GITHUB_TOKEN)
 *
 * LLM env (auto-detected):
 *   ANTHROPIC_API_KEY=sk-ant-...     -> Claude API
 *   (or `claude` logged in)          -> Claude subscription via `claude -p`
 *   (or `codex` logged in)           -> Codex subscription via `codex exec`
 */
async function main(): Promise<void> {
  const botToken = process.env.SLACK_BOT_TOKEN?.trim();
  const appToken = process.env.SLACK_APP_TOKEN?.trim();
  const org = process.env.GITHUB_ORG?.trim() || "opencoredev";

  if (!botToken || !appToken) {
    process.stderr.write(
      "Missing SLACK_BOT_TOKEN or SLACK_APP_TOKEN.\n" +
        "To test without Slack credentials, run: bun run demo\n",
    );
    process.exit(1);
  }

  const provider = await detectProviderFromEnv();
  const catalog = new OrgRepoCatalog({
    org,
    ...(process.env.GITHUB_TOKEN ? { githubToken: process.env.GITHUB_TOKEN } : {}),
  });
  const repos = await catalog.listRepos(true);
  const slack = new SlackAiClient(botToken);
  const threadStore = new ThreadRepoStore();
  const pendingPrompts = new Map<string, SlackMessageContext>();

  process.stdout.write(
    `[slack-auto-router] Ready: org=${org} (${repos.length} repos), provider=${provider.kind}\n`,
  );

  // Open Socket Mode WebSocket
  const openRes = await fetch("https://slack.com/api/apps.connections.open", {
    method: "POST",
    headers: { Authorization: `Bearer ${appToken}` },
  });
  const openJson: unknown = await openRes.json();
  if (!isRecord(openJson) || openJson.ok !== true || typeof openJson.url !== "string") {
    throw new Error(`apps.connections.open failed: ${JSON.stringify(openJson)}`);
  }

  const ws = new WebSocket(openJson.url);
  ws.addEventListener("open", () => {
    process.stdout.write("[slack-auto-router] Connected to Slack Socket Mode\n");
  });

  ws.addEventListener("message", (evt) => {
    void handleEnvelope(String(evt.data));
  });

  async function handleEnvelope(raw: string): Promise<void> {
    const envelope: unknown = JSON.parse(raw);
    if (!isRecord(envelope)) {
      return;
    }
    // Always ack Socket Mode envelope immediately (<3s)
    if (typeof envelope.envelope_id === "string") {
      ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    }

    if (envelope.type === "events_api" && isRecord(envelope.payload) && isRecord(envelope.payload.event)) {
      await handleSlackEvent(envelope.payload.event);
    } else if (envelope.type === "interactive" && isRecord(envelope.payload)) {
      await handleInteractivePayload(envelope.payload);
    }
  }

  async function handleSlackEvent(event: Record<string, unknown>): Promise<void> {
    if (event.bot_id || event.subtype) {
      return;
    }
    const eventType = event.type;
    const isDm = eventType === "message" && event.channel_type === "im";
    const isMention = eventType === "app_mention";
    if (!isDm && !isMention) {
      return;
    }

    const receivedAt = Date.now();
    const channelId = typeof event.channel === "string" ? parseChannelId(event.channel) : null;
    const rawThreadTs = typeof event.thread_ts === "string" ? event.thread_ts : typeof event.ts === "string" ? event.ts : "";
    const rawMsgTs = typeof event.ts === "string" ? event.ts : rawThreadTs;
    const threadTs = parseThreadTs(rawThreadTs);
    const messageTs = parseThreadTs(rawMsgTs) ?? threadTs;
    const text = typeof event.text === "string" ? event.text : "";
    const userId = typeof event.user === "string" ? event.user : "unknown";
    if (!channelId || !threadTs || !messageTs || !text.trim()) {
      return;
    }

    process.stdout.write(
      `[slack-auto-router] event=${String(eventType)} channel=${channelId} thread=${threadTs} text=${JSON.stringify(text.slice(0, 80))}\n`,
    );

    await slack.setThreadStatus({ channelId, threadTs, status: "Working..." });

    const [meta, threadHistory, currentRepos] = await Promise.all([
      slack.getChannelMeta(channelId),
      slack.getThreadHistory(channelId, threadTs),
      catalog.listRepos(),
    ]);

    const ctx: SlackMessageContext = {
      channelId,
      channelType: meta.isIm ? "dm" : "channel",
      channelName: meta.name,
      channelTopic: meta.topic,
      threadTs,
      userId,
      text,
      threadHistory,
    };

    const decision = await routeSlackMessage({
      ctx,
      repos: currentRepos,
      provider,
      threadStore,
    });
    const routedMs = Date.now() - receivedAt;

    if (decision.kind === "ambiguous") {
      pendingPrompts.set(threadTs, ctx);
    }

    const useMcpMode = (process.env.SLACK_REPLY_MODE ?? "mcp").toLowerCase() !== "legacy";
    if (useMcpMode && botToken) {
      let repoFacts: string | undefined;
      if (decision.kind === "resolved") {
        await slack.setThreadStatus({
          channelId,
          threadTs,
          status: `Checking ${decision.repos.join(", ")}...`,
        });
        repoFacts = await inspectReposFacts(decision.repos);
      }

      const { durationMs } = await runAgentWithSlackMcp({
        provider,
        botToken,
        slack,
        ctx,
        messageTs,
        decision,
        repos: currentRepos,
        ...(repoFacts ? { repoFacts } : {}),
      });
      await slack.setThreadStatus({ channelId, threadTs, status: "" });
      process.stdout.write(
        `[slack-auto-router] mcp_done decision=${decision.kind} tier=${decision.tier} routed=${routedMs}ms agent=${durationMs}ms total=${Date.now() - receivedAt}ms\n`,
      );
      return;
    }

    if (threadHistory.length === 0) {
      await slack.setThreadTitle({ channelId, threadTs, title: decision.threadTitle });
    }

    if (decision.kind === "ambiguous") {
      const outcome = await executeDecision({ ctx, decision, provider });
      if (outcome.kind === "needs-disambiguation") {
        await slack.setThreadStatus({ channelId, threadTs, status: "" });
        await slack.postThreadReply({
          channelId,
          threadTs,
          text: decision.question,
          blocks: outcome.blocks,
        });
        process.stdout.write(
          `[slack-auto-router] ambiguous buttons posted in ${Date.now() - receivedAt}ms (routed=${routedMs}ms)\n`,
        );
      }
      return;
    }

    await slack.postThreadReply({
      channelId,
      threadTs,
      text: formatAckMessage(decision),
    });
    const ackMs = Date.now() - receivedAt;
    process.stdout.write(
      `[slack-auto-router] decision=${decision.kind} tier=${decision.tier} routed=${routedMs}ms ack_posted=${ackMs}ms\n`,
    );

    const outcome = await executeDecision({
      ctx,
      decision,
      provider,
      onStatus: (status) => slack.setThreadStatus({ channelId, threadTs, status }),
    });

    await slack.setThreadStatus({ channelId, threadTs, status: "" });
    if (outcome.kind === "answered") {
      await slack.postThreadReply({
        channelId,
        threadTs,
        text: outcome.answerText,
      });
      process.stdout.write(
        `[slack-auto-router] reply_posted total=${Date.now() - receivedAt}ms (exec=${outcome.durationMs}ms)\n`,
      );
    }
  }

  async function handleInteractivePayload(payload: Record<string, unknown>): Promise<void> {
    if (!Array.isArray(payload.actions) || payload.actions.length === 0) {
      return;
    }
    const first = payload.actions[0];
    if (!isRecord(first) || typeof first.value !== "string") {
      return;
    }
    const parsedVal: unknown = JSON.parse(first.value);
    if (!isRecord(parsedVal) || typeof parsedVal.threadTs !== "string") {
      return;
    }
    const ctx = pendingPrompts.get(parsedVal.threadTs);
    if (!ctx) {
      return;
    }
    pendingPrompts.delete(parsedVal.threadTs);

    const pickedRepo = isRepoFullName(parsedVal.repo) ? parsedVal.repo : null;
    const decision: RoutingDecision = pickedRepo
      ? {
          kind: "resolved",
          tier: "tier0-deterministic",
          repos: [pickedRepo] as readonly [RepoFullName],
          confidence: 1.0,
          readOnly: true,
          threadTitle: `Work on ${pickedRepo}`,
          reason: "Selected via 1-click Slack button",
        }
      : {
          kind: "none",
          tier: "tier0-deterministic",
          threadTitle: "General request",
          reason: "User selected No repo (General)",
        };

    if (decision.kind === "resolved") {
      threadStore.set(ctx.threadTs, decision.repos);
    }

    await slack.postThreadReply({
      channelId: ctx.channelId,
      threadTs: ctx.threadTs,
      text: formatAckMessage(decision),
    });
    const outcome = await executeDecision({
      ctx,
      decision,
      provider,
      onStatus: (status) =>
        slack.setThreadStatus({ channelId: ctx.channelId, threadTs: ctx.threadTs, status }),
    });
    await slack.setThreadStatus({ channelId: ctx.channelId, threadTs: ctx.threadTs, status: "" });
    if (outcome.kind === "answered") {
      await slack.postThreadReply({
        channelId: ctx.channelId,
        threadTs: ctx.threadTs,
        text: outcome.answerText,
      });
    }
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
