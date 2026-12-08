import { isRepoFullName, type RepoEntry, type RepoFullName } from "./types.ts";

export interface CatalogOptions {
  readonly org: string;
  readonly limit?: number;
  readonly ttlMs?: number;
  readonly githubToken?: string;
}

interface RawGhRepo {
  readonly name: string;
  readonly description: string;
  readonly isPrivate: boolean;
  readonly updatedAt: string;
  readonly topics: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseRawGhRepos(input: unknown): readonly RawGhRepo[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const parsed: RawGhRepo[] = [];
  for (const item of input) {
    if (!isRecord(item) || typeof item.name !== "string") {
      continue;
    }
    const description = typeof item.description === "string" ? item.description : "";
    const isPrivate = item.isPrivate === true || item.private === true;
    const updatedAt =
      typeof item.updatedAt === "string"
        ? item.updatedAt
        : typeof item.updated_at === "string"
          ? item.updated_at
          : "";
    const rawTopics = item.repositoryTopics ?? item.topics;
    const topics: string[] = [];
    if (Array.isArray(rawTopics)) {
      for (const t of rawTopics) {
        if (typeof t === "string") {
          topics.push(t);
        } else if (isRecord(t) && typeof t.name === "string") {
          topics.push(t.name);
        }
      }
    }
    parsed.push({ name: item.name, description, isPrivate, updatedAt, topics });
  }
  return parsed;
}

export function buildAliases(name: string): readonly string[] {
  const lower = name.toLowerCase();
  const variants = new Set<string>([lower]);
  const spaced = lower.replace(/[-_.]+/g, " ").trim();
  if (spaced) {
    variants.add(spaced);
  }
  const squashed = lower.replace(/[-_.]+/g, "");
  if (squashed) {
    variants.add(squashed);
  }
  // Drop common suffixes/TLDs like ".sh", ".here", ".dev", "-bot", "-app"
  const withoutTld = lower.replace(/\.(sh|dev|cv|here|directory|com|ai)$/, "");
  if (withoutTld && withoutTld !== lower) {
    variants.add(withoutTld);
  }
  const withoutBot = lower.replace(/-(bot|app|web|cli)$/, "");
  if (withoutBot && withoutBot !== lower && withoutBot.length >= 3) {
    variants.add(withoutBot);
  }
  return [...variants];
}

export function toRepoEntry(org: string, raw: RawGhRepo): RepoEntry | null {
  const full = `${org}/${raw.name}`;
  if (!isRepoFullName(full)) {
    return null;
  }
  return {
    fullName: full,
    owner: org,
    name: raw.name,
    description: raw.description,
    topics: raw.topics,
    isPrivate: raw.isPrivate,
    updatedAt: raw.updatedAt,
    aliases: buildAliases(raw.name),
  };
}

export class OrgRepoCatalog {
  private readonly org: string;
  private readonly limit: number;
  private readonly ttlMs: number;
  private readonly githubToken: string | undefined;
  private cached: { readonly repos: readonly RepoEntry[]; readonly fetchedAt: number } | null = null;

  constructor(options: CatalogOptions) {
    this.org = options.org;
    this.limit = options.limit ?? 100;
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    this.githubToken = options.githubToken;
  }

  async listRepos(forceRefresh = false): Promise<readonly RepoEntry[]> {
    const now = Date.now();
    if (!forceRefresh && this.cached && now - this.cached.fetchedAt < this.ttlMs) {
      return this.cached.repos;
    }

    const repos = this.githubToken
      ? await this.fetchViaGitHubApi(this.githubToken)
      : await this.fetchViaGhCli();

    this.cached = { repos, fetchedAt: now };
    return repos;
  }

  private async fetchViaGitHubApi(token: string): Promise<readonly RepoEntry[]> {
    const url = `https://api.github.com/orgs/${encodeURIComponent(this.org)}/repos?per_page=${Math.min(this.limit, 100)}&sort=updated`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub API org repo list failed (${res.status})`);
    }
    const json: unknown = await res.json();
    return parseRawGhRepos(json)
      .map((raw) => toRepoEntry(this.org, raw))
      .filter((entry): entry is RepoEntry => entry !== null);
  }

  private async fetchViaGhCli(): Promise<readonly RepoEntry[]> {
    const proc = Bun.spawn(
      [
        "gh",
        "repo",
        "list",
        this.org,
        "--limit",
        String(this.limit),
        "--json",
        "name,description,isPrivate,updatedAt,repositoryTopics",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`gh repo list ${this.org} failed (${exitCode}): ${stderr.trim()}`);
    }
    const json: unknown = JSON.parse(stdout);
    return parseRawGhRepos(json)
      .map((raw) => toRepoEntry(this.org, raw))
      .filter((entry): entry is RepoEntry => entry !== null);
  }
}

export interface RankedRepo {
  readonly repo: RepoEntry;
  readonly score: number;
  readonly reasons: readonly string[];
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "our",
  "this",
  "that",
  "with",
  "from",
  "into",
  "what",
  "whats",
  "latest",
  "check",
  "quick",
  "read",
  "only",
  "repo",
  "project",
  "code",
  "make",
  "dont",
  "edits",
  "main",
  "stack",
  "commit",
  "can",
  "you",
  "please",
  "fix",
  "open",
  "prs",
  "issue",
  "issues",
  "about",
  "how",
  "are",
  "built",
  "between",
  "compare",
]);

export function tokenize(text: string): readonly string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

export function normalizeChannelSlug(channelName: string): string {
  return channelName
    .toLowerCase()
    .replace(/^#/, "")
    .replace(/^(eng|marketing|shared|proj|project|repo|dev|ops)-/, "")
    .trim();
}

export function rankRepos(params: {
  readonly repos: readonly RepoEntry[];
  readonly message: string;
  readonly channelName: string;
  readonly channelTopic: string;
  readonly threadHistory: readonly string[];
}): readonly RankedRepo[] {
  const combinedText = [params.message, ...params.threadHistory].join(" ").toLowerCase();
  const queryTokens = tokenize([params.message, params.channelTopic, ...params.threadHistory].join(" "));
  const channelSlug = normalizeChannelSlug(params.channelName);

  const ranked: RankedRepo[] = [];

  for (const repo of params.repos) {
    let score = 0;
    const reasons: string[] = [];

    // 1. Exact fullName or alias mention in prompt/thread
    if (combinedText.includes(repo.fullName.toLowerCase())) {
      score += 120;
      reasons.push("exact fullName mention");
    } else {
      for (const alias of repo.aliases) {
        if (alias.length < 3) {
          continue;
        }
        const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const boundaryRe = new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, "i");
        if (boundaryRe.test(combinedText)) {
          score += alias === repo.name.toLowerCase() ? 95 : 80;
          reasons.push(`alias match "${alias}"`);
          break;
        }
      }
    }

    // 2. Channel name match (e.g. #eng-akeru -> akeru-bot, #email-sdk -> email-sdk)
    if (channelSlug.length >= 3) {
      if (repo.aliases.includes(channelSlug)) {
        score += 75;
        reasons.push(`channel "#${params.channelName}" matches repo`);
      } else if (repo.name.toLowerCase().includes(channelSlug) || channelSlug.includes(repo.name.toLowerCase())) {
        score += 45;
        reasons.push(`channel "#${params.channelName}" overlaps repo`);
      }
    }

    // 3. Lexical overlap with description + topics + repo name tokens
    const docTokens = new Set([
      ...tokenize(repo.name),
      ...tokenize(repo.description),
      ...repo.topics.flatMap((t) => tokenize(t)),
    ]);

    let tokenHits = 0;
    const matchedTokens: string[] = [];
    for (const token of new Set(queryTokens)) {
      if (docTokens.has(token)) {
        tokenHits += 1;
        matchedTokens.push(token);
      }
    }

    if (tokenHits > 0) {
      // Bigram/phrase boost when multiple distinct content words match the description
      const descLower = repo.description.toLowerCase();
      score += tokenHits * 18;
      if (tokenHits >= 2) {
        score += 20;
      }
      if (tokenHits >= 3) {
        score += 25;
      }
      // Extra boost if adjacent query tokens appear verbatim in description (e.g. "dynamic island")
      for (let i = 0; i < queryTokens.length - 1; i++) {
        const a = queryTokens[i];
        const b = queryTokens[i + 1];
        if (a && b && descLower.includes(`${a} ${b}`)) {
          score += 35;
          reasons.push(`phrase "${a} ${b}" in description`);
        }
      }
      reasons.push(`tokens: ${matchedTokens.slice(0, 5).join(", ")}`);
    }

    if (score > 0) {
      ranked.push({ repo, score, reasons });
    }
  }

  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

export function formatCatalogSummary(repos: readonly RepoEntry[]): string {
  return repos
    .map((repo) => {
      const desc = repo.description ? ` — ${repo.description}` : "";
      const topics = repo.topics.length > 0 ? ` [${repo.topics.join(", ")}]` : "";
      return `- ${repo.fullName}${desc}${topics}`;
    })
    .join("\n");
}

export function findRepoByFullName(
  repos: readonly RepoEntry[],
  fullName: RepoFullName,
): RepoEntry | undefined {
  return repos.find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
}
