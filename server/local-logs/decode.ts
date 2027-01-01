// Shared decoding, hashing, token-usage, shell-link, and read-only SQLite copy primitives for local-logs.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
import type { Agent, SessionDetail, SessionEvent, Usage } from '../../shared/contract.ts'
import { HAIKU_HIGH_TIER_TOKENS, type PriceTier, type UsageBucket } from '../../shared/local-logs.ts'
import type { StoredShellLink } from './catalog-db.ts'
import { LocalLogsError } from './errors.ts'
import { resolveSqliteTempRoot } from './paths.ts'

export { LocalLogsError } from './errors.ts'

export const SLOT_MS = 900_000
export const MIN_VALID_MS = Date.UTC(2020, 0, 1)
export const FUTURE_SLACK_MS = 86_400_000
export const MAX_TITLE_CHARS = 160
export const MAX_LOG_FILE_BYTES = 128 * 1024 * 1024
export const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024
export const MAX_SQLITE_COPY_BYTES = 256 * 1024 * 1024
export const MAX_EVENTS = 20_000
export const MAX_TEXT_CHARS = 200_000
export const MAX_DETAIL_CHARS = 4 * 1024
export const MAX_SWARM_POST_CHARS = 32_768
export const LIVE_WINDOW_MS = 5 * 60_000
export const NATIVE_SHELL_SPAWN_WINDOW_MS = 5_000
export const SHELL_CLI_PATTERN = /\b(codex|claude|agy)\b/i
export const CONV_URI_UUID = /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi

const CANONICAL_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const SIDELIT_SESSION_ID = /\b(codex|claude|agy)-[0-9a-f]{8}\b/gi
const SIDELIT_LIST_OUTPUT = /"sessions"\s*:\s*\[|\b(?:sidelit(?:\.mjs)?|wsl\.mjs)\b[^\n]*\blist\b/i
const WIN_EXTENDED_PREFIX = /^\\\\\?\\/

export interface FileFingerprint {
  mtimeMs: number
  size: number
}

export interface CodexTokenDelta {
  eventSig: string
  hasPredecessor: boolean
  usage: Usage
}

/** Deterministic non-reversible owner digest matching sidelit's ownerKey contract. */
export function ownerKey(rawId: string): string {
  return crypto.hash('sha256', `sidelit-owner-v1:${rawId}`).slice(0, 16)
}

export function hash24(input: string): string {
  return crypto.hash('sha256', input).slice(0, 24)
}

/** Stable catalog file_key for v2+ Codex state SQLite metadata imports (never storing threads.title). */
export function codexStateFileKey(env: string, stateDbPath: string): string {
  return hash24(`codex-state-v2\0${env}\0${stateDbPath}`)
}

/** Safe public session ID (`nat-<16-hex>`) matching SESSION_ID regex `[a-z0-9][a-z0-9_-]{0,63}`. */
export function publicIdOf(agent: Agent, env: string, selfKey: string): string {
  return `nat-${crypto.hash('sha256', `${agent}\0${env}\0${selfKey}`).slice(0, 16)}`
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

export function stripWinPrefix(cwd: string): string {
  return cwd.replace(WIN_EXTENDED_PREFIX, '')
}

export function sanitizeTitle(raw: string): string {
  let cleaned = ''
  for (const ch of raw) {
    const code = ch.charCodeAt(0)
    if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      cleaned += ch
    } else if (ch === '\t' || ch === '\n' || ch === '\r') {
      cleaned += ' '
    }
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)
}

/** Bounds text so the total length including the trailing ellipsis never exceeds `maxChars`. */
export function boundText(text: string, maxChars = MAX_TEXT_CHARS): string {
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1))}…` : text
}

export function statFile(file: string): FileFingerprint | null {
  try {
    const stat = fs.statSync(file)
    return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : null
  } catch {
    return null
  }
}

export function statSqliteDb(dbPath: string): FileFingerprint | null {
  const base = statFile(dbPath)
  if (!base) return null
  const wal = statFile(`${dbPath}-wal`)
  if (!wal) return base
  return { mtimeMs: Math.max(base.mtimeMs, wal.mtimeMs), size: base.size + wal.size }
}

export function readLogText(filePath: string): string {
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LocalLogsError('not_found', 'Transcript file is missing.')
    }
    throw new LocalLogsError('forbidden', 'Transcript file could not be read.')
  }
  if (!stat.isFile() || stat.size > MAX_LOG_FILE_BYTES) {
    throw new LocalLogsError('not_found', 'Transcript file is missing or exceeds the 128 MB size limit.')
  }
  try {
    const text = filePath.endsWith('.zst')
      ? zlib.zstdDecompressSync(fs.readFileSync(filePath), { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8')
      : fs.readFileSync(filePath, 'utf8')
    return text.startsWith('\uFEFF') ? text.slice(1) : text
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LocalLogsError('not_found', 'Transcript file is missing.')
    }
    throw new LocalLogsError('forbidden', 'Transcript file could not be read.')
  }
}

export function readTextOrZst(filePath: string): string | null {
  try {
    return readLogText(filePath)
  } catch {
    return null
  }
}

export function parseTimestampMs(ts: unknown, maxValidMs?: number): number | null {
  if (typeof ts === 'string') {
    const ms = Date.parse(ts)
    if (!Number.isFinite(ms)) return null
    return maxValidMs !== undefined ? (ms >= MIN_VALID_MS && ms <= maxValidMs ? ms : null) : ms
  }
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    if (maxValidMs !== undefined) {
      if (ts >= MIN_VALID_MS && ts <= maxValidMs) return ts
      const fromSeconds = ts * 1000
      return fromSeconds >= MIN_VALID_MS && fromSeconds <= maxValidMs ? fromSeconds : null
    }
    return ts > 1e12 ? ts : ts * 1000
  }
  return null
}

export function isoOf(ts: unknown, fallback: string): string {
  if (typeof ts === 'string' && Number.isFinite(Date.parse(ts))) return ts
  const ms = parseTimestampMs(ts)
  return ms !== null ? new Date(ms).toISOString() : fallback
}

export function addUsage(target: Usage, delta: Usage): Usage {
  target.inputTokens += delta.inputTokens
  target.outputTokens += delta.outputTokens
  target.cachedInputTokens = (target.cachedInputTokens ?? 0) + (delta.cachedInputTokens ?? 0)
  if (delta.cacheWriteInputTokens !== undefined) {
    target.cacheWriteInputTokens = (target.cacheWriteInputTokens ?? 0) + delta.cacheWriteInputTokens
  }
  if (delta.cacheWrite1hInputTokens !== undefined) {
    target.cacheWrite1hInputTokens = (target.cacheWrite1hInputTokens ?? 0) + delta.cacheWrite1hInputTokens
  }
  return target
}

export function mergeBucket(
  map: Map<string, UsageBucket>,
  slot: number,
  agent: Agent,
  model: string,
  tier: PriceTier | undefined,
  env: string | undefined,
  usage: Usage,
  requests = 1,
): void {
  const key = `${slot}\0${agent}\0${model}\0${tier ?? ''}\0${env ?? ''}`
  const existing = map.get(key)
  if (existing) {
    addUsage(existing.usage, usage)
    existing.requests += requests
    return
  }
  map.set(key, {
    slot,
    agent,
    model,
    ...(tier ? { tier } : {}),
    ...(env ? { env } : {}),
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens ?? 0,
      ...(usage.cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: usage.cacheWriteInputTokens } : {}),
      ...(usage.cacheWrite1hInputTokens !== undefined
        ? { cacheWrite1hInputTokens: usage.cacheWrite1hInputTokens }
        : {}),
    },
    requests,
  })
}

export function listFilesRecursive(
  rootDir: string,
  suffixes: readonly string[],
  onDirError?: (dir: string) => void,
): string[] {
  const results: string[] = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (!dir) continue
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (!(dir === rootDir && code === 'ENOENT')) onDirError?.(dir)
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix))) results.push(full)
    }
  }
  return results
}

export function matchesNativeShellSpawn(link: { toolStartMs: number; toolEndMs: number }, createdMs: number): boolean {
  return (
    createdMs >= link.toolStartMs - NATIVE_SHELL_SPAWN_WINDOW_MS &&
    createdMs <= link.toolEndMs + NATIVE_SHELL_SPAWN_WINDOW_MS
  )
}

/** Extracts Shell Rule A candidates (CLI invocation + canonical UUID or sidelit ID) without retaining raw shell text. */
export function collectShellLinks(
  text: string,
  parentSelfKey: string,
  toolStartMs: number,
  toolEndMs: number,
  out: StoredShellLink[],
  seen: Set<string>,
): void {
  const cliMatch = text.match(SHELL_CLI_PATTERN)
  if (cliMatch) {
    const targetAgent = cliMatch[1].toLowerCase() as Agent
    const uuids = text.match(CANONICAL_UUID)
    if (uuids) {
      for (const uuid of uuids) {
        const targetSelfKey = ownerKey(uuid.toLowerCase())
        if (targetSelfKey === parentSelfKey) continue
        const key = `uuid:${targetAgent}\0${targetSelfKey}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ parentSelfKey, targetAgent, targetSelfKey, toolStartMs, toolEndMs })
      }
    }
  }

  if (!SIDELIT_LIST_OUTPUT.test(text)) {
    const rawMatches = text.match(SIDELIT_SESSION_ID)
    if (rawMatches) {
      const uniqueIds = [...new Set(rawMatches.map((id) => id.toLowerCase()))]
      if (uniqueIds.length <= 4) {
        const bucketMin = Math.floor(toolStartMs / 60_000)
        for (const rawId of uniqueIds) {
          const targetAgent = rawId.split('-')[0] as Agent
          const targetSelfKey = ownerKey(rawId)
          if (targetSelfKey === parentSelfKey) continue
          const key = `sid:${targetAgent}\0${targetSelfKey}\0${bucketMin}`
          if (seen.has(key)) continue
          seen.add(key)
          out.push({ parentSelfKey, targetAgent, targetSelfKey, toolStartMs, toolEndMs })
        }
      }
    }
  }
}

/** Copies a vendor SQLite database (+ optional -wal) into a private temp dir and opens it read-only. */
export function withSqliteCopy<T>(
  dbPath: string,
  _prefix: string,
  fn: (db: DatabaseSync) => T,
  onError?: (kind: 'oversized' | 'error', err?: unknown) => void,
): T | null {
  let tmpDir: string | null = null
  let db: DatabaseSync | null = null
  try {
    const dbStat = statFile(dbPath)
    const walStat = statFile(`${dbPath}-wal`)
    if (!dbStat || dbStat.size + (walStat?.size ?? 0) > MAX_SQLITE_COPY_BYTES) {
      onError?.('oversized')
      return null
    }
    const tempRoot = resolveSqliteTempRoot()
    try {
      if (fs.lstatSync(tempRoot).isSymbolicLink()) {
        throw new Error('Refusing to use symlinked SQLite temp root.')
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 })
    if (fs.lstatSync(tempRoot).isSymbolicLink()) {
      throw new Error('Refusing to use symlinked SQLite temp root.')
    }
    tmpDir = fs.mkdtempSync(path.join(tempRoot, `${process.pid}-`))
    const copyDb = path.join(tmpDir, 'copy.sqlite')
    fs.copyFileSync(dbPath, copyDb)
    if (walStat) fs.copyFileSync(`${dbPath}-wal`, `${copyDb}-wal`)
    db = new DatabaseSync(copyDb, { readOnly: true })
    return fn(db)
  } catch (err) {
    onError?.('error', err)
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error.
    }
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        // Ignore transient Windows EBUSY on temp-dir cleanup.
      }
    }
  }
}

export function decodeClaudeUsage(msg: Record<string, unknown>): { usage: Usage; tier: PriceTier | null } | null {
  const model = typeof msg.model === 'string' ? msg.model.trim() : ''
  if (!isRecord(msg.usage) || model === '<synthetic>') return null
  const u = msg.usage
  const rawInput = nonNegInt(u.input_tokens)
  const cacheRead = nonNegInt(u.cache_read_input_tokens)
  const cc = isRecord(u.cache_creation) ? u.cache_creation : null
  const cw5m = nonNegInt(cc?.ephemeral_5m_input_tokens)
  const cw1hRaw = nonNegInt(cc?.ephemeral_1h_input_tokens)
  const cw = nonNegInt(u.cache_creation_input_tokens) || cw5m + cw1hRaw
  const cw1h = Math.min(cw, cw1hRaw)
  const inputTokens = rawInput + cacheRead + cw
  const outputTokens = nonNegInt(u.output_tokens)
  if (inputTokens === 0 && outputTokens === 0) return null
  const tier: PriceTier | null = /haiku/i.test(model) && inputTokens > HAIKU_HIGH_TIER_TOKENS ? 'high' : null
  return {
    tier,
    usage: {
      inputTokens,
      outputTokens,
      cachedInputTokens: cacheRead,
      ...(cw > 0 ? { cacheWriteInputTokens: cw } : {}),
      ...(cw1h > 0 ? { cacheWrite1hInputTokens: cw1h } : {}),
    },
  }
}

export function isBetterClaudeUsage(prev: Usage, next: Usage): boolean {
  return (
    next.outputTokens > prev.outputTokens ||
    (next.outputTokens === prev.outputTokens && next.inputTokens >= prev.inputTokens)
  )
}

export function createCodexUsageMeter() {
  interface Counters {
    input: number
    cached: number
    cacheWrite: number
    output: number
  }
  let baseline: Counters | null = null
  const sigCounts = new Map<string, number>()

  const readCounters = (obj: Record<string, unknown>, includesReasoning: boolean): Counters => {
    const rawOutput = nonNegInt(obj.output_tokens)
    const reasoning = nonNegInt(obj.reasoning_output_tokens)
    return {
      input: nonNegInt(obj.input_tokens),
      cached: nonNegInt(obj.cached_input_tokens),
      cacheWrite: nonNegInt(obj.cache_write_input_tokens),
      output: includesReasoning ? rawOutput : rawOutput + reasoning,
    }
  }

  const sameCounters = (a: Counters, b: Counters): boolean =>
    a.input === b.input && a.cached === b.cached && a.cacheWrite === b.cacheWrite && a.output === b.output

  return {
    consume(info: Record<string, unknown>): CodexTokenDelta | null {
      const includesReasoning = info.last_usage_includes_reasoning !== false
      const total = isRecord(info.total_token_usage) ? readCounters(info.total_token_usage, includesReasoning) : null
      const last = isRecord(info.last_token_usage) ? readCounters(info.last_token_usage, includesReasoning) : null

      let delta: Counters | null = null
      let hasPredecessor = false
      if (total) {
        if (baseline) {
          if (sameCounters(total, baseline)) return null
          if (total.input < baseline.input || total.output < baseline.output) {
            delta = last ?? total
          } else {
            hasPredecessor = true
            delta = {
              input: total.input - baseline.input,
              cached: Math.max(0, total.cached - baseline.cached),
              cacheWrite: Math.max(0, total.cacheWrite - baseline.cacheWrite),
              output: total.output - baseline.output,
            }
          }
        } else {
          delta = last && last.input <= total.input && last.output <= total.output ? last : total
        }
        baseline = total
      } else if (last) {
        hasPredecessor = baseline !== null
        delta = last
        baseline = baseline
          ? {
              input: baseline.input + last.input,
              cached: baseline.cached + last.cached,
              cacheWrite: baseline.cacheWrite + last.cacheWrite,
              output: baseline.output + last.output,
            }
          : last
      }

      if (!delta || (delta.input === 0 && delta.output === 0)) return null
      // Codex re-stamps copied history when forking, so omit tsMs from the dedup signature.
      const totalTuple = total ? `${total.input},${total.cached},${total.cacheWrite},${total.output}` : ''
      const lastTuple = last ? `${last.input},${last.cached},${last.cacheWrite},${last.output}` : ''
      const rawSig = `${totalTuple}\0${lastTuple}`
      const occ = sigCounts.get(rawSig) ?? 0
      sigCounts.set(rawSig, occ + 1)

      return {
        eventSig: hash24(`${rawSig}\0${occ}`),
        hasPredecessor,
        usage: {
          inputTokens: delta.input,
          outputTokens: delta.output,
          cachedInputTokens: delta.cached,
          ...(delta.cacheWrite > 0 ? { cacheWriteInputTokens: delta.cacheWrite } : {}),
        },
      }
    },
  }
}

export function decodeAgyUsage(obj: Record<string, unknown>): { hasTokenFields: boolean; usage: Usage | null } {
  const hasTokenFields =
    typeof obj.input_tokens === 'number' ||
    typeof obj.output_tokens === 'number' ||
    typeof obj.cache_read_tokens === 'number'
  if (!hasTokenFields) return { hasTokenFields: false, usage: null }
  const uncachedInput = nonNegInt(obj.input_tokens)
  const cacheRead = nonNegInt(obj.cache_read_tokens)
  // Antigravity transcript.jsonl records input_tokens as uncached input separate from cache_read_tokens.
  const inputTokens = uncachedInput + cacheRead
  const outputTokens = nonNegInt(obj.output_tokens)
  if (inputTokens === 0 && outputTokens === 0) return { hasTokenFields: true, usage: null }
  return {
    hasTokenFields: true,
    usage: { inputTokens, outputTokens, cachedInputTokens: cacheRead },
  }
}

export function summarizeArgs(args: unknown): string | undefined {
  if (typeof args === 'string') {
    const trimmed = args.trim()
    return trimmed ? boundText(trimmed, MAX_DETAIL_CHARS) : undefined
  }
  if (!isRecord(args)) return undefined
  for (const key of [
    'command',
    'CommandLine',
    'cmd',
    'path',
    'file_path',
    'TargetFile',
    'Path',
    'query',
    'Query',
    'url',
    'Url',
    'pattern',
  ]) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return boundText(args[key].trim(), MAX_DETAIL_CHARS)
    }
  }
  try {
    const json = JSON.stringify(args)
    return json && json !== '{}' ? boundText(json, MAX_DETAIL_CHARS) : undefined
  } catch {
    return undefined
  }
}

export function buildDetailFromEvents(events: SessionEvent[]): SessionDetail {
  let lastTurn = 0
  let lastReply = ''
  for (const ev of events) {
    if (ev.type === 'input') {
      lastTurn = ev.turn
      lastReply = ''
    } else if (ev.type === 'text' && !ev.commentary) {
      lastReply = ev.text
    }
  }
  return lastTurn > 0 && lastReply ? { reply: { turn: lastTurn, text: lastReply } } : {}
}
