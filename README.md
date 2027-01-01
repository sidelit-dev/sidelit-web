# sidelit-web

**Offline, local-only Usage dashboard for Claude Code, Codex, and Antigravity — and a live multi-agent workbench for [`sidelit`](https://github.com/sidelit-dev/sidelit) or any custom CLI orchestrator.**

```bash
npx sidelit-web
```

Requires Node.js `>= 24.3`. Bundles the first-party [`sidelit`](https://github.com/sidelit-dev/sidelit) engine out of the box with zero config, zero API keys, and zero third-party runtime dependencies — **Sessions**, **Usage**, **Quotas**, and **Settings** (including **Doctor** and an optional 1-click **Cross-agent skill** installer for Claude Code, Codex, and Antigravity) all work immediately. Pass `--no-local-logs` to hard-disable local log reading at launch.

![sidelit-web multi-agent daily usage analytics](docs/preview-usage.png)

![sidelit-web collaboration timeline and native conversation inspector](docs/preview-sessions.png)

## What You Get

- **Unified Usage Analytics**: Daily token, cache-savings, and API-equivalent USD breakdowns across Claude Code, Codex, and Antigravity (local + optional Windows WSL) in any IANA timezone — including archived and internal review sessions in totals while keeping the session list clean. CLI-reported costs take precedence; unpriced models are counted separately and never treated as `$0.00`.
- **Read-Only 3-Column Workbench & Inline Live Sub-Session Cards**: Read the Main Conversation in the center stage—where referenced cross-agent collaboration sessions (`claude-xxxxxxxx`, `codex-xxxxxxxx`, `agy-xxxxxxxx`, and collaboration links) render deduplicated inline status cards with breathing live indicators, ticking elapsed time, accumulated USD cost once usage is reported, a fixed `300px` internal-scroll viewport with a live activity footer, and a `↗` jump into the right rail—while monitoring the pure cross-agent Collaboration Stream (built-in vendor subagents stay out of the stream while remaining counted in totals and drillable from Swarm Board), multi-depth worker/helper lineages, and live read-only **Swarm Board** (`GET /api/sessions/:id/swarm`) from `1280px` (zero `start`/`send`/`stop` session mutation).
- **On-Demand Quotas & Doctor**: Zero-token quota windows, credits, and spend limits probed lazily only when opening **Quotas** or clicking Refresh, plus on-demand auth, sandbox, and CLI **Doctor** health checks with copyable fixes inside **Settings**.
- **1-Click Skill Management & Safe Settings**: Install, update, or uninstall the bundled `sidelit` skill into Claude Code (`~/.claude/skills` / `$CLAUDE_CONFIG_DIR`) or Codex & Antigravity (`~/.agents/skills`) with optimistic stamp locking (`--expect-stamp`), edit `~/.sidelit/config.json`, preview-before-delete session pruning, dark-by-default theme (with light and system modes), and built-in i18n (`en`, `zh-CN`; [add a language](AGENTS.md#adding-a-ui-language)).

## CLI Options

```text
-p, --port <port>              Loopback port on 127.0.0.1 (default: random)
    --no-open                  Do not automatically open the browser
    --sidelit <path>           Override bundled sidelit engine (path to sidelit.mjs or package/skill folder)
    --wsl <distro[:agents]>    (Windows) Enable WSL target, e.g. Ubuntu-24.04:agy
    --source <name>=<path>     Read-only external CLI session source (repeatable)
    --no-local-logs            Disable local agent log & session reading (hard lock)
-v, --version                  Print version
-h, --help                     Print help
```

Engine resolution precedence: explicit override (`--sidelit` / `SIDELIT_WEB_SIDELIT_PATH`, fail-fast if broken) → bundled `sidelit` package.

## Connect Any Orchestrator (`--source`)

Plug in any read-only CLI (any language) that speaks three JSON envelope commands (`--source mycli=/path/to/cli.mjs`, repeatable; never editable from the browser):

```js
// Invoked as:
//   list --all --limit <n> --json
//   read <id> --json
//   read <id> --events --since <n> --json
const [cmd, arg] = process.argv.slice(2)
if (cmd === 'list') console.log(JSON.stringify({ ok: true, result: { sessions: [] } }))
else if (cmd === 'read' && process.argv.includes('--events')) console.log(JSON.stringify({ ok: true, result: { events: [], nextSeq: 0 } }))
else if (cmd === 'read') console.log(JSON.stringify({ ok: true, result: { reply: { turn: 1, text: `Session ${arg}` } } }))
```

## Common Use Cases

- **Offline multi-agent token & cost tracker**: run `npx sidelit-web` standalone—no `sidelit` install or API keys—to aggregate daily tokens, cache savings, and API-equivalent USD across **Claude Code**, **Codex**, and **Antigravity** (unlike single-CLI trackers).
- **Live multi-agent collaboration workbench**: inspect parallel blind reviews, resumed threads, context fill, and native tool traces dispatched by `sidelit` or any custom orchestrator via `--source`.
- **Zero-token quota & health monitoring**: check 5-hour/weekly quota windows, credits, spend limits, and CLI sandbox readiness across local and Windows WSL environments without storing vendor credentials.

## Privacy & Security

- **Zero third-party runtime dependencies & loopback-only**: Node.js built-ins + the first-party bundled `sidelit` engine serving a prebuilt static UI on `127.0.0.1` with Host/Origin validation, a per-boot 256-bit Bearer token (never cookies), and strict CSP.
- **Offline read-only log scanning (single opt-out toggle)**: runs in an isolated child process maintaining a private `0o600` metadata-only catalog (`catalog-v1.sqlite`, parser v3, transitively excluding archived trees and internal `guardian_review` threads from the sidebar while preserving 100% of their Usage buckets) with zero raw prompts, replies, or previews persisted on disk (catalog session IDs, Swarm member IDs, and `conversation://<uuid>` links are hashed server-side to `selfKey`; raw filesystem log paths are never added by the server, while literal CLI text inside opened transcripts is shown as logged). Native transcripts and Swarm Boards are read lazily only when opened. Never reads credentials or writes to vendor folders (SQLite DBs are copied to a private temp dir before read-only open). Toggle off **Local log reading** in Settings to abort scans and delete `catalog-v1.sqlite`, or hard-lock off at launch with `--no-local-logs` / `SIDELIT_WEB_NO_LOCAL_LOGS=1`.
- **No keys, telemetry, or live session mutation**: 100% read-only toward vendor directories and running sessions — never reads `meta.json` tokens, never pools/switches accounts, and never starts, sends turns to, or stops coordinator-owned sessions. Explicit user-confirmed actions in Settings manage only `~/.sidelit*`'s own config/expired session cache and `~/.claude/skills` or `~/.agents/skills` skill installation.
- See [`SECURITY.md`](SECURITY.md) for the exact scanned directories, trust boundaries, and threat model.

## Development

```bash
npm install
npm run check   # build, dual typecheck, Biome lint, layer check, unit tests
npm start
```

## License

MIT — Copyright (c) 2026 sidelit-dev
