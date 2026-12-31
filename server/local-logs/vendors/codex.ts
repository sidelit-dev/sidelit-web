// Codex log discovery, catalog parsing, lineage dedup, state/index metadata reading, and lazy transcript decoding.
import fs from 'node:fs'
import path from 'node:path'
import type { Agent, SessionEvent, Usage } from '../../../shared/contract.ts'
import type { NativeTranscript } from '../../../shared/local-logs.ts'
import type { StoredCodexEvent, StoredConversation, StoredMetaTitle, StoredShellLink } from '../catalog-db.ts'
import {
  addUsage,
  boundText,
  buildDetailFromEvents,
  collectShellLinks,
  createCodexUsageMeter,
  hash24,
  isoOf,
  isRecord,
  LIVE_WINDOW_MS,
  listFilesRecursive,
  MAX_EVENTS,
  ownerKey,
  parseTimestampMs,
  publicIdOf,
  readTextOrZst,
  SHELL_CLI_PATTERN,
  SLOT_MS,
  sanitizeTitle,
  statSqliteDb,
  stripWinPrefix,
  summarizeArgs,
  withSqliteCopy,
} from '../decode.ts'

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

export function listCodexFiles(rootDir: string): string[] {
  const suffixes = ['.jsonl', '.jsonl.zst'] as const
  return [
    ...listFilesRecursive(path.join(rootDir, 'sessions'), suffixes),
    ...listFilesRecursive(path.join(rootDir, 'archived_sessions'), suffixes),
  ]
}

export function findNewestCodexStateDb(rootDir: string): string | null {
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

export function parseCodexFile(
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
  const meter = createCodexUsageMeter()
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
    const delta = meter.consume(payload.info)
    if (!delta || tsMs === null) continue
    const model = (typeof payload.info.model === 'string' && payload.info.model.trim()) || currentModel || 'unknown'
    events.push({
      eventSig: delta.eventSig,
      hasPredecessor: delta.hasPredecessor,
      slot: Math.floor(tsMs / SLOT_MS),
      tsMs,
      model,
      usage: delta.usage,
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
  // forked_from_id is recorded on forkedFromSelfKey, never as parentSelfKey.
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

  return {
    sessionHash: rawSessionId ? hash24(`codex-session:${rawSessionId}`) : null,
    forkedFromHash: rawForkedFromId ? hash24(`codex-session:${rawForkedFromId}`) : null,
    events,
    conversation,
    shellLinks,
    earliestMs,
  }
}

export function parseCodexIndexMeta(filePath: string, env: string): StoredMetaTitle[] | null {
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

/** Copies Codex state*.sqlite (+ optional -wal) read-only to harvest non-prompt thread titles, cwd, lineage, and archive flags. */
export function parseCodexStateDb(
  dbPath: string,
  env: string,
  rootLabel: string,
  warnings: string[],
): StoredMetaTitle[] | null {
  return withSqliteCopy(
    dbPath,
    'sidelit-logs-codex-db-',
    (db) => {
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
    },
    (kind, err) => {
      warnings.push(
        kind === 'oversized'
          ? `Skipped oversized Codex state DB (${rootLabel}).`
          : `Skipped Codex state DB (${rootLabel}): ${err instanceof Error ? err.message : String(err)}`,
      )
    },
  )
}

export function buildCodexLineageFinder(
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

export function pickBetterCodexEvent(prev: StoredCodexEvent, next: StoredCodexEvent): StoredCodexEvent {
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

function extractCodexMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (typeof part.text === 'string' && part.text.trim()) parts.push(part.text)
  }
  return parts.join('\n\n').trim()
}

export function parseCodexTranscript(content: string, nowMs: number, liveHint: boolean): NativeTranscript {
  const events: SessionEvent[] = []
  const push = (ev: SessionEvent): void => {
    if (events.length < MAX_EVENTS) events.push(ev)
  }

  let turnNo = 0
  let turnOpen = false
  let awaitingReply = false
  let lastTs = new Date(0).toISOString()
  let lastEventMs: number | null = null
  let currentModel: string | undefined
  let turnUsage: Usage | undefined
  const meter = createCodexUsageMeter()
  const toolNames = new Map<string, string>()

  const closeTurn = (ts: string): void => {
    if (!turnOpen) return
    push({
      type: 'turn_end',
      ts,
      outcome: 'done',
      ...(currentModel ? { model: currentModel } : {}),
      ...(turnUsage ? { usage: turnUsage } : {}),
    })
    turnOpen = false
    awaitingReply = false
    turnUsage = undefined
  }

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || events.length >= MAX_EVENTS) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj)) continue
    const tsMs = parseTimestampMs(obj.timestamp)
    if (tsMs !== null) lastEventMs = tsMs
    const ts = isoOf(obj.timestamp, lastTs)
    lastTs = ts
    const payload = isRecord(obj.payload) ? obj.payload : null

    if (obj.type === 'turn_context' && payload && typeof payload.model === 'string' && payload.model.trim()) {
      currentModel = payload.model.trim()
      continue
    }

    if (obj.type === 'event_msg' && payload?.type === 'token_count' && isRecord(payload.info)) {
      const delta = meter.consume(payload.info)
      if (delta) turnUsage = turnUsage ? addUsage(turnUsage, delta.usage) : { ...delta.usage }
      continue
    }

    if (obj.type === 'compacted' || (obj.type === 'event_msg' && payload?.type === 'context_compacted')) {
      push({ type: 'notice', ts, kind: 'compacted', text: 'Context compacted' })
      continue
    }

    if (obj.type !== 'response_item' || !payload) continue

    if (payload.type === 'message') {
      const role = typeof payload.role === 'string' ? payload.role : ''
      const text = extractCodexMessageText(payload.content)
      if (!text) continue
      if (role === 'user') {
        closeTurn(ts)
        turnNo += 1
        turnOpen = true
        awaitingReply = true
        push({ type: 'input', ts, turn: turnNo, text: boundText(text) })
      } else if (role === 'assistant') {
        if (!turnOpen) {
          turnNo += 1
          turnOpen = true
          push({ type: 'input', ts, turn: turnNo, text: '' })
        }
        awaitingReply = false
        push({ type: 'text', ts, text: boundText(text) })
      }
      continue
    }

    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      if (!turnOpen) {
        turnNo += 1
        turnOpen = true
        push({ type: 'input', ts, turn: turnNo, text: '' })
      }
      awaitingReply = true
      const key =
        (typeof payload.call_id === 'string' && payload.call_id) ||
        (typeof payload.id === 'string' && payload.id) ||
        `call-${events.length}`
      const name = typeof payload.name === 'string' && payload.name ? payload.name : 'tool'
      toolNames.set(key, name)
      const rawArgs = payload.arguments ?? payload.input
      let parsedArgs: unknown = rawArgs
      if (typeof rawArgs === 'string') {
        try {
          parsedArgs = JSON.parse(rawArgs)
        } catch {
          parsedArgs = rawArgs
        }
      }
      const detail = summarizeArgs(parsedArgs)
      push({ type: 'tool', ts, key, name, status: 'started', ...(detail ? { detail } : {}) })
      continue
    }

    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      const key = typeof payload.call_id === 'string' ? payload.call_id : ''
      if (!key) continue
      awaitingReply = true
      const out = typeof payload.output === 'string' ? payload.output : ''
      const failed = /"exit_code"\s*:\s*[1-9]|Process exited with code [1-9]/i.test(out)
      push({
        type: 'tool',
        ts,
        key,
        name: toolNames.get(key) ?? 'tool',
        status: failed ? 'failed' : 'completed',
      })
    }
  }

  const isLive = (awaitingReply && lastEventMs !== null && nowMs - lastEventMs < LIVE_WINDOW_MS) || liveHint
  if (!isLive) closeTurn(lastTs)
  return { events, detail: buildDetailFromEvents(events) }
}
