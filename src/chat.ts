import { createInterface } from "node:readline/promises";
import { OrgRepoCatalog } from "./catalog.ts";
import { executeDecision, formatAckMessage } from "./executor.ts";
import { detectProviderFromEnv } from "./llm.ts";
import { routeSlackMessage, ThreadRepoStore } from "./router.ts";
import { parseChannelId, parseThreadTs, type SlackMessageContext } from "./types.ts";

/**
 * Interactive local Slack simulator REPL.
 * Try the auto-router + live ephemeral clone right in your terminal before wiring Slack tokens.
 *
 * Commands:
 *   /dm                 Switch to DM mode (default)
 *   /channel <name>     Simulate mentioning the bot in #<name> (e.g. /channel email-sdk)
 *   /new                Start a fresh Slack thread
 *   /repos              List discovered GitHub org repos
 *   /quit               Exit
 */
async function main(): Promise<void> {
  const org = process.env.GITHUB_ORG?.trim() || "opencoredev";
  const provider = await detectProviderFromEnv();
  const catalog = new OrgRepoCatalog({
    org,
    limit: 60,
    ...(process.env.GITHUB_TOKEN ? { githubToken: process.env.GITHUB_TOKEN } : {}),
  });

  process.stdout.write(`Loading live GitHub repos for org "${org}"...\n`);
  const repos = await catalog.listRepos(true);
  process.stdout.write(
    `Ready: ${repos.length} repos discovered | provider=${provider.kind}\n` +
      `Type any message as if DMing the bot. Commands: /dm, /channel <name>, /new, /repos, /quit\n\n`,
  );

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const threadStore = new ThreadRepoStore();

  let channelType: "dm" | "channel" = "dm";
  let channelName = "";
  let threadCounter = 1;
  let threadHistory: string[] = [];

  try {
    while (true) {
      const loc = channelType === "dm" ? "DM" : `#${channelName}`;
      const line = (await rl.question(`[${loc} t${threadCounter}] > `)).trim();
      if (!line) {
        continue;
      }
      if (line === "/quit" || line === "/exit") {
        break;
      }
      if (line === "/dm") {
        channelType = "dm";
        channelName = "";
        threadCounter += 1;
        threadHistory = [];
        process.stdout.write("Switched to DM (new thread).\n");
        continue;
      }
      if (line.startsWith("/channel ")) {
        channelType = "channel";
        channelName = line.slice("/channel ".length).replace(/^#/, "").trim();
        threadCounter += 1;
        threadHistory = [];
        process.stdout.write(`Switched to #${channelName} (new thread).\n`);
        continue;
      }
      if (line === "/new") {
        threadCounter += 1;
        threadHistory = [];
        process.stdout.write(`Started new thread t${threadCounter}.\n`);
        continue;
      }
      if (line === "/repos") {
        for (const r of repos) {
          process.stdout.write(`  - ${r.fullName}${r.description ? ` — ${r.description}` : ""}\n`);
        }
        continue;
      }

      const channelId = parseChannelId(channelType === "dm" ? "D01LOCALDM" : "C01LOCALCH");
      const threadTs = parseThreadTs(`179675700${threadCounter}.000100`);
      if (!channelId || !threadTs) {
        continue;
      }

      const ctx: SlackMessageContext = {
        channelId,
        channelType,
        channelName,
        channelTopic: "",
        threadTs,
        userId: "U01LOCALUSER",
        text: line,
        threadHistory: [...threadHistory],
      };

      const t0 = Date.now();
      const decision = await routeSlackMessage({ ctx, repos, provider, threadStore });
      const routeMs = Date.now() - t0;

      process.stdout.write(
        `\n[Thread Title] "${decision.threadTitle}" (${decision.tier}, ${routeMs}ms)\n`,
      );
      process.stdout.write(`[Bot Ack]      ${formatAckMessage(decision)}\n`);

      const outcome = await executeDecision({
        ctx,
        decision,
        provider,
        onStatus: async (status) => {
          process.stdout.write(`[Status]       ${status}\n`);
        },
      });

      if (outcome.kind === "needs-disambiguation") {
        process.stdout.write(
          `[Buttons]      [${decision.kind === "ambiguous" ? decision.candidates.join("] [") : ""}] [No repo (General)]\n\n`,
        );
      } else {
        process.stdout.write(`[Bot Reply]    (${outcome.durationMs}ms)\n${outcome.answerText}\n\n`);
      }

      threadHistory.push(line);
    }
  } finally {
    rl.close();
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
