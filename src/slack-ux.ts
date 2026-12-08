import type { ChannelId, NonEmptyArray, RepoFullName, ThreadTs } from "./types.ts";

/**
 * Devin-grade Slack AI Agent UX helpers.
 *
 * Key UX differences vs typical coding bots:
 * 1. Always reply inside a Slack thread (`thread_ts`), even in DMs — keeps the DM clean.
 * 2. Call `assistant.threads.setTitle` immediately so the Slack AI side-panel gets a clean title.
 * 3. Stream live status via `assistant.threads.setStatus` ("Finding repo...", "Inspecting opencoredev/islandcn...").
 * 4. Only show 1-click Block Kit repo buttons when genuinely ambiguous — never block upfront with a project dropdown.
 */

export function buildDisambiguationBlocks(params: {
  readonly question: string;
  readonly candidates: NonEmptyArray<RepoFullName>;
  readonly threadTs: ThreadTs;
}): readonly Record<string, unknown>[] {
  const buttons: Record<string, unknown>[] = params.candidates.slice(0, 4).map((repo, idx) => ({
    type: "button",
    text: { type: "plain_text", text: repo.split("/")[1] ?? repo, emoji: true },
    action_id: `pick_repo_${idx}`,
    value: JSON.stringify({ repo, threadTs: params.threadTs }),
    ...(idx === 0 ? { style: "primary" } : {}),
  }));

  buttons.push({
    type: "button",
    text: { type: "plain_text", text: "No repo (General)", emoji: true },
    action_id: "pick_repo_none",
    value: JSON.stringify({ repo: null, threadTs: params.threadTs }),
  });

  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: params.question },
    },
    {
      type: "actions",
      block_id: "repo_disambiguation",
      elements: buttons,
    },
  ];
}

export class SlackAiClient {
  private readonly botToken: string;

  constructor(botToken: string) {
    this.botToken = botToken;
  }

  private async api(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
    });
    const parsed: unknown = await res.json();
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error(`Slack API ${method} returned non-object`);
    }
    const obj = Object.fromEntries(Object.entries(parsed));
    if (obj.ok === false) {
      process.stderr.write(`[slack-api] ${method} error=${String(obj.error ?? "unknown")}\n`);
    }
    return obj;
  }

  private async apiGet(
    method: string,
    params: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`https://slack.com/api/${method}?${qs}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.botToken}`,
      },
    });
    const parsed: unknown = await res.json();
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error(`Slack API ${method} returned non-object`);
    }
    const obj = Object.fromEntries(Object.entries(parsed));
    if (obj.ok === false) {
      process.stderr.write(`[slack-api] ${method} error=${String(obj.error ?? "unknown")}\n`);
    }
    return obj;
  }

  async setThreadTitle(params: {
    readonly channelId: ChannelId;
    readonly threadTs: ThreadTs;
    readonly title: string;
  }): Promise<void> {
    // Best-effort: succeeds when app has Slack AI Apps & Agents enabled (`assistant:write`)
    try {
      await this.api("assistant.threads.setTitle", {
        channel_id: params.channelId,
        thread_ts: params.threadTs,
        title: params.title,
      });
    } catch {
      // Non-fatal in classic bot apps without assistant:write scope
    }
  }

  async setThreadStatus(params: {
    readonly channelId: ChannelId;
    readonly threadTs: ThreadTs;
    readonly status: string;
  }): Promise<void> {
    try {
      await this.api("assistant.threads.setStatus", {
        channel_id: params.channelId,
        thread_ts: params.threadTs,
        status: params.status,
      });
    } catch {
      // Non-fatal
    }
  }

  async addReaction(params: {
    readonly channelId: ChannelId;
    readonly timestamp: ThreadTs;
    readonly emoji: string;
  }): Promise<boolean> {
    try {
      const res = await this.api("reactions.add", {
        channel: params.channelId,
        timestamp: params.timestamp,
        name: params.emoji,
      });
      return res.ok === true;
    } catch {
      return false;
    }
  }

  async postThreadReply(params: {
    readonly channelId: ChannelId;
    readonly threadTs: ThreadTs;
    readonly text: string;
    readonly blocks?: readonly Record<string, unknown>[];
  }): Promise<string | null> {
    const res = await this.api("chat.postMessage", {
      channel: params.channelId,
      thread_ts: params.threadTs,
      text: params.text,
      ...(params.blocks ? { blocks: params.blocks } : {}),
    });
    return typeof res.ts === "string" ? res.ts : null;
  }

  async getChannelMeta(
    channelId: ChannelId,
  ): Promise<{ readonly name: string; readonly topic: string; readonly isIm: boolean }> {
    try {
      const res = await this.apiGet("conversations.info", { channel: channelId });
      const ch = res.channel;
      if (typeof ch === "object" && ch !== null) {
        const rec = Object.fromEntries(Object.entries(ch));
        const topicObj = rec.topic;
        const topic =
          typeof topicObj === "object" && topicObj !== null && "value" in topicObj
            ? String((topicObj as { value?: unknown }).value ?? "")
            : "";
        return {
          name: typeof rec.name === "string" ? rec.name : "",
          topic,
          isIm: rec.is_im === true,
        };
      }
    } catch {
      // fallback
    }
    return { name: "", topic: "", isIm: channelId.startsWith("D") };
  }

  async getThreadHistory(channelId: ChannelId, threadTs: ThreadTs): Promise<readonly string[]> {
    try {
      const res = await this.apiGet("conversations.replies", {
        channel: channelId,
        ts: threadTs,
        limit: "12",
      });
      if (!Array.isArray(res.messages)) {
        return [];
      }
      return res.messages
        .filter((m): m is { text: string } => typeof m === "object" && m !== null && typeof m.text === "string")
        .map((m) => m.text)
        .slice(0, -1); // exclude current message
    } catch {
      return [];
    }
  }
}
