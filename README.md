# Slack Zero-Project-Picker Auto-Router (PoC for Hoplite)

Proof of concept showing how a Slack coding agent can match Devin's Slack UX **without forcing users to pre-register or select a project**, while supporting BYO Claude (`ANTHROPIC_API_KEY` or `claude` subscription CLI) or Codex (`codex` CLI).

## Why Devin's Slack Bot Feels Better Today (Live A/B Test — 2026-12-08)

We sent the **exact same read-only prompt** to both `@Devin` DM and `@hoplite` DM in Slack, intentionally **omitting the repo name** (`islandcn`):

> *"Quick read-only check: what's the latest commit and main stack in our dynamic island React component repo? Don't make any edits."*

| Dimension | Devin Slack DM | Hoplite Slack DM | This PoC (Live in Slack) |
|---|---|---|---|
| **Time to first reply** | **8s** (ack in thread) | **28s** (flat DM) | **12s** (single clean reply via Slack MCP) |
| **Total to verified answer** | **<45s** | Blocked (never found repo) | **12s** end-to-end (live clone + LLM) |
| **Slack threading** | Threaded + auto-titled | Flat top-level DM (no thread) | Native Slack AI Agent threads + auto-title |
| **Org repo visibility** | All org repos | 6 manual projects (4 unconnected) | **100 live GitHub org repos** (auto-discovered) |
| **Agent controls what to send?** | Yes | Auto-dumps output | **Yes — custom Slack MCP (`src/slack-mcp.ts`)** |
| **Ambiguous prompt UX** | Asks in thread | Forces project or guesses wrong | **1-click Slack Block Kit buttons** (verified live) |
| **BYO Claude subscription / key** | No (Devin ACUs / ChatGPT only) | Supported | `ANTHROPIC_API_KEY`, `claude -p`, or `codex exec` |

## Agent-Controlled Replies via Custom Slack MCP (`src/slack-mcp.ts`)

Instead of blindly piping every agent stdout line to Slack, the bot suppresses stdout and attaches a thread-scoped stdio MCP server (`src/slack-mcp.ts`) with 5 tools:

- `slack_send({ text })` — send a message to the thread only when the user actually needs one (no noisy `"On it..."` + `"Ready"` double posts).
- `slack_ask_choice({ question, options })` — render 1-click Slack Block Kit buttons when genuinely ambiguous.
- `slack_react({ emoji })` — react (e.g. `:thumbsup:`) instead of spamming text.
- `slack_set_title({ title })` — name a new Slack thread.
- `slack_set_status({ status })` — update Slack's subtle working indicator without posting a message.

Because the MCP server is locked by env vars to a single `(SLACK_CHANNEL_ID, SLACK_THREAD_TS)`, the agent cannot post to other channels. Works out of the box with Claude Code (`--mcp-config`), Codex CLI, and Anthropic API tool-use.

## The 3-Tier Zero-Project-Picker Architecture

Instead of binding every Slack thread to a manually-registered "Project" up front, route every incoming DM or `@mention` through three tiers:

1. **Tier 0 — Deterministic Hard Signals (0ms, $0)**
   - Trivial greetings/pings (`test`, `yo`, `ping`) -> `kind: "none"` (Home mode; never force a repo).
   - Explicit GitHub URL (`github.com/<org>/<repo>`) -> instant `kind: "resolved"`.
   - Thread continuity (`thread_ts` -> previously resolved repo(s), unless the user names a different repo).
   - Dedicated channel name (`#email-sdk` -> `opencoredev/email-sdk`, `#eng-akeru` -> `opencoredev/akeru-bot`).

2. **Tier 1 — Live Org-Wide GitHub Repo Catalog (`src/catalog.ts`)**
   - Queries ALL repositories the GitHub App / org token can see (cached with 5-minute TTL) — **never restricted to manually created "Projects"**.
   - Builds aliases (`email-sdk` -> `email sdk`, `akeru-bot` -> `akeru`) and scores descriptions, topics, and phrase matches (`"dynamic island"` -> `opencoredev/islandcn`).

3. **Tier 2 — LLM Router (`src/router.ts` + `src/llm.ts`)**
   - Returns a strict discriminated union (validated against the real org catalog so repos can never be hallucinated):
     - `kind: "none"` — Home / No-Repo mode (general questions, Linear/Slack ops).
     - `kind: "resolved"` — 1 repo OR multi-repo array (`["opencoredev/email-sdk", "opencoredev/sms-sdk"]`) + auto-generated Slack thread title + `readOnly` flag -> lazy ephemeral shallow clone / sandbox spin-up on demand!
     - `kind: "ambiguous"` — ONLY when genuinely ambiguous (e.g. *"Fix the typo in the pricing section"* in a DM) -> renders **1-click Slack Block Kit buttons** (`[sandbox-sdk] [apmjs] [scraping-bench] [No repo (General)]`).

## Quickstart

Requires **Bun** (zero external dependencies) and `gh` CLI (or `GITHUB_TOKEN`).

```bash
# 1. Try interactively right now in your terminal (zero Slack setup)
bun run chat

# 2. Run unit tests
bun test

# 3. Run the 8-scenario org benchmark (live GitHub org catalog)
ROUTER_PROVIDER=heuristic-only bun run demo

# 4. Run with live ephemeral read-only clone on opencoredev/islandcn
ROUTER_PROVIDER=heuristic-only bun run demo:live

# 5. Run with your Claude API key (fastest Tier-2 LLM routing + worker)
ANTHROPIC_API_KEY=sk-ant-... bun run chat

# 6. Run with your Claude subscription (`claude` CLI logged in)
ROUTER_PROVIDER=claude-cli bun run chat

# 7. Run as a live Slack Socket Mode bot (Devin-style AI App UX)
SLACK_BOT_TOKEN=xoxb-... \
SLACK_APP_TOKEN=xapp-... \
ANTHROPIC_API_KEY=sk-ant-... \
GITHUB_ORG=opencoredev \
bun run bot
```

## 30-Second Real Slack Setup

1. Open [api.slack.com/apps](https://api.slack.com/apps) -> **Create New App** -> **From a manifest** -> select your Slack workspace.
2. Paste [`slack-manifest.yaml`](./slack-manifest.yaml) and click **Create**.
3. Under **Basic Information -> App-Level Tokens**, click **Generate Token** with `connections:write` -> copy `xapp-...`.
4. Under **OAuth & Permissions**, click **Install to Workspace** -> copy Bot User OAuth Token `xoxb-...`.
5. Run `SLACK_BOT_TOKEN=xoxb-... SLACK_APP_TOKEN=xapp-... GITHUB_ORG=opencoredev bun run bot` and DM `@AutoRouter` in Slack.

## Slack App Manifest Requirements (for Hoplite Slack Bot v8)

To match Devin's native Slack AI App feel (`src/slack-ux.ts`):
- Enable **Agents & AI Apps** in Slack App settings (`assistant:write` scope) so `assistant.threads.setTitle` and `assistant.threads.setStatus` work.
- Always pass `thread_ts` on `chat.postMessage` — including in DMs!
- Register a `block_actions` handler for `repo_disambiguation` so ambiguous asks resolve in one click instead of blocking with a project picker.
