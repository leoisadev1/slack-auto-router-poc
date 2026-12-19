import {
  formatCatalogSummary,
  normalizeChannelSlug,
  rankRepos,
  type RankedRepo,
} from "./catalog.ts";
import { callLlmText, parseLlmRoutingJson } from "./llm.ts";
import {
  isNonEmpty,
  type LlmProviderConfig,
  type RepoEntry,
  type RepoFullName,
  type RoutingDecision,
  type SlackMessageContext,
  type ThreadTs,
} from "./types.ts";

const GITHUB_URL_RE = /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi;

const TRIVIAL_NO_REPO_RE =
  /^(hi|hey|hello|yo|ping|test|testing|are you there|status|help|thanks|thank you|ok|cool|nice)[!?. ]*$/i;

const READ_ONLY_HINT_RE =
  /\b(read[- ]?only|don'?t (make|edit|change)|no edits?|what|which|check|inspect|analyze|list|compare|explain|summarize|status|version|latest commit|main stack|license|how does)\b/i;

const WRITE_HINT_RE =
  /\b(fix|implement|add|ship|open a? pr|create a? pr|update|refactor|migrate|set up|setup|wire|build|remove|delete|bump|resolve)\b/i;

const NON_REPO_GENERAL_RE =
  /\b(doordash|startup credits?|calendar|remind me|email .* support|weekly .* summary|linear issues across|schedule a meeting|weather|joke)\b/i;

export class ThreadRepoStore {
  private readonly map = new Map<ThreadTs, readonly RepoFullName[]>();

  get(threadTs: ThreadTs): readonly RepoFullName[] | undefined {
    return this.map.get(threadTs);
  }

  set(threadTs: ThreadTs, repos: readonly RepoFullName[]): void {
    this.map.set(threadTs, repos);
  }
}

export function inferReadOnly(text: string): boolean {
  if (/\b(read[- ]?only|don'?t make any edits|no edits)\b/i.test(text)) {
    return true;
  }
  if (WRITE_HINT_RE.test(text)) {
    return false;
  }
  return READ_ONLY_HINT_RE.test(text);
}

export function buildThreadTitle(text: string, repos?: readonly RepoFullName[]): string {
  const cleaned = text
    .replace(/<@[A-Z0-9]+>/g, "")
    .replace(/<https?:\/\/[^>|]+\|([^>]+)>/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^quick read-only check:\s*/i, "")
    .replace(/\bdon'?t make any edits\.?/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length === 0) {
    if (repos && repos.length > 0) {
      return `Work on ${repos[0]}`;
    }
    return "Slack agent thread";
  }
  const words = cleaned.split(" ").slice(0, 7).join(" ");
  const title = words.charAt(0).toUpperCase() + words.slice(1);
  return title.length > 58 ? `${title.slice(0, 55)}...` : title;
}

export function extractGitHubReposFromText(
  text: string,
  repos: readonly RepoEntry[],
): RepoFullName[] {
  const byLower = new Map<string, RepoFullName>();
  for (const repo of repos) {
    byLower.set(repo.fullName.toLowerCase(), repo.fullName);
  }
  const found: RepoFullName[] = [];
  const seen = new Set<string>();

  for (const match of text.matchAll(GITHUB_URL_RE)) {
    const owner = match[1];
    const name = match[2]?.replace(/\.git$/i, "");
    if (!owner || !name) {
      continue;
    }
    const fullLower = `${owner}/${name}`.toLowerCase();
    const canonical = byLower.get(fullLower);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      found.push(canonical);
    }
  }
  return found;
}

function tryTier0Deterministic(params: {
  readonly ctx: SlackMessageContext;
  readonly repos: readonly RepoEntry[];
  readonly threadStore: ThreadRepoStore;
}): RoutingDecision | null {
  const { ctx, repos, threadStore } = params;
  const stripped = ctx.text.replace(/<@[A-Z0-9]+>/g, "").trim();

  // 1. Trivial ping/greeting -> Home / No-repo mode immediately (never bind to a random repo!)
  if (TRIVIAL_NO_REPO_RE.test(stripped)) {
    return {
      kind: "none",
      tier: "tier0-deterministic",
      threadTitle: "Quick check-in",
      reason: "Greeting or ping requires no repository",
    };
  }

  // 2. Explicit GitHub URL pointing to org repo(s)
  const prior = threadStore.get(ctx.threadTs);
  const explicit = extractGitHubReposFromText(ctx.text, repos);
  // Older links can establish context only before the thread has a binding.
  const urlRepos = explicit.length || prior?.length
    ? explicit
    : extractGitHubReposFromText([ctx.channelTopic, ...ctx.threadHistory].join(" "), repos);
  if (isNonEmpty(urlRepos)) {
    threadStore.set(ctx.threadTs, urlRepos);
    return {
      kind: "resolved",
      tier: "tier0-deterministic",
      repos: urlRepos,
      confidence: 1.0,
      readOnly: inferReadOnly(stripped),
      threadTitle: buildThreadTitle(stripped, urlRepos),
      reason: `Matched explicit GitHub URL for ${urlRepos.join(", ")}`,
    };
  }

  // 3. Thread continuity: if this Slack thread already bound to repo(s) and user didn't mention a different one
  if (prior && isNonEmpty(prior)) {
    const rankedNow = rankRepos({
      repos,
      message: stripped,
      channelName: "",
      channelTopic: "",
      threadHistory: [],
    });
    const mentionedOther = rankedNow.find(
      (r) => r.score >= 80 && !prior.includes(r.repo.fullName),
    );
    if (!mentionedOther) {
      return {
        kind: "resolved",
        tier: "tier0-deterministic",
        repos: prior,
        confidence: 0.96,
        readOnly: inferReadOnly(stripped),
        threadTitle: buildThreadTitle(stripped, prior),
        reason: `Continuing existing thread context (${prior.join(", ")})`,
      };
    }
  }

  // 4. Dedicated project channel (e.g. #email-sdk, #eng-akeru) when prompt doesn't name another repo
  if (ctx.channelType === "channel" && ctx.channelName) {
    const slug = normalizeChannelSlug(ctx.channelName);
    const channelMatch = repos.find((r) => r.aliases.includes(slug));
    if (channelMatch) {
      const promptOnlyRanks = rankRepos({
        repos,
        message: stripped,
        channelName: "",
        channelTopic: "",
        threadHistory: [],
      });
      const differentExplicit = promptOnlyRanks.find(
        (r) => r.score >= 80 && r.repo.fullName !== channelMatch.fullName,
      );
      if (!differentExplicit) {
        const chosen: readonly [RepoFullName] = [channelMatch.fullName];
        threadStore.set(ctx.threadTs, chosen);
        return {
          kind: "resolved",
          tier: "tier0-deterministic",
          repos: chosen,
          confidence: 0.94,
          readOnly: inferReadOnly(stripped),
          threadTitle: buildThreadTitle(stripped, chosen),
          reason: `Inferred from dedicated channel #${ctx.channelName}`,
        };
      }
    }
  }

  return null;
}

function decideHeuristically(params: {
  readonly ctx: SlackMessageContext;
  readonly repos: readonly RepoEntry[];
  readonly ranked: readonly RankedRepo[];
}): RoutingDecision {
  const stripped = params.ctx.text.replace(/<@[A-Z0-9]+>/g, "").trim();

  if (NON_REPO_GENERAL_RE.test(stripped)) {
    return {
      kind: "none",
      tier: "tier1-heuristic",
      threadTitle: buildThreadTitle(stripped),
      reason: "General org/ops question with no specific repository needed",
    };
  }

  // Multi-repo detection: two or more distinct repos explicitly mentioned with high score
  const multiHits = params.ranked.filter((r) => r.score >= 75);
  const wantsMulti = /\b(compare|between|both|across|and our)\b/i.test(stripped);
  if (multiHits.length >= 2 && (wantsMulti || multiHits.every((r) => r.score >= 80))) {
    const chosen = multiHits.slice(0, 4).map((r) => r.repo.fullName);
    if (isNonEmpty(chosen)) {
      return {
        kind: "resolved",
        tier: "tier1-heuristic",
        repos: chosen,
        confidence: 0.9,
        readOnly: inferReadOnly(stripped),
        threadTitle: buildThreadTitle(stripped, chosen),
        reason: `Matched multiple repos: ${multiHits
          .slice(0, 4)
          .map((r) => `${r.repo.name} (${r.reasons[0] ?? "match"})`)
          .join(", ")}`,
      };
    }
  }

  const top = params.ranked[0];
  const second = params.ranked[1];

  // Clear single-repo winner
  if (top && top.score >= 65 && (!second || top.score - second.score >= 25)) {
    const chosen: readonly [RepoFullName] = [top.repo.fullName];
    return {
      kind: "resolved",
      tier: "tier1-heuristic",
      repos: chosen,
      confidence: Math.min(0.95, 0.72 + top.score / 400),
      readOnly: inferReadOnly(stripped),
      threadTitle: buildThreadTitle(stripped, chosen),
      reason: `Matched ${top.repo.fullName} (${top.reasons.join("; ")})`,
    };
  }

  // Low-signal or genuinely ambiguous code ask -> 1-click Slack buttons (always offer up to 3 recent/likely repos)
  const candidatePool: RepoFullName[] = [];
  for (const r of params.ranked) {
    if (candidatePool.length >= 3) {
      break;
    }
    candidatePool.push(r.repo.fullName);
  }
  const byRecent = [...params.repos].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const r of byRecent) {
    if (candidatePool.length >= 3) {
      break;
    }
    if (!candidatePool.includes(r.fullName)) {
      candidatePool.push(r.fullName);
    }
  }

  if (isNonEmpty(candidatePool)) {
    return {
      kind: "ambiguous",
      tier: "tier1-heuristic",
      candidates: candidatePool,
      threadTitle: buildThreadTitle(stripped),
      question: "Which repo is this for? Pick one below (or choose No repo):",
      reason:
        params.ranked.length === 0
          ? "No repo signal found in prompt or channel"
          : `Close candidates: ${params.ranked
              .slice(0, 3)
              .map((r) => `${r.repo.name}=${r.score}`)
              .join(", ")}`,
    };
  }

  return {
    kind: "none",
    tier: "tier1-heuristic",
    threadTitle: buildThreadTitle(stripped),
    reason: "No repositories available in org catalog",
  };
}

const ROUTER_SYSTEM_PROMPT = `You are a zero-friction Slack coding-agent router (like Devin's Slack bot).
Users tag you in ANY channel or DM without picking a project upfront.
Your job is to inspect the user's message, Slack channel context, thread history, and the organization's FULL live GitHub repo catalog, then return ONLY one JSON object matching one of these exact shapes:

1) No repo needed (greetings, general questions, external links, org-wide ops, Linear/Slack admin):
{"kind":"none","threadTitle":"<3-7 word Slack thread title>","reason":"<short reason>"}

2) Resolved to 1 or more repos (explicit name, alias, channel match, OR semantic description match like "dynamic island react component" -> "opencoredev/islandcn"):
{"kind":"resolved","repos":["org/repo"],"confidence":0.92,"readOnly":true,"threadTitle":"<3-7 word title>","reason":"<short reason>"}

3) Genuinely ambiguous code task where multiple repos are plausible and there is NO clear clue (e.g. "fix the typo in the pricing section" in a DM):
{"kind":"ambiguous","candidates":["org/repo1","org/repo2","org/repo3"],"threadTitle":"<3-7 word title>","question":"Which repo is this for?","reason":"<short reason>"}

Rules:
- NEVER invent a repo that is not in the catalog.
- Prefer "resolved" whenever a repo description or channel clearly identifies the project — do NOT ask unnecessarily.
- Prefer "none" for general/non-repo tasks — NEVER force an unrelated repo.
- Support multi-repo arrays in "repos" when the user asks to compare or touch multiple repos.
- Output strict JSON only, no markdown commentary.`;

export async function routeSlackMessage(params: {
  readonly ctx: SlackMessageContext;
  readonly repos: readonly RepoEntry[];
  readonly provider: LlmProviderConfig;
  readonly threadStore: ThreadRepoStore;
}): Promise<RoutingDecision> {
  // Tier 0: instant deterministic signals
  const tier0 = tryTier0Deterministic(params);
  if (tier0) {
    return tier0;
  }

  const stripped = params.ctx.text.replace(/<@[A-Z0-9]+>/g, "").trim();

  // Tier 1: fast lexical/channel/description pre-rank across the entire GitHub org
  const ranked = rankRepos({
    repos: params.repos,
    message: stripped,
    channelName: params.ctx.channelName,
    channelTopic: params.ctx.channelTopic,
    threadHistory: params.ctx.threadHistory,
  });

  // If heuristic-only mode, decide immediately
  if (params.provider.kind === "heuristic-only") {
    const decision = decideHeuristically({
      ctx: params.ctx,
      repos: params.repos,
      ranked,
    });
    if (decision.kind === "resolved") {
      params.threadStore.set(params.ctx.threadTs, decision.repos);
    }
    return decision;
  }

  // Fast-path: if Tier 1 found an unmistakable high-confidence single or multi-repo match (e.g. exact alias),
  // we can still let Tier 2 LLM decide when ambiguous or semantic, OR run Tier 2 on everything non-Tier-0.
  // Running Tier 2 LLM on non-Tier-0 gives true Devin-grade semantic routing across all org repos.
  const topCandidatesText =
    ranked.length > 0
      ? ranked
          .slice(0, 10)
          .map((r) => `- ${r.repo.fullName} (score=${r.score}, ${r.reasons.join("; ")})`)
          .join("\n")
      : "(none)";

  const userPrompt = [
    `Channel type: ${params.ctx.channelType}`,
    `Channel name: ${params.ctx.channelName || "(DM)"}`,
    `Channel topic: ${params.ctx.channelTopic || "(none)"}`,
    `Thread history: ${params.ctx.threadHistory.length > 0 ? params.ctx.threadHistory.join(" | ") : "(new thread)"}`,
    `User message: ${stripped}`,
    "",
    "Top lexical candidates:",
    topCandidatesText,
    "",
    `Full org repo catalog (${params.repos.length} repos):`,
    formatCatalogSummary(params.repos),
  ].join("\n");

  const { threadStore, ctx } = params;
  const binding = threadStore.get(ctx.threadTs);
  let parsed: RoutingDecision | null = null;
  try {
    const llmRaw = await callLlmText(params.provider, {
      system: ROUTER_SYSTEM_PROMPT,
      prompt: userPrompt,
      maxTokens: 300,
      role: "router",
    });
    parsed = parseLlmRoutingJson(llmRaw, params.repos);
  } catch {
    // Fall back to the ranked candidates when the provider fails.
  }

  const decision = parsed ?? decideHeuristically({ ctx, repos: params.repos, ranked });
  // A newer message may have switched repositories during the model call.
  if (decision.kind === "resolved" && threadStore.get(ctx.threadTs) === binding) {
    threadStore.set(ctx.threadTs, decision.repos);
  }
  return decision;
}
