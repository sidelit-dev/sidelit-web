# sidelit-web

Lightweight, local-only dashboard for [`sidelit`](https://github.com/sidelit-dev/sidelit).

`sidelit-web` shows what your coordinating agents dispatched through `sidelit`: who worked in parallel, which sessions were picked up again, how each run is doing, and what every agent did and answered. It also runs standalone as a local multi-agent Usage dashboard, checks live quotas and CLI health across local and WSL environments, and edits `~/.sidelit/config.json` safely.

![sidelit-web collaboration timeline and native conversation inspector](docs/preview-sessions.png)

![sidelit-web multi-agent daily usage analytics](docs/preview-usage.png)

## Pillars

- **Lightweight**: Zero runtime dependencies. A plain Node.js 24.3+ server serves a prebuilt static UI.
- **Officially compliant**: Delegates all CLI interactions to your local `sidelit` installation (`--json` contract only). Never stores API keys or login tokens, never pools or auto-switches accounts, and binds strictly to `127.0.0.1`.
- **Low coupling**: Never imports `sidelit` internals or reads its internal `meta.json` credentials. `sidelit` remains a standalone product with zero awareness of `sidelit-web`.
- **Objective status**: Colors and labels report how a run went, never an interpretation of what the agent wrote.

## Quick Start

Requires Node.js `>= 24.3`. Works **standalone** right out of the box as a multi-agent Usage dashboard even without `sidelit` installed, and automatically enables Sessions, Quotas, and Doctor when [`sidelit`](https://github.com/sidelit-dev/sidelit) (**>= 0.5.1** recommended; **0.6.0+** adds credits, spend limits, Windows sandbox readiness, and context fill) is present.

```bash
# Instant launch (opens standalone Usage dashboard or full sidelit workbench)
npx sidelit-web

# Launch with local agent log scanning hard-disabled
npx sidelit-web --no-local-logs
```

Options:

```text
-p, --port <port>              Loopback port on 127.0.0.1 (default: random)
    --no-open                  Do not automatically open the browser
    --sidelit <path>           Path to sidelit.mjs (or installed sidelit skill folder)
    --wsl <distro[:agents]>    (Windows) Enable WSL sessions/quota/doctor target, e.g. Ubuntu-24.04:agy
    --source <name>=<path>     Read-only external CLI session source (repeatable)
    --no-local-logs            Disable local agent log & title scanning (hard lock)
-v, --version                  Print version
-h, --help                     Print help
```

### Choosing a sidelit installation

Settings shows the active script path. You can switch between working installations found by the server or select **Auto** to clear a saved choice. Automatic discovery checks `~/.agents/skills/sidelit` and `~/.claude/skills/sidelit`. Running from source also checks the sibling development checkout. The compiled package skips that checkout.

For a custom location, pass `--sidelit`, set `SIDELIT_WEB_SIDELIT_PATH`, or edit `sidelitPath` in `~/.sidelit-web/config.json` before launch, in descending order of precedence. Use a trusted script or skill folder. A launch override stays active until restart.

## Features

- **Collaboration timeline**:
  - Sessions grouped by project and coordinator (including enabled Windows WSL distros with normalized `/mnt/<drive>` paths and optional read-only `--source <name>=<path>` CLI sources), with search and keyboard navigation (`/`, `j`, `k`).
  - Proportional satin execution tracks per round, back-to-back resumed turn continuity, rotary reasoning-effort dials, and filters for parallel rounds and rounds that need attention.
  - A usage statement with tokens and cost per agent, round and session. Reported CLI costs include subagents and take precedence. Otherwise, estimates use the observed turn model or, when absent, the session model. Runs with usage but no price are counted separately.
  - Native conversation threads with collapsible prompts, grouped tool activity (`read`, `edit`, `search`, `webSearch`, `webFetch`, `mcp`, `subagent`, `plan`, `ran`), two-tier error details, live processing shimmer, and seamless wide-screen resizable dock ↔ centered modal viewing.
  - Confirmed `stop` for active or stalled sessions on sources that support stopping (`canStop`).
- **Usage analytics**:
  - Daily token and estimated API-equivalent cost breakdown across selectable IANA timezones, covering direct and `sidelit`-launched Claude, Codex, and Antigravity sessions via an isolated read-only local-log scanner (or recent `sidelit` sessions only when local log scanning is turned off).
- **Environments**:
  - Quota cards for every environment, powered by `sidelit quota <agent> --json` (local + optional Windows WSL via `wsl.mjs`), including workspace/credits/spend-limit details and a sidebar badge when a window runs low.
  - On-demand **Doctor** checks showing CLI auth/handshake readiness, per-vendor write boundaries (`codex`: workspace sandbox, `claude`: auto mode, `agy`: unrestricted `--dangerously-skip-permissions`), Windows sandbox status, and copyable fixes.
- **Settings**:
  - Form and raw JSON editor for `~/.sidelit/config.json`, validated through `sidelit help --json` in an isolated temporary `SIDELIT_HOME`, with conflict detection (`409`) and atomic `0o600` writes.
  - Separate `~/.sidelit-web/config.json` for theme, language (`auto`, `en`, `zh-CN`; [easy to extend](AGENTS.md#adding-a-ui-language)), preferred installation, WSL targets, and independent toggles for `localLogsUsage` and `localLogsTitles` (both on by default; disabling both wipes the private local-logs cache; pass `--no-local-logs` or `SIDELIT_WEB_NO_LOCAL_LOGS=1` to hard-lock them off at startup).
  - Two-step session cleanup (`clean --dry-run` preview before confirmed delete).

### Local log scanning & privacy

Local log scanning is **enabled by default** (opt-out) via an isolated read-only child process (`server/local-logs/`) that extracts only numeric usage metadata and allowlisted conversation titles from:

- **Claude Code**: if `$CLAUDE_CONFIG_DIR` is set, only that directory; otherwise `~/.claude/projects`, `$XDG_CONFIG_HOME/claude/projects` (default `~/.config/claude/projects`), and on macOS `~/Library/Application Support/Claude/projects`.
- **Codex**: if `$CODEX_HOME` is set, only that directory; otherwise `~/.codex` and `$XDG_CONFIG_HOME/codex` (`sessions`, `archived_sessions`, `session_index.jsonl`).
- **Antigravity**: if `$ANTIGRAVITY_DATA_DIR` is set, only that directory; otherwise `~/.gemini/antigravity*` (`antigravity`, `antigravity-cli`, `antigravity-ide`, `antigravity-acp`), `$XDG_CONFIG_HOME/antigravity`, macOS `~/Library/Application Support/{Antigravity,antigravity}`, and Windows `%APPDATA%\Antigravity` / `%LOCALAPPDATA%\Antigravity` (transcripts and `conversation_summaries.db`).
- **Windows WSL**: only distros and agents explicitly enabled in `wslDistros` (single default `/home/<user>` only, never `/root`).

Scanning is strictly offline and read-only: it never reads credentials/auth files, copies SQLite DBs to a private temp directory before opening read-only (zero writes in vendor dirs), joins host titles server-side strictly against listed 16-char hashed `ownerKey`s, and stores only 24-char hashed file keys (never unauthorized titles or raw paths) in a `0o600` non-symlink cache.

You can opt out in two ways:
1. **Settings toggles**: turn off **Local Usage Analytics** and/or **Host Conversation Title Sync** in Settings (disabling both aborts any active scan and deletes the local cache file immediately; disabling titles purges cached titles).
2. **Hard CLI startup lock**: launch with `--no-local-logs` (or `SIDELIT_WEB_NO_LOCAL_LOGS=1`) to prevent the scanner from ever spawning, regardless of saved config.

### External read-only CLI sources (`--source`)

Attach any read-only CLI that speaks the 3 JSON envelope commands (`--source mycli=/path/to/cli.mjs`, repeatable; never editable from the browser):

```js
// cli.mjs — invoked as:
//   list --all --limit <n> --json
//   read <id> --json
//   read <id> --events --since <n> --json
const [cmd, arg] = process.argv.slice(2)
if (cmd === 'list') console.log(JSON.stringify({ ok: true, result: { sessions: [] } }))
else if (cmd === 'read' && process.argv.includes('--events')) console.log(JSON.stringify({ ok: true, result: { events: [], nextSeq: 0 } }))
else if (cmd === 'read') console.log(JSON.stringify({ ok: true, result: { reply: { turn: 1, text: `Session ${arg}` } } }))
```

### Reading cost estimates

Standard list prices apply to fresh input, cache reads and output. Cache writes already count toward input. Five-minute writes cost 1.25× the fresh input rate and one-hour writes cost 2×. Astra estimates use the standard rate because a turn can span multiple requests and its total cannot establish a per-request long-context charge. Savings comparisons are hidden when prices are missing or CLI costs may cover extra work.

## Security Model

- Each local, enabled WSL, or CLI-registered `--source <name>=<path>` environment supplies a `SessionSource`. External `--source` providers are strictly read-only (`canStop: false`) and can only be registered at launch, never from browser settings. The server projects session lists, turn summaries, usage, quota, and doctor reports onto explicit browser fields. Server capabilities control which actions the UI offers.
- Local log scanning (`localLogsUsage` / `localLogsTitles`) runs offline in an isolated child process with zero credential reads, copies SQLite DBs to a private temp dir before opening read-only, filters host titles strictly against listed 16-char hashed `ownerKey`s, stores only hashed keys in a `0o600` non-symlink cache, deletes that cache when both toggles are turned off, and can be hard-locked off at launch via `--no-local-logs` (`SIDELIT_WEB_NO_LOCAL_LOGS=1`).
- Browser settings may retain a saved script path, select a working discovery candidate by exact path or clear the choice.
- Listens exclusively on `127.0.0.1` and rejects mismatched `Host` headers (DNS rebinding protection).
- Generates a random 256-bit per-boot Bearer token passed once via `#token=...` URL fragment (cleared via `history.replaceState`) and sent in `Authorization` headers (never cookies).
- Mutating endpoints additionally verify loopback `Origin` and `Content-Type: application/json`, and only expose fixed allowlisted actions.
- Strict Content Security Policy (`script-src 'self'`, `frame-ancestors 'none'`) and zero raw HTML sinks.
- Refuses to launch inside an active `sidelit` sub-session (`SIDELIT_SESSION`).

## Non-Goals

- No chat box or `send` turns (never injects turns into coordinator-owned sessions).
- No embedded terminal (`node-pty` / `xterm.js`), Kanban board, or database.
- No remote network access, telemetry, credential storage, or automated quota failover.

## Development

Run from a local checkout:

```bash
npm install
npm run build
npm start

# Full build, dual typecheck, lint, layer checks, and unit tests
npm run check
```

## License

MIT — Copyright (c) 2026 sidelit-dev
