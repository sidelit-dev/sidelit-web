// Claude Code log discovery, catalog parsing, dedup comparison, and lazy transcript decoding.
import path from 'node:path'
import type { Agent, PriceTier, SessionEvent, Usage, UsageSlice } from '../../../shared/contract.ts'
import type { NativeTranscript } from '../../../shared/local-logs.ts'
import type { StoredClaudeRecord, StoredConversation, StoredShellLink } from '../catalog-db.ts'
import {
  addUsage,
  boundText,
  buildDetailFromEvents,
  collectShellLinks,
  decodeClaudeUsage,
  hash24,
  isBetterClaudeUsage,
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
  summarizeArgs,
} from '../decode.ts'

export function listClaudeFiles(rootDir: string, onDirError?: (dir: string) => void): string[] {
  return listFilesRecursive(path.join(rootDir, 'projects'), ['.jsonl'], onDirError)
}

export function pickBetterClaudeRecord(prev: StoredClaudeRecord, next: StoredClaudeRecord): StoredClaudeRecord {
  return isBetterClaudeUsage(prev.usage, next.usage) ? next : prev
}

function claudeSubagentParentUuid(filePath: string): string | null {
  const parentDir = path.dirname(filePath)
  if (path.basename(parentDir) !== 'subagents') return null
  const grandparent = path.basename(path.dirname(parentDir))
  return grandparent ? grandparent : null
}

export function parseClaudeFile(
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

      if (!model || tsMs === null) continue
      const decoded = decodeClaudeUsage(msg)
      if (!decoded) continue

      const { usage, tier } = decoded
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

export function parseClaudeTranscript(content: string, nowMs: number, liveHint: boolean): NativeTranscript {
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
  type TurnUsageEntry = { model: string; tier: PriceTier | null; usage: Usage }
  const turnUsageByKey = new Map<string, TurnUsageEntry>()
  const turnUnkeyedUsage: TurnUsageEntry[] = []
  const toolNames = new Map<string, string>()
  const emittedTools = new Set<string>()
  const emittedTextKeys = new Set<string>()

  const closeTurn = (ts: string): void => {
    if (!turnOpen) return
    let usage: Usage | undefined
    const sliceMap = new Map<string, UsageSlice>()
    for (const entry of [...turnUsageByKey.values(), ...turnUnkeyedUsage]) {
      usage = usage ? addUsage(usage, entry.usage) : { ...entry.usage }
      if (entry.model) {
        const sliceKey = `${entry.model}\0${entry.tier ?? ''}`
        const existing = sliceMap.get(sliceKey)
        if (existing) {
          addUsage(existing.usage, entry.usage)
        } else {
          sliceMap.set(sliceKey, {
            model: entry.model,
            ...(entry.tier ? { tier: entry.tier } : {}),
            usage: { ...entry.usage },
          })
        }
      }
    }
    if (usage) {
      const slices = [...sliceMap.values()]
      const needsBreakdown =
        slices.length > 1 ||
        slices.some((s) => s.tier !== undefined) ||
        (slices.length === 1 && slices[0].model !== (turnModel ?? ''))
      if (needsBreakdown) usage.breakdown = slices
    }
    push({
      type: 'turn_end',
      ts,
      outcome: 'done',
      ...(turnModel ? { model: turnModel } : {}),
      ...(usage ? { usage } : {}),
    })
    turnOpen = false
    awaitingReply = false
    turnModel = undefined
    turnUsageByKey.clear()
    turnUnkeyedUsage.length = 0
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

    if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
      push({ type: 'notice', ts, kind: 'compacted', text: 'Context compacted' })
      continue
    }

    if (obj.type === 'user' && isRecord(obj.message)) {
      const contentField = obj.message.content
      const userTexts: string[] = []
      const toolResults: Array<{ id: string; isError: boolean }> = []
      if (typeof contentField === 'string') {
        if (contentField.trim()) userTexts.push(contentField)
      } else if (Array.isArray(contentField)) {
        for (const block of contentField) {
          if (!isRecord(block)) continue
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            userTexts.push(block.text)
          } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            toolResults.push({ id: block.tool_use_id, isError: block.is_error === true })
          }
        }
      }

      for (const tr of toolResults) {
        push({
          type: 'tool',
          ts,
          key: tr.id,
          name: toolNames.get(tr.id) ?? 'tool',
          status: tr.isError ? 'failed' : 'completed',
        })
      }

      if (userTexts.length > 0 && toolResults.length === 0) {
        closeTurn(ts)
        turnNo += 1
        turnOpen = true
        awaitingReply = true
        push({ type: 'input', ts, turn: turnNo, text: boundText(userTexts.join('\n\n')) })
      } else if (toolResults.length > 0) {
        awaitingReply = true
      }
      continue
    }

    if (obj.type === 'assistant' && isRecord(obj.message)) {
      const msg = obj.message
      const model = typeof msg.model === 'string' ? msg.model.trim() : ''
      if (model && model !== '<synthetic>') turnModel = model

      const decoded = decodeClaudeUsage(msg)
      if (decoded) {
        const entry: TurnUsageEntry = { model, tier: decoded.tier, usage: decoded.usage }
        const msgId = typeof msg.id === 'string' ? msg.id : ''
        const reqId = typeof obj.requestId === 'string' ? obj.requestId : ''
        if (msgId) {
          const key = reqId ? `${msgId}\0${reqId}` : msgId
          const prev = turnUsageByKey.get(key)
          if (!prev || isBetterClaudeUsage(prev.usage, decoded.usage)) turnUsageByKey.set(key, entry)
        } else {
          turnUnkeyedUsage.push(entry)
        }
      }

      if (!turnOpen) {
        turnNo += 1
        turnOpen = true
        push({ type: 'input', ts, turn: turnNo, text: '' })
      }

      const blocks = Array.isArray(msg.content) ? msg.content : []
      const hasTools = blocks.some((b) => isRecord(b) && b.type === 'tool_use')
      awaitingReply = hasTools
      const msgId = typeof msg.id === 'string' ? msg.id : ''
      for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i]
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          const textKey = `${msgId}\0${i}\0${block.text}`
          if (emittedTextKeys.has(textKey)) continue
          emittedTextKeys.add(textKey)
          push({
            type: 'text',
            ts,
            text: boundText(block.text),
            ...(hasTools ? { commentary: true as const } : {}),
          })
        } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          if (emittedTools.has(block.id)) continue
          emittedTools.add(block.id)
          toolNames.set(block.id, block.name)
          const detail = summarizeArgs(block.input)
          push({
            type: 'tool',
            ts,
            key: block.id,
            name: block.name,
            status: 'started',
            ...(detail ? { detail } : {}),
          })
        }
      }
    }
  }

  const isLive = (awaitingReply && lastEventMs !== null && nowMs - lastEventMs < LIVE_WINDOW_MS) || liveHint
  if (!isLive) closeTurn(lastTs)
  return { events, detail: buildDetailFromEvents(events) }
}
