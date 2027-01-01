# Working in this repository

`sidelit-web` is the local Usage dashboard and read-only multi-agent workbench for Claude Code, Codex, Antigravity, and [`sidelit`](https://github.com/sidelit-dev/sidelit). It talks to `sidelit` exclusively through public `--json` commands.

## Verification

`npm run check` must pass with zero errors or warnings: Vite client build + `tsc` server build (`dist/`), dual Node/browser `tsc --noEmit`, `biome check .`, `tools/check-deps.ts`, and `node --test`.

- `npm run format` auto-formats files. `npm test` alone requires an existing `dist/client/`.
- `npm start` runs `node bin/sidelit-web.ts` on Node 24.3+ (published bin: `dist/bin/sidelit-web.js`). Startup refuses to run inside `SIDELIT_SESSION`; tests mount `createAppServer` instead.
- Fresh-user sandbox (zero `~/.sidelit` and zero installed skills while keeping real native vendor logs): point `SIDELIT_HOME`, `SIDELIT_WEB_HOME`, and `SIDELIT_WEB_SKILLS_HOME` to non-existent directories.

## Architecture

```text
bin/ ──> server/ ──> shared/ <── src/store/ <── src/ui/      (src/i18n/ serves store and ui)
```

`tools/check-deps.ts` enforces layer imports, process-spawner allowlists, child-only `node:sqlite` isolation, and zero third-party runtime dependencies.

```text
bin/sidelit-web.ts      CLI entry: args, launch guards, engine resolution, private browser redirect
server/                 Node 24.3+ HTTP server (strict TypeScript, erasable syntax)
  http.ts                 Routes, per-request settings snapshot, and sanitized error responses
  dto.ts                  Browser DTO projectors, conversation-link hashing, and path/UUID error redaction
  identity.ts             Shared `sidelit-owner-v1:` SHA-256 16-hex digest
  security.ts             Host, Origin, Bearer token, CSP, and JSON body limits
  sidelit.ts              Read-only runner for sidelit.mjs, wsl.mjs, tools/install.mjs, and --source CLIs
  sessions.ts             Per-source non-blocking aggregation, batch turn summaries, native dedup, and archive hiding
  discovery.ts            2-step engine resolver (`--sidelit` / `SIDELIT_WEB_SIDELIT_PATH` -> bundled `sidelit`)
  core-config.ts          Reads/writes ~/.sidelit/config.json validated via `sidelit help --json`
  settings.ts             Loads/saves ~/.sidelit-web/config.json (`dark` default theme, unified `localLogs` toggle)
  local-logs/             Isolated child-process SQLite catalog (`catalog-db.ts`, `scanner.ts`), lazy transcript & Swarm reader (`transcripts.ts`), vendor decoders (`vendors/{claude,codex,agy}.ts`), and parent bridge (`paths.ts`, `cache.ts`, `errors.ts`, `client.ts`, `service.ts`)
shared/                 Pure TypeScript shared by server and browser
  contract.ts             Boundary DTO types and agent identifiers
  local-logs.ts           Child-process NDJSON stream frames, wire contract, and error codes
  main-sessions.ts        Session lineage grouping, cost rollup, and environment-scoped selection recovery
  turns.ts                Event stream -> structured turns
  tool-calls.ts           Tool call classification and concise summaries
  pricing.ts              Model token pricing and tier normalization
  usage-rollup.ts         15-minute UTC bucket aggregation across IANA timezones
src/store/              React state hooks (no JSX); `api.ts` is the sole HTTP client
src/ui/                 React 19 + Tailwind 4 views (`DESIGN.md` tokens and layout rules)
src/i18n/               Locale registry and lazy-loaded dictionaries (`en`, `zh-CN`)
```

## Key Boundaries & Data Model

- **Engine & probes**: bundles `sidelit >= 0.6.5` (`read <id>... --turns`, with `< 0.6.5` fallback to `read --events`). Quota probes run lazily on **Quotas** open/Refresh; **Doctor** runs on demand in **Settings**; skill mutations (`POST /api/skill`) require `{ "confirm": true }` and `--expect-stamp`.
- **Main Session grouping (`shared/main-sessions.ts`)**: walks proven parent links (`<= 8` hops) to group each conversation tree under `owner:<topOwnerKey>` (or `owner:<env>:<topOwnerKey>`) with an optional `root`, cross-agent CLI `rounds`, nested `helpers`, built-in vendor `subagents` (counted in `billableRuns` and drillable via Swarm/links, excluded from the Collaboration Stream and Sidebar), and deduplicated `billableRuns` (preferring CLI `costUsd` without double-counting covered subagents). Unowned `sidelit`/`ext:*` sessions stay separate (`session:<id>`).
- **Non-negotiable rules**:
  - Status comes strictly from execution state, never from parsing prose replies.
  - Zero third-party runtime dependencies; `node:sqlite` is imported only by child-only `server/local-logs/` modules.
  - 100% read-only toward vendor folders and live sessions; never read `meta.json` directly.
  - Validate at system boundaries only (HTTP, config files, CLI/log inputs); no raw HTML sinks or `eval`.
  - Memoize finished turns and Markdown so 1-second live timers never cause flicker.
  - English only outside `src/i18n/`; no `Co-Authored-By:` trailers.

## Adding a UI Language

1. Copy `src/i18n/en.ts` to `src/i18n/<BCP-47 tag>.ts` (`Record<MessageKey, Message>`, covering all `Intl.PluralRules` forms for that locale).
2. Register the tag in `src/i18n/index.ts` and `test/i18n.test.ts`, then run `npm run check`.
