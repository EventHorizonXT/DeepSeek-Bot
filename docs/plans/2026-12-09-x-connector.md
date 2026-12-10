# Built-in X connector (via headless Grok CLI)

Date: 2026-12-09. Code: `ds-bot/src/host/connectors/x/` (`runner.js`, `installer.js`, `index.js`), wired through `ds-bot/src/host/connectors/catalog.js` and `index.js`, surfaced in `ds-bot/src/client/connectors.js`, `connectors-page.js`, and `bot-connectors.js`.

## Automatic installation and sign-in

Clicking **Connect** on X never sends users to an external download site or terminal:
- When `grok` is not installed yet (and no custom CLI path is configured), `installer.js` downloads the official release binary directly from `https://x.ai/cli` (fallback `https://storage.googleapis.com/grok-build-public-artifacts/cli`) using pinned HTTPS URLs and Node's native zstd/gzip decompression, streams progress to the UI, verifies the binary via `--version`, and atomically installs it into `~/.grok/downloads/` and `~/.grok/bin/grok` (which `discover.js` searches automatically) without modifying user shell rc files.
- When `grok` is installed but not signed in, DS Bot runs `grok login --device-auth`, parses the pinned `accounts.x.ai` device URL and code, opens the sign-in page via the standard Connectors `DevicePanel`, and transitions X to **Connected** automatically once authorization completes.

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
