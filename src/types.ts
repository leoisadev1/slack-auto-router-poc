export type RepoFullName = string & { readonly __brand: "RepoFullName" };
export type ChannelId = string & { readonly __brand: "ChannelId" };
export type ThreadTs = string & { readonly __brand: "ThreadTs" };

const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CHANNEL_ID_RE = /^[CDG][A-Z0-9]{6,}$/;
const THREAD_TS_RE = /^\d+\.\d+$/;

export function isRepoFullName(input: unknown): input is RepoFullName {
  return typeof input === "string" && REPO_FULL_NAME_RE.test(input);
}

export function isChannelId(input: unknown): input is ChannelId {
  return typeof input === "string" && CHANNEL_ID_RE.test(input);
}

export function isThreadTs(input: unknown): input is ThreadTs {
  return typeof input === "string" && THREAD_TS_RE.test(input);
}

export function parseRepoFullName(input: string): RepoFullName | null {
  const trimmed = input.trim();
  return isRepoFullName(trimmed) ? trimmed : null;
}

export function parseChannelId(input: string): ChannelId | null {
  const trimmed = input.trim();
  return isChannelId(trimmed) ? trimmed : null;
}

export function parseThreadTs(input: string): ThreadTs | null {
  const trimmed = input.trim();
  return isThreadTs(trimmed) ? trimmed : null;
}

export type NonEmptyArray<T> = readonly [T, ...T[]];

export function isNonEmpty<T>(items: readonly T[]): items is NonEmptyArray<T> {
  return items.length > 0;
}

export interface RepoEntry {
  readonly fullName: RepoFullName;
  readonly owner: string;
  readonly name: string;
  readonly description: string;
  readonly topics: readonly string[];
  readonly isPrivate: boolean;
  readonly updatedAt: string;
  readonly aliases: readonly string[];
}

export interface SlackMessageContext {
  readonly channelId: ChannelId;
  readonly channelType: "dm" | "channel";
  readonly channelName: string;
  readonly channelTopic: string;
  readonly threadTs: ThreadTs;
  readonly userId: string;
  readonly text: string;
  readonly threadHistory: readonly string[];
}

export type RoutingTier = "tier0-deterministic" | "tier1-heuristic" | "tier2-llm";

export type RoutingDecision =
  | {
      readonly kind: "none";
      readonly tier: RoutingTier;
      readonly threadTitle: string;
      readonly reason: string;
    }
  | {
      readonly kind: "resolved";
      readonly tier: RoutingTier;
      readonly repos: NonEmptyArray<RepoFullName>;
      readonly confidence: number;
      readonly readOnly: boolean;
      readonly threadTitle: string;
      readonly reason: string;
    }
  | {
      readonly kind: "ambiguous";
      readonly tier: RoutingTier;
      readonly candidates: NonEmptyArray<RepoFullName>;
      readonly threadTitle: string;
      readonly question: string;
      readonly reason: string;
    };

export type LlmProviderConfig =
  | {
      readonly kind: "anthropic-api";
      readonly apiKey: string;
      readonly routerModel: string;
      readonly workerModel: string;
    }
  | {
      readonly kind: "claude-cli";
      readonly routerModel: string;
      readonly workerModel: string;
    }
  | {
      readonly kind: "codex-cli";
      readonly model?: string;
    }
  | {
      readonly kind: "heuristic-only";
    };

export type ExecutionOutcome =
  | {
      readonly kind: "answered";
      readonly decision: RoutingDecision;
      readonly ackText: string;
      readonly answerText: string;
      readonly durationMs: number;
    }
  | {
      readonly kind: "needs-disambiguation";
      readonly decision: Extract<RoutingDecision, { readonly kind: "ambiguous" }>;
      readonly blocks: readonly Record<string, unknown>[];
      readonly durationMs: number;
    };
