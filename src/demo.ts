import { OrgRepoCatalog } from "./catalog.ts";
import { executeDecision, formatAckMessage } from "./executor.ts";
import { detectProviderFromEnv } from "./llm.ts";
import { routeSlackMessage, ThreadRepoStore } from "./router.ts";
import { parseChannelId, parseThreadTs, type SlackMessageContext } from "./types.ts";

interface Scenario {
  readonly label: string;
  readonly channelType: "dm" | "channel";
  readonly channelName: string;
  readonly channelTopic?: string;
  readonly text: string;
  readonly expectedSummary: string;
  readonly runLiveExecute?: boolean;
}

const SCENARIOS: readonly Scenario[] = [
  {
    label: "1. Implicit semantic match (DM — exact prompt Hoplite failed on!)",
    channelType: "dm",
    channelName: "",
    text: "Quick read-only check: what's the latest commit and main stack in our dynamic island React component repo? Don't make any edits.",
    expectedSummary: "opencoredev/islandcn (auto-discovered from org catalog, zero project picker)",
    runLiveExecute: true,
  },
  {
    label: "2. Trivial DM ping (Home / No-Repo mode)",
    channelType: "dm",
    channelName: "",
    text: "test",
    expectedSummary: "kind: none (never binds a greeting to amend.sh)",
  },
  {
    label: "3. Explicit GitHub URL in #eng-agents",
    channelType: "channel",
    channelName: "eng-agents",
    text: "<@U0BOT> https://github.com/opencoredev/akeru-bot/issues/128 can we rethink onboarding?",
    expectedSummary: "opencoredev/akeru-bot (Tier 0 deterministic URL match in <1ms)",
  },
  {
    label: "4. Dedicated channel inference (#email-sdk, no repo mentioned)",
    channelType: "channel",
    channelName: "email-sdk",
    text: "<@U0BOT> review open PRs for merge readiness",
    expectedSummary: "opencoredev/email-sdk (Tier 0 channel match)",
  },
  {
    label: "5. Multi-repo comparison (DM)",
    channelType: "dm",
    channelName: "",
    text: "Compare the adapter interfaces between email-sdk and sms-sdk",
    expectedSummary: "multi-repo: [opencoredev/email-sdk, opencoredev/sms-sdk]",
  },
  {
    label: "6. Semantic description match for browser editor (DM)",
    channelType: "dm",
    channelName: "",
    text: "What framework is our local-first image and video editor in the browser using?",
    expectedSummary: "opencoredev/edit.here",
  },
  {
    label: "7. Genuinely ambiguous code ask (DM — triggers 1-click Slack buttons)",
    channelType: "dm",
    channelName: "",
    text: "Fix the typo in the pricing section on the landing page",
    expectedSummary: "kind: ambiguous -> 1-click Slack Block Kit buttons",
  },
  {
    label: "8. General ops question (DM — Home / No-Repo mode)",
    channelType: "dm",
    channelName: "",
    text: "Do Devin startup credits cover DoorDash?",
    expectedSummary: "kind: none",
  },
];

async function main(): Promise<void> {
  const shouldExecute = process.argv.includes("--execute");
  const org = process.env.GITHUB_ORG?.trim() || "opencoredev";
  const provider = await detectProviderFromEnv();
  const catalog = new OrgRepoCatalog({ org, limit: 60 });

  const t0 = Date.now();
  const repos = await catalog.listRepos(true);
  const catalogMs = Date.now() - t0;

  process.stdout.write(
    `\n=== Slack Auto-Router PoC ===\nOrg: ${org} (${repos.length} live GitHub repos discovered in ${catalogMs}ms)\nProvider: ${provider.kind}\nMode: ${shouldExecute ? "route + live ephemeral execution" : "route benchmark"}\n\n`,
  );

  const threadStore = new ThreadRepoStore();

  for (let i = 0; i < SCENARIOS.length; i++) {
    const sc = SCENARIOS[i];
    if (!sc) {
      continue;
    }
    const channelId = parseChannelId(sc.channelType === "dm" ? "D0DEMO00001" : `C0DEMO0000${i + 1}`);
    const threadTs = parseThreadTs(`179675600${i}.000100`);
    if (!channelId || !threadTs) {
      continue;
    }

    const ctx: SlackMessageContext = {
      channelId,
      channelType: sc.channelType,
      channelName: sc.channelName,
      channelTopic: sc.channelTopic ?? "",
      threadTs,
      userId: "U01DEMOUSER",
      text: sc.text,
      threadHistory: [],
    };

    const rStart = Date.now();
    const decision = await routeSlackMessage({ ctx, repos, provider, threadStore });
    const routeMs = Date.now() - rStart;

    process.stdout.write(`${sc.label}\n`);
    process.stdout.write(`  Prompt:   ${sc.text}\n`);
    process.stdout.write(`  Expected: ${sc.expectedSummary}\n`);
    process.stdout.write(`  Tier:     ${decision.tier} (${routeMs}ms)\n`);
    process.stdout.write(`  Title:    "${decision.threadTitle}"\n`);

    switch (decision.kind) {
      case "resolved":
        process.stdout.write(
          `  Decision: RESOLVED -> [${decision.repos.join(", ")}] (conf=${decision.confidence.toFixed(2)}, readOnly=${decision.readOnly})\n`,
        );
        process.stdout.write(`  Ack:      ${formatAckMessage(decision)}\n`);
        break;
      case "none":
        process.stdout.write(`  Decision: NO_REPO (Home mode) — ${decision.reason}\n`);
        process.stdout.write(`  Ack:      ${formatAckMessage(decision)}\n`);
        break;
      case "ambiguous":
        process.stdout.write(
          `  Decision: AMBIGUOUS -> Slack buttons: [${decision.candidates.join("] [")}] [No repo]\n`,
        );
        break;
    }

    if (shouldExecute && sc.runLiveExecute) {
      process.stdout.write(`  --- Executing live ephemeral read-only inspection ---\n`);
      const outcome = await executeDecision({ ctx, decision, provider });
      if (outcome.kind === "answered") {
        process.stdout.write(`  Completed in ${outcome.durationMs}ms:\n`);
        for (const line of outcome.answerText.split("\n")) {
          process.stdout.write(`    ${line}\n`);
        }
      }
    }

    process.stdout.write("\n");
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(`Demo failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
