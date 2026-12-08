import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callLlmText } from "./llm.ts";
import { buildDisambiguationBlocks } from "./slack-ux.ts";
import type {
  ExecutionOutcome,
  LlmProviderConfig,
  RepoFullName,
  RoutingDecision,
  SlackMessageContext,
} from "./types.ts";

interface RepoInspection {
  readonly fullName: RepoFullName;
  readonly defaultBranch: string;
  readonly latestCommit: string;
  readonly branches: readonly string[];
  readonly packageJsonSummary: string;
  readonly readmeHead: string;
}

async function runCmd(
  cmd: readonly string[],
  cwd?: string,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: exitCode === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * Lazy on-demand ephemeral workspace: clones any org repo (even if never registered as a "Project")
 * into a throwaway directory and cleans it up in `finally`.
 */
async function inspectRepoEphemeral(fullName: RepoFullName): Promise<RepoInspection> {
  const scratchDir = await mkdtemp(join(tmpdir(), "slack-router-repo-"));
  try {
    const cloneTarget = join(scratchDir, "repo");
    const cloned = await runCmd([
      "gh",
      "repo",
      "clone",
      fullName,
      cloneTarget,
      "--",
      "--depth",
      "5",
    ]);
    if (!cloned.ok) {
      throw new Error(`Clone failed for ${fullName}: ${cloned.stderr}`);
    }

    const [branchRes, commitRes, remoteBranchesRes] = await Promise.all([
      runCmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cloneTarget),
      runCmd(
        ["git", "log", "-n", "1", "--format=%h | %ad | %an | %s", "--date=short"],
        cloneTarget,
      ),
      runCmd(["git", "ls-remote", "--heads", "origin"], cloneTarget),
    ]);

    const branches = remoteBranchesRes.ok
      ? remoteBranchesRes.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const parts = line.split(/\s+/);
            const sha = (parts[0] ?? "").slice(0, 7);
            const ref = (parts[1] ?? "").replace(/^refs\/heads\//, "");
            return `${ref} (${sha})`;
          })
          .slice(0, 8)
      : [];

    let packageJsonSummary = "(no root package.json)";
    try {
      const pkgRaw = await readFile(join(cloneTarget, "package.json"), "utf8");
      const parsedPkg: unknown = JSON.parse(pkgRaw);
      if (typeof parsedPkg === "object" && parsedPkg !== null) {
        const pkg = Object.fromEntries(Object.entries(parsedPkg));
        const formatDepMap = (raw: unknown, limit: number): string[] => {
          if (typeof raw !== "object" || raw === null) {
            return [];
          }
          return Object.entries(raw)
            .slice(0, limit)
            .map(([k, v]) => `${k}@${String(v)}`);
        };
        const deps = formatDepMap(pkg.dependencies, 15);
        const devDeps = formatDepMap(pkg.devDependencies, 10);
        packageJsonSummary = [
          `name=${String(pkg.name ?? "")} version=${String(pkg.version ?? "")} packageManager=${String(pkg.packageManager ?? "")}`,
          deps.length > 0 ? `dependencies: ${deps.join(", ")}` : "",
          devDeps.length > 0 ? `devDependencies: ${devDeps.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n");
      }
    } catch {
      // ignore missing package.json
    }

    let readmeHead = "";
    for (const candidate of ["README.md", "readme.md"]) {
      try {
        const content = await readFile(join(cloneTarget, candidate), "utf8");
        readmeHead = content.slice(0, 1200);
        break;
      } catch {
        // try next
      }
    }

    return {
      fullName,
      defaultBranch: branchRes.stdout || "main",
      latestCommit: commitRes.stdout || "(unknown)",
      branches,
      packageJsonSummary,
      readmeHead,
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

export async function inspectReposFacts(repos: readonly RepoFullName[]): Promise<string> {
  const inspections = await Promise.all(repos.map((repo) => inspectRepoEphemeral(repo)));
  return inspections
    .map((info) =>
      [
        `Repo: ${info.fullName}`,
        `Default branch: ${info.defaultBranch}`,
        `Latest commit: ${info.latestCommit}`,
        `Remote branches: ${info.branches.join(", ") || "(none)"}`,
        `Package summary:\n${info.packageJsonSummary}`,
        info.readmeHead ? `README snippet:\n${info.readmeHead}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n---\n\n");
}

export function formatAckMessage(decision: RoutingDecision, sessionUrl?: string): string {
  const link = sessionUrl ? ` <${sessionUrl}|[↗︎]>` : "";
  switch (decision.kind) {
    case "none":
      return `On it — handling directly (no repo needed).${link}`;
    case "resolved": {
      const mode = decision.readOnly ? "read-only" : "workspace";
      const repoLinks = decision.repos
        .map((r) => `<https://github.com/${r}|${r}>`)
        .join(", ");
      const cleanReason = decision.reason.replace(/\.+$/, "");
      return `Checking ${repoLinks} (${mode}) — ${cleanReason}.${link}`;
    }
    case "ambiguous":
      return decision.question;
    default: {
      const _exhaustive: never = decision;
      return _exhaustive;
    }
  }
}

export async function executeDecision(params: {
  readonly ctx: SlackMessageContext;
  readonly decision: RoutingDecision;
  readonly provider: LlmProviderConfig;
  readonly onStatus?: (status: string) => Promise<void>;
}): Promise<ExecutionOutcome> {
  const started = Date.now();
  const { decision, provider, ctx, onStatus } = params;

  if (decision.kind === "ambiguous") {
    return {
      kind: "needs-disambiguation",
      decision,
      blocks: buildDisambiguationBlocks({
        question: decision.question,
        candidates: decision.candidates,
        threadTs: ctx.threadTs,
      }),
      durationMs: Date.now() - started,
    };
  }

  const ackText = formatAckMessage(decision);

  if (decision.kind === "none") {
    await onStatus?.("Replying...");
    const answerText =
      provider.kind === "heuristic-only"
        ? "Here and ready — tag me with any task or question and I'll auto-pick the right repo (or answer directly when no repo is needed)."
        : await callLlmText(provider, {
            system:
              "You are a concise, Devin-style Slack coding teammate. Reply directly in 1-3 short sentences. No fluff.",
            prompt: ctx.text,
            maxTokens: 300,
            role: "worker",
          });
    return {
      kind: "answered",
      decision,
      ackText,
      answerText,
      durationMs: Date.now() - started,
    };
  }

  // Resolved to 1 or N repos: lazy on-demand ephemeral clone + inspect!
  await onStatus?.(`Inspecting ${decision.repos.join(", ")}...`);
  const inspections = await Promise.all(decision.repos.map((repo) => inspectRepoEphemeral(repo)));

  const factsBlock = inspections
    .map((info) =>
      [
        `Repo: ${info.fullName}`,
        `Default branch: ${info.defaultBranch}`,
        `Latest commit: ${info.latestCommit}`,
        `Remote branches: ${info.branches.join(", ") || "(none)"}`,
        `Package summary:\n${info.packageJsonSummary}`,
        info.readmeHead ? `README snippet:\n${info.readmeHead}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n---\n\n");

  const answerText =
    provider.kind === "heuristic-only"
      ? inspections
          .map(
            (i) =>
              `*${i.fullName}* (${i.defaultBranch})\n• Latest commit: \`${i.latestCommit}\`\n• Branches: ${i.branches.join(", ")}\n• Stack: ${i.packageJsonSummary.replace(/\n/g, " | ")}`,
          )
          .join("\n\n")
      : await callLlmText(provider, {
          system:
            "You are a concise Slack coding agent. Answer the user's question using ONLY the verified repository facts below. Use clean Slack mrkdwn (short bullets, clickable GitHub repo name). State explicitly that no edits were made if read-only.",
          prompt: `User question: ${ctx.text}\n\nVerified repo snapshot (ephemeral read-only clone):\n${factsBlock}`,
          maxTokens: 500,
          role: "worker",
        });

  return {
    kind: "answered",
    decision,
    ackText,
    answerText,
    durationMs: Date.now() - started,
  };
}
