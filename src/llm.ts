import {
  isNonEmpty,
  isRepoFullName,
  type LlmProviderConfig,
  type RepoEntry,
  type RepoFullName,
  type RoutingDecision,
} from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export interface LlmTextRequest {
  readonly system: string;
  readonly prompt: string;
  readonly maxTokens?: number;
  readonly role: "router" | "worker";
  readonly cwd?: string;
}

export async function callLlmText(
  provider: LlmProviderConfig,
  req: LlmTextRequest,
): Promise<string> {
  switch (provider.kind) {
    case "anthropic-api":
      return callAnthropicApi(provider, req);
    case "claude-cli":
      return callClaudeCli(provider, req);
    case "codex-cli":
      return callCodexCli(provider, req);
    case "heuristic-only":
      throw new Error("callLlmText cannot be called with heuristic-only provider");
    default: {
      const _exhaustive: never = provider;
      return _exhaustive;
    }
  }
}

async function callAnthropicApi(
  provider: Extract<LlmProviderConfig, { readonly kind: "anthropic-api" }>,
  req: LlmTextRequest,
): Promise<string> {
  const model = req.role === "router" ? provider.routerModel : provider.workerModel;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": provider.apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: req.maxTokens ?? 1024,
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic API error (${res.status}): ${errText.slice(0, 300)}`);
  }
  const body: unknown = await res.json();
  if (!isRecord(body) || !Array.isArray(body.content)) {
    throw new Error("Unexpected Anthropic API response shape");
  }
  const parts: string[] = [];
  for (const block of body.content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

async function callClaudeCli(
  provider: Extract<LlmProviderConfig, { readonly kind: "claude-cli" }>,
  req: LlmTextRequest,
): Promise<string> {
  const model = req.role === "router" ? provider.routerModel : provider.workerModel;
  const env = { ...process.env };
  delete env.CLAUDE_AGENT_SDK_VERSION;

  const args = [
    "claude",
    "-p",
    `${req.system}\n\n${req.prompt}`,
    "--model",
    model,
    "--output-format",
    "text",
  ];
  const proc = Bun.spawn(args, {
    cwd: req.cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`claude CLI failed (${exitCode}): ${(stderr || stdout).trim().slice(0, 300)}`);
  }
  return stdout.trim();
}

async function callCodexCli(
  provider: Extract<LlmProviderConfig, { readonly kind: "codex-cli" }>,
  req: LlmTextRequest,
): Promise<string> {
  const fullPrompt = `${req.system}\n\n${req.prompt}`;
  const args = ["codex", "exec", "--skip-git-repo-check"];
  if (provider.model) {
    args.push("-m", provider.model);
  }
  args.push(fullPrompt);

  const proc = Bun.spawn(args, {
    cwd: req.cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`codex exec failed (${exitCode}): ${(stderr || stdout).trim().slice(0, 300)}`);
  }
  // codex exec prints stdout cleanly on its final response block
  return stdout.trim();
}

export async function detectProviderFromEnv(): Promise<LlmProviderConfig> {
  const forced = process.env.ROUTER_PROVIDER?.trim().toLowerCase();
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  const routerModel = process.env.CLAUDE_ROUTER_MODEL?.trim() || "claude-haiku-4-5";
  const workerModel = process.env.CLAUDE_WORKER_MODEL?.trim() || "claude-sonnet-4-5";

  if (forced === "heuristic" || forced === "heuristic-only") {
    return { kind: "heuristic-only" };
  }
  if (forced === "anthropic-api" || (!forced && apiKey)) {
    if (!apiKey) {
      throw new Error("ROUTER_PROVIDER=anthropic-api requires ANTHROPIC_API_KEY");
    }
    return { kind: "anthropic-api", apiKey, routerModel, workerModel };
  }
  if (forced === "claude-cli" || !forced) {
    const loggedIn = await isClaudeCliLoggedIn();
    if (loggedIn) {
      return {
        kind: "claude-cli",
        routerModel: process.env.CLAUDE_ROUTER_MODEL?.trim() || "haiku",
        workerModel: process.env.CLAUDE_WORKER_MODEL?.trim() || "sonnet",
      };
    }
    if (forced === "claude-cli") {
      throw new Error("ROUTER_PROVIDER=claude-cli selected, but `claude auth status` is not logged in");
    }
  }
  if (forced === "codex-cli" || !forced) {
    const hasCodex = await commandExists("codex");
    if (hasCodex) {
      return process.env.CODEX_MODEL?.trim()
        ? { kind: "codex-cli", model: process.env.CODEX_MODEL.trim() }
        : { kind: "codex-cli" };
    }
  }
  return { kind: "heuristic-only" };
}

async function isClaudeCliLoggedIn(): Promise<boolean> {
  try {
    const env = { ...process.env };
    delete env.CLAUDE_AGENT_SDK_VERSION;
    const proc = Bun.spawn(["claude", "auth", "status"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (exitCode !== 0) {
      return false;
    }
    const parsed: unknown = JSON.parse(stdout);
    return isRecord(parsed) && parsed.loggedIn === true;
  } catch {
    return false;
  }
}

async function commandExists(name: string): Promise<boolean> {
  try {
    const proc = Bun.spawn(["which", name], { stdout: "pipe", stderr: "pipe" });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

function extractFirstJsonObject(raw: string): string | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    return raw.slice(start, end + 1);
  }
  return null;
}

export function parseLlmRoutingJson(
  rawText: string,
  allowedRepos: readonly RepoEntry[],
): RoutingDecision | null {
  const jsonSlice = extractFirstJsonObject(rawText);
  if (!jsonSlice) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonSlice);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.kind !== "string") {
    return null;
  }

  const allowedByLower = new Map<string, RepoFullName>();
  for (const repo of allowedRepos) {
    allowedByLower.set(repo.fullName.toLowerCase(), repo.fullName);
    allowedByLower.set(repo.name.toLowerCase(), repo.fullName);
  }

  const normalizeRepos = (input: unknown): RepoFullName[] => {
    if (!Array.isArray(input)) {
      return [];
    }
    const out: RepoFullName[] = [];
    const seen = new Set<string>();
    for (const item of input) {
      if (typeof item !== "string") {
        continue;
      }
      const trimmed = item.trim();
      const key = trimmed.toLowerCase();
      const canonical: RepoFullName | null =
        allowedByLower.get(key) ?? (isRepoFullName(trimmed) ? trimmed : null);
      if (canonical && allowedByLower.has(canonical.toLowerCase()) && !seen.has(canonical)) {
        seen.add(canonical);
        out.push(canonical);
      }
    }
    return out;
  };

  const threadTitle =
    typeof parsed.threadTitle === "string" && parsed.threadTitle.trim().length > 0
      ? parsed.threadTitle.trim().slice(0, 64)
      : "Slack Agent Request";
  const reason =
    typeof parsed.reason === "string" && parsed.reason.trim().length > 0
      ? parsed.reason.trim()
      : "Inferred by LLM router";

  if (parsed.kind === "none") {
    return {
      kind: "none",
      tier: "tier2-llm",
      threadTitle,
      reason,
    };
  }

  if (parsed.kind === "resolved") {
    const repos = normalizeRepos(parsed.repos);
    if (!isNonEmpty(repos)) {
      return null;
    }
    const rawConf = typeof parsed.confidence === "number" ? parsed.confidence : 0.85;
    const confidence = Math.max(0, Math.min(1, rawConf));
    const readOnly = parsed.readOnly === true;
    return {
      kind: "resolved",
      tier: "tier2-llm",
      repos,
      confidence,
      readOnly,
      threadTitle,
      reason,
    };
  }

  if (parsed.kind === "ambiguous") {
    const candidates = normalizeRepos(parsed.candidates);
    if (!isNonEmpty(candidates)) {
      return null;
    }
    const question =
      typeof parsed.question === "string" && parsed.question.trim().length > 0
        ? parsed.question.trim()
        : "Which repo should I work in?";
    return {
      kind: "ambiguous",
      tier: "tier2-llm",
      candidates,
      threadTitle,
      question,
      reason,
    };
  }

  return null;
}
