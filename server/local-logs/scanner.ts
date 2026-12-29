// Strictly read-only, offline local-log parser with unified checkpointed caching, fork dedup, and hashed titles.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
import type { Agent, Usage, WslTarget } from '../../shared/contract.ts'
import {
  type AgentCoverage,
  LOCAL_LOGS_PROTOCOL_VERSION,
  type LocalLogsSnapshot,
  type PriceTier,
  type UsageBucket,
} from '../../shared/local-logs.ts'
import {
  CACHE_VERSION,
  type CachedClaudeRecord,
  type CachedCodexEvent,
  type CacheEntry,
  type FileFingerprint,
  loadCache,
  purgeCachedTitles,
  purgeCachedUsage,
  saveCache,
} from './cache.ts'
import { type AgentRoots, type DiscoveredRoot, discoverRoots, resolveCachePath } from './paths.ts'

export { purgeCachedTitles, purgeCachedUsage }

const SLOT_MS = 900_000
const DEFAULT_BUDGET_MS = 15_000
const CHECKPOINT_EVERY = 40
const MIN_VALID_MS = Date.UTC(2020, 0, 1)
const FUTURE_SLACK_MS = 86_400_000
const HAIKU_HIGH_TIER_TOKENS = 100_000
const MAX_TITLE_CHARS = 160
const MAX_LOG_FILE_BYTES = 128 * 1024 * 1024
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024
const MAX_SQLITE_COPY_BYTES = 256 * 1024 * 1024
const OWNER_KEY_PATTERN = /^[0-9a-f]{16}$/

export interface ScanOptions {
  includeUsage?: boolean
  includeTitles?: boolean
  ownerKeys?: string[]
  wslTargets?: WslTarget[]
  budgetMs?: number
  /** Explicit roots for isolated testing; omits real host discovery when provided. */
  roots?: Partial<AgentRoots>
  /** Optional cache file override for direct unit tests; pass null to disable disk cache. */
  cachePath?: string | null
}

interface UsageWorkItem {
  agent: Agent
  filePath: string
  fileKey: string
  env?: string
  fp: FileFingerprint
}

/** Deterministic non-reversible owner digest matching sidelit's ownerKey contract. */
export function ownerKey(rawId: string): string {
  return crypto.createHash('sha256').update(`sidelit-owner-v1:${rawId}`).digest('hex').slice(0, 16)
}

function hash24(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 24)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function parseTimestampMs(ts: unknown, maxValidMs: number): number | null {
  if (typeof ts === 'string') {
    const ms = Date.parse(ts)
    return Number.isFinite(ms) && ms >= MIN_VALID_MS && ms <= maxValidMs ? ms : null
  }
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    if (ts >= MIN_VALID_MS && ts <= maxValidMs) return ts
    const fromSeconds = ts * 1000
    if (fromSeconds >= MIN_VALID_MS && fromSeconds <= maxValidMs) return fromSeconds
  }
  return null
}

function sanitizeTitle(raw: string): string {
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

function statFile(file: string): FileFingerprint | null {
  try {
    const stat = fs.statSync(file)
    return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : null
  } catch {
    return null
  }
}

function statSqliteDb(dbPath: string): FileFingerprint | null {
  const base = statFile(dbPath)
  if (!base) return null
  const wal = statFile(`${dbPath}-wal`)
  if (!wal) return base
  return { mtimeMs: Math.max(base.mtimeMs, wal.mtimeMs), size: base.size + wal.size }
}

function sameFingerprint(a: FileFingerprint, b: FileFingerprint): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size
}

function listFilesRecursive(rootDir: string, suffixes: readonly string[]): string[] {
  const results: string[] = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (!dir) continue
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix))) {
        results.push(full)
      }
    }
  }
  return results
}

function listAgyTranscripts(rootDir: string): string[] {
  const brainDir = path.join(rootDir, 'brain')
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const transcript = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
    if (statFile(transcript)) files.push(transcript)
  }
  return files
}

function readTextOrZst(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size > MAX_LOG_FILE_BYTES) return null
    const text = filePath.endsWith('.zst')
      ? zlib.zstdDecompressSync(fs.readFileSync(filePath), { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8')
      : fs.readFileSync(filePath, 'utf8')
    return text.startsWith('\uFEFF') ? text.slice(1) : text
  } catch {
    return null
  }
}

function addUsage(target: Usage, delta: Usage): void {
  target.inputTokens += delta.inputTokens
  target.outputTokens += delta.outputTokens
  target.cachedInputTokens = (target.cachedInputTokens ?? 0) + (delta.cachedInputTokens ?? 0)
  if (delta.cacheWriteInputTokens !== undefined) {
    target.cacheWriteInputTokens = (target.cacheWriteInputTokens ?? 0) + delta.cacheWriteInputTokens
  }
  if (delta.cacheWrite1hInputTokens !== undefined) {
    target.cacheWrite1hInputTokens = (target.cacheWrite1hInputTokens ?? 0) + delta.cacheWrite1hInputTokens
  }
}

function mergeBucket(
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

function pickBetterClaudeRecord(prev: CachedClaudeRecord, next: CachedClaudeRecord): CachedClaudeRecord {
  if (next.usage.outputTokens > prev.usage.outputTokens) return next
  if (next.usage.outputTokens < prev.usage.outputTokens) return prev
  return next.usage.inputTokens >= prev.usage.inputTokens ? next : prev
}

function filterAllowedTitles(source: Record<string, string>, allowedOwnerKeys: Set<string>): Record<string, string> {
  const filtered: Record<string, string> = {}
  for (const [key, title] of Object.entries(source)) {
    if (allowedOwnerKeys.has(key)) filtered[key] = title
  }
  return filtered
}

function coversOwnerKeys(checked: string[] | undefined, required: Set<string>): boolean {
  if (!Array.isArray(checked) || checked.length < required.size) return false
  const have = new Set(checked)
  for (const key of required) {
    if (!have.has(key)) return false
  }
  return true
}

function parseClaudeFile(
  filePath: string,
  maxValidMs: number,
  includeUsage: boolean,
  allowedOwnerKeys: Set<string> | null,
): { records: CachedClaudeRecord[]; titles: Record<string, string> } | null {
  const content = readTextOrZst(filePath)
  if (content === null) return null

  const hasUsage = includeUsage && content.includes('"usage"')
  const hasTitle = allowedOwnerKeys !== null && allowedOwnerKeys.size > 0 && content.includes('"custom-title"')
  if (!hasUsage && !hasTitle) return { records: [], titles: {} }

  const globalKeyed = new Map<string, CachedClaudeRecord>()
  const fileKeyed = new Map<string, CachedClaudeRecord>()
  const unkeyed: CachedClaudeRecord[] = []
  const titles: Record<string, string> = {}
  const fileSessionId = path.basename(path.dirname(filePath)) === 'subagents' ? '' : path.basename(filePath, '.jsonl')

  for (const line of content.split(/\r?\n/)) {
    const lineHasUsage = hasUsage && line.includes('"usage"')
    const lineHasTitle = hasTitle && line.includes('"custom-title"')
    if (!lineHasUsage && !lineHasTitle) continue

    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj)) continue

    if (lineHasTitle && obj.type === 'custom-title' && typeof obj.customTitle === 'string') {
      const title = sanitizeTitle(obj.customTitle)
      const rawId = (typeof obj.sessionId === 'string' && obj.sessionId.trim()) || fileSessionId
      if (title && rawId) {
        const key = ownerKey(rawId)
        if (allowedOwnerKeys?.has(key)) titles[key] = title
      }
    }

    if (!lineHasUsage || !isRecord(obj.message)) continue
    const msg = obj.message
    if (!isRecord(msg.usage)) continue
    const model = typeof msg.model === 'string' ? msg.model.trim() : ''
    if (!model || model === '<synthetic>') continue
    const tsMs = parseTimestampMs(obj.timestamp, maxValidMs)
    if (tsMs === null) continue

    const u = msg.usage
    const rawInput = nonNegInt(u.input_tokens)
    const cacheRead = nonNegInt(u.cache_read_input_tokens)
    const cacheCreation = isRecord(u.cache_creation) ? u.cache_creation : null
    const cacheWrite5m = nonNegInt(cacheCreation?.ephemeral_5m_input_tokens)
    const cacheWrite1hRaw = nonNegInt(cacheCreation?.ephemeral_1h_input_tokens)
    const cacheWrite = nonNegInt(u.cache_creation_input_tokens) || cacheWrite5m + cacheWrite1hRaw
    const cacheWrite1h = Math.min(cacheWrite, cacheWrite1hRaw)
    const inputTokens = rawInput + cacheRead + cacheWrite
    const outputTokens = nonNegInt(u.output_tokens)
    if (inputTokens === 0 && outputTokens === 0) continue

    const tier: PriceTier | undefined =
      /haiku/i.test(model) && inputTokens > HAIKU_HIGH_TIER_TOKENS ? 'high' : undefined
    const usage: Usage = {
      inputTokens,
      outputTokens,
      cachedInputTokens: cacheRead,
      ...(cacheWrite > 0 ? { cacheWriteInputTokens: cacheWrite } : {}),
      ...(cacheWrite1h > 0 ? { cacheWrite1hInputTokens: cacheWrite1h } : {}),
    }
    const slot = Math.floor(tsMs / SLOT_MS)
    const msgId = typeof msg.id === 'string' ? msg.id : ''
    const reqId = typeof obj.requestId === 'string' ? obj.requestId : ''

    if (msgId && reqId) {
      const dedupHash = hash24(`claude:${msgId}\0${reqId}`)
      const rec: CachedClaudeRecord = { dedupHash, slot, tsMs, model, ...(tier ? { tier } : {}), usage }
      const existing = globalKeyed.get(dedupHash)
      globalKeyed.set(dedupHash, existing ? pickBetterClaudeRecord(existing, rec) : rec)
    } else if (msgId) {
      const rec: CachedClaudeRecord = { slot, tsMs, model, ...(tier ? { tier } : {}), usage }
      const existing = fileKeyed.get(msgId)
      fileKeyed.set(msgId, existing ? pickBetterClaudeRecord(existing, rec) : rec)
    } else {
      unkeyed.push({ slot, tsMs, model, ...(tier ? { tier } : {}), usage })
    }
  }

  return { records: [...globalKeyed.values(), ...fileKeyed.values(), ...unkeyed], titles }
}

interface CodexCounters {
  input: number
  cached: number
  cacheWrite: number
  output: number
}

function readCodexCounters(obj: Record<string, unknown>, includesReasoning: boolean): CodexCounters {
  const rawOutput = nonNegInt(obj.output_tokens)
  const reasoning = nonNegInt(obj.reasoning_output_tokens)
  return {
    input: nonNegInt(obj.input_tokens),
    cached: nonNegInt(obj.cached_input_tokens),
    cacheWrite: nonNegInt(obj.cache_write_input_tokens),
    output: includesReasoning ? rawOutput : rawOutput + reasoning,
  }
}

function sameCodexCounters(a: CodexCounters, b: CodexCounters): boolean {
  return a.input === b.input && a.cached === b.cached && a.cacheWrite === b.cacheWrite && a.output === b.output
}

function parseCodexFile(
  filePath: string,
  maxValidMs: number,
): { sessionHash?: string; forkedFromHash?: string; events: CachedCodexEvent[] } | null {
  const content = readTextOrZst(filePath)
  if (content === null) return null
  if (!content.includes('"token_count"')) return { events: [] }

  const events: CachedCodexEvent[] = []
  const sigCounts = new Map<string, number>()
  let sessionHash: string | undefined
  let forkedFromHash: string | undefined
  let currentModel = ''
  let baseline: CodexCounters | null = null

  for (const line of content.split(/\r?\n/)) {
    if (!line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) {
      continue
    }
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj)) continue
    const payload = isRecord(obj.payload) ? obj.payload : null

    if (obj.type === 'session_meta' && payload) {
      const sid =
        (typeof payload.id === 'string' && payload.id.trim()) ||
        (typeof payload.session_id === 'string' && payload.session_id.trim()) ||
        ''
      const forkId =
        (typeof payload.forked_from_id === 'string' && payload.forked_from_id.trim()) ||
        (typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.trim()) ||
        ''
      if (sid && !sessionHash) sessionHash = hash24(`codex-session:${sid}`)
      if (forkId && !forkedFromHash) forkedFromHash = hash24(`codex-session:${forkId}`)
      const model = typeof payload.model === 'string' ? payload.model.trim() : ''
      if (model && !currentModel) currentModel = model
      continue
    }

    if (obj.type === 'turn_context') {
      const model =
        typeof payload?.model === 'string'
          ? payload.model.trim()
          : typeof obj.model === 'string'
            ? obj.model.trim()
            : ''
      if (model) currentModel = model
      continue
    }

    if (obj.type !== 'event_msg' || !payload || payload.type !== 'token_count' || !isRecord(payload.info)) continue

    const info = payload.info
    const includesReasoning = info.last_usage_includes_reasoning !== false
    const total = isRecord(info.total_token_usage) ? readCodexCounters(info.total_token_usage, includesReasoning) : null
    const last = isRecord(info.last_token_usage) ? readCodexCounters(info.last_token_usage, includesReasoning) : null

    let delta: CodexCounters | null = null
    let hasPredecessor = false
    if (total) {
      if (baseline) {
        if (sameCodexCounters(total, baseline)) continue
        // Reset baseline on counter drop (e.g., compacted/restarted counter).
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

    if (!delta || (delta.input === 0 && delta.output === 0)) continue
    const tsMs = parseTimestampMs(obj.timestamp, maxValidMs)
    if (tsMs === null) continue

    const model = (typeof info.model === 'string' && info.model.trim()) || currentModel || 'unknown'
    // Codex re-stamps copied history when forking, so omit tsMs from the dedup signature.
    const totalTuple = total ? `${total.input},${total.cached},${total.cacheWrite},${total.output}` : ''
    const lastTuple = last ? `${last.input},${last.cached},${last.cacheWrite},${last.output}` : ''
    const rawSig = `${totalTuple}\0${lastTuple}`
    const occ = sigCounts.get(rawSig) ?? 0
    sigCounts.set(rawSig, occ + 1)

    events.push({
      eventSig: hash24(`${rawSig}\0${occ}`),
      hasPredecessor,
      slot: Math.floor(tsMs / SLOT_MS),
      tsMs,
      model,
      usage: {
        inputTokens: delta.input,
        outputTokens: delta.output,
        cachedInputTokens: delta.cached,
        ...(delta.cacheWrite > 0 ? { cacheWriteInputTokens: delta.cacheWrite } : {}),
      },
    })
  }

  return {
    ...(sessionHash ? { sessionHash } : {}),
    ...(forkedFromHash ? { forkedFromHash } : {}),
    events,
  }
}

function parseAgyTranscriptFile(
  filePath: string,
  env: string | undefined,
  maxValidMs: number,
): { buckets: UsageBucket[]; rowsWithoutTokens: number; earliestMs?: number } | null {
  const content = readTextOrZst(filePath)
  if (content === null) return null
  if (!content.includes('"PLANNER_RESPONSE"')) return { buckets: [], rowsWithoutTokens: 0 }

  const buckets = new Map<string, UsageBucket>()
  let rowsWithoutTokens = 0
  let earliestMs: number | undefined

  for (const line of content.split(/\r?\n/)) {
    if (!line.includes('"PLANNER_RESPONSE"')) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj) || obj.type !== 'PLANNER_RESPONSE') continue

    const hasAnyTokenField =
      typeof obj.input_tokens === 'number' ||
      typeof obj.output_tokens === 'number' ||
      typeof obj.cache_read_tokens === 'number'
    if (!hasAnyTokenField) {
      rowsWithoutTokens += 1
      continue
    }

    const tsMs = parseTimestampMs(obj.created_at ?? obj.timestamp, maxValidMs)
    if (tsMs === null) continue

    const uncachedInput = nonNegInt(obj.input_tokens)
    const cacheRead = nonNegInt(obj.cache_read_tokens)
    // Antigravity transcript.jsonl records input_tokens as uncached input separate from cache_read_tokens.
    const inputTokens = uncachedInput + cacheRead
    const outputTokens = nonNegInt(obj.output_tokens)
    if (inputTokens === 0 && outputTokens === 0) continue

    if (earliestMs === undefined || tsMs < earliestMs) earliestMs = tsMs
    const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : 'unknown'
    mergeBucket(buckets, Math.floor(tsMs / SLOT_MS), 'agy', model, undefined, env, {
      inputTokens,
      outputTokens,
      cachedInputTokens: cacheRead,
    })
  }

  return {
    buckets: [...buckets.values()],
    rowsWithoutTokens,
    ...(earliestMs !== undefined ? { earliestMs } : {}),
  }
}

function parseCodexIndexFile(filePath: string): Record<string, string> | null {
  const content = readTextOrZst(filePath)
  if (content === null) return null

  const titles: Record<string, string> = {}
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj)) continue
    const rawId = typeof obj.id === 'string' ? obj.id.trim() : ''
    const title = typeof obj.thread_name === 'string' ? sanitizeTitle(obj.thread_name) : ''
    if (rawId && title) titles[ownerKey(rawId)] = title
  }
  return titles
}

/** Copies the vendor DB (and optional -wal) into a private temp dir so opening SQLite never mutates vendor dirs. */
function parseAgyTitlesDb(dbPath: string, rootLabel: string, warnings: string[]): Record<string, string> | null {
  let tmpDir: string | null = null
  let db: DatabaseSync | null = null
  try {
    const dbStat = statFile(dbPath)
    const walStat = statFile(`${dbPath}-wal`)
    if (!dbStat || dbStat.size + (walStat?.size ?? 0) > MAX_SQLITE_COPY_BYTES) {
      warnings.push(`Skipped oversized Antigravity titles DB (${rootLabel}).`)
      return null
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelit-logs-db-'))
    const copyDb = path.join(tmpDir, 'summaries.db')
    fs.copyFileSync(dbPath, copyDb)
    if (walStat) {
      fs.copyFileSync(`${dbPath}-wal`, `${copyDb}-wal`)
    }
    db = new DatabaseSync(copyDb, { readOnly: true })
    const rows = db.prepare("SELECT conversation_id, title FROM conversation_summaries WHERE title != ''").all()
    const titles: Record<string, string> = {}
    for (const row of rows) {
      if (!isRecord(row)) continue
      const rawId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
      const title = typeof row.title === 'string' ? sanitizeTitle(row.title) : ''
      if (rawId && title) titles[ownerKey(rawId)] = title
    }
    return titles
  } catch (err) {
    warnings.push(`Skipped Antigravity titles DB (${rootLabel}): ${err instanceof Error ? err.message : String(err)}`)
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error after failed open/read.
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

function resolveRoots(options: ScanOptions): AgentRoots {
  if (options.roots) {
    return {
      claude: options.roots.claude ?? [],
      codex: options.roots.codex ?? [],
      agy: options.roots.agy ?? [],
    }
  }
  return discoverRoots({ wslTargets: options.wslTargets })
}

function resolveEffectiveCachePath(options: ScanOptions): string | null {
  if (options.cachePath === null) return null
  if (typeof options.cachePath === 'string') return options.cachePath
  if (options.roots) return process.env.SIDELIT_WEB_LOCAL_LOGS_CACHE?.trim() || null
  return resolveCachePath()
}

function collectCodexFiles(root: DiscoveredRoot): string[] {
  const suffixes = ['.jsonl', '.jsonl.zst'] as const
  return [
    ...listFilesRecursive(path.join(root.dir, 'sessions'), suffixes),
    ...listFilesRecursive(path.join(root.dir, 'archived_sessions'), suffixes),
  ]
}

function sortBuckets(buckets: UsageBucket[]): UsageBucket[] {
  return buckets.sort(
    (a, b) =>
      a.slot - b.slot ||
      a.agent.localeCompare(b.agent) ||
      a.model.localeCompare(b.model) ||
      (a.tier ?? '').localeCompare(b.tier ?? '') ||
      (a.env ?? '').localeCompare(b.env ?? ''),
  )
}

function isValidEntry(entry: unknown, kind: CacheEntry['kind']): boolean {
  return isRecord(entry) && entry.kind === kind && typeof entry.mtimeMs === 'number' && typeof entry.size === 'number'
}

function ensureCoverage(map: Partial<Record<Agent, AgentCoverage>>, agent: Agent): AgentCoverage {
  let cov = map[agent]
  if (!cov) {
    cov = { filesSeen: 0, filesRead: 0, filesSkipped: 0 }
    map[agent] = cov
  }
  return cov
}

function recordEarliest(earliestByAgent: Partial<Record<Agent, number>>, agent: Agent, tsMs: number): void {
  const prev = earliestByAgent[agent]
  if (prev === undefined || tsMs < prev) earliestByAgent[agent] = tsMs
}

/** Union-find linking Codex session hashes across fork chains (`forked_from_id`) for cross-file dedup. */
function buildLineageFinder(
  entries: Array<{ fileKey: string; sessionHash?: string; forkedFromHash?: string }>,
): (entry: { fileKey: string; sessionHash?: string }) => string {
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    let cur = x
    while (parent.has(cur) && parent.get(cur) !== cur) {
      cur = parent.get(cur) as string
    }
    let node = x
    while (parent.has(node) && parent.get(node) !== cur) {
      const next = parent.get(node) as string
      parent.set(node, cur)
      node = next
    }
    return cur
  }
  const union = (a: string, b: string): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra === rb) return
    if (ra < rb) parent.set(rb, ra)
    else parent.set(ra, rb)
  }

  for (const item of entries) {
    const selfKey = item.sessionHash ?? item.fileKey
    if (!parent.has(selfKey)) parent.set(selfKey, selfKey)
    if (item.forkedFromHash) {
      if (!parent.has(item.forkedFromHash)) parent.set(item.forkedFromHash, item.forkedFromHash)
      union(selfKey, item.forkedFromHash)
    }
  }

  return (entry) => find(entry.sessionHash ?? entry.fileKey)
}

function pickBetterCodexEvent(prev: CachedCodexEvent, next: CachedCodexEvent): CachedCodexEvent {
  // Prefer deltas computed from a known predecessor baseline so file mtime order cannot inflate counts.
  const chosen =
    next.hasPredecessor && !prev.hasPredecessor
      ? next
      : prev.hasPredecessor && !next.hasPredecessor
        ? prev
        : next.usage.inputTokens < prev.usage.inputTokens
          ? next
          : prev
  const earliestTs = Math.min(prev.tsMs, next.tsMs)
  const model = chosen.model !== 'unknown' ? chosen.model : prev.model !== 'unknown' ? prev.model : next.model
  return {
    ...chosen,
    tsMs: earliestTs,
    slot: Math.floor(earliestTs / SLOT_MS),
    model,
  }
}

/** Runs one unified, time-budgeted, incrementally checkpointed local-logs scan for usage and/or allowlisted titles. */
export function scanLocalLogs(options: ScanOptions = {}): LocalLogsSnapshot {
  const includeUsage = options.includeUsage ?? true
  const includeTitles = options.includeTitles ?? true
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS
  const nowMs = Date.now()
  const maxValidMs = nowMs + FUTURE_SLACK_MS
  const warnings: string[] = []
  const coverage: Partial<Record<Agent, AgentCoverage>> = {}
  const earliestByAgent: Partial<Record<Agent, number>> = {}

  const allowedOwnerKeys = new Set(
    includeTitles ? (options.ownerKeys ?? []).filter((key) => OWNER_KEY_PATTERN.test(key)) : [],
  )
  const wantTitles = includeTitles && allowedOwnerKeys.size > 0
  const requestedOwnerKeyList = wantTitles ? [...allowedOwnerKeys].sort() : undefined

  const roots = resolveRoots(options)
  const cachePath = resolveEffectiveCachePath(options)
  const cache = loadCache(cachePath, warnings)
  const nextEntries: Record<string, CacheEntry> = { ...cache.entries }
  const seenUsageKeys = new Set<string>()
  const seenTitleKeys = new Set<string>()

  const mergedBuckets = new Map<string, UsageBucket>()
  const matchedTitles: Record<string, string> = {}
  const applyAllowedTitles = (source: Record<string, string> | undefined): void => {
    if (!wantTitles || !source) return
    for (const [key, title] of Object.entries(source)) {
      if (allowedOwnerKeys.has(key)) matchedTitles[key] = title
    }
  }

  let partial = false
  let newlyParsed = 0
  let cacheDirty = false

  const maybeCheckpoint = (): void => {
    if (newlyParsed > 0 && newlyParsed % CHECKPOINT_EVERY === 0) {
      saveCache(cachePath, { version: CACHE_VERSION, entries: nextEntries }, warnings)
      cacheDirty = false
    }
  }

  // 1. Collect all usage/claude files across agents and sort newest-first so recent days complete first.
  const workItems: UsageWorkItem[] = []
  const addWork = (agent: Agent, filePath: string, env?: string): void => {
    const fp = statFile(filePath)
    if (!fp) return
    const fileKey = hash24(`${agent}\0${env ?? ''}\0${filePath}`)
    seenUsageKeys.add(fileKey)
    ensureCoverage(coverage, agent).filesSeen += 1
    workItems.push({ agent, filePath, fileKey, env, fp })
  }

  if (includeUsage || wantTitles) {
    for (const root of roots.claude) {
      for (const file of listFilesRecursive(path.join(root.dir, 'projects'), ['.jsonl'])) {
        addWork('claude', file, root.env)
      }
    }
  }
  if (includeUsage) {
    for (const root of roots.codex) {
      for (const file of collectCodexFiles(root)) {
        addWork('codex', file, root.env)
      }
    }
    for (const root of roots.agy) {
      for (const file of listAgyTranscripts(root.dir)) {
        addWork('agy', file, root.env)
      }
    }
  }

  workItems.sort((a, b) => b.fp.mtimeMs - a.fp.mtimeMs)

  const claudeGlobalDedup = new Map<string, { record: CachedClaudeRecord; env?: string }>()
  const claudeUnkeyed: Array<{ record: CachedClaudeRecord; env?: string }> = []
  const codexLoaded: Array<{
    fileKey: string
    env?: string
    sessionHash?: string
    forkedFromHash?: string
    events: CachedCodexEvent[]
  }> = []

  const consumeClaudeEntry = (entry: Extract<CacheEntry, { kind: 'claude' }>, env: string | undefined): void => {
    applyAllowedTitles(entry.titles)
    if (!includeUsage) return
    for (const rec of entry.records) {
      recordEarliest(earliestByAgent, 'claude', rec.tsMs)
      if (rec.dedupHash) {
        const existing = claudeGlobalDedup.get(rec.dedupHash)
        if (!existing) {
          claudeGlobalDedup.set(rec.dedupHash, { record: rec, env })
        } else {
          const better = pickBetterClaudeRecord(existing.record, rec)
          claudeGlobalDedup.set(rec.dedupHash, {
            record: better,
            env: better === existing.record ? existing.env : env,
          })
        }
      } else {
        claudeUnkeyed.push({ record: rec, env })
      }
    }
  }

  const consumeAgyEntry = (entry: Extract<CacheEntry, { kind: 'agy' }>): void => {
    const cov = ensureCoverage(coverage, 'agy')
    if (entry.rowsWithoutTokens) cov.rowsWithoutTokens = (cov.rowsWithoutTokens ?? 0) + entry.rowsWithoutTokens
    if (entry.earliestMs !== undefined) recordEarliest(earliestByAgent, 'agy', entry.earliestMs)
    for (const b of entry.buckets) {
      mergeBucket(mergedBuckets, b.slot, b.agent, b.model, b.tier, b.env, b.usage, b.requests)
    }
  }

  for (const item of workItems) {
    const cov = ensureCoverage(coverage, item.agent)
    const cached = cache.entries[item.fileKey]

    if (item.agent === 'claude') {
      if (isValidEntry(cached, 'claude') && sameFingerprint(cached, item.fp)) {
        const entry = cached as Extract<CacheEntry, { kind: 'claude' }>
        const usageCovered = !includeUsage || !entry.usagePurged
        const titlesCovered = !wantTitles || coversOwnerKeys(entry.checkedOwnerKeys, allowedOwnerKeys)
        if (usageCovered && titlesCovered) {
          cov.filesRead += 1
          consumeClaudeEntry(entry, item.env)
          continue
        }
      }
      if (Date.now() - nowMs >= budgetMs) {
        partial = true
        cov.filesRemaining = (cov.filesRemaining ?? 0) + 1
        if (isValidEntry(cached, 'claude'))
          consumeClaudeEntry(cached as Extract<CacheEntry, { kind: 'claude' }>, item.env)
        continue
      }
      const parsed = parseClaudeFile(item.filePath, maxValidMs, includeUsage, wantTitles ? allowedOwnerKeys : null)
      if (parsed === null) {
        cov.filesSkipped += 1
        warnings.push('Skipped unreadable Claude log file.')
        if (isValidEntry(cached, 'claude'))
          consumeClaudeEntry(cached as Extract<CacheEntry, { kind: 'claude' }>, item.env)
        continue
      }
      const prevSame =
        isValidEntry(cached, 'claude') && sameFingerprint(cached, item.fp)
          ? (cached as Extract<CacheEntry, { kind: 'claude' }>)
          : null
      const keepPrevRecords = !includeUsage && prevSame !== null && !prevSame.usagePurged
      const entry: Extract<CacheEntry, { kind: 'claude' }> = {
        kind: 'claude',
        mtimeMs: item.fp.mtimeMs,
        size: item.fp.size,
        records: includeUsage ? parsed.records : keepPrevRecords ? prevSame.records : [],
        ...(!includeUsage && !keepPrevRecords ? { usagePurged: true as const } : {}),
        ...(wantTitles
          ? {
              ...(Object.keys(parsed.titles).length > 0 ? { titles: parsed.titles } : {}),
              ...(requestedOwnerKeyList ? { checkedOwnerKeys: requestedOwnerKeyList } : {}),
            }
          : {
              ...(prevSame?.titles ? { titles: prevSame.titles } : {}),
              ...(prevSame?.checkedOwnerKeys ? { checkedOwnerKeys: prevSame.checkedOwnerKeys } : {}),
            }),
      }
      nextEntries[item.fileKey] = entry
      cov.filesRead += 1
      newlyParsed += 1
      cacheDirty = true
      consumeClaudeEntry(entry, item.env)
      maybeCheckpoint()
      continue
    }

    if (item.agent === 'codex') {
      if (isValidEntry(cached, 'codex') && sameFingerprint(cached, item.fp)) {
        const entry = cached as Extract<CacheEntry, { kind: 'codex' }>
        cov.filesRead += 1
        codexLoaded.push({
          fileKey: item.fileKey,
          env: item.env,
          sessionHash: entry.sessionHash,
          forkedFromHash: entry.forkedFromHash,
          events: entry.events,
        })
        continue
      }
      if (Date.now() - nowMs >= budgetMs) {
        partial = true
        cov.filesRemaining = (cov.filesRemaining ?? 0) + 1
        if (isValidEntry(cached, 'codex')) {
          const entry = cached as Extract<CacheEntry, { kind: 'codex' }>
          codexLoaded.push({
            fileKey: item.fileKey,
            env: item.env,
            sessionHash: entry.sessionHash,
            forkedFromHash: entry.forkedFromHash,
            events: entry.events,
          })
        }
        continue
      }
      const parsed = parseCodexFile(item.filePath, maxValidMs)
      if (parsed === null) {
        cov.filesSkipped += 1
        warnings.push('Skipped unreadable Codex log file.')
        if (isValidEntry(cached, 'codex')) {
          const entry = cached as Extract<CacheEntry, { kind: 'codex' }>
          codexLoaded.push({
            fileKey: item.fileKey,
            env: item.env,
            sessionHash: entry.sessionHash,
            forkedFromHash: entry.forkedFromHash,
            events: entry.events,
          })
        }
        continue
      }
      const entry: Extract<CacheEntry, { kind: 'codex' }> = {
        kind: 'codex',
        mtimeMs: item.fp.mtimeMs,
        size: item.fp.size,
        ...(parsed.sessionHash ? { sessionHash: parsed.sessionHash } : {}),
        ...(parsed.forkedFromHash ? { forkedFromHash: parsed.forkedFromHash } : {}),
        events: parsed.events,
      }
      nextEntries[item.fileKey] = entry
      cov.filesRead += 1
      newlyParsed += 1
      cacheDirty = true
      codexLoaded.push({
        fileKey: item.fileKey,
        env: item.env,
        sessionHash: entry.sessionHash,
        forkedFromHash: entry.forkedFromHash,
        events: entry.events,
      })
      maybeCheckpoint()
      continue
    }

    // Antigravity transcript
    if (isValidEntry(cached, 'agy') && sameFingerprint(cached, item.fp)) {
      cov.filesRead += 1
      consumeAgyEntry(cached as Extract<CacheEntry, { kind: 'agy' }>)
      continue
    }
    if (Date.now() - nowMs >= budgetMs) {
      partial = true
      cov.filesRemaining = (cov.filesRemaining ?? 0) + 1
      if (isValidEntry(cached, 'agy')) consumeAgyEntry(cached as Extract<CacheEntry, { kind: 'agy' }>)
      continue
    }
    const parsed = parseAgyTranscriptFile(item.filePath, item.env, maxValidMs)
    if (parsed === null) {
      cov.filesSkipped += 1
      warnings.push('Skipped unreadable Antigravity transcript.')
      if (isValidEntry(cached, 'agy')) consumeAgyEntry(cached as Extract<CacheEntry, { kind: 'agy' }>)
      continue
    }
    const entry: Extract<CacheEntry, { kind: 'agy' }> = {
      kind: 'agy',
      mtimeMs: item.fp.mtimeMs,
      size: item.fp.size,
      buckets: parsed.buckets,
      ...(parsed.rowsWithoutTokens > 0 ? { rowsWithoutTokens: parsed.rowsWithoutTokens } : {}),
      ...(parsed.earliestMs !== undefined ? { earliestMs: parsed.earliestMs } : {}),
    }
    nextEntries[item.fileKey] = entry
    cov.filesRead += 1
    newlyParsed += 1
    cacheDirty = true
    consumeAgyEntry(entry)
    maybeCheckpoint()
  }

  // Merge deduplicated Claude usage records.
  if (includeUsage) {
    for (const { record, env } of [...claudeGlobalDedup.values(), ...claudeUnkeyed]) {
      mergeBucket(mergedBuckets, record.slot, 'claude', record.model, record.tier, env, record.usage)
    }

    // Merge lineage-deduplicated Codex rollout events (file-order independent, re-stamp resilient).
    const lineageOf = buildLineageFinder(codexLoaded)
    const codexDedup = new Map<string, { event: CachedCodexEvent; env?: string }>()
    for (const file of codexLoaded) {
      const lineage = lineageOf(file)
      for (const event of file.events) {
        const key = `${lineage}\0${file.env ?? ''}\0${event.eventSig}`
        const existing = codexDedup.get(key)
        if (!existing) {
          codexDedup.set(key, { event, env: file.env })
        } else {
          codexDedup.set(key, { event: pickBetterCodexEvent(existing.event, event), env: existing.env ?? file.env })
        }
      }
    }
    for (const { event, env } of codexDedup.values()) {
      recordEarliest(earliestByAgent, 'codex', event.tsMs)
      mergeBucket(mergedBuckets, event.slot, 'codex', event.model, undefined, env, event.usage)
    }
  }

  // 2. Title-only stores (Codex session_index.jsonl & Antigravity conversation_summaries.db) when requested.
  if (wantTitles) {
    for (const root of roots.codex) {
      const indexFile = path.join(root.dir, 'session_index.jsonl')
      const fp = statFile(indexFile)
      if (!fp) continue
      const fileKey = hash24(`codex-titles\0${indexFile}`)
      seenTitleKeys.add(fileKey)
      const cached = cache.entries[fileKey]
      if (
        isValidEntry(cached, 'codex-titles') &&
        sameFingerprint(cached, fp) &&
        coversOwnerKeys((cached as Extract<CacheEntry, { kind: 'codex-titles' }>).checkedOwnerKeys, allowedOwnerKeys)
      ) {
        applyAllowedTitles((cached as Extract<CacheEntry, { kind: 'codex-titles' }>).titles)
        continue
      }
      const parsed = parseCodexIndexFile(indexFile)
      if (parsed === null) {
        warnings.push(`Skipped unreadable Codex session index (${path.basename(root.dir)}).`)
        if (isValidEntry(cached, 'codex-titles')) {
          applyAllowedTitles((cached as Extract<CacheEntry, { kind: 'codex-titles' }>).titles)
        }
        continue
      }
      const filtered = filterAllowedTitles(parsed, allowedOwnerKeys)
      nextEntries[fileKey] = {
        kind: 'codex-titles',
        mtimeMs: fp.mtimeMs,
        size: fp.size,
        titles: filtered,
        checkedOwnerKeys: requestedOwnerKeyList,
      }
      cacheDirty = true
      applyAllowedTitles(filtered)
    }

    for (const root of roots.agy) {
      const dbPath = path.join(root.dir, 'conversation_summaries.db')
      const fp = statSqliteDb(dbPath)
      if (!fp) continue
      const fileKey = hash24(`agy-titles\0${dbPath}`)
      seenTitleKeys.add(fileKey)
      const cached = cache.entries[fileKey]
      if (
        isValidEntry(cached, 'agy-titles') &&
        sameFingerprint(cached, fp) &&
        coversOwnerKeys((cached as Extract<CacheEntry, { kind: 'agy-titles' }>).checkedOwnerKeys, allowedOwnerKeys)
      ) {
        applyAllowedTitles((cached as Extract<CacheEntry, { kind: 'agy-titles' }>).titles)
        continue
      }
      const label = root.env ? `${root.env}/${path.basename(root.dir)}` : path.basename(root.dir)
      const parsed = parseAgyTitlesDb(dbPath, label, warnings)
      if (parsed !== null) {
        const filtered = filterAllowedTitles(parsed, allowedOwnerKeys)
        nextEntries[fileKey] = {
          kind: 'agy-titles',
          mtimeMs: fp.mtimeMs,
          size: fp.size,
          titles: filtered,
          checkedOwnerKeys: requestedOwnerKeyList,
        }
        cacheDirty = true
        applyAllowedTitles(filtered)
      } else if (isValidEntry(cached, 'agy-titles')) {
        applyAllowedTitles((cached as Extract<CacheEntry, { kind: 'agy-titles' }>).titles)
      }
    }
  }

  // Prune removed files from cache only when a full non-partial pass completed for that section.
  if (!partial) {
    for (const [key, entry] of Object.entries(nextEntries)) {
      const isUsageKind = entry.kind === 'claude' || entry.kind === 'codex' || entry.kind === 'agy'
      if (isUsageKind && includeUsage && !seenUsageKeys.has(key)) {
        delete nextEntries[key]
        cacheDirty = true
      } else if (!isUsageKind && wantTitles && !seenTitleKeys.has(key)) {
        delete nextEntries[key]
        cacheDirty = true
      }
    }
  }

  // Attach earliestTs to each agent's coverage.
  for (const agent of ['claude', 'codex', 'agy'] as const) {
    const earliest = earliestByAgent[agent]
    const cov = coverage[agent]
    if (cov && earliest !== undefined) cov.earliestTs = new Date(earliest).toISOString()
  }

  if (cachePath && (cacheDirty || partial || !fs.existsSync(cachePath))) {
    saveCache(cachePath, { version: CACHE_VERSION, entries: nextEntries }, warnings)
  }

  return {
    version: LOCAL_LOGS_PROTOCOL_VERSION,
    scannedAt: new Date(nowMs).toISOString(),
    partial,
    buckets: includeUsage ? sortBuckets([...mergedBuckets.values()]) : [],
    titles: matchedTitles,
    coverage,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}
