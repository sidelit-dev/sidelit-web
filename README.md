# sidelit-web

**Offline, local-only Usage dashboard for Claude Code, Codex, and Antigravity — and a live multi-agent workbench for [`sidelit`](https://github.com/sidelit-dev/sidelit) or any custom CLI orchestrator.**

```bash
npx sidelit-web
```

Requires Node.js `>= 24.3`. Works **standalone** out of the box with zero config or API keys; automatically unlocks **Sessions**, **Quotas**, and **Doctor** when [`sidelit`](https://github.com/sidelit-dev/sidelit) (`>= 0.5.1`, `0.6.0+` recommended) is installed. Pass `--no-local-logs` to hard-disable local log scanning at launch.

![sidelit-web multi-agent daily usage analytics](docs/preview-usage.png)

![sidelit-web collaboration timeline and native conversation inspector](docs/preview-sessions.png)

## What You Get

- **Unified Usage Analytics** *(standalone)*: Daily token, cache-savings, and API-equivalent USD breakdowns across Claude Code, Codex, and Antigravity (local + optional Windows WSL) in any IANA timezone. CLI-reported costs take precedence; unpriced models are counted separately and never treated as `$0.00`.
- **Collaboration Timeline**: Parallel and resumed rounds grouped by project and coordinator, reasoning-effort dials, context-window fill, native conversation threads with grouped tool steps, and confirmed `stop`.
- **Live Quotas & Doctor**: Zero-token quota windows, credits, and spend limits plus on-demand auth, sandbox, and CLI health checks with copyable fixes across local and WSL environments.
- **Safe Settings & Cleanup**: Validated form/JSON editor for `~/.sidelit/config.json`, preview-before-delete session pruning, light/dark themes, and built-in i18n (`en`, `zh-CN`; [add a language](AGENTS.md#adding-a-ui-language)).

## CLI Options

```text
-p, --port <port>              Loopback port on 127.0.0.1 (default: random)
    --no-open                  Do not automatically open the browser
    --sidelit <path>           Path to sidelit.mjs (or installed sidelit skill folder)
    --wsl <distro[:agents]>    (Windows) Enable WSL target, e.g. Ubuntu-24.04:agy
    --source <name>=<path>     Read-only external CLI session source (repeatable)
    --no-local-logs            Disable local agent log & title scanning (hard lock)
-v, --version                  Print version
-h, --help                     Print help
```

`sidelit` discovery precedence: `--sidelit` > `SIDELIT_WEB_SIDELIT_PATH` > `~/.sidelit-web/config.json` > auto-discovery (`~/.agents/skills/sidelit`, `~/.claude/skills/sidelit`).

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

- **Zero runtime dependencies & loopback-only**: Node.js built-ins serving a prebuilt static UI on `127.0.0.1` with Host/Origin validation, a per-boot 256-bit Bearer token (never cookies), and strict CSP.
- **Offline read-only log scanning (opt-out)**: runs in an isolated child process extracting only numeric token counts and allowlisted hashed-`ownerKey` titles. Never reads credentials, never writes to vendor folders (SQLite DBs are copied to a private temp dir before read-only open), and caches only hashed keys (`0o600`). Turn off in Settings to purge cached data, or hard-lock off at launch with `--no-local-logs` / `SIDELIT_WEB_NO_LOCAL_LOGS=1`.
- **No keys, telemetry, or turn injection**: never reads `meta.json` tokens, never pools/switches accounts, and never sends turns into coordinator-owned sessions.
- See [`SECURITY.md`](SECURITY.md) for the exact scanned directories, trust boundaries, and threat model.

## Development

```bash
npm install
npm run check   # build, dual typecheck, Biome lint, layer check, unit tests
npm start
```

## License

MIT — Copyright (c) 2026 sidelit-dev
