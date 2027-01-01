# Security Policy

## Local-Only Architecture

`sidelit-web` is an offline, local-only dashboard and read-only workbench. It collects zero telemetry, stores zero vendor credentials or OAuth tokens, and makes zero outbound network requests of its own.

## Engine, Skill Installer & Read-Only Session Boundary

- **Zero third-party runtime dependencies**: `sidelit-web` bundles the first-party `sidelit` package (`>= 0.6.5` for batched `read --turns`, falling back to `read --events` if `--sidelit` points to `< 0.6.5`) as its sole runtime dependency. Engine resolution has two paths only: an explicit `--sidelit` / `SIDELIT_WEB_SIDELIT_PATH` override (verified via `version --json`, fail-fast on error) or the bundled `sidelit` package.
- **Confirmed-only skill management**: startup never probes or modifies `~/.claude` or `~/.agents`. `GET /api/skill` runs read-only when Settings opens; `POST /api/skill` requires `{ "confirm": true }`, resolves fixed `'claude' | 'agents'` targets server-side (never from browser paths), refuses downgrades, and enforces optimistic locking via `--expect-stamp` (`409 Conflict` on drift).
- **100% read-only vendor & session execution**: `sidelit-web` exposes zero `start`, `send`, or `stop` endpoints and never writes into vendor directories. Explicit confirmed Settings actions touch only `~/.sidelit-web/`, `~/.sidelit/` (`config.json` and stale-session cleanup), or confirmed skill folders.
- **DTO projection & redaction**: every HTTP response is projected through `server/dto.ts`. Catalog session IDs, CLI `nativeId` values, Swarm member IDs, and `conversation://<uuid>` links are hashed server-side to non-reversible 16-hex `selfKey` digests. Error messages crossing the HTTP boundary strip raw UUIDs and host/WSL filesystem paths (`sanitizeErrorMessage`), and unhandled internal exceptions return a generic `500` message.

## Local Log Scanning

- **Scanned locations & opt-out**: a unified `localLogs` setting is **enabled by default** (legacy `localLogsUsage: false` / `localLogsTitles: false` migrate to `false`; corrupted `config.json` fails closed to `localLogs: false`). Explicit vendor env vars (`$CLAUDE_CONFIG_DIR`, `$CODEX_HOME`, `$ANTIGRAVITY_DATA_DIR`) replace default host roots; otherwise the isolated child process scans only:
  - Claude Code: `~/.claude/projects`, `$XDG_CONFIG_HOME/claude`, macOS `~/Library/Application Support/Claude`
  - Codex: `~/.codex`, `$XDG_CONFIG_HOME/codex`
  - Antigravity: `~/.gemini/antigravity*`, `$XDG_CONFIG_HOME/antigravity`, macOS `~/Library/Application Support/{Antigravity,antigravity}`, Windows `%APPDATA%\Antigravity` and `%LOCALAPPDATA%\Antigravity`
  - Consented Windows WSL targets: single non-symlink `/home/<user>` only (never `/root`)
  Disabling **Local log reading** in Settings aborts in-flight scans, deletes `catalog-v1.sqlite` (`-wal`/`-shm`), and sweeps dead-PID SQLite temp copies. Passing `--no-local-logs` or `SIDELIT_WEB_NO_LOCAL_LOGS=1` hard-locks local log reading off (`403` on native transcript and `/api/sessions/:id/swarm` routes).
- **Zero raw content persistence**: `catalog-v1.sqlite` (`0o600`, symlinks refused, schema v2 / parser v3) stores only metadata (`file_path`, `cwd`, `branch`, `model`, `effort`, explicit vendor titles, numeric token buckets, archive/swarm flags, parent links, and hashed IDs)—never raw prompts, assistant replies, tool payloads, Codex `threads.title` / `first_user_message`, or Antigravity `preview` snippets. Legacy Codex title rows are deleted and scrubbed from free SQLite pages via contention-safe `VACUUM` + verified `wal_checkpoint(TRUNCATE)`.
- **Safe SQLite & symlink boundaries**: vendor SQLite DBs (`conversation_summaries.db`, `state*.sqlite`) are copied into an owned PID-scoped temp folder (`<osTempDir>/sidelit-web-sqlite-tmp/<pid>-*`) and opened `readOnly: true`, skipping live sibling PIDs during orphan cleanup. Native transcripts and Antigravity `.system_generated/swarm/` boards are parsed lazily on open after `lstatSync` non-symlink/non-junction checks and `realpathSync` root-containment verification.
- **Vendor permission awareness**: `sidelit-web` never runs agent turns; when editing `~/.sidelit/config.json` defaults, note that `write` permission uses a workspace sandbox in Codex, auto mode in Claude Code, and unrestricted execution (`--dangerously-skip-permissions`) in Antigravity.

## Built-in Protections

- **Loopback binding & DNS-rebinding guard**: listens strictly on `127.0.0.1` and validates `Host` (`127.0.0.1:<port>` or `localhost:<port>`).
- **Per-boot Bearer auth & Origin check**: generates a 256-bit random token per boot (`#token=...` fragment -> `Authorization: Bearer`, never cookies) and requires matching `Origin` + `Content-Type: application/json` on all mutating routes.
- **Strict CSP & zero raw HTML**: prompts, replies, and events render via React text or `react-markdown` without raw HTML, inline scripts, or `eval`.
- **Nested-session guard**: refuses to start inside a `sidelit` sub-session (`SIDELIT_SESSION`).

## Reporting a Vulnerability

Report security issues privately via [GitHub Security Advisories](https://github.com/sidelit-dev/sidelit-web/security/advisories/new) rather than opening a public issue.
