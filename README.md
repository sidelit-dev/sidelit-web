# sidelit-web

**Offline, local-only Usage dashboard for Claude Code, Codex, and Antigravity — and a live read-only workbench for [`sidelit`](https://github.com/sidelit-dev/sidelit) or any custom CLI orchestrator.**

```bash
npx sidelit-web
```

Requires Node.js `>= 24.3`. Bundles the first-party [`sidelit`](https://github.com/sidelit-dev/sidelit) engine with zero config, zero API keys, and zero third-party runtime dependencies. **Sessions**, **Usage**, **Quotas**, and **Settings** (including **Doctor** and an optional 1-click **Cross-agent skill** installer) work immediately, even if you have never installed `sidelit`. Pass `--no-local-logs` to hard-disable local log reading at launch.

![sidelit-web multi-agent daily usage analytics](docs/preview-usage.png)

![sidelit-web collaboration timeline and native conversation inspector](docs/preview-sessions.png)

## What You Get

- **Unified Usage Analytics**: Daily tokens, cache savings, and API-equivalent USD across Claude Code, Codex, and Antigravity (local + optional Windows WSL) in any IANA timezone. Includes archived and internal review sessions in usage totals while keeping the session sidebar clean; honors CLI-reported costs and counts unpriced models separately instead of treating them as `$0.00`.
- **Read-Only 3-Column Workbench**: Read the Main Conversation in the center stage with inline expandable sub-session cards (live status, elapsed time, USD cost, `300px` internal scroll, and `↗` rail jump) while monitoring cross-agent **Collaboration** streams and read-only Antigravity **Swarm Boards** in the right rail (`>= 1280px` docked, modal below). Never starts, sends turns to, or stops running sessions.
- **On-Demand Quotas & Doctor**: Zero-token subscription windows, credits, and spend limits probed lazily when opening **Quotas** or clicking Refresh, plus on-demand CLI, auth, and sandbox **Doctor** checks inside **Settings**.
- **1-Click Skill Management & Safe Settings**: Install, update, or uninstall the bundled `sidelit` skill into Claude Code (`~/.claude/skills` / `$CLAUDE_CONFIG_DIR`) or Codex & Antigravity (`~/.agents/skills`) with optimistic stamp locking (`--expect-stamp`), edit `~/.sidelit/config.json`, preview-before-delete old sessions, dark-by-default theme (with light and system modes), and built-in i18n (`en`, `zh-CN`; [add a language](AGENTS.md#adding-a-ui-language)).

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

Engine resolution: explicit override (`--sidelit` / `SIDELIT_WEB_SIDELIT_PATH`, fail-fast if invalid) → bundled `sidelit` package.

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

- **Offline multi-agent token & cost tracker**: run `npx sidelit-web` standalone—no skill install or API keys—to aggregate daily tokens, cache savings, and API-equivalent USD across **Claude Code**, **Codex**, and **Antigravity**.
- **Live multi-agent collaboration workbench**: inspect parallel blind reviews, resumed threads, context fill, and native tool traces dispatched by `sidelit` or custom `--source` orchestrators.
- **Zero-token quota & health monitoring**: check 5-hour/weekly quota windows, credits, spend limits, and CLI sandbox readiness across local and Windows WSL environments without storing credentials.

## Privacy & Security

- **Zero third-party runtime dependencies & loopback-only**: Node.js built-ins + the first-party `sidelit` engine serving a prebuilt static UI on `127.0.0.1` with Host/Origin checks, a per-boot 256-bit Bearer token (never cookies), and strict CSP.
- **Metadata-only catalog & lazy read-only transcripts**: an isolated child process maintains `~/.sidelit-web/cache/catalog-v1.sqlite` (`0o600`) with token buckets, explicit vendor titles, and hashed `selfKey` links—persisting zero raw prompts, replies, or previews. Vendor SQLite DBs are copied into a PID-scoped private temp folder before read-only access. Toggle off **Local log reading** in Settings to abort scans and delete the catalog, or lock off with `--no-local-logs` / `SIDELIT_WEB_NO_LOCAL_LOGS=1`.
- **No keys, telemetry, or live session mutation**: never reads `meta.json` tokens, never touches vendor credentials, and never mutates vendor folders or active sessions. Explicit confirmed Settings actions manage only `~/.sidelit*` and confirmed skill folders.
- See [`SECURITY.md`](SECURITY.md) for scanned paths, DTO redaction rules, and threat boundaries.

## Development

```bash
npm install
npm run check   # build, dual typecheck, Biome lint, layer check, unit tests
npm start
```

## License

MIT — Copyright (c) 2026 sidelit-dev
