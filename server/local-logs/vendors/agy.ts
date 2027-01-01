// Antigravity log discovery, lazy metadata/annotations/children readers, transcript decoding, and swarm board reader.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  SessionEvent,
  SwarmMember,
  SwarmPlan,
  SwarmPlanThread,
  SwarmPost,
  SwarmSnapshot,
  Usage,
} from '../../../shared/contract.ts'
import type { NativeTranscript, UsageBucket } from '../../../shared/local-logs.ts'
import type { StoredConversation, StoredMetaTitle, StoredShellLink } from '../catalog-db.ts'
import {
  addUsage,
  boundText,
  buildDetailFromEvents,
  CONV_URI_UUID,
  collectShellLinks,
  decodeAgyUsage,
  type FileFingerprint,
  isoOf,
  isRecord,
  LIVE_WINDOW_MS,
  MAX_EVENTS,
  MAX_SWARM_POST_CHARS,
  mergeBucket,
  ownerKey,
  parseTimestampMs,
  publicIdOf,
  readLogText,
  readTextOrZst,
  SLOT_MS,
  sanitizeTitle,
  statFile,
  summarizeArgs,
  withSqliteCopy,
} from '../decode.ts'
import { isDirInsideRoots, isPathInsideRoots } from '../paths.ts'

const MAX_SWARM_POSTS = 2000
const PBTXT_ARCHIVED = /\barchived\s*:\s*true\b/i
const PBTXT_TITLE = /\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/
const AGY_SYSTEM_WRAPPER = /The following is a <SYSTEM_MESSAGE> not actually sent by the user[\s\S]*?attention to\./g
const AGY_SYSTEM_MESSAGE_HEADER = /^\[Message\]\s+timestamp=\S+\s+sender=\S+\s+priority=\S+\s+content=/
const AGY_NOISY_SYSTEM_PREFIXES = [
  '[board] the latest message is',
  '[quota] model',
  '[swarm] swarm_wait ends the turn',
  '[BROWSER_HOST_FACTS',
] as const

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath)
    return !stat.isSymbolicLink() && stat.isFile()
  } catch {
    return false
  }
}

export function isRegularDirectory(dirPath: string): boolean {
  try {
    const stat = fs.lstatSync(dirPath)
    return !stat.isSymbolicLink() && stat.isDirectory()
  } catch {
    return false
  }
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

export function listAgyTranscriptEntries(
  rootDir: string,
  onDirError?: (dir: string) => void,
): Array<{ filePath: string; fp: FileFingerprint }> {
  if (!isRegularDirectory(rootDir)) return []
  const allowed = [{ dir: rootDir }]
  const brainDir = path.join(rootDir, 'brain')
  if (!isRegularDirectory(brainDir) || !isDirInsideRoots(brainDir, allowed)) return []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') onDirError?.(brainDir)
    return []
  }
  const files: Array<{ filePath: string; fp: FileFingerprint }> = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const convDir = path.join(brainDir, entry.name)
    const sysDir = path.join(convDir, '.system_generated')
    const logsDir = path.join(sysDir, 'logs')
    const transcript = path.join(logsDir, 'transcript.jsonl')
    if (
      !isRegularDirectory(convDir) ||
      !isRegularDirectory(sysDir) ||
      !isRegularDirectory(logsDir) ||
      !isRegularNonSymlinkFile(transcript) ||
      !isPathInsideRoots(transcript, allowed)
    ) {
      continue
    }
    const fp = statFile(transcript)
    if (fp) files.push({ filePath: transcript, fp })
  }
  return files
}

export function parseAgyTranscriptFile(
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

    const decoded = decodeAgyUsage(obj)
    if (!decoded.hasTokenFields) {
      rowsWithoutTokens += 1
      continue
    }
    if (tsMs === null || !decoded.usage) continue

    if (earliestMs === null || tsMs < earliestMs) earliestMs = tsMs
    const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : 'unknown'
    if (model !== 'unknown') lastModel = model
    addUsage(totalUsage, decoded.usage)
    mergeBucket(buckets, Math.floor(tsMs / SLOT_MS), 'agy', model, undefined, env || undefined, decoded.usage)
  }

  const swarmDir = path.resolve(path.dirname(filePath), '..', 'swarm')
  const hasSwarm =
    isRegularDirectory(swarmDir) &&
    (isRegularNonSymlinkFile(path.join(swarmDir, 'swarm.json')) ||
      isRegularNonSymlinkFile(path.join(swarmDir, 'members.json')) ||
      isRegularNonSymlinkFile(path.join(swarmDir, 'board.jsonl')))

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

/** Stats `annotations/*.pbtxt` without reading contents so unchanged directories skip disk reads completely. */
export function scanAgyAnnotationsMeta(
  annDir: string,
  rootDir?: string,
): { fp: FileFingerprint; files: Array<{ name: string; full: string }> } | null {
  const allowed = rootDir ? [{ dir: rootDir }] : null
  if (!isRegularDirectory(annDir) || (allowed && !isDirInsideRoots(annDir, allowed))) return null
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(annDir, { withFileTypes: true })
  } catch {
    return null
  }
  const files: Array<{ name: string; full: string }> = []
  let maxMtime = 0
  let aggSize = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.pbtxt')) continue
    const full = path.join(annDir, entry.name)
    if (!isRegularNonSymlinkFile(full) || (allowed && !isPathInsideRoots(full, allowed))) continue
    const fp = statFile(full)
    if (!fp) continue
    files.push({ name: entry.name, full })
    if (fp.mtimeMs > maxMtime) maxMtime = fp.mtimeMs
    aggSize += fp.size + 1
  }
  if (files.length === 0) return null
  return { fp: { mtimeMs: maxMtime, size: aggSize }, files }
}

export function parseAgyAnnotationsFiles(
  files: Array<{ name: string; full: string }>,
  env: string,
  rootDir?: string,
): StoredMetaTitle[] {
  const allowed = rootDir ? [{ dir: rootDir }] : null
  const out: StoredMetaTitle[] = []
  for (const { name, full } of files) {
    if (!isRegularNonSymlinkFile(full) || (allowed && !isPathInsideRoots(full, allowed))) continue
    const text = readTextOrZst(full)
    if (!text) continue
    const convId = name.slice(0, -'.pbtxt'.length).trim()
    if (!convId) continue
    const archived = PBTXT_ARCHIVED.test(text)
    const titleMatch = text.match(PBTXT_TITLE)
    const unescaped = titleMatch ? titleMatch[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : ''
    const title = unescaped ? sanitizeTitle(unescaped) : null
    if (!archived && !title) continue
    out.push({
      selfKey: ownerKey(convId.toLowerCase()),
      agent: 'agy',
      env,
      title,
      cwd: null,
      parentSelfKey: null,
      archived,
    })
  }
  return out
}

export function scanAgyChildrenMeta(
  brainDir: string,
  rootDir?: string,
): { fp: FileFingerprint; files: Array<{ parentId: string; kind: 'swarm' | 'subagent'; filePath: string }> } | null {
  const allowed = rootDir ? [{ dir: rootDir }] : null
  if (!isRegularDirectory(brainDir) || (allowed && !isDirInsideRoots(brainDir, allowed))) return null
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
    const convDir = path.join(brainDir, dir.name)
    const sysDir = path.join(convDir, '.system_generated')
    if (!isRegularDirectory(convDir) || !isRegularDirectory(sysDir)) continue
    const swarmDir = path.join(sysDir, 'swarm')
    const membersPath = path.join(swarmDir, 'members.json')
    const membersFp =
      isRegularDirectory(swarmDir) &&
      isRegularNonSymlinkFile(membersPath) &&
      (!allowed || isPathInsideRoots(membersPath, allowed))
        ? statFile(membersPath)
        : null
    if (membersFp) {
      files.push({ parentId: dir.name, kind: 'swarm', filePath: membersPath })
      if (membersFp.mtimeMs > maxMtime) maxMtime = membersFp.mtimeMs
      aggSize += membersFp.size + 1
    }
    const subDir = path.join(sysDir, 'subagents')
    if (!isRegularDirectory(subDir)) continue
    try {
      for (const entry of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        const full = path.join(subDir, entry.name)
        if (!isRegularNonSymlinkFile(full) || (allowed && !isPathInsideRoots(full, allowed))) continue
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

export function parseAgyChildrenFiles(
  files: Array<{ parentId: string; kind: 'swarm' | 'subagent'; filePath: string }>,
  env: string,
  rootDir?: string,
): StoredMetaTitle[] {
  const allowed = rootDir ? [{ dir: rootDir }] : null
  const byKey = new Map<string, StoredMetaTitle>()
  for (const item of files) {
    if (!isRegularNonSymlinkFile(item.filePath) || (allowed && !isPathInsideRoots(item.filePath, allowed))) continue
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

/** Copies vendor SQLite DB (+ optional -wal) read-only and reads only title, agent_name, workspace_uris, parent IDs, and archive flags. */
export function parseAgyMetaDb(
  dbPath: string,
  env: string,
  rootLabel: string,
  warnings: string[],
): StoredMetaTitle[] | null {
  return withSqliteCopy(
    dbPath,
    'sidelit-logs-tmp-',
    (db) => {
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
          else {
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
        }
      } catch {
        // FTS table may be absent in lightweight fixtures or older builds.
      }

      return [...byKey.values()]
    },
    (kind, err) => {
      const code = (err as NodeJS.ErrnoException | undefined)?.code || 'read_error'
      warnings.push(
        kind === 'oversized'
          ? `Skipped oversized Antigravity titles DB (${rootLabel}).`
          : `Skipped Antigravity metadata DB (${rootLabel}): ${code}`,
      )
    },
  )
}

function isNoisyAgySystemBlock(text: string): boolean {
  return AGY_NOISY_SYSTEM_PREFIXES.some((prefix) => text.startsWith(prefix))
}

function summarizeWakeupLine(text: string): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  return firstLine.replace(/\s+/g, ' ').slice(0, 160)
}

/** Strips Antigravity `<SYSTEM_MESSAGE>` wrapper prose, extracts blocks, and removes `[Message] timestamp=... content=` headers. */
export function extractAgySystemBlocks(raw: string): string[] {
  const withoutWrapper = raw.replace(AGY_SYSTEM_WRAPPER, '')
  const matched: string[] = []
  for (const match of withoutWrapper.matchAll(/<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/g)) {
    matched.push(match[1])
  }
  const candidates = matched.length > 0 ? matched : withoutWrapper.trim() ? [withoutWrapper] : []
  const out: string[] = []
  for (const block of candidates) {
    const cleaned = block.trim().replace(AGY_SYSTEM_MESSAGE_HEADER, '').trim()
    if (cleaned) out.push(cleaned)
  }
  return out
}

function summarizeSystemMessage(raw: string): string {
  const contentMatch = raw.match(/\bcontent=([\s\S]+)$/)
  const body = (contentMatch ? contentMatch[1] : raw).trim()
  return summarizeWakeupLine(body)
}

/** Extracts clean `<USER_REQUEST>` text and single-line `<SYSTEM_MESSAGE>` wakeups from Antigravity `USER_INPUT`. */
export function cleanAgyUserInput(raw: string): { userText: string; wakeups: string[] } {
  const userRequests: string[] = []
  for (const match of raw.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)) {
    const trimmed = match[1].trim()
    if (trimmed) userRequests.push(trimmed)
  }

  // Strip the literal wrapper prose first because it contains an unclosed `<SYSTEM_MESSAGE>` mention.
  const withoutWrapper = raw.replace(AGY_SYSTEM_WRAPPER, '')

  const wakeups: string[] = []
  for (const match of withoutWrapper.matchAll(/<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/g)) {
    const summary = summarizeSystemMessage(match[1])
    if (summary) wakeups.push(summary)
  }

  if (userRequests.length > 0) {
    return { userText: userRequests.join('\n\n'), wakeups }
  }

  const stripped = withoutWrapper
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim()

  return { userText: stripped, wakeups }
}

export function parseAgyTranscript(content: string, nowMs: number, liveHint: boolean): NativeTranscript {
  const events: SessionEvent[] = []
  const push = (ev: SessionEvent): void => {
    if (events.length < MAX_EVENTS) events.push(ev)
  }

  let turnNo = 0
  let turnOpen = false
  let awaitingReply = false
  let lastTs = new Date(0).toISOString()
  let lastEventMs: number | null = null
  let turnModel: string | undefined
  let turnUsage: Usage | undefined
  let initialSystemMsg: { ts: string; text: string } | null = null
  let lastTool: { key: string; name: string } | null = null

  const closeTurn = (ts: string): void => {
    if (!turnOpen) return
    push({
      type: 'turn_end',
      ts,
      outcome: 'done',
      ...(turnModel ? { model: turnModel } : {}),
      ...(turnUsage ? { usage: turnUsage } : {}),
    })
    turnOpen = false
    awaitingReply = false
    turnModel = undefined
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
    if (!isRecord(obj) || typeof obj.type !== 'string') continue
    const tsMs = parseTimestampMs(obj.created_at ?? obj.timestamp)
    if (tsMs !== null) lastEventMs = tsMs
    const ts = isoOf(obj.created_at ?? obj.timestamp, lastTs)
    lastTs = ts

    if (obj.type === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
      const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : 0
      const cleaned = extractAgySystemBlocks(obj.content).filter((block) => !isNoisyAgySystemBlock(block))
      if (cleaned.length === 0) continue

      if (turnNo === 0 && !initialSystemMsg && stepIdx <= 1) {
        const text = cleaned.join('\n\n').trim()
        if (text) initialSystemMsg = { ts, text }
        continue
      }

      const wakeups = cleaned.map(summarizeWakeupLine).filter(Boolean)
      if (wakeups.length > 0) {
        lastTool = null
        if (!turnOpen || !awaitingReply) {
          closeTurn(ts)
          turnNo += 1
          turnOpen = true
          if (turnNo === 1 && initialSystemMsg) {
            push({ type: 'input', ts: initialSystemMsg.ts, turn: turnNo, text: boundText(initialSystemMsg.text) })
            initialSystemMsg = null
          } else {
            push({ type: 'input', ts, turn: turnNo, text: '' })
          }
        }
        awaitingReply = true
        for (const w of wakeups) push({ type: 'notice', ts, kind: 'wakeup', text: w })
      }
      continue
    }

    if (obj.type === 'USER_INPUT') {
      const raw = typeof obj.content === 'string' ? obj.content : ''
      const { userText, wakeups } = cleanAgyUserInput(raw)
      lastTool = null
      if (userText) {
        closeTurn(ts)
        turnNo += 1
        turnOpen = true
        awaitingReply = true
        push({ type: 'input', ts, turn: turnNo, text: boundText(userText) })
        for (const w of wakeups) push({ type: 'notice', ts, kind: 'wakeup', text: w })
      } else if (wakeups.length > 0) {
        // Close any already-replied turn before starting a wakeup-driven turn; keep mid-turn wakeups inside the active turn.
        if (!turnOpen || !awaitingReply) {
          closeTurn(ts)
          turnNo += 1
          turnOpen = true
          push({ type: 'input', ts, turn: turnNo, text: '' })
        }
        awaitingReply = true
        for (const w of wakeups) push({ type: 'notice', ts, kind: 'wakeup', text: w })
      } else if (!raw.trim()) {
        closeTurn(ts)
        turnNo += 1
        turnOpen = true
        awaitingReply = true
        push({ type: 'input', ts, turn: turnNo, text: '' })
      }
      continue
    }

    if (obj.type === 'CHECKPOINT') {
      push({ type: 'notice', ts, kind: 'compacted', text: 'Context compacted' })
      continue
    }

    if (obj.type === 'GENERIC') {
      const exitCode = typeof obj.exit_code === 'number' ? obj.exit_code : 0
      if ((exitCode !== 0 || obj.status === 'ERROR') && lastTool) {
        push({ type: 'tool', ts, key: lastTool.key, name: lastTool.name, status: 'failed' })
        lastTool = null
      }
      continue
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      if (!turnOpen) {
        turnNo += 1
        turnOpen = true
        push({
          type: 'input',
          ts: initialSystemMsg?.ts ?? ts,
          turn: turnNo,
          text: boundText(initialSystemMsg?.text ?? ''),
        })
        initialSystemMsg = null
      }
      const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined
      if (model) turnModel = model

      const decoded = decodeAgyUsage(obj)
      if (decoded.usage) {
        turnUsage = turnUsage ? addUsage(turnUsage, decoded.usage) : { ...decoded.usage }
      }

      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
      awaitingReply = toolCalls.length > 0
      const text = typeof obj.content === 'string' ? obj.content.trim() : ''
      if (text) {
        push({
          type: 'text',
          ts,
          text: boundText(text),
          ...(toolCalls.length > 0 ? { commentary: true as const } : {}),
        })
      }

      const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : events.length
      for (let i = 0; i < toolCalls.length; i += 1) {
        const call = toolCalls[i]
        if (!isRecord(call)) continue
        const name = typeof call.name === 'string' && call.name ? call.name : 'tool'
        const key = `agy-${stepIdx}-${i}`
        const detail = summarizeArgs(call.args)
        lastTool = { key, name }
        push({ type: 'tool', ts, key, name, status: 'completed', ...(detail ? { detail } : {}) })
      }
    }
  }

  const isLive = (awaitingReply && lastEventMs !== null && nowMs - lastEventMs < LIVE_WINDOW_MS) || liveHint
  if (!isLive) closeTurn(lastTs)
  return { events, detail: buildDetailFromEvents(events) }
}

function parseSwarmPlan(filePath: string): SwarmPlan | undefined {
  if (!isRegularNonSymlinkFile(filePath)) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(readLogText(filePath))
  } catch {
    return undefined
  }
  if (!isRecord(raw)) return undefined
  const goalTitle = isRecord(raw.goal)
    ? typeof raw.goal.title === 'string'
      ? raw.goal.title.trim()
      : ''
    : typeof raw.goal === 'string'
      ? raw.goal.trim()
      : typeof raw.goalTitle === 'string'
        ? raw.goalTitle.trim()
        : ''
  const goalLine = isRecord(raw.goal) && typeof raw.goal.line === 'string' ? raw.goal.line.trim() : undefined
  const tasks: Record<string, string> = {}
  if (isRecord(raw.tasks)) {
    for (const [k, v] of Object.entries(raw.tasks)) {
      if (typeof v === 'string') tasks[k] = v
    }
  }
  const threads: SwarmPlanThread[] = []
  if (Array.isArray(raw.threads)) {
    for (const item of raw.threads) {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.title !== 'string') continue
      threads.push({
        id: item.id,
        title: item.title,
        ...(typeof item.goal === 'string' && item.goal.trim() ? { goal: item.goal.trim() } : {}),
        tasks: Array.isArray(item.tasks) ? item.tasks.filter((t): t is string => typeof t === 'string') : [],
      })
    }
  }
  if (!goalTitle && threads.length === 0 && Object.keys(tasks).length === 0) return undefined
  return { goalTitle, ...(goalLine ? { goalLine } : {}), tasks, threads }
}

function parseSwarmMembers(filePath: string): { title?: string; members: SwarmMember[] } {
  if (!isRegularNonSymlinkFile(filePath)) return { members: [] }
  let raw: unknown
  try {
    raw = JSON.parse(readLogText(filePath))
  } catch {
    return { members: [] }
  }
  if (!isRecord(raw)) return { members: [] }
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : undefined
  const members: SwarmMember[] = []
  const mapEntry = (name: string, info: Record<string, unknown>): SwarmMember => {
    const convId = typeof info.conversation_id === 'string' ? info.conversation_id.trim() : ''
    const role = info.role === 'coordinator' ? 'coordinator' : 'worker'
    const model =
      (typeof info.applied_model === 'string' && info.applied_model.trim()) ||
      (typeof info.model === 'string' && info.model.trim()) ||
      (typeof info.desired_model === 'string' && info.desired_model.trim()) ||
      undefined
    return {
      name,
      role,
      ...(convId ? { selfKey: ownerKey(convId.toLowerCase()) } : {}),
      ...(model ? { model } : {}),
      ...(typeof info.phase === 'string' && info.phase ? { phase: info.phase } : {}),
      ...(typeof info.wake_mode === 'string' && info.wake_mode ? { wakeMode: info.wake_mode } : {}),
      ...(typeof info.wait_since === 'number' && Number.isFinite(info.wait_since)
        ? { waitSince: info.wait_since }
        : {}),
      ...(typeof info.last_read_seq === 'number' && Number.isFinite(info.last_read_seq)
        ? { lastReadSeq: info.last_read_seq }
        : {}),
      ...(info.killed === true ? { killed: true } : {}),
    }
  }

  if (isRecord(raw.members)) {
    for (const [name, info] of Object.entries(raw.members)) {
      if (isRecord(info)) members.push(mapEntry(name, info))
    }
  } else if (Array.isArray(raw.members)) {
    for (const info of raw.members) {
      if (isRecord(info) && typeof info.name === 'string') members.push(mapEntry(info.name, info))
    }
  }
  return { ...(title ? { title } : {}), members }
}

function parseSwarmBoard(filePath: string): SwarmPost[] {
  if (!isRegularNonSymlinkFile(filePath)) return []
  let content: string
  try {
    content = readLogText(filePath)
  } catch {
    return []
  }
  const posts: SwarmPost[] = []
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      // Tolerate partial trailing JSONL line during active swarm writes.
      continue
    }
    if (
      !isRecord(obj) ||
      typeof obj.seq !== 'number' ||
      typeof obj.agent !== 'string' ||
      typeof obj.text !== 'string'
    ) {
      continue
    }
    const sanitizedText = obj.text.replace(
      CONV_URI_UUID,
      (_match, uuid: string) => `conversation://${ownerKey(uuid.toLowerCase())}`,
    )
    posts.push({
      seq: obj.seq,
      agent: obj.agent,
      text: boundText(sanitizedText, MAX_SWARM_POST_CHARS),
      ...(typeof obj.time === 'string' && obj.time ? { time: obj.time } : {}),
    })
  }
  posts.sort((a, b) => a.seq - b.seq)
  return posts.length > MAX_SWARM_POSTS ? posts.slice(-MAX_SWARM_POSTS) : posts
}

/** Reads an Antigravity `.system_generated/swarm/` directory, hashing all conversation UUIDs. */
export function readAgySwarmDir(swarmDir: string, rootDir?: string): SwarmSnapshot | null {
  const allowed = rootDir ? [{ dir: rootDir }] : null
  if (!isRegularDirectory(swarmDir) || (allowed && !isDirInsideRoots(swarmDir, allowed))) return null
  const canRead = (filePath: string): boolean =>
    isRegularNonSymlinkFile(filePath) && (!allowed || isPathInsideRoots(filePath, allowed))
  const planPath = path.join(swarmDir, 'plan.json')
  const membersPath = path.join(swarmDir, 'members.json')
  const boardPath = path.join(swarmDir, 'board.jsonl')
  const plan = canRead(planPath) ? parseSwarmPlan(planPath) : undefined
  const { title, members } = canRead(membersPath) ? parseSwarmMembers(membersPath) : { members: [] }
  const posts = canRead(boardPath) ? parseSwarmBoard(boardPath) : []
  if (!plan && members.length === 0 && posts.length === 0 && !title) return null
  return {
    ...(title ? { title } : {}),
    ...(plan ? { plan } : {}),
    members,
    posts,
  }
}
