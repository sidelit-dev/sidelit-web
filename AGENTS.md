# Working in this repository

`sidelit-web` is the local dashboard for [`sidelit`](https://github.com/sidelit-dev/sidelit): it shows what every coordinator dispatched, how each run is doing, and what each agent did and answered. It talks to `sidelit` only through the public `--json` contract.

## Before you finish

`npm run check` must pass with no errors or warnings. It builds `dist/` (`dist/client/` via Vite and `dist/bin/`, `dist/server/`, `dist/shared/` via `tsc`), typechecks Node and browser code separately, lints and formats (`biome`), enforces the architecture (`tools/check-deps.ts`), and runs the tests.

- `npm run format` fixes formatting. `npm test` alone needs an existing `dist/client/`.
- `npm start` runs `node bin/sidelit-web.ts` directly on Node 24+ and serves `dist/client/`. The published package entry is `dist/bin/sidelit-web.js`. The CLI refuses to run inside a `sidelit` sub-session; tests use `createAppServer` with a fake runner instead.
- To simulate a brand-new user without `~/.sidelit` or installed skills while keeping native vendor log discovery intact, point `SIDELIT_HOME`, `SIDELIT_WEB_HOME`, and `SIDELIT_WEB_SKILLS_HOME` to non-existent directories.

## Architecture

```text
bin/ ──> server/ ──> shared/ <── src/store/ <── src/ui/      (src/i18n/ serves store and ui)
```

`tools/check-deps.ts` enforces these directions, so a new layer or exception is declared there.

```text
bin/sidelit-web.ts      CLI entry: arguments, launch guards, engine resolution, private browser redirect
server/                 Node 24.3+ HTTP server, strict TypeScript (erasable syntax); bundles first-party `sidelit` (zero third-party runtime deps)
  http.ts                 Route table (`/api/sessions`, `/api/sessions/:id/swarm`, `/api/usage`, `/api/skill`, `/api/settings`), per-request settings snapshot, and structured error mapping
  dto.ts                  Explicit browser DTO validators and projectors for detail, events, swarm snapshots, quotas, and doctor checks
  identity.ts             Shared `sidelit-owner-v1:` SHA-256 16-hex identity digest
  security.ts             Host, Origin, bearer token, CSP, bounded JSON bodies
  sidelit.ts              Read-only runner for sidelit.mjs / wsl.mjs, tools/install.mjs, and --source CLIs; consumes `selfKey` & `errorCode`
  sessions.ts             SessionSource interface, cached turn summaries (500 listed / 80 read cap), `(env, selfKey)` native dedup, transitive archive hiding, and shell-link attribution
  discovery.ts            2-level engine resolver (`--sidelit` / `SIDELIT_WEB_SIDELIT_PATH` override, else bundled `sidelit` package)
  core-config.ts          Edits ~/.sidelit/config.json; sidelit itself validates it
  settings.ts             Validates and saves ~/.sidelit-web/config.json (unified `localLogs` toggle + conservative legacy migration)
  local-logs/             Isolated read-only SQLite catalog (schema v2 with `PRAGMA application_id` free-page `VACUUM` scrub, parser v3) scanner, lazy transcript reader & Swarm Board reader (`paths.ts`, `cache.ts`, `errors.ts`, `decode.ts`, `catalog-db.ts`, `scanner.ts`, `transcripts.ts`, `vendors/{claude,codex,agy}.ts`, `index.ts`, `client.ts`, `service.ts`)
shared/                 Pure TypeScript modules for server and browser
  contract.ts             Types of everything that crosses a boundary, and the list of agents
  local-logs.ts           Wire contract and structured error codes for the isolated local-logs child process
  main-sessions.ts        Sessions -> runs -> rounds -> Main Sessions -> projects
  turns.ts                Event log -> readable turns
  tool-calls.ts           What a tool call did, and which line of it to show
  pricing.ts              Token usage -> estimated cost (with model normalization & Haiku high tier)
  usage-rollup.ts         15-minute UTC usage bucket rollup (`UsageMetrics`) across IANA timezones
src/store/              State and actions (React hooks, no JSX); api.ts is the only API client
  useAppStore.ts          Composes the hooks below into the props of each page
  sub-sessions.ts         Assigns referenced cross-agent sub-sessions once per earliest turn, computes authoritative card cost, and expands native session runs
src/ui/                 React 19 + Tailwind 4 components (`hooks.ts` for shared modal/dismiss lifecycles, `SubSessionCard.tsx` for fixed-300px internal-scroll live sub-sessions with an activity footer)
src/i18n/               Locale registry and one lazily loaded dictionary per language
```

## Server boundary

- Target `sidelit >= 0.6.5` (bundled as the sole runtime dependency). Prefer reported `usage.costUsd`. Otherwise price `turn.model ?? session.model` at known rates and count unpriced usage explicitly. Never infer rates from the agent.
- Bind local and enabled WSL environments to `SessionSource` in the CLI adapter. Keep transport details out of session aggregation. Use bootstrap and saved-settings capabilities (`localLogs: 'on' | 'off' | 'locked'`, `externalSources`) to gate UI features.
- Explicitly project the browser DTO for every listed session, turn, swarm snapshot, and nested usage object. Hash CLI `nativeId`, catalog session IDs, Swarm member IDs, and `conversation://<uuid>` links into 16-char `selfKey` server-side; never add raw `nativeId` or filesystem log paths to DTOs (literal CLI text inside opened transcripts is shown as logged).
- Resolve the core engine strictly in 2 steps (`--sidelit` / `SIDELIT_WEB_SIDELIT_PATH` verified via `version --json` with fail-fast startup error, else bundled `sidelit`). Skill management (`GET/POST /api/skill`) resolves fixed `'claude' | 'agents'` targets server-side and passes `--expect-stamp` to `tools/install.mjs` (`409` on drift); never accept arbitrary paths from the browser or mutate skill folders on startup. Keep quota probing lazy until the Quotas tab opens or Refresh is clicked, and run Doctor checks on demand from Settings.

## Data model

One grouping pass in `shared/main-sessions.ts` turns the flat list from `GET /api/sessions` (merged `sidelit` + non-archived native sessions, with Codex `archived_sessions`/`guardian_review` and archived Antigravity sessions excluded from the session list while keeping their usage buckets) into what the 3-column read-only workbench renders (Main Conversation in the Center stage, Collaboration Stream + Read-Only Swarm Board in the Right Rail from `1280px`):

- A **session** is one `sidelit`, `ext:*`, or `native` conversation (`origin`). A **run** is one of its turns, so a reused session has several.
- A **round** holds the depth-1 child runs launched together: sessions opened with the same prompt, or different agents launched within 10 minutes.
- A **Main Session** walks multi-depth parent lineage (`<= 8` hops) to group every descendant under one top-level `owner:<topOwnerKey>` (or `owner:<env>:<topOwnerKey>` for non-local roots) with an optional coordinator `root?: Session`, cross-agent `rounds`, nested collaboration `helpers: Record<string, Session[]>`, built-in vendor `subagents: Session[]` (excluded from the Collaboration Stream while remaining in totals and Swarm/link lookups), and deduplicated `billableRuns: Run[]` (rolling up tokens, per-(model, tier) `Usage.breakdown` parity with Usage, agents, and live status across the whole tree without double-counting same-vendor subagents covered by a matching ancestor turn's native `costUsd`); standalone native conversations render with `root` + `rounds: []`, and unowned `sidelit`/`ext:*` sessions stay separate (`session:<id>`) rather than merging by `cwd`.
- A run's `tone` is its execution state as reported: `live`, `good` (done), `warn` (stopped), or `bad` (failed, interrupted, stalled). Rounds and Main Sessions take the most urgent tone of their runs.

## Non-negotiable rules

- **Status never depends on what an agent wrote.** Replies are shown, not parsed for verdicts, scores, or agreement.
- **Zero third-party runtime dependencies.** Only the first-party `sidelit` core package is a runtime dependency (`tools/check-deps.ts` enforces this); frontend libraries are `devDependencies`, bundled into `dist/client/`.
- **Allowlisted spawn boundaries.** Only `server/sidelit.ts` runs `sidelit` / `tools/install.mjs` / `--source` CLIs, `server/local-logs/client.ts` spawns the isolated read-only local-logs child process (`node:sqlite` stays child-only so the parent emits zero warnings; enabled by default, opt-out via Settings or `--no-local-logs`), and `bin/sidelit-web.ts` opens the browser (`tools/check-deps.ts` enforces this and keeps `server/local-logs/` isolated from other `server/*` modules).
- **Read-only vendor & session boundary.** Never read `meta.json`, duplicate vendor protocols, write to vendor log/state directories, or add `start`, `send`, or `stop`. Active sessions and swarms belong strictly to their coordinator; explicit user-confirmed Settings endpoints manage only `~/.sidelit*` configuration/stale session cleanup and `~/.claude/skills` or `~/.agents/skills` skill installation.
- **Loopback only.** Keep the `127.0.0.1` binding, Host / Origin / bearer checks, CSP, `0o600` files, and the `SIDELIT_SESSION` launch guard.
- **No HTML sinks or `eval`.** Markdown renders through `react-markdown` without raw HTML.
- **Validate at boundaries only**: HTTP input, config files, and `sidelit` output. Code inside trusts its types.
- **Live updates never flicker.** The clock ticks every second while something runs, so finished turns, Markdown, and step lists are memoized.
- **English only** outside `src/i18n/`. No `Co-Authored-By:` trailers.
- **Color carries meaning**: vendor hues identify agents, tones show live runs and exceptions, motion means running. [DESIGN.md](DESIGN.md) has the tokens and rules.

## Adding a UI language

1. Copy `src/i18n/en.ts` to `src/i18n/<BCP-47 tag>.ts` and translate the values, typed as `Record<MessageKey, Message>`. Texts with plural forms need every category `Intl.PluralRules` reports for that language.
2. Register it in `src/i18n/index.ts`, and list its tag in `test/i18n.test.ts`.

The compiler rejects missing and unknown keys. The test checks placeholders and plural forms, and that the UI uses every key.
