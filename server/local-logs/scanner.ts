// Child-only offline local-log scanner writing usage buckets, native conversation metadata, and proven links to SQLite.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import type { Agent, Usage, WslTarget } from '../../shared/contract.ts'
import {
  type AgentCoverage,
  type ListedNativeSession,
  LOCAL_LOGS_PROTOCOL_VERSION,
  type LocalLogsSnapshot,
  type PriceTier,
  type UsageBucket,
} from '../../shared/local-logs.ts'
import {
  CATALOG_PARSER_VERSION,
  type FileRow,
  openCatalogDb,
  type StoredClaudeRecord,
  type StoredCodexEvent,
  type StoredConversation,
  type StoredMetaTitle,
  type StoredShellLink,
} from './catalog-db.ts'
import { type AgentRoots, type DiscoveredRoot, discoverRoots, resolveCatalogPath } from './paths.ts'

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
const MAX_TOP_SESSIONS_PER_AGENT = 300
const LIVE_WINDOW_MS = 5 * 60_000
const SHELL_LINK_WINDOW_MS = 5_000
const CANONICAL_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const SHELL_CLI_PATTERN = /\b(codex|claude|agy)\b/i
const SIDELIT_SESSION_ID = /\b(codex|claude|agy)-[0-9a-f]{8}\b/gi
const SIDELIT_LIST_OUTPUT = /"sessions"\s*:\s*\[|\b(?:sidelit(?:\.mjs)?|wsl\.mjs)\b[^\n]*\blist\b/i
const WIN_EXTENDED_PREFIX = /^\\\\\?\\/
const PBTXT_ARCHIVED = /\barchived\s*:\s*true\b/i
const PBTXT_TITLE = /\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/

function stripWinPrefix(cwd: string): string {
  return cwd.replace(WIN_EXTENDED_PREFIX, '')
}

export interface ScanOptions {
  wslTargets?: WslTarget[]
  budgetMs?: number
  /** Explicit roots for isolated testing; omits real host discovery when provided. */
  roots?: Partial<AgentRoots>
  /** Optional catalog DB path override for unit tests; pass null for in-memory SQLite. */
  catalogPath?: string | null
}

interface FileFingerprint {
  mtimeMs: number
  size: number
}

interface WorkItem {
  agent: Agent
  filePath: string
  fileKey: string
  env: string
  fp: FileFingerprint
}

/** Deterministic non-reversible owner digest matching sidelit's ownerKey contract. */
export function ownerKey(rawId: string): string {
  return crypto.createHash('sha256').update(`sidelit-owner-v1:${rawId}`).digest('hex').slice(0, 16)
}

function hash24(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 24)
}

/** Safe public session ID (`nat-<16-hex>`) matching SESSION_ID regex `[a-z0-9][a-z0-9_-]{0,63}`. */
function publicIdOf(agent: Agent, env: string, selfKey: string): string {
  return `nat-${crypto.createHash('sha256').update(`${agent}\0${env}\0${selfKey}`).digest('hex').slice(0, 16)}`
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

/** Decodes Antigravity `workspace_uris` (`["file:///d%3A/..."]` or string) into a clean OS path. */
export function decodeWorkspaceUri(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  let uri = raw.trim()
  if (uri.startsWith('[')) {
    try {
      const arr: unknown = JSON.parse(uri)
      if (Array.isArray(arr) && typeof arr[0] === 'string') uri = arr[0]
      else return ''
    } catch {
      return ''
    }
  }
  if (!uri.startsWith('file://')) return uri
  try {
    return fileURLToPath(uri)
  } catch {
    try {
      const decoded = decodeURIComponent(uri.replace(/^file:\/\//i, ''))
      return /^\/[a-zA-Z]:\//.test(decoded) ? decoded.slice(1) : decoded
    } catch {
      return ''
    }
  }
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

function sameFile(cached: FileRow | undefined, fp: FileFingerprint): boolean {
  return Boolean(
    cached && cached.parserVer === CATALOG_PARSER_VERSION && cached.mtimeMs === fp.mtimeMs && cached.size === fp.size,
  )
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
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix))) results.push(full)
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

/** Extracts Shell Rule A candidates (CLI invocation + canonical UUID) without retaining raw shell text. */
function collectShellLinks(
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

function pickBetterClaudeRecord(prev: StoredClaudeRecord, next: StoredClaudeRecord): StoredClaudeRecord {
  if (next.usage.outputTokens > prev.usage.outputTokens) return next
  if (next.usage.outputTokens < prev.usage.outputTokens) return prev
  return next.usage.inputTokens >= prev.usage.inputTokens ? next : prev
}

function claudeSubagentParentUuid(filePath: string): string | null {
  const parentDir = path.dirname(filePath)
  if (path.basename(parentDir) !== 'subagents') return null
  const grandparent = path.basename(path.dirname(parentDir))
  return grandparent ? grandparent : null
}

function parseClaudeFile(
  filePath: string,
  fileKey: string,
  env: string,
  maxValidMs: number,
): {
  records: StoredClaudeRecord[]
  conversation: StoredConversation | null
  shellLinks: StoredShellLink[]
  earliestMs: number | null
} | null {
  const content = readTextOrZst(filePath)
  if (content === null) return null

  const globalKeyed = new Map<string, StoredClaudeRecord>()
  const fileKeyed = new Map<string, StoredClaudeRecord>()
  const unkeyed: StoredClaudeRecord[] = []
  const shellLinks: StoredShellLink[] = []
  const seenShell = new Set<string>()
  const pendingBash = new Map<string, { targetAgent: Agent; startMs: number }>()

  const parentUuid = claudeSubagentParentUuid(filePath)
  const fileStem = path.basename(filePath, '.jsonl')
  let rawSessionId = parentUuid ? `${parentUuid}:${fileStem}` : fileStem
  let cwd = ''
  let branch: string | null = null
  let vendorTitle: string | null = null
  let agentNameTitle: string | null = null
  let lastModel: string | null = null
  let lastEffort: string | null = null
  let createdAtMs: number | null = null
  let updatedAtMs: number | null = null
  let turnsCount = 0
  let lastTurnOpen = false

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj)) continue

    if (!parentUuid && typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
      rawSessionId = obj.sessionId.trim()
    }
    if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) cwd = obj.cwd.trim()
    if (typeof obj.gitBranch === 'string' && obj.gitBranch.trim()) branch = obj.gitBranch.trim()
    if (typeof obj.effort === 'string' && obj.effort.trim()) lastEffort = obj.effort.trim()

    if (obj.type === 'custom-title' && typeof obj.customTitle === 'string') {
      const cleaned = sanitizeTitle(obj.customTitle)
      if (cleaned) vendorTitle = cleaned
    } else if (typeof obj.agentName === 'string' && obj.agentName.trim() && !agentNameTitle) {
      const cleaned = sanitizeTitle(obj.agentName)
      if (cleaned) agentNameTitle = cleaned
    }

    const tsMs = parseTimestampMs(obj.timestamp, maxValidMs)
    if (tsMs !== null) {
      if (createdAtMs === null || tsMs < createdAtMs) createdAtMs = tsMs
      if (updatedAtMs === null || tsMs > updatedAtMs) updatedAtMs = tsMs
    }

    if (obj.type === 'user' && isRecord(obj.message)) {
      const c = obj.message.content
      let hasUserText = false
      let hasToolResult = false
      if (typeof c === 'string' && c.trim()) {
        hasUserText = true
      } else if (Array.isArray(c)) {
        for (const block of c) {
          if (!isRecord(block)) continue
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) hasUserText = true
          if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            hasToolResult = true
            const pending = pendingBash.get(block.tool_use_id)
            if (pending && tsMs !== null) {
              const resText =
                typeof block.content === 'string'
                  ? block.content
                  : Array.isArray(block.content)
                    ? block.content.map((b) => (isRecord(b) && typeof b.text === 'string' ? b.text : '')).join(' ')
                    : ''
              if (resText) {
                collectShellLinks(
                  `${pending.targetAgent} ${resText}`,
                  ownerKey(rawSessionId),
                  pending.startMs,
                  tsMs,
                  shellLinks,
                  seenShell,
                )
              }
              pendingBash.delete(block.tool_use_id)
            }
          }
        }
      }
      if (hasUserText && !hasToolResult) {
        turnsCount += 1
        lastTurnOpen = true
      }
      continue
    }

    if (obj.type === 'assistant' && isRecord(obj.message)) {
      const msg = obj.message
      const model = typeof msg.model === 'string' ? msg.model.trim() : ''
      if (model && model !== '<synthetic>') lastModel = model

      if (Array.isArray(msg.content) && tsMs !== null) {
        const hasTools = msg.content.some((b) => isRecord(b) && b.type === 'tool_use')
        if (!hasTools) lastTurnOpen = false
        for (const block of msg.content) {
          if (!isRecord(block) || block.type !== 'tool_use') continue
          const cmd = isRecord(block.input) && typeof block.input.command === 'string' ? block.input.command : ''
          if (!cmd) continue
          const m = cmd.match(SHELL_CLI_PATTERN)
          if (m) {
            const targetAgent = m[1].toLowerCase() as Agent
            if (typeof block.id === 'string') pendingBash.set(block.id, { targetAgent, startMs: tsMs })
            collectShellLinks(cmd, ownerKey(rawSessionId), tsMs, tsMs, shellLinks, seenShell)
          }
        }
      }

      if (!isRecord(msg.usage) || !model || model === '<synthetic>' || tsMs === null) continue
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
      if (inputTokens === 0 && outputTokens === 0) continue

      const tier: PriceTier | null = /haiku/i.test(model) && inputTokens > HAIKU_HIGH_TIER_TOKENS ? 'high' : null
      const usage: Usage = {
        inputTokens,
        outputTokens,
        cachedInputTokens: cacheRead,
        ...(cw > 0 ? { cacheWriteInputTokens: cw } : {}),
        ...(cw1h > 0 ? { cacheWrite1hInputTokens: cw1h } : {}),
      }
      const slot = Math.floor(tsMs / SLOT_MS)
      const msgId = typeof msg.id === 'string' ? msg.id : ''
      const reqId = typeof obj.requestId === 'string' ? obj.requestId : ''

      if (msgId && reqId) {
        const dedupHash = hash24(`claude:${msgId}\0${reqId}`)
        const rec: StoredClaudeRecord = { dedupHash, slot, tsMs, model, tier, usage }
        const existing = globalKeyed.get(dedupHash)
        globalKeyed.set(dedupHash, existing ? pickBetterClaudeRecord(existing, rec) : rec)
      } else if (msgId) {
        const rec: StoredClaudeRecord = { dedupHash: null, slot, tsMs, model, tier, usage }
        const existing = fileKeyed.get(msgId)
        fileKeyed.set(msgId, existing ? pickBetterClaudeRecord(existing, rec) : rec)
      } else {
        unkeyed.push({ dedupHash: null, slot, tsMs, model, tier, usage })
      }
    }
  }

  const records = [...globalKeyed.values(), ...fileKeyed.values(), ...unkeyed]
  const totalUsage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
  let earliestMs: number | null = null
  for (const r of records) {
    addUsage(totalUsage, r.usage)
    if (earliestMs === null || r.tsMs < earliestMs) earliestMs = r.tsMs
  }

  const selfKey = ownerKey(rawSessionId)
  const conversation: StoredConversation | null =
    createdAtMs !== null && updatedAtMs !== null && (turnsCount > 0 || records.length > 0)
      ? {
          publicId: publicIdOf('claude', env, selfKey),
          fileKey,
          selfKey,
          agent: 'claude',
          env,
          filePath,
          cwd,
          branch,
          vendorTitle: vendorTitle ?? agentNameTitle,
          model: lastModel,
          effort: lastEffort,
          createdAtMs,
          updatedAtMs,
          lastTurnOpen,
          turnsCount: Math.max(turnsCount, records.length > 0 ? 1 : 0),
          usage: totalUsage,
          parentSelfKey: parentUuid ? ownerKey(parentUuid) : null,
          parentVia: parentUuid ? 'subagent' : null,
          forkedFromSelfKey: null,
          archived: false,
          hasSwarm: false,
        }
      : null

  return { records, conversation, shellLinks, earliestMs }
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

function extractCodexSubagentInfo(source: unknown): {
  parentId: string
  title: string | null
  isGuardian: boolean
} {
  let obj: unknown = source
  if (typeof source === 'string' && source.trim().startsWith('{')) {
    try {
      obj = JSON.parse(source)
    } catch {
      return { parentId: '', title: null, isGuardian: false }
    }
  }
  if (!isRecord(obj) || !isRecord(obj.subagent)) return { parentId: '', title: null, isGuardian: false }
  const sub = obj.subagent
  const isGuardian = sub.other === 'guardian'
  if (isRecord(sub.thread_spawn)) {
    const ts = sub.thread_spawn
    const parentId = typeof ts.parent_thread_id === 'string' ? ts.parent_thread_id.trim() : ''
    const nickname = typeof ts.agent_nickname === 'string' ? ts.agent_nickname.trim() : ''
    const role = typeof ts.agent_role === 'string' ? ts.agent_role.trim() : ''
    const title = sanitizeTitle([nickname, role].filter(Boolean).join(' · ')) || null
    return { parentId, title, isGuardian }
  }
  const parentId = typeof sub.parent_thread_id === 'string' ? sub.parent_thread_id.trim() : ''
  return { parentId, title: null, isGuardian }
}

function extractCodexParentId(payload: Record<string, unknown>): {
  parentId: string
  title: string | null
  isGuardian: boolean
} {
  const fromSource = extractCodexSubagentInfo(payload.source)
  if (typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.trim()) {
    return { parentId: payload.parent_thread_id.trim(), title: fromSource.title, isGuardian: fromSource.isGuardian }
  }
  return fromSource
}

function isArchivedCodexPath(filePath: string): boolean {
  return filePath.split(/[\\/]/).includes('archived_sessions')
}

function parseCodexFile(
  filePath: string,
  fileKey: string,
  env: string,
  maxValidMs: number,
): {
  sessionHash: string | null
  forkedFromHash: string | null
  events: StoredCodexEvent[]
  conversation: StoredConversation | null
  shellLinks: StoredShellLink[]
  earliestMs: number | null
} | null {
  const content = readTextOrZst(filePath)
  if (content === null) return null

  const events: StoredCodexEvent[] = []
  const sigCounts = new Map<string, number>()
  const shellLinks: StoredShellLink[] = []
  const seenShell = new Set<string>()
  const pendingShell = new Map<string, { targetAgent: Agent; startMs: number }>()

  let rawSessionId = ''
  let rawParentId = ''
  let rawForkedFromId = ''
  let subagentTitle: string | null = null
  let isGuardian = false
  let cwd = ''
  let branch: string | null = null
  let currentModel = ''
  let effort: string | null = null
  let baseline: CodexCounters | null = null
  let createdAtMs: number | null = null
  let updatedAtMs: number | null = null
  let turnsCount = 0
  let lastTurnOpen = false

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj)) continue
    const payload = isRecord(obj.payload) ? obj.payload : null
    const tsMs = parseTimestampMs(obj.timestamp, maxValidMs)
    if (tsMs !== null) {
      if (createdAtMs === null || tsMs < createdAtMs) createdAtMs = tsMs
      if (updatedAtMs === null || tsMs > updatedAtMs) updatedAtMs = tsMs
    }

    if (obj.type === 'session_meta' && payload) {
      const sid =
        (typeof payload.id === 'string' && payload.id.trim()) ||
        (typeof payload.session_id === 'string' && payload.session_id.trim()) ||
        ''
      if (sid && !rawSessionId) rawSessionId = sid
      const { parentId, title: subTitle, isGuardian: guardian } = extractCodexParentId(payload)
      if (parentId && !rawParentId) rawParentId = parentId
      if (subTitle && !subagentTitle) subagentTitle = subTitle
      if (guardian) isGuardian = true
      const forkId = typeof payload.forked_from_id === 'string' ? payload.forked_from_id.trim() : ''
      if (forkId && !rawForkedFromId) rawForkedFromId = forkId
      if (!cwd && typeof payload.cwd === 'string' && payload.cwd.trim()) cwd = stripWinPrefix(payload.cwd.trim())
      if (!branch && isRecord(payload.git) && typeof payload.git.branch === 'string' && payload.git.branch.trim()) {
        branch = payload.git.branch.trim()
      }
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
      if (typeof payload?.effort === 'string' && payload.effort.trim()) effort = payload.effort.trim()
      if (!cwd && typeof payload?.cwd === 'string' && payload.cwd.trim()) cwd = stripWinPrefix(payload.cwd.trim())
      continue
    }

    if (obj.type === 'response_item' && payload) {
      if (payload.type === 'message') {
        if (payload.role === 'user') {
          turnsCount += 1
          lastTurnOpen = true
        } else if (payload.role === 'assistant') {
          lastTurnOpen = false
        }
      } else if (
        (payload.type === 'function_call' || payload.type === 'custom_tool_call') &&
        tsMs !== null &&
        rawSessionId
      ) {
        const argText =
          typeof payload.arguments === 'string'
            ? payload.arguments
            : typeof payload.input === 'string'
              ? payload.input
              : ''
        const m = argText.match(SHELL_CLI_PATTERN)
        if (m) {
          const targetAgent = m[1].toLowerCase() as Agent
          const callId = typeof payload.call_id === 'string' ? payload.call_id : ''
          if (callId) pendingShell.set(callId, { targetAgent, startMs: tsMs })
          collectShellLinks(argText, ownerKey(rawSessionId), tsMs, tsMs, shellLinks, seenShell)
        }
      } else if (
        (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') &&
        tsMs !== null &&
        rawSessionId
      ) {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : ''
        const pending = callId ? pendingShell.get(callId) : undefined
        if (pending && typeof payload.output === 'string') {
          collectShellLinks(
            `${pending.targetAgent} ${payload.output}`,
            ownerKey(rawSessionId),
            pending.startMs,
            tsMs,
            shellLinks,
            seenShell,
          )
          pendingShell.delete(callId)
        }
      }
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

  const totalUsage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
  let earliestMs: number | null = null
  for (const ev of events) {
    addUsage(totalUsage, ev.usage)
    if (earliestMs === null || ev.tsMs < earliestMs) earliestMs = ev.tsMs
  }

  const effectiveId = rawSessionId || path.basename(filePath).replace(/\.jsonl(?:\.zst)?$/, '')
  const selfKey = ownerKey(effectiveId)
  // Note: forked_from_id is recorded on `forkedFromSelfKey` (NEVER as `parentSelfKey`).
  const parentSelfKey = rawParentId && rawParentId !== rawForkedFromId ? ownerKey(rawParentId) : null

  const conversation: StoredConversation | null =
    createdAtMs !== null && updatedAtMs !== null && (turnsCount > 0 || events.length > 0)
      ? {
          publicId: publicIdOf('codex', env, selfKey),
          fileKey,
          selfKey,
          agent: 'codex',
          env,
          filePath,
          cwd,
          branch,
          vendorTitle: subagentTitle,
          model: currentModel || null,
          effort,
          createdAtMs,
          updatedAtMs,
          lastTurnOpen,
          turnsCount: Math.max(turnsCount, events.length > 0 ? 1 : 0),
          usage: totalUsage,
          parentSelfKey,
          parentVia: parentSelfKey ? 'subagent' : null,
          forkedFromSelfKey: rawForkedFromId ? ownerKey(rawForkedFromId) : null,
          archived: isArchivedCodexPath(filePath) || isGuardian,
          hasSwarm: false,
        }
      : null

  // Lineage union-find links forked threads and same-session archives for cross-file usage dedup.
  const lineageParentId = rawForkedFromId || ''
  return {
    sessionHash: rawSessionId ? hash24(`codex-session:${rawSessionId}`) : null,
    forkedFromHash: lineageParentId ? hash24(`codex-session:${lineageParentId}`) : null,
    events,
    conversation,
    shellLinks,
    earliestMs,
  }
}

function parseAgyTranscriptFile(
  filePath: string,
  fileKey: string,
  env: string,
  maxValidMs: number,
): {
  buckets: UsageBucket[]
  rowsWithoutTokens: number
  earliestMs: number | null
  conversation: StoredConversation | null
  shellLinks: StoredShellLink[]
} | null {
  const content = readTextOrZst(filePath)
  if (content === null) return null

  const convId = path.basename(path.dirname(path.dirname(path.dirname(filePath))))
  const selfKey = ownerKey(convId.toLowerCase())
  const buckets = new Map<string, UsageBucket>()
  const shellLinks: StoredShellLink[] = []
  const seenShell = new Set<string>()
  const totalUsage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }

  let rowsWithoutTokens = 0
  let earliestMs: number | null = null
  let createdAtMs: number | null = null
  let updatedAtMs: number | null = null
  let lastModel: string | null = null
  let turnsCount = 0
  let lastTurnOpen = false

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj) || typeof obj.type !== 'string') continue
    const tsMs = parseTimestampMs(obj.created_at ?? obj.timestamp, maxValidMs)
    if (tsMs !== null) {
      if (createdAtMs === null || tsMs < createdAtMs) createdAtMs = tsMs
      if (updatedAtMs === null || tsMs > updatedAtMs) updatedAtMs = tsMs
    }

    if (obj.type === 'USER_INPUT') {
      turnsCount += 1
      lastTurnOpen = true
      continue
    }

    if ((obj.type === 'GENERIC' || obj.type === 'SYSTEM_MESSAGE') && tsMs !== null && typeof obj.content === 'string') {
      collectShellLinks(obj.content, selfKey, tsMs, tsMs, shellLinks, seenShell)
      continue
    }

    if (obj.type !== 'PLANNER_RESPONSE') continue

    const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
    if (toolCalls.length === 0) lastTurnOpen = false
    if (tsMs !== null) {
      for (const call of toolCalls) {
        if (!isRecord(call) || !isRecord(call.args)) continue
        const cmd =
          typeof call.args.CommandLine === 'string'
            ? call.args.CommandLine
            : typeof call.args.command === 'string'
              ? call.args.command
              : ''
        if (cmd) collectShellLinks(cmd, selfKey, tsMs, tsMs, shellLinks, seenShell)
      }
    }

    const hasAnyTokenField =
      typeof obj.input_tokens === 'number' ||
      typeof obj.output_tokens === 'number' ||
      typeof obj.cache_read_tokens === 'number'
    if (!hasAnyTokenField) {
      rowsWithoutTokens += 1
      continue
    }
    if (tsMs === null) continue

    const uncachedInput = nonNegInt(obj.input_tokens)
    const cacheRead = nonNegInt(obj.cache_read_tokens)
    // Antigravity transcript.jsonl records input_tokens as uncached input separate from cache_read_tokens.
    const inputTokens = uncachedInput + cacheRead
    const outputTokens = nonNegInt(obj.output_tokens)
    if (inputTokens === 0 && outputTokens === 0) continue

    if (earliestMs === null || tsMs < earliestMs) earliestMs = tsMs
    const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : 'unknown'
    if (model !== 'unknown') lastModel = model
    const usage: Usage = { inputTokens, outputTokens, cachedInputTokens: cacheRead }
    addUsage(totalUsage, usage)
    mergeBucket(buckets, Math.floor(tsMs / SLOT_MS), 'agy', model, undefined, env || undefined, usage)
  }

  const swarmDir = path.resolve(path.dirname(filePath), '..', 'swarm')
  const hasSwarm =
    statFile(path.join(swarmDir, 'swarm.json')) !== null ||
    statFile(path.join(swarmDir, 'members.json')) !== null ||
    statFile(path.join(swarmDir, 'board.jsonl')) !== null

  const conversation: StoredConversation | null =
    createdAtMs !== null &&
    updatedAtMs !== null &&
    (turnsCount > 0 || totalUsage.inputTokens > 0 || totalUsage.outputTokens > 0)
      ? {
          publicId: publicIdOf('agy', env, selfKey),
          fileKey,
          selfKey,
          agent: 'agy',
          env,
          filePath,
          cwd: '',
          branch: null,
          vendorTitle: null,
          model: lastModel,
          effort: null,
          createdAtMs,
          updatedAtMs,
          lastTurnOpen,
          turnsCount: Math.max(turnsCount, 1),
          usage: totalUsage,
          parentSelfKey: null,
          parentVia: null,
          forkedFromSelfKey: null,
          archived: false,
          hasSwarm,
        }
      : null

  return { buckets: [...buckets.values()], rowsWithoutTokens, earliestMs, conversation, shellLinks }
}

function parseCodexIndexMeta(filePath: string, env: string): StoredMetaTitle[] | null {
  const content = readTextOrZst(filePath)
  if (content === null) return null
  const byKey = new Map<string, string>()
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
    if (rawId && title) byKey.set(ownerKey(rawId), title)
  }
  return [...byKey.entries()].map(([selfKey, title]) => ({
    selfKey,
    agent: 'codex',
    env,
    title,
    cwd: null,
    parentSelfKey: null,
  }))
}

const CODEX_STATE_ALLOWLIST = [
  'id',
  'title',
  'name',
  'cwd',
  'archived',
  'source',
  'thread_source',
  'agent_nickname',
  'agent_role',
] as const

/** Copies Codex state*.sqlite (+ optional -wal) read-only to harvest non-prompt thread titles, cwd, lineage, and archive flags. */
function parseCodexStateDb(
  dbPath: string,
  env: string,
  rootLabel: string,
  warnings: string[],
): StoredMetaTitle[] | null {
  let tmpDir: string | null = null
  let db: DatabaseSync | null = null
  try {
    const dbStat = statFile(dbPath)
    const walStat = statFile(`${dbPath}-wal`)
    if (!dbStat || dbStat.size + (walStat?.size ?? 0) > MAX_SQLITE_COPY_BYTES) {
      warnings.push(`Skipped oversized Codex state DB (${rootLabel}).`)
      return null
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelit-logs-codex-db-'))
    const copyDb = path.join(tmpDir, 'state.sqlite')
    fs.copyFileSync(dbPath, copyDb)
    if (walStat) fs.copyFileSync(`${dbPath}-wal`, `${copyDb}-wal`)

    db = new DatabaseSync(copyDb, { readOnly: true })
    const tableInfo = db.prepare('PRAGMA table_info(threads)').all() as Array<Record<string, unknown>>
    const available = new Set(tableInfo.map((col) => (typeof col.name === 'string' ? col.name : '')).filter(Boolean))
    if (!available.has('id')) return null
    const selectCols = CODEX_STATE_ALLOWLIST.filter((col) => available.has(col))
    const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM threads`).all() as Array<Record<string, unknown>>
    const out: StoredMetaTitle[] = []
    for (const row of rows) {
      const rawId = typeof row.id === 'string' ? row.id.trim() : ''
      if (!rawId) continue
      const name = typeof row.name === 'string' ? sanitizeTitle(row.name) : ''
      const rowTitle = typeof row.title === 'string' ? sanitizeTitle(row.title) : ''
      const nick = typeof row.agent_nickname === 'string' ? row.agent_nickname.trim() : ''
      const role = typeof row.agent_role === 'string' ? row.agent_role.trim() : ''
      const roleTitle = sanitizeTitle([nick, role].filter(Boolean).join(' · '))
      const title = name || rowTitle || roleTitle || null
      const cwd = typeof row.cwd === 'string' && row.cwd.trim() ? stripWinPrefix(row.cwd.trim()) : null
      const subInfo = extractCodexSubagentInfo(row.source)
      const archived = row.archived === 1 || row.archived === true
      const isInternal = row.thread_source === 'guardian_review' || subInfo.isGuardian
      out.push({
        selfKey: ownerKey(rawId),
        agent: 'codex',
        env,
        title: title ?? subInfo.title,
        cwd,
        parentSelfKey: subInfo.parentId ? ownerKey(subInfo.parentId) : null,
        archived,
        isInternal,
      })
    }
    return out
  } catch (err) {
    warnings.push(`Skipped Codex state DB (${rootLabel}): ${err instanceof Error ? err.message : String(err)}`)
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

function findNewestCodexStateDb(rootDir: string): string | null {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return null
  }
  let bestPath: string | null = null
  let bestMtime = -1
  for (const entry of entries) {
    if (!entry.isFile() || !/^state.*\.sqlite$/i.test(entry.name)) continue
    const full = path.join(rootDir, entry.name)
    const fp = statSqliteDb(full)
    if (fp && fp.mtimeMs > bestMtime) {
      bestMtime = fp.mtimeMs
      bestPath = full
    }
  }
  return bestPath
}

function parseAgyAnnotations(annDir: string, env: string): { fp: FileFingerprint; items: StoredMetaTitle[] } | null {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(annDir, { withFileTypes: true })
  } catch {
    return null
  }
  const files: Array<{ name: string; full: string; fp: FileFingerprint }> = []
  let maxMtime = 0
  let aggSize = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.pbtxt')) continue
    const full = path.join(annDir, entry.name)
    const fp = statFile(full)
    if (!fp) continue
    files.push({ name: entry.name, full, fp })
    if (fp.mtimeMs > maxMtime) maxMtime = fp.mtimeMs
    aggSize += fp.size + 1
  }
  if (files.length === 0) return null
  return {
    fp: { mtimeMs: maxMtime, size: aggSize },
    items: files.flatMap(({ name, full }) => {
      const text = readTextOrZst(full)
      if (!text) return []
      const convId = name.slice(0, -'.pbtxt'.length).trim()
      if (!convId) return []
      const archived = PBTXT_ARCHIVED.test(text)
      const titleMatch = text.match(PBTXT_TITLE)
      const unescaped = titleMatch ? titleMatch[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : ''
      const title = unescaped ? sanitizeTitle(unescaped) : null
      if (!archived && !title) return []
      return [
        {
          selfKey: ownerKey(convId.toLowerCase()),
          agent: 'agy' as const,
          env,
          title,
          cwd: null,
          parentSelfKey: null,
          archived,
        },
      ]
    }),
  }
}

function scanAgyChildrenMeta(
  brainDir: string,
): { fp: FileFingerprint; files: Array<{ parentId: string; kind: 'swarm' | 'subagent'; filePath: string }> } | null {
  let convDirs: fs.Dirent[]
  try {
    convDirs = fs.readdirSync(brainDir, { withFileTypes: true })
  } catch {
    return null
  }
  const files: Array<{ parentId: string; kind: 'swarm' | 'subagent'; filePath: string }> = []
  let maxMtime = 0
  let aggSize = 0
  for (const dir of convDirs) {
    if (!dir.isDirectory()) continue
    const sysDir = path.join(brainDir, dir.name, '.system_generated')
    const membersPath = path.join(sysDir, 'swarm', 'members.json')
    const membersFp = statFile(membersPath)
    if (membersFp) {
      files.push({ parentId: dir.name, kind: 'swarm', filePath: membersPath })
      if (membersFp.mtimeMs > maxMtime) maxMtime = membersFp.mtimeMs
      aggSize += membersFp.size + 1
    }
    const subDir = path.join(sysDir, 'subagents')
    try {
      for (const entry of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        const full = path.join(subDir, entry.name)
        const fp = statFile(full)
        if (!fp) continue
        files.push({ parentId: dir.name, kind: 'subagent', filePath: full })
        if (fp.mtimeMs > maxMtime) maxMtime = fp.mtimeMs
        aggSize += fp.size + 1
      }
    } catch {
      // No subagents directory for this conversation.
    }
  }
  if (files.length === 0) return null
  return { fp: { mtimeMs: maxMtime, size: aggSize }, files }
}

function parseAgyChildrenFiles(
  files: Array<{ parentId: string; kind: 'swarm' | 'subagent'; filePath: string }>,
  env: string,
): StoredMetaTitle[] {
  const byKey = new Map<string, StoredMetaTitle>()
  for (const item of files) {
    const text = readTextOrZst(item.filePath)
    if (!text) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    const parentSelfKey = ownerKey(item.parentId.toLowerCase())

    if (item.kind === 'swarm') {
      const membersRaw = isRecord(parsed.members) ? parsed.members : null
      if (!membersRaw) continue
      for (const [memberName, info] of Object.entries(membersRaw)) {
        if (!isRecord(info)) continue
        const convId = typeof info.conversation_id === 'string' ? info.conversation_id.trim() : ''
        if (!convId || convId.toLowerCase() === item.parentId.toLowerCase()) continue
        const selfKey = ownerKey(convId.toLowerCase())
        const title = sanitizeTitle(memberName) || null
        byKey.set(selfKey, { selfKey, agent: 'agy', env, title, cwd: null, parentSelfKey })
      }
    } else {
      const convId = typeof parsed.conversationId === 'string' ? parsed.conversationId.trim() : ''
      if (!convId || convId.toLowerCase() === item.parentId.toLowerCase()) continue
      const selfKey = ownerKey(convId.toLowerCase())
      const role =
        isRecord(parsed.subagentDescriptor) && typeof parsed.subagentDescriptor.role === 'string'
          ? sanitizeTitle(parsed.subagentDescriptor.role)
          : ''
      const prev = byKey.get(selfKey)
      byKey.set(selfKey, {
        selfKey,
        agent: 'agy',
        env,
        title: prev?.title ?? (role || null),
        cwd: null,
        parentSelfKey,
      })
    }
  }
  return [...byKey.values()]
}

/** Copies vendor SQLite DB (+ optional -wal) to private temp dir and reads only title, agent_name, workspace_uris, parent IDs, and archive flags (zero preview). */
function parseAgyMetaDb(dbPath: string, env: string, rootLabel: string, warnings: string[]): StoredMetaTitle[] | null {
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
    if (walStat) fs.copyFileSync(`${dbPath}-wal`, `${copyDb}-wal`)

    db = new DatabaseSync(copyDb, { readOnly: true })
    const byKey = new Map<string, StoredMetaTitle>()
    let rows: Array<Record<string, unknown>>
    try {
      rows = db
        .prepare(
          'SELECT conversation_id, title, agent_name, workspace_uris, parent_conversation_id FROM conversation_summaries',
        )
        .all() as Array<Record<string, unknown>>
    } catch {
      rows = db
        .prepare('SELECT conversation_id, title, workspace_uris, parent_conversation_id FROM conversation_summaries')
        .all() as Array<Record<string, unknown>>
    }
    for (const row of rows) {
      const rawId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
      if (!rawId) continue
      const selfKey = ownerKey(rawId.toLowerCase())
      const title =
        (typeof row.title === 'string' ? sanitizeTitle(row.title) : '') ||
        (typeof row.agent_name === 'string' ? sanitizeTitle(row.agent_name) : '')
      const cwd = decodeWorkspaceUri(row.workspace_uris)
      const parentRaw = typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : ''
      byKey.set(selfKey, {
        selfKey,
        agent: 'agy',
        env,
        title: title || null,
        cwd: cwd || null,
        parentSelfKey: parentRaw ? ownerKey(parentRaw.toLowerCase()) : null,
      })
    }

    // Also inspect conversation_parents(conversation_id, parent_id) when present.
    try {
      const parentRows = db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all() as Array<
        Record<string, unknown>
      >
      for (const row of parentRows) {
        const rawId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
        const parentRaw = typeof row.parent_id === 'string' ? row.parent_id.trim() : ''
        if (!rawId || !parentRaw) continue
        const selfKey = ownerKey(rawId.toLowerCase())
        const parentSelfKey = ownerKey(parentRaw.toLowerCase())
        const existing = byKey.get(selfKey)
        if (existing) {
          if (!existing.parentSelfKey) existing.parentSelfKey = parentSelfKey
        } else {
          byKey.set(selfKey, { selfKey, agent: 'agy', env, title: null, cwd: null, parentSelfKey })
        }
      }
    } catch {
      // Older Antigravity DBs may not have a conversation_parents table.
    }

    // Also inspect conversations_fts archived flag when present.
    try {
      const archRows = db
        .prepare('SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1')
        .all() as Array<Record<string, unknown>>
      for (const row of archRows) {
        const rawId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
        if (!rawId) continue
        const selfKey = ownerKey(rawId.toLowerCase())
        const existing = byKey.get(selfKey)
        if (existing) existing.archived = true
        else
          byKey.set(selfKey, {
            selfKey,
            agent: 'agy',
            env,
            title: null,
            cwd: null,
            parentSelfKey: null,
            archived: true,
          })
      }
    } catch {
      // FTS table may be absent in lightweight fixtures or older builds.
    }

    return [...byKey.values()]
  } catch (err) {
    warnings.push(`Skipped Antigravity metadata DB (${rootLabel}): ${err instanceof Error ? err.message : String(err)}`)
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

function buildLineageFinder(
  entries: Array<{ fileKey: string; sessionHash: string | null; forkedFromHash: string | null }>,
): (entry: { fileKey: string; sessionHash: string | null }) => string {
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    let cur = x
    while (parent.has(cur) && parent.get(cur) !== cur) cur = parent.get(cur) as string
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

function pickBetterCodexEvent(prev: StoredCodexEvent, next: StoredCodexEvent): StoredCodexEvent {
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
  return { ...chosen, tsMs: earliestTs, slot: Math.floor(earliestTs / SLOT_MS), model }
}

function collectCodexFiles(root: DiscoveredRoot): string[] {
  const suffixes = ['.jsonl', '.jsonl.zst'] as const
  return [
    ...listFilesRecursive(path.join(root.dir, 'sessions'), suffixes),
    ...listFilesRecursive(path.join(root.dir, 'archived_sessions'), suffixes),
  ]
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

function resolveEffectiveCatalogPath(options: ScanOptions): string | null {
  if (options.catalogPath === null) return null
  if (typeof options.catalogPath === 'string') return options.catalogPath
  if (options.roots) return process.env.SIDELIT_WEB_LOCAL_LOGS_CACHE?.trim() || null
  return resolveCatalogPath()
}

function ensureCoverage(map: Partial<Record<Agent, AgentCoverage>>, agent: Agent): AgentCoverage {
  let cov = map[agent]
  if (!cov) {
    cov = { filesSeen: 0, filesRead: 0, filesSkipped: 0 }
    map[agent] = cov
  }
  return cov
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

/** Runs one unified time-budgeted scan into SQLite catalog-v1.sqlite, returning usage buckets and capped native sessions. */
export function scanLocalLogs(options: ScanOptions = {}): LocalLogsSnapshot {
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS
  const nowMs = Date.now()
  const maxValidMs = nowMs + FUTURE_SLACK_MS
  const warnings: string[] = []
  const coverage: Partial<Record<Agent, AgentCoverage>> = {}
  const roots = resolveRoots(options)
  const catalogPath = resolveEffectiveCatalogPath(options)

  const db = openCatalogDb(catalogPath)
  try {
    const existingFiles = db.loadFiles()
    const seenKeys = new Set<string>()
    const workItems: WorkItem[] = []

    const addWork = (agent: Agent, filePath: string, env = ''): void => {
      const fp = statFile(filePath)
      if (!fp) return
      const fileKey = hash24(`${agent}\0${env}\0${filePath}`)
      seenKeys.add(fileKey)
      ensureCoverage(coverage, agent).filesSeen += 1
      workItems.push({ agent, filePath, fileKey, env, fp })
    }

    for (const root of roots.claude) {
      for (const file of listFilesRecursive(path.join(root.dir, 'projects'), ['.jsonl'])) {
        addWork('claude', file, root.env ?? '')
      }
    }
    for (const root of roots.codex) {
      for (const file of collectCodexFiles(root)) {
        addWork('codex', file, root.env ?? '')
      }
    }
    for (const root of roots.agy) {
      for (const file of listAgyTranscripts(root.dir)) {
        addWork('agy', file, root.env ?? '')
      }
    }

    workItems.sort((a, b) => b.fp.mtimeMs - a.fp.mtimeMs)

    let partial = false
    let newlyParsed = 0
    let inTx = false
    const ensureTx = (): void => {
      if (!inTx) {
        db.begin()
        inTx = true
      }
    }
    const flushTx = (): void => {
      if (inTx) {
        db.commit()
        inTx = false
      }
    }

    // 1. Parse uncached/changed conversation log files newest-first under budgetMs.
    for (const item of workItems) {
      const cov = ensureCoverage(coverage, item.agent)
      const cached = existingFiles.get(item.fileKey)
      if (sameFile(cached, item.fp)) {
        cov.filesRead += 1
        continue
      }
      if (Date.now() - nowMs >= budgetMs) {
        partial = true
        cov.filesRemaining = (cov.filesRemaining ?? 0) + 1
        continue
      }

      if (item.agent === 'claude') {
        const parsed = parseClaudeFile(item.filePath, item.fileKey, item.env, maxValidMs)
        if (!parsed) {
          cov.filesSkipped += 1
          continue
        }
        ensureTx()
        const fileRow: FileRow = {
          fileKey: item.fileKey,
          agent: 'claude',
          env: item.env,
          filePath: item.filePath,
          mtimeMs: item.fp.mtimeMs,
          size: item.fp.size,
          parserVer: CATALOG_PARSER_VERSION,
          rowsWithoutTokens: 0,
          earliestMs: parsed.earliestMs,
          sessionHash: null,
          forkedFromHash: null,
        }
        db.saveClaudeFile(fileRow, parsed.records, parsed.conversation, parsed.shellLinks)
        existingFiles.set(item.fileKey, fileRow)
      } else if (item.agent === 'codex') {
        const parsed = parseCodexFile(item.filePath, item.fileKey, item.env, maxValidMs)
        if (!parsed) {
          cov.filesSkipped += 1
          continue
        }
        ensureTx()
        const fileRow: FileRow = {
          fileKey: item.fileKey,
          agent: 'codex',
          env: item.env,
          filePath: item.filePath,
          mtimeMs: item.fp.mtimeMs,
          size: item.fp.size,
          parserVer: CATALOG_PARSER_VERSION,
          rowsWithoutTokens: 0,
          earliestMs: parsed.earliestMs,
          sessionHash: parsed.sessionHash,
          forkedFromHash: parsed.forkedFromHash,
        }
        db.saveCodexFile(fileRow, parsed.events, parsed.conversation, parsed.shellLinks)
        existingFiles.set(item.fileKey, fileRow)
      } else {
        const parsed = parseAgyTranscriptFile(item.filePath, item.fileKey, item.env, maxValidMs)
        if (!parsed) {
          cov.filesSkipped += 1
          continue
        }
        ensureTx()
        const fileRow: FileRow = {
          fileKey: item.fileKey,
          agent: 'agy',
          env: item.env,
          filePath: item.filePath,
          mtimeMs: item.fp.mtimeMs,
          size: item.fp.size,
          parserVer: CATALOG_PARSER_VERSION,
          rowsWithoutTokens: parsed.rowsWithoutTokens,
          earliestMs: parsed.earliestMs,
          sessionHash: null,
          forkedFromHash: null,
        }
        db.saveAgyFile(fileRow, parsed.buckets, parsed.conversation, parsed.shellLinks)
        existingFiles.set(item.fileKey, fileRow)
      }

      cov.filesRead += 1
      newlyParsed += 1
      if (newlyParsed % CHECKPOINT_EVERY === 0) flushTx()
    }

    // 2. Refresh lightweight vendor metadata stores (Codex state*.sqlite & session_index.jsonl; Antigravity summaries DB, annotations, swarm/subagents).
    for (const root of roots.codex) {
      const env = root.env ?? ''
      const stateDbPath = findNewestCodexStateDb(root.dir)
      if (stateDbPath) {
        const fp = statSqliteDb(stateDbPath)
        if (fp) {
          const fileKey = hash24(`codex-state\0${env}\0${stateDbPath}`)
          seenKeys.add(fileKey)
          if (!sameFile(existingFiles.get(fileKey), fp)) {
            const label = env ? `${env}/${path.basename(root.dir)}` : path.basename(root.dir)
            const items = parseCodexStateDb(stateDbPath, env, label, warnings)
            if (items) {
              ensureTx()
              const fileRow: FileRow = {
                fileKey,
                agent: 'codex',
                env,
                filePath: stateDbPath,
                mtimeMs: fp.mtimeMs,
                size: fp.size,
                parserVer: CATALOG_PARSER_VERSION,
                rowsWithoutTokens: 0,
                earliestMs: null,
                sessionHash: null,
                forkedFromHash: null,
              }
              db.saveMetaTitlesFile(fileRow, items)
              existingFiles.set(fileKey, fileRow)
            }
          }
        }
      }

      const indexFile = path.join(root.dir, 'session_index.jsonl')
      const fp = statFile(indexFile)
      if (!fp) continue
      const fileKey = hash24(`codex-meta\0${env}\0${indexFile}`)
      seenKeys.add(fileKey)
      if (sameFile(existingFiles.get(fileKey), fp)) continue
      const items = parseCodexIndexMeta(indexFile, env)
      if (!items) {
        warnings.push(`Skipped unreadable Codex session index (${path.basename(root.dir)}).`)
        continue
      }
      ensureTx()
      const fileRow: FileRow = {
        fileKey,
        agent: 'codex',
        env,
        filePath: indexFile,
        mtimeMs: fp.mtimeMs,
        size: fp.size,
        parserVer: CATALOG_PARSER_VERSION,
        rowsWithoutTokens: 0,
        earliestMs: null,
        sessionHash: null,
        forkedFromHash: null,
      }
      db.saveMetaTitlesFile(fileRow, items)
      existingFiles.set(fileKey, fileRow)
    }

    for (const root of roots.agy) {
      const env = root.env ?? ''
      const dbPath = path.join(root.dir, 'conversation_summaries.db')
      const fp = statSqliteDb(dbPath)
      if (fp) {
        const fileKey = hash24(`agy-meta\0${env}\0${dbPath}`)
        seenKeys.add(fileKey)
        if (!sameFile(existingFiles.get(fileKey), fp)) {
          const label = env ? `${env}/${path.basename(root.dir)}` : path.basename(root.dir)
          const items = parseAgyMetaDb(dbPath, env, label, warnings)
          if (items) {
            ensureTx()
            const fileRow: FileRow = {
              fileKey,
              agent: 'agy',
              env,
              filePath: dbPath,
              mtimeMs: fp.mtimeMs,
              size: fp.size,
              parserVer: CATALOG_PARSER_VERSION,
              rowsWithoutTokens: 0,
              earliestMs: null,
              sessionHash: null,
              forkedFromHash: null,
            }
            db.saveMetaTitlesFile(fileRow, items)
            existingFiles.set(fileKey, fileRow)
          }
        }
      }

      const annDir = path.join(root.dir, 'annotations')
      const annScan = parseAgyAnnotations(annDir, env)
      if (annScan) {
        const fileKey = hash24(`agy-annotations\0${env}\0${annDir}`)
        seenKeys.add(fileKey)
        if (!sameFile(existingFiles.get(fileKey), annScan.fp)) {
          ensureTx()
          const fileRow: FileRow = {
            fileKey,
            agent: 'agy',
            env,
            filePath: annDir,
            mtimeMs: annScan.fp.mtimeMs,
            size: annScan.fp.size,
            parserVer: CATALOG_PARSER_VERSION,
            rowsWithoutTokens: 0,
            earliestMs: null,
            sessionHash: null,
            forkedFromHash: null,
          }
          db.saveMetaTitlesFile(fileRow, annScan.items)
          existingFiles.set(fileKey, fileRow)
        }
      }

      const brainDir = path.join(root.dir, 'brain')
      const childScan = scanAgyChildrenMeta(brainDir)
      if (childScan) {
        const fileKey = hash24(`agy-children\0${env}\0${brainDir}`)
        seenKeys.add(fileKey)
        if (!sameFile(existingFiles.get(fileKey), childScan.fp)) {
          const items = parseAgyChildrenFiles(childScan.files, env)
          ensureTx()
          const fileRow: FileRow = {
            fileKey,
            agent: 'agy',
            env,
            filePath: brainDir,
            mtimeMs: childScan.fp.mtimeMs,
            size: childScan.fp.size,
            parserVer: CATALOG_PARSER_VERSION,
            rowsWithoutTokens: 0,
            earliestMs: null,
            sessionHash: null,
            forkedFromHash: null,
          }
          db.saveMetaTitlesFile(fileRow, items)
          existingFiles.set(fileKey, fileRow)
        }
      }
    }

    if (!partial) {
      ensureTx()
      db.pruneMissingFiles(seenKeys)
    }
    flushTx()

    // 3. Aggregate deduplicated usage buckets and coverage from SQLite for active seen files.
    const mergedBuckets = new Map<string, UsageBucket>()
    const earliestByAgent: Partial<Record<Agent, number>> = {}
    const recordEarliest = (agent: Agent, tsMs: number): void => {
      const prev = earliestByAgent[agent]
      if (prev === undefined || tsMs < prev) earliestByAgent[agent] = tsMs
    }

    for (const fk of seenKeys) {
      const row = existingFiles.get(fk)
      if (!row) continue
      if (row.agent === 'agy' && row.rowsWithoutTokens > 0) {
        const cov = ensureCoverage(coverage, 'agy')
        cov.rowsWithoutTokens = (cov.rowsWithoutTokens ?? 0) + row.rowsWithoutTokens
      }
      if (row.earliestMs !== null) recordEarliest(row.agent, row.earliestMs)
    }

    // Claude global dedup across all active Claude files.
    const claudeDedup = new Map<string, { record: StoredClaudeRecord; env: string }>()
    const claudeUnkeyed: Array<{ record: StoredClaudeRecord; env: string }> = []
    for (const { record, env } of db.readClaudeRecords(seenKeys)) {
      recordEarliest('claude', record.tsMs)
      if (record.dedupHash) {
        const existing = claudeDedup.get(record.dedupHash)
        if (!existing) claudeDedup.set(record.dedupHash, { record, env })
        else {
          const better = pickBetterClaudeRecord(existing.record, record)
          claudeDedup.set(record.dedupHash, { record: better, env: better === existing.record ? existing.env : env })
        }
      } else {
        claudeUnkeyed.push({ record, env })
      }
    }
    for (const { record, env } of [...claudeDedup.values(), ...claudeUnkeyed]) {
      mergeBucket(
        mergedBuckets,
        record.slot,
        'claude',
        record.model,
        record.tier ?? undefined,
        env || undefined,
        record.usage,
      )
    }

    // Codex lineage-dedup across all active Codex files.
    const codexEventsByFile = db.readCodexEvents(seenKeys)
    const codexFileMeta = [...codexEventsByFile.keys()].map((fk) => {
      const row = existingFiles.get(fk)
      return {
        fileKey: fk,
        env: row?.env ?? '',
        sessionHash: row?.sessionHash ?? null,
        forkedFromHash: row?.forkedFromHash ?? null,
      }
    })
    const lineageOf = buildLineageFinder(codexFileMeta)
    const codexDedup = new Map<string, { event: StoredCodexEvent; env: string }>()
    for (const meta of codexFileMeta) {
      const lineage = lineageOf(meta)
      for (const ev of codexEventsByFile.get(meta.fileKey) ?? []) {
        const key = `${lineage}\0${meta.env}\0${ev.eventSig}`
        const existing = codexDedup.get(key)
        if (!existing) codexDedup.set(key, { event: ev, env: meta.env })
        else codexDedup.set(key, { event: pickBetterCodexEvent(existing.event, ev), env: existing.env || meta.env })
      }
    }
    for (const { event, env } of codexDedup.values()) {
      recordEarliest('codex', event.tsMs)
      mergeBucket(mergedBuckets, event.slot, 'codex', event.model, undefined, env || undefined, event.usage)
    }

    // Antigravity buckets.
    for (const b of db.readAgyBuckets(seenKeys)) {
      mergeBucket(mergedBuckets, b.slot, 'agy', b.model, undefined, b.env, b.usage, b.requests)
    }

    for (const agent of ['claude', 'codex', 'agy'] as const) {
      const cov = coverage[agent]
      const earliest = earliestByAgent[agent]
      if (cov && earliest !== undefined) cov.earliestTs = new Date(earliest).toISOString()
    }

    // 4. Build capped native sessions list with overlaid vendor metadata + proven Shell Rule A links.
    const metaOverlay = new Map<string, StoredMetaTitle>()
    for (const m of db.readMetaTitles(seenKeys)) {
      const key = `${m.agent}\0${m.env}\0${m.selfKey}`
      const prev = metaOverlay.get(key)
      metaOverlay.set(key, {
        selfKey: m.selfKey,
        agent: m.agent,
        env: m.env,
        title: m.title ?? prev?.title ?? null,
        cwd: m.cwd ?? prev?.cwd ?? null,
        parentSelfKey: m.parentSelfKey ?? prev?.parentSelfKey ?? null,
        archived: Boolean(m.archived || prev?.archived),
        isInternal: Boolean(m.isInternal || prev?.isInternal),
      })
    }

    const allShellLinks = db.readShellLinks(seenKeys)
    const shellLinksByTarget = new Map<string, StoredShellLink[]>()
    for (const link of allShellLinks) {
      const key = `${link.targetAgent}\0${link.targetSelfKey}`
      const list = shellLinksByTarget.get(key)
      if (list) list.push(link)
      else shellLinksByTarget.set(key, [link])
    }

    const allConvs = db.readConversations(seenKeys)
    const archivedSelfKeys = new Set<string>()
    const parentBySelfKey = new Map<string, string>()

    for (const meta of metaOverlay.values()) {
      if (meta.archived || meta.isInternal) archivedSelfKeys.add(meta.selfKey)
      if (meta.parentSelfKey && !parentBySelfKey.has(meta.selfKey)) {
        parentBySelfKey.set(meta.selfKey, meta.parentSelfKey)
      }
    }
    for (const conv of allConvs) {
      if (conv.archived) archivedSelfKeys.add(conv.selfKey)
      if (conv.parentSelfKey) {
        parentBySelfKey.set(conv.selfKey, conv.parentSelfKey)
      } else if (!parentBySelfKey.has(conv.selfKey)) {
        const candidates = shellLinksByTarget.get(`${conv.agent}\0${conv.selfKey}`)
        const match = candidates?.find(
          (link) =>
            conv.createdAtMs >= link.toolStartMs - SHELL_LINK_WINDOW_MS &&
            conv.createdAtMs <= link.toolEndMs + SHELL_LINK_WINDOW_MS,
        )
        if (match) parentBySelfKey.set(conv.selfKey, match.parentSelfKey)
      }
    }

    let changed = true
    while (changed) {
      changed = false
      for (const [childKey, parentKey] of parentBySelfKey) {
        if (archivedSelfKeys.has(parentKey) && !archivedSelfKeys.has(childKey)) {
          archivedSelfKeys.add(childKey)
          changed = true
        }
      }
    }

    const enriched: ListedNativeSession[] = []
    for (const conv of allConvs) {
      const meta = metaOverlay.get(`${conv.agent}\0${conv.env}\0${conv.selfKey}`)
      let parentSelfKey = conv.parentSelfKey ?? meta?.parentSelfKey ?? null
      let parentVia: 'subagent' | 'shell' | null = parentSelfKey ? (conv.parentVia ?? 'subagent') : null

      if (!parentSelfKey) {
        const candidates = shellLinksByTarget.get(`${conv.agent}\0${conv.selfKey}`)
        if (candidates) {
          const match = candidates.find(
            (link) =>
              conv.createdAtMs >= link.toolStartMs - SHELL_LINK_WINDOW_MS &&
              conv.createdAtMs <= link.toolEndMs + SHELL_LINK_WINDOW_MS,
          )
          if (match) {
            parentSelfKey = match.parentSelfKey
            parentVia = 'shell'
          }
        }
      }

      // Exclude archived/internal sessions and their descendants from ListedNativeSession (Usage buckets remain untouched).
      if (
        conv.archived ||
        meta?.archived ||
        meta?.isInternal ||
        archivedSelfKeys.has(conv.selfKey) ||
        (parentSelfKey !== null && archivedSelfKeys.has(parentSelfKey))
      ) {
        archivedSelfKeys.add(conv.selfKey)
        continue
      }

      const title = conv.vendorTitle || meta?.title || undefined
      const cwd = stripWinPrefix(conv.cwd || meta?.cwd || '')
      const headlessRoot =
        !parentSelfKey &&
        conv.agent === 'agy' &&
        conv.filePath.split(/[\\/]/).some((seg) => seg === 'antigravity-cli' || seg === 'antigravity-acp')
      const isLive = conv.lastTurnOpen && nowMs - conv.updatedAtMs < LIVE_WINDOW_MS
      const hasUsage = conv.usage.inputTokens > 0 || conv.usage.outputTokens > 0
      enriched.push({
        id: conv.publicId,
        selfKey: conv.selfKey,
        agent: conv.agent,
        ...(conv.env ? { env: conv.env } : {}),
        cwd,
        ...(conv.branch ? { branch: conv.branch } : {}),
        ...(title ? { title } : {}),
        ...(conv.model ? { model: conv.model } : {}),
        ...(conv.effort ? { effort: conv.effort } : {}),
        status: isLive ? 'running' : 'idle',
        createdAt: new Date(conv.createdAtMs).toISOString(),
        updatedAt: new Date(conv.updatedAtMs).toISOString(),
        turnsCount: conv.turnsCount,
        ...(hasUsage ? { usage: conv.usage } : {}),
        ...(parentSelfKey && parentVia ? { parent: { selfKey: parentSelfKey, via: parentVia } } : {}),
        ...(conv.forkedFromSelfKey ? { forkedFrom: conv.forkedFromSelfKey } : {}),
        ...(conv.hasSwarm ? { hasSwarm: true } : {}),
        ...(conv.lastTurnOpen ? { openTurn: true } : {}),
        ...(headlessRoot ? { headlessRoot: true } : {}),
        nativeEnded: !isLive,
      })
    }

    // Cap newest top-level roots per agent and expand downward to their descendants (dropping orphan subagents).
    const selected = selectCappedWithClosure(enriched, MAX_TOP_SESSIONS_PER_AGENT)
    const uniqueWarnings = [...new Set(warnings)]

    return {
      version: LOCAL_LOGS_PROTOCOL_VERSION,
      scannedAt: new Date(nowMs).toISOString(),
      partial,
      buckets: sortBuckets([...mergedBuckets.values()]),
      sessions: selected,
      coverage,
      archivedSelfKeys: [...archivedSelfKeys].sort(),
      shellLinks: allShellLinks,
      ...(uniqueWarnings.length > 0 ? { warnings: uniqueWarnings } : {}),
    }
  } finally {
    db.close()
  }
}

function selectCappedWithClosure(sessions: ListedNativeSession[], limitPerAgent: number): ListedNativeSession[] {
  const childrenByParent = new Map<string, ListedNativeSession[]>()
  const topLevel: ListedNativeSession[] = []
  for (const s of sessions) {
    if (s.parent?.selfKey) {
      const ch = childrenByParent.get(s.parent.selfKey)
      if (ch) ch.push(s)
      else childrenByParent.set(s.parent.selfKey, [s])
    } else {
      topLevel.push(s)
    }
  }

  topLevel.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const kept = new Map<string, ListedNativeSession>()
  const queue: ListedNativeSession[] = []
  const countByAgent: Record<Agent, number> = { claude: 0, codex: 0, agy: 0 }
  for (const s of topLevel) {
    if (countByAgent[s.agent] >= limitPerAgent) continue
    countByAgent[s.agent] += 1
    kept.set(s.id, s)
    queue.push(s)
  }

  while (queue.length > 0) {
    const cur = queue.pop()
    if (!cur) break
    for (const child of childrenByParent.get(cur.selfKey) ?? []) {
      if (!kept.has(child.id)) {
        kept.set(child.id, child)
        queue.push(child)
      }
    }
  }

  return [...kept.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}
