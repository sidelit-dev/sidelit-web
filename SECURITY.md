# Security Policy

## Local-Only Architecture

`sidelit-web` is a local companion UI for `sidelit`. It never collects telemetry, never stores vendor credentials or tokens, and never makes outbound network requests of its own (all CLI interactions are delegated to your local `sidelit` installation).

## Bundled engine, skill installer, and session data

`sidelit-web` bundles the first-party `sidelit` engine (`>= 0.6.4`) as its sole runtime dependency (zero third-party runtime dependencies). Engine resolution has only two paths: an explicit CLI/env override (`--sidelit` or `SIDELIT_WEB_SIDELIT_PATH`, verified via `version --json` with fail-fast startup errors and no silent fallback), or the bundled `sidelit` package. Startup never probes user skill directories, never probes sibling checkouts, never writes to `~/.claude` or `~/.agents`, and never spawns vendor quota probes until the Environments tab is opened or refreshed.

Optional cross-agent skill management (`GET /api/skill`, `POST /api/skill`) runs the bundled `tools/install.mjs` only after explicit user confirmation (`confirm: true`), resolves fixed `'claude' | 'agents'` target folders strictly server-side (never accepting paths from the browser), refuses downgrades of newer installs, and enforces optimistic locking via `--expect-stamp` (`409 Conflict` if the target changed on disk).

Each local, enabled WSL, or CLI-registered `--source <name>=<path>` environment has a separate read-only `SessionSource`. Session observation is 100% read-only across `sidelit`, `--source`, native local logs (`nat-*`), and Swarm Boards (`GET /api/sessions/:id/swarm`) — `sidelit-web` exposes zero `start`, `send`, or `stop` endpoints. The server sets the environment tag and explicitly projects list entries, turn summaries, usage, conversation details, events, swarm snapshots, quota reports, and doctor checks into browser DTOs. Raw CLI `nativeId` values and embedded `conversation://<uuid>` links are hashed server-side into non-reversible 16-character `selfKey` digests and raw UUIDs never cross the HTTP boundary. Bootstrap capabilities guide the UI, and the server independently enforces environment selection and `localLogs` state.

## Local Log Scanning & Vendor Permission Boundaries

- **Exact scanned locations & opt-out controls**: A single unified `localLogs` toggle is **enabled by default** (opt-out; legacy configs with `localLogsUsage: false` or `localLogsTitles: false` migrate conservatively to `false`) so daily Usage analytics, native sessions, proven multi-depth parent links, and read-only Swarm Boards work out of the box. If an existing `~/.sidelit-web/config.json` is corrupted or fails validation, `loadSettings()` fails closed with `localLogs: false`. Explicit vendor env overrides (`$CLAUDE_CONFIG_DIR`, `$CODEX_HOME`, `$ANTIGRAVITY_DATA_DIR`) replace default host locations instead of merging; otherwise the isolated `server/local-logs/` child process scans only `~/.claude/projects` + `$XDG_CONFIG_HOME/claude` (+ macOS `~/Library/Application Support/Claude`), `~/.codex` + `$XDG_CONFIG_HOME/codex`, `~/.gemini/antigravity*` + `$XDG_CONFIG_HOME/antigravity` (+ macOS `~/Library/Application Support/{Antigravity,antigravity}` and Windows `%APPDATA%\Antigravity` / `%LOCALAPPDATA%\Antigravity`), and explicitly configured Windows WSL targets (single default `/home/<user>` only, never `/root`). Opt out in Settings (which aborts active child scans and deletes `catalog-v1.sqlite` plus `-wal`/`-shm` and any legacy cache) or hard-lock off at launch with `--no-local-logs` / `SIDELIT_WEB_NO_LOCAL_LOGS=1` (returning `403` on native transcript and `/api/sessions/:id/swarm` endpoints).
- **Read-only, offline, zero raw content persistence**: The scanner never reads credentials/auth files, never makes network requests, never persists raw user prompts, assistant replies, tool arguments/outputs, `first_user_message`, or Antigravity `preview` snippets into `~/.sidelit-web/cache/catalog-v1.sqlite` (schema v2), and copies vendor SQLite DBs (`conversation_summaries.db`, `state*.sqlite`, plus optional `-wal`) into a private temp directory before opening `readOnly: true` so vendor directories are never mutated. Archived sessions and internal `guardian_review` threads are excluded from listed conversations while preserving their token buckets for accurate Usage analytics.
- **Private SQLite catalog, lazy transcripts & read-only Swarm Board**: `catalog-v1.sqlite` (created `0o600`, refusing symlinks) stores only numeric token buckets, explicit vendor titles, archive/swarm flags, proven parent links, and hashed public IDs (`nat-<16-hex>`). Full native conversation transcripts and Antigravity `.system_generated/swarm/` boards (`plan.json`, `members.json`, `board.jsonl`) are never cached on disk; when opened, the isolated child resolves the `nat-*` ID against `catalog-v1.sqlite`, re-verifies allowed-root containment, hashes every member `conversation_id` and `conversation://<uuid>` link into `selfKey`, and streams the data read-only on demand. Raw vendor UUIDs and raw filesystem log paths never appear in HTTP responses.
- **Per-vendor execution boundaries**: `sidelit-web` never launches, sends turns to, or stops sessions; when viewing or editing `~/.sidelit/config.json` permission defaults, note that `write` permission enforces a workspace sandbox in Codex, auto mode in Claude Code, and unrestricted execution (`--dangerously-skip-permissions`) in Antigravity.

## Built-in Protections

- **Loopback binding**: listens exclusively on `127.0.0.1`.
- **Host header validation**: rejects requests whose `Host` header does not match `127.0.0.1:<port>` or `localhost:<port>` to prevent DNS rebinding.
- **Per-boot bearer token**: generates a cryptographically random token on every startup, delivered once via URL fragment (`#token=...`) and sent via `Authorization: Bearer` headers (never cookies).
- **Write-action origin check**: all mutating endpoints verify `Origin` and `Content-Type: application/json`, and only execute fixed allowlisted actions.
- **Strict CSP & zero raw HTML**: model output, prompts, and tool events are rendered as React text or as Markdown with raw HTML disabled, with no inline scripts or HTML injection.
- **Nested-session protection**: refuses to launch inside an active `sidelit` sub-session (`SIDELIT_SESSION`).

## Reporting a Vulnerability

Please report security issues via GitHub Security Advisories on `https://github.com/sidelit-dev/sidelit-web` rather than opening a public issue.
