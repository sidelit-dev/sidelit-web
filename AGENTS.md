# Working in this repository

`sidelit-web` is the local dashboard for [`sidelit`](https://github.com/sidelit-dev/sidelit): it shows what every coordinator dispatched, how each run is doing, and what each agent did and answered. It talks to `sidelit` only through the public `--json` contract.

## Before you finish

`npm run check` must pass with no errors or warnings. It builds `dist/` (`dist/client/` via Vite and `dist/bin/`, `dist/server/`, `dist/shared/` via `tsc`), typechecks Node and browser code separately, lints and formats (`biome`), enforces the architecture (`tools/check-deps.ts`), and runs the tests.

- `npm run format` fixes formatting. `npm test` alone needs an existing `dist/client/`.
- `npm start` runs `node bin/sidelit-web.ts` directly on Node 24+ and serves `dist/client/`. The published package entry is `dist/bin/sidelit-web.js`. The CLI refuses to run inside a `sidelit` sub-session; tests use `createAppServer` with a fake runner instead.

## Architecture

```text
bin/ ──> server/ ──> shared/ <── src/store/ <── src/ui/      (src/i18n/ serves store and ui)
```

`tools/check-deps.ts` enforces these directions, so a new layer or exception is declared there.

```text
bin/sidelit-web.ts      CLI entry: arguments, launch guards, private browser redirect
server/                 Node 24.3+ HTTP server, strict TypeScript (erasable syntax), no dependencies
  http.ts                 Route table, request guards, and explicit quota/doctor DTO projection
  security.ts             Host, Origin, bearer token, CSP, bounded JSON bodies
  sidelit.ts              Runs sidelit.mjs / wsl.mjs and read-only --source CLIs; turns --json envelopes into results or HttpErrors
  sessions.ts             SessionSource interface, cached turn summaries, host-title join, and browser DTO projection
  discovery.ts            Finds trusted installs (sibling checkout only from source or explicit tests)
  core-config.ts          Edits ~/.sidelit/config.json; sidelit itself validates it
  settings.ts             Validates and saves ~/.sidelit-web/config.json
  local-logs/             Isolated read-only local-log scanner (enabled by default, opt-out: paths, scanner, stdio index, client, service)
shared/                 Pure TypeScript modules for server and browser
  contract.ts             Types of everything that crosses a boundary, and the list of agents
  local-logs.ts           Wire contract for the isolated local-logs child process
  main-sessions.ts        Sessions -> runs -> rounds -> Main Sessions -> projects
  turns.ts                Event log -> readable turns
  tool-calls.ts           What a tool call did, and which line of it to show
  pricing.ts              Token usage -> estimated cost (with model normalization & Haiku high tier)
  usage-rollup.ts         15-minute UTC usage bucket rollup across IANA timezones
src/store/              State and actions (React hooks, no JSX); api.ts is the only API client
  useAppStore.ts          Composes the hooks below into the props of each page
src/ui/                 React 19 + Tailwind 4 components
src/i18n/               Locale registry and one lazily loaded dictionary per language
```

## Server boundary

- Target `sidelit >= 0.5.1` and preserve 0.5.0 compatibility. Prefer reported `usage.costUsd`. Otherwise price `turn.model ?? session.model` at known rates and count unpriced usage explicitly. Never infer rates from the agent.
- Bind local and enabled WSL environments to `SessionSource` in the CLI adapter. Keep transport details out of session aggregation. Use bootstrap and saved-settings capabilities to gate UI features.
- Explicitly project the browser DTO for every listed session, turn and nested usage object. Never forward raw CLI fields such as `nativeId`.
- Check browser `sidelitPath` values before saving or rediscovery. Allow only the unchanged saved value, `null`, or an exact working discovery candidate. Custom locations come from `--sidelit`, `SIDELIT_WEB_SIDELIT_PATH` or hand-editing `~/.sidelit-web/config.json`. Keep sibling probing disabled in compiled builds.

## Data model

One grouping pass in `shared/main-sessions.ts` turns the flat list from `GET /api/sessions` into what the UI shows:

- A **session** is one `sidelit` sub-session. A **run** is one of its turns, so a reused session has several.
- A **round** holds the runs launched together: sessions opened with the same prompt, or different agents launched within 10 minutes.
- A **Main Session** holds the rounds of one coordinator (`ownerKey`), or of one directory when there is none.
- A run's `tone` is its execution state as `sidelit` reports it: `live`, `good` (done), `warn` (stopped), or `bad` (failed, interrupted, stalled). Rounds and Main Sessions take the most urgent tone of their runs.

## Non-negotiable rules

- **Status never depends on what an agent wrote.** Replies are shown, not parsed for verdicts, scores, or agreement.
- **Zero runtime dependencies.** Frontend libraries are `devDependencies`, bundled into `dist/client/`.
- **Allowlisted spawn boundaries.** Only `server/sidelit.ts` runs `sidelit` / `--source` CLIs, `server/local-logs/client.ts` spawns the isolated read-only local-logs child process (enabled by default, opt-out via Settings or `--no-local-logs`), and `bin/sidelit-web.ts` opens the browser (`tools/check-deps.ts` enforces this and keeps `server/local-logs/` isolated from other `server/*` modules).
- **Never read `meta.json`**, duplicate vendor protocols, or add `start` / `send`. Sessions belong to their coordinator.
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
