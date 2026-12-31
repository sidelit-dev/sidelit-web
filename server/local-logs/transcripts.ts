// Child-only lazy single-file native transcript reader and read-only Antigravity swarm board reader.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import type {
  Agent,
  SessionDetail,
  SessionEvent,
  SwarmMember,
  SwarmPlan,
  SwarmPlanThread,
  SwarmPost,
  SwarmSnapshot,
  Usage,
  WslTarget,
} from '../../shared/contract.ts'
import type { NativeTranscript } from '../../shared/local-logs.ts'
import { openCatalogDb } from './catalog-db.ts'
import { type AgentRoots, type DiscoveredRoot, discoverRoots, isPathInsideRoots, resolveCatalogPath } from './paths.ts'
import { ownerKey } from './scanner.ts'

const MAX_EVENTS = 20_000
const MAX_SWARM_POSTS = 2000
const MAX_LOG_FILE_BYTES = 128 * 1024 * 1024
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024
const MAX_TEXT_CHARS = 256 * 1024
const MAX_DETAIL_CHARS = 4 * 1024
const LIVE_WINDOW_MS = 5 * 60_000
const CONV_URI_UUID = /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi

export interface ReadTranscriptOptions {
  wslTargets?: WslTarget[]
  roots?: Partial<AgentRoots>
  catalogPath?: string
  nowMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function boundText(text: string, maxChars = MAX_TEXT_CHARS): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

function timestampMsOf(ts: unknown): number | null {
  if (typeof ts === 'string') {
    const ms = Date.parse(ts)
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    return ts > 1e12 ? ts : ts * 1000
  }
  return null
}

function isoOf(ts: unknown, fallback: string): string {
  if (typeof ts === 'string' && Number.isFinite(Date.parse(ts))) return ts
  const ms = timestampMsOf(ts)
  return ms !== null ? new Date(ms).toISOString() : fallback
}

function readLogText(filePath: string): string {
  const stat = fs.statSync(filePath)
  if (!stat.isFile() || stat.size > MAX_LOG_FILE_BYTES) {
    throw new Error('Transcript file is missing or exceeds the 128 MB size limit.')
  }
  const text = filePath.endsWith('.zst')
    ? zlib.zstdDecompressSync(fs.readFileSync(filePath), { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8')
    : fs.readFileSync(filePath, 'utf8')
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

function isDirInsideRoots(dirPath: string, roots: DiscoveredRoot[]): boolean {
  let resolvedDir: string
  try {
    resolvedDir = fs.realpathSync(dirPath)
    if (!fs.statSync(resolvedDir).isDirectory()) return false
  } catch {
    return false
  }
  const normDir = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir
  for (const root of roots) {
    try {
      const resolvedRoot = fs.realpathSync(root.dir)
      if (!fs.statSync(resolvedRoot).isDirectory()) continue
      const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
      const normPrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix
      if (normDir.startsWith(normPrefix)) return true
    } catch {
      // Ignore unreachable root.
    }
  }
  return false
}

function summarizeArgs(args: unknown): string | undefined {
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

function addUsage(target: Usage | undefined, delta: Usage): Usage {
  if (!target) return { ...delta }
  return {
    inputTokens: target.inputTokens + delta.inputTokens,
    outputTokens: target.outputTokens + delta.outputTokens,
    cachedInputTokens: (target.cachedInputTokens ?? 0) + (delta.cachedInputTokens ?? 0),
    ...(target.cacheWriteInputTokens !== undefined || delta.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: (target.cacheWriteInputTokens ?? 0) + (delta.cacheWriteInputTokens ?? 0) }
      : {}),
    ...(target.cacheWrite1hInputTokens !== undefined || delta.cacheWrite1hInputTokens !== undefined
      ? { cacheWrite1hInputTokens: (target.cacheWrite1hInputTokens ?? 0) + (delta.cacheWrite1hInputTokens ?? 0) }
      : {}),
  }
}

function buildDetailFromEvents(events: SessionEvent[]): SessionDetail {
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

const AGY_SYSTEM_WRAPPER = /The following is a <SYSTEM_MESSAGE> not actually sent by the user[\s\S]*?attention to\./g
const AGY_SYSTEM_MESSAGE_HEADER = /^\[Message\]\s+timestamp=\S+\s+sender=\S+\s+priority=\S+\s+content=/
const AGY_NOISY_SYSTEM_PREFIXES = [
  '[board] the latest message is',
  '[quota] model',
  '[swarm] swarm_wait ends the turn',
  '[BROWSER_HOST_FACTS',
] as const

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

function parseClaudeTranscript(content: string, nowMs: number, liveHint: boolean): NativeTranscript {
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
  const turnUsageByKey = new Map<string, Usage>()
  const turnUnkeyedUsage: Usage[] = []
  const toolNames = new Map<string, string>()
  const emittedTools = new Set<string>()
  const emittedTextKeys = new Set<string>()

  const closeTurn = (ts: string): void => {
    if (!turnOpen) return
    let usage: Usage | undefined
    for (const u of [...turnUsageByKey.values(), ...turnUnkeyedUsage]) {
      usage = addUsage(usage, u)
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
    const tsMs = timestampMsOf(obj.timestamp)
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

      if (isRecord(msg.usage) && model !== '<synthetic>') {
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
        if (inputTokens > 0 || outputTokens > 0) {
          const rec: Usage = {
            inputTokens,
            outputTokens,
            cachedInputTokens: cacheRead,
            ...(cw > 0 ? { cacheWriteInputTokens: cw } : {}),
            ...(cw1h > 0 ? { cacheWrite1hInputTokens: cw1h } : {}),
          }
          const msgId = typeof msg.id === 'string' ? msg.id : ''
          const reqId = typeof obj.requestId === 'string' ? obj.requestId : ''
          if (msgId) {
            const key = reqId ? `${msgId}\0${reqId}` : msgId
            const prev = turnUsageByKey.get(key)
            if (!prev || rec.outputTokens >= prev.outputTokens) turnUsageByKey.set(key, rec)
          } else {
            turnUnkeyedUsage.push(rec)
          }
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

function parseCodexTranscript(content: string, nowMs: number, liveHint: boolean): NativeTranscript {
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
  let baseline: { input: number; cached: number; cacheWrite: number; output: number } | null = null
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
    const tsMs = timestampMsOf(obj.timestamp)
    if (tsMs !== null) lastEventMs = tsMs
    const ts = isoOf(obj.timestamp, lastTs)
    lastTs = ts
    const payload = isRecord(obj.payload) ? obj.payload : null

    if (obj.type === 'turn_context' && payload && typeof payload.model === 'string' && payload.model.trim()) {
      currentModel = payload.model.trim()
      continue
    }

    if (obj.type === 'event_msg' && payload?.type === 'token_count' && isRecord(payload.info)) {
      const info = payload.info
      const incR = info.last_usage_includes_reasoning !== false
      const readC = (r: Record<string, unknown>) => ({
        input: nonNegInt(r.input_tokens),
        cached: nonNegInt(r.cached_input_tokens),
        cacheWrite: nonNegInt(r.cache_write_input_tokens),
        output: incR ? nonNegInt(r.output_tokens) : nonNegInt(r.output_tokens) + nonNegInt(r.reasoning_output_tokens),
      })
      const total = isRecord(info.total_token_usage) ? readC(info.total_token_usage) : null
      const last = isRecord(info.last_token_usage) ? readC(info.last_token_usage) : null
      let delta: { input: number; cached: number; cacheWrite: number; output: number } | null = null
      if (total) {
        if (baseline) {
          if (
            total.input === baseline.input &&
            total.cached === baseline.cached &&
            total.cacheWrite === baseline.cacheWrite &&
            total.output === baseline.output
          ) {
            continue
          }
          delta =
            total.input < baseline.input || total.output < baseline.output
              ? (last ?? total)
              : {
                  input: total.input - baseline.input,
                  cached: Math.max(0, total.cached - baseline.cached),
                  cacheWrite: Math.max(0, total.cacheWrite - baseline.cacheWrite),
                  output: total.output - baseline.output,
                }
        } else {
          delta = last && last.input <= total.input && last.output <= total.output ? last : total
        }
        baseline = total
      } else if (last) {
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
      if (delta && (delta.input > 0 || delta.output > 0)) {
        turnUsage = addUsage(turnUsage, {
          inputTokens: delta.input,
          outputTokens: delta.output,
          cachedInputTokens: delta.cached,
          ...(delta.cacheWrite > 0 ? { cacheWriteInputTokens: delta.cacheWrite } : {}),
        })
      }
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

function parseAgyTranscript(content: string, nowMs: number, liveHint: boolean): NativeTranscript {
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
    const tsMs = timestampMsOf(obj.created_at ?? obj.timestamp)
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

      const uncached = nonNegInt(obj.input_tokens)
      const cacheRead = nonNegInt(obj.cache_read_tokens)
      const output = nonNegInt(obj.output_tokens)
      if (uncached + cacheRead > 0 || output > 0) {
        turnUsage = addUsage(turnUsage, {
          inputTokens: uncached + cacheRead,
          outputTokens: output,
          cachedInputTokens: cacheRead,
        })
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

/** Parses one native vendor log file directly into normalized SessionEvents and SessionDetail. */
export function parseNativeTranscriptFile(
  filePath: string,
  agent: Agent,
  options: { nowMs?: number; liveHint?: boolean } = {},
): NativeTranscript {
  const nowMs = options.nowMs ?? Date.now()
  const liveHint = options.liveHint ?? false
  const content = readLogText(filePath)
  if (agent === 'claude') return parseClaudeTranscript(content, nowMs, liveHint)
  if (agent === 'codex') return parseCodexTranscript(content, nowMs, liveHint)
  return parseAgyTranscript(content, nowMs, liveHint)
}

function resolveRoots(options: ReadTranscriptOptions): AgentRoots {
  return options.roots
    ? {
        claude: options.roots.claude ?? [],
        codex: options.roots.codex ?? [],
        agy: options.roots.agy ?? [],
      }
    : discoverRoots({ wslTargets: options.wslTargets })
}

/** Looks up `publicId` in catalog-v1.sqlite, verifies root containment, and lazily parses that single file. */
export function readNativeTranscript(publicId: string, options: ReadTranscriptOptions = {}): NativeTranscript {
  const catalogPath = options.catalogPath ?? resolveCatalogPath()
  const db = openCatalogDb(catalogPath)
  let target: ReturnType<typeof db.lookupTranscriptTarget>
  try {
    target = db.lookupTranscriptTarget(publicId)
  } finally {
    db.close()
  }
  if (!target) {
    throw new Error(`Native session "${publicId}" was not found in the local catalog.`)
  }
  const roots = resolveRoots(options)
  if (!isPathInsideRoots(target.filePath, roots[target.agent])) {
    throw new Error('Refusing to read transcript outside allowed local-log roots.')
  }
  const nowMs = options.nowMs ?? Date.now()
  const liveHint = target.lastTurnOpen && nowMs - target.updatedAtMs < LIVE_WINDOW_MS
  return parseNativeTranscriptFile(target.filePath, target.agent, { nowMs, liveHint })
}

function parseSwarmPlan(filePath: string): SwarmPlan | undefined {
  if (!fs.existsSync(filePath)) return undefined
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
  if (!fs.existsSync(filePath)) return { members: [] }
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
  if (!fs.existsSync(filePath)) return []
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
      text: boundText(sanitizedText, 32 * 1024),
      ...(typeof obj.time === 'string' && obj.time ? { time: obj.time } : {}),
    })
  }
  posts.sort((a, b) => a.seq - b.seq)
  return posts.length > MAX_SWARM_POSTS ? posts.slice(-MAX_SWARM_POSTS) : posts
}

/** Reads an Antigravity session's read-only `.system_generated/swarm/` board, hashing all conversation UUIDs. */
export function readNativeSwarm(publicId: string, options: ReadTranscriptOptions = {}): SwarmSnapshot | null {
  const catalogPath = options.catalogPath ?? resolveCatalogPath()
  const db = openCatalogDb(catalogPath)
  let target: ReturnType<typeof db.lookupTranscriptTarget>
  try {
    target = db.lookupTranscriptTarget(publicId)
  } finally {
    db.close()
  }
  if (target?.agent !== 'agy') return null

  const roots = resolveRoots(options)
  if (!isPathInsideRoots(target.filePath, roots.agy)) {
    throw new Error('Refusing to read swarm outside allowed Antigravity roots.')
  }
  const swarmDir = path.resolve(path.dirname(target.filePath), '..', 'swarm')
  if (!fs.existsSync(swarmDir)) return null
  if (!isDirInsideRoots(swarmDir, roots.agy)) {
    throw new Error('Refusing to read swarm outside allowed Antigravity roots.')
  }

  const plan = parseSwarmPlan(path.join(swarmDir, 'plan.json'))
  const { title, members } = parseSwarmMembers(path.join(swarmDir, 'members.json'))
  const posts = parseSwarmBoard(path.join(swarmDir, 'board.jsonl'))
  if (!plan && members.length === 0 && posts.length === 0 && !title) return null

  return {
    ...(title ? { title } : {}),
    ...(plan ? { plan } : {}),
    members,
    posts,
  }
}
