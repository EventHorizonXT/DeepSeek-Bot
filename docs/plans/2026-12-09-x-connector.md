# Built-in X connector (Grok CLI + X Platform API)

Date: 2026-12-09. Code: `ds-bot/src/host/connectors/x/` (`runner.js`, `installer.js`, `api.js`, `index.js`), wired through `ds-bot/src/host/connectors/catalog.js` and `index.js`, surfaced in `ds-bot/src/client/connectors.js`, `connectors-page.js`, and `bot-connectors.js`.

## Two connection modes

The X connector exposes the same three read-only Bot team tools (`x_search_posts`, `x_get_user`, `x_get_thread`) over two selectable connection modes:

1. **Grok CLI (`mode: 'cli'`)**: uses headless Grok Build (`grok -p`) with xAI's backend `x_search` toolset. Clicking **Connect** automatically downloads and verifies the official release binary into `~/.grok/bin/grok` (no website detour or shell rc edits) and runs built-in `grok login --device-auth` via the standard Connectors `DevicePanel`.
2. **X Platform API (`mode: 'api'`)**: connects directly to the official X Developer Platform API v2 (`https://api.x.com/2`) using a Bearer Token from `console.x.com` stored exclusively in DS Bot's encrypted Secrets vault (`CONNECTOR_X_BEARER_TOKEN`, `scope: []`), pinned to `api.x.com` / `api.twitter.com` with redirects disabled.

## Why headless Grok CLI

Direct X API v2 search tiers are costly for individual users, and direct xAI OAuth bearer requests against `api.x.ai/v1/responses` can silently degrade `x_search` into unsourced text without citations. Grok Build CLI (`grok -p`) executes xAI's backend `x_search` toolset (`x_keyword_search`, `x_semantic_search`, `x_user_search`, `x_thread_fetch`) through Grok Build's own proxy using the user's existing Grok CLI sign-in, with built-in OAuth refresh and `--output-format json` / `--json-schema` structured output.

## Isolation and execution contract

Every X connector query invokes the discovered `grok` binary directly (`execFile`/`spawn`, no shell interpolation) inside a freshly created empty temp directory removed in `finally`, with an isolated `GROK_HOME` (pointing `GROK_AUTH_PATH` at the user's real `auth.json`), `cleanEnv()` (no leaked DS Bot or API keys), `--permission-mode dontAsk`, `--no-subagents`, `--no-memory`, `--deny` rules, and `--disallowed-tools` blocking all local filesystem, shell, web, MCP, and subagent tools plus `--disable-web-search`, `--max-turns 4`, and `--no-wait-for-background`. Older Grok CLI versions that reject newer flags automatically fall back once to the portable flag set and parse JSON from `text`.

Concurrency is capped at 3 parallel `grok` runs per host, and all active child processes abort cleanly on disconnect or plugin disposal.

## Tools and permissions

Only while X is enabled and ready (Grok CLI installed and signed in), the connector registers three read-only team tools:

- `x_search_posts` — keyword/topic search with optional handle allow/exclude lists (max 20), `YYYY-MM-DD` date window, sort, and limit (1–30).
- `x_get_user` — public profile lookup and optional recent public posts.
- `x_get_thread` — public post and connected thread/replies lookup by x.com URL or numeric status ID.

Per-Bot connector switches (`state.connectors.x.offFor`) hide the exact `X_TOOL_NAMES` (`x_search_posts`, `x_get_user`, `x_get_thread`). Because these are native bridged team tools rather than DSH MCP servers, both model Bots and local-agent Bots can use them.

## Known limits

- Read-only public X data only: no posting, liking, unfollowing, DMs, private accounts, or cursor-paginated full follower/following exports.
- Grok Build returns model-synthesized structured summaries and citations rather than raw Twitter API v2 tweet payloads.
