# Security Policy

## Local-Only Architecture

`sidelit-web` is a local companion UI for `sidelit`. It never collects telemetry, never stores vendor credentials or tokens, and never makes outbound network requests of its own (all CLI interactions are delegated to your local `sidelit` installation).

## Trusted installations and session data

Use sidelit 0.5.1 or later for per-turn accounting. Version 0.5.0 remains supported under the same trust rules.

Discovery runs the CLI to check its version. Only use trusted installations in the user skill directories and at any custom location set via `--sidelit`, `SIDELIT_WEB_SIDELIT_PATH` or `~/.sidelit-web/config.json`. Only the source entry enables sibling checkout discovery. The compiled package skips it. Browser requests can retain the saved path, clear it with `null`, or select an exact working candidate. The server checks the choice before saving or running discovery.

Each local, enabled WSL, or CLI-registered `--source <name>=<path>` environment has a separate `SessionSource`. External `--source` providers are read-only (`canStop: false`, rejecting `stop` with `403`) and can only be configured via CLI launch flags, never via `PUT /api/settings`. The server sets the environment tag and explicitly projects list entries, turn summaries, usage, conversation details, events, quota reports, and doctor checks into browser DTOs. Undeclared CLI fields such as `nativeId` stay out of responses. A successful stop returns only an acknowledgement. Bootstrap capabilities guide the UI, and the server independently enforces environment selection and stop confirmation.

## Local Log Scanning & Vendor Permission Boundaries

- **Exact scanned locations & opt-out controls**: `localLogsUsage` and `localLogsTitles` are **enabled by default** (opt-out) so daily Usage analytics and coordinator host titles work out of the box (including standalone without `sidelit`). If an existing `~/.sidelit-web/config.json` is corrupted or fails validation, `loadSettings()` fails closed with both flags set to `false`. Explicit vendor env overrides (`$CLAUDE_CONFIG_DIR`, `$CODEX_HOME`, `$ANTIGRAVITY_DATA_DIR`) replace default host locations instead of merging; otherwise the isolated `server/local-logs/` child process scans only `~/.claude/projects` + `$XDG_CONFIG_HOME/claude` (+ macOS `~/Library/Application Support/Claude`), `~/.codex` + `$XDG_CONFIG_HOME/codex`, `~/.gemini/antigravity*` + `$XDG_CONFIG_HOME/antigravity` (+ macOS `~/Library/Application Support/{Antigravity,antigravity}` and Windows `%APPDATA%\Antigravity` / `%LOCALAPPDATA%\Antigravity`), and explicitly configured Windows WSL targets (single default `/home/<user>` only, never `/root`). Opt out via Settings toggles (disabling both aborts active child scans and deletes the private cache; disabling usage purges cached usage; disabling titles purges cached titles) or hard-lock off at launch with `--no-local-logs` / `SIDELIT_WEB_NO_LOCAL_LOGS=1`.
- **Read-only, offline, metadata-only**: The scanner never reads credentials/auth files, never makes network requests, never returns raw prompts or conversation UUIDs, and copies SQLite `conversation_summaries.db` (plus optional `-wal`) into a private temp directory before opening `readOnly: true` so vendor directories are never mutated.
- **Title allowlist & private cache hygiene**: Host titles are joined server-side strictly against the 16-character hashed `ownerKey` allowlist of listed sessions (using explicit titles only, never conversation summaries), and unrequested/unauthorized titles are never written to the cache file. Incremental cache entries are keyed by 24-character SHA-256 hashes (zero raw paths or UUIDs), written atomically with `0o600` permissions while refusing symlinks, and deleted automatically after active child exit when both local-log toggles are turned off.
- **Per-vendor execution boundaries**: `sidelit-web` never launches sessions or sends turns; when viewing or editing `~/.sidelit/config.json` permission defaults, note that `write` permission enforces a workspace sandbox in Codex, auto mode in Claude Code, and unrestricted execution (`--dangerously-skip-permissions`) in Antigravity.

## Built-in Protections

- **Loopback binding**: listens exclusively on `127.0.0.1`.
- **Host header validation**: rejects requests whose `Host` header does not match `127.0.0.1:<port>` or `localhost:<port>` to prevent DNS rebinding.
- **Per-boot bearer token**: generates a cryptographically random token on every startup, delivered once via URL fragment (`#token=...`) and sent via `Authorization: Bearer` headers (never cookies).
- **Write-action origin check**: all mutating endpoints verify `Origin` and `Content-Type: application/json`, and only execute fixed allowlisted actions.
- **Strict CSP & zero raw HTML**: model output, prompts, and tool events are rendered as React text or as Markdown with raw HTML disabled, with no inline scripts or HTML injection.
- **Nested-session protection**: refuses to launch inside an active `sidelit` sub-session (`SIDELIT_SESSION`).

## Reporting a Vulnerability

Please report security issues via GitHub Security Advisories on `https://github.com/sidelit-dev/sidelit-web` rather than opening a public issue.
